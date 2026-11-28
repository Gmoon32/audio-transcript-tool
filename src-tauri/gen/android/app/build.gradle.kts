import java.io.File
import java.util.Properties
import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.file.RegularFileProperty
import org.gradle.api.provider.ListProperty
import org.gradle.api.provider.Property
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.OutputFile
import org.gradle.api.tasks.TaskAction
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

fun resolveConfigString(propertyName: String, envName: String): String? =
    (findProperty(propertyName) as? String)?.trim()?.takeIf { it.isNotEmpty() }
        ?: providers.environmentVariable(envName).orNull?.trim()?.takeIf { it.isNotEmpty() }

fun resolveNdkVersionFromEnvPath(vararg envNames: String): String? {
    val versionRegex = Regex("""^\d+\.\d+\.\d+$""")
    for (envName in envNames) {
        val rawPath = providers.environmentVariable(envName).orNull?.trim()
        if (!rawPath.isNullOrEmpty()) {
            val dirName = File(rawPath).name
            if (versionRegex.matches(dirName)) {
                return dirName
            }
        }
    }
    return null
}

// Configurable via Gradle properties (-PandroidCompileSdk, -PandroidTargetSdk, -PandroidNdkVersion)
// or environment variables (ANDROID_COMPILE_SDK, ANDROID_TARGET_SDK, ANDROID_NDK_VERSION).
// Defaults work out of the box both locally (Enter-DevEnvironment.ps1 -> SDK 36/37, NDK 30.0.16248370)
// and on GitHub Actions ubuntu-latest when overriding via env vars.
val resolvedCompileSdk = resolveConfigString("androidCompileSdk", "ANDROID_COMPILE_SDK")
    ?.toIntOrNull()
    ?: 36
val resolvedTargetSdk = resolveConfigString("androidTargetSdk", "ANDROID_TARGET_SDK")
    ?.toIntOrNull()
    ?: resolvedCompileSdk
val resolvedNdkVersion = resolveConfigString("androidNdkVersion", "ANDROID_NDK_VERSION")
    ?: resolveNdkVersionFromEnvPath("NDK_HOME", "ANDROID_NDK_HOME", "ANDROID_NDK_ROOT")
    ?: "30.0.16248370"

val keystorePath = providers.environmentVariable("ANDROID_KEYSTORE_PATH").orNull?.trim()?.takeIf { it.isNotEmpty() }
val keystorePassword = providers.environmentVariable("ANDROID_KEYSTORE_PASSWORD").orNull?.takeIf { it.isNotEmpty() }
val keyAliasValue = providers.environmentVariable("ANDROID_KEY_ALIAS").orNull?.trim()?.takeIf { it.isNotEmpty() }
val keyPasswordValue = providers.environmentVariable("ANDROID_KEY_PASSWORD").orNull?.takeIf { it.isNotEmpty() }
val hasReleaseSigning = keystorePath != null &&
    keystorePassword != null &&
    keyAliasValue != null &&
    keyPasswordValue != null

if (keystorePath != null && !File(keystorePath).isFile) {
    throw GradleException("ANDROID_KEYSTORE_PATH is set to '$keystorePath', but that keystore file does not exist.")
}
if ((keystorePath != null || keystorePassword != null || keyAliasValue != null || keyPasswordValue != null) && !hasReleaseSigning) {
    logger.warn(
        "Partial Android release signing environment detected; set all of " +
            "ANDROID_KEYSTORE_PATH, ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD " +
            "to sign release APKs. Continuing with unsigned release build."
    )
}

android {
    compileSdk = resolvedCompileSdk
    ndkVersion = resolvedNdkVersion
    namespace = "com.ieltslisteningstudio.client"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "com.ieltslisteningstudio.client"
        minSdk = 24
        targetSdk = resolvedTargetSdk
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(keystorePath!!)
                storePassword = keystorePassword
                keyAlias = keyAliasValue
                keyPassword = keyPasswordValue
            }
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
            optimization {
                enable = true
            }
            proguardFiles(
                *fileTree(".") {
                    include("**/*.pro")
                    exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

// Both whisper-rs-sys and ort-sys dynamically link libc++_shared.so on Android.
// Copy it from the active NDK sysroot into jniLibs/<abi>/ before merge*JniLibFolders
// so the packaged APK does not crash with UnsatisfiedLinkError on startup.
abstract class CopyNdkLibcppSharedTask : DefaultTask() {
    @get:Input
    abstract val abiName: Property<String>

    @get:Input
    abstract val targetTriple: Property<String>

    @get:Input
    abstract val ndkCandidates: ListProperty<String>

    @get:OutputFile
    abstract val destinationFile: RegularFileProperty

    @TaskAction
    fun copyLibrary() {
        val triple = targetTriple.get()
        val candidateDirs = ndkCandidates.get().map { File(it) }.filter { it.isDirectory }
        val sourceLib = candidateDirs.firstNotNullOfOrNull { ndkDir ->
            val prebuiltRoot = File(ndkDir, "toolchains/llvm/prebuilt")
            val hostDirs = prebuiltRoot.listFiles { f -> f.isDirectory }
                ?.sortedBy { it.name }
                ?: emptyList()
            hostDirs.firstNotNullOfOrNull { hostDir ->
                File(hostDir, "sysroot/usr/lib/$triple/libc++_shared.so").takeIf { it.isFile }
            }
        } ?: throw GradleException(
            "Unable to locate libc++_shared.so for ABI '${abiName.get()}' ($triple). " +
                "Checked NDK directories: ${ndkCandidates.get().joinToString(", ")}. " +
                "Ensure NDK_HOME or ANDROID_NDK_HOME points to a valid Android NDK installation."
        )

        val dest = destinationFile.get().asFile
        dest.parentFile.mkdirs()
        sourceLib.copyTo(dest, overwrite = true)
        logger.lifecycle("Copied ${sourceLib.absolutePath} -> ${dest.absolutePath}")
    }
}

val ndkDirCandidates = buildList {
    for (envName in listOf("NDK_HOME", "ANDROID_NDK_HOME", "ANDROID_NDK_ROOT")) {
        providers.environmentVariable(envName).orNull?.trim()?.takeIf { it.isNotEmpty() }?.let(::add)
    }
    runCatching { android.ndkDirectory.absolutePath }.getOrNull()?.takeIf { it.isNotEmpty() }?.let(::add)
    for (sdkEnv in listOf("ANDROID_HOME", "ANDROID_SDK_ROOT")) {
        providers.environmentVariable(sdkEnv).orNull?.trim()?.takeIf { it.isNotEmpty() }?.let { sdkRoot ->
            add(File(sdkRoot, "ndk/$resolvedNdkVersion").absolutePath)
        }
    }
}.distinct()

val abiToTriple = mapOf(
    "arm64" to ("arm64-v8a" to "aarch64-linux-android"),
    "x86_64" to ("x86_64" to "x86_64-linux-android"),
)

val copyLibcppTasks = abiToTriple.mapValues { (arch, abiTriple) ->
    val (abi, triple) = abiTriple
    val archCapitalized = arch.replaceFirstChar { it.uppercase() }
    tasks.register<CopyNdkLibcppSharedTask>("copyLibcppShared$archCapitalized") {
        group = "rust"
        description = "Copy NDK libc++_shared.so into src/main/jniLibs/$abi"
        abiName.set(abi)
        targetTriple.set(triple)
        ndkCandidates.set(ndkDirCandidates)
        destinationFile.set(layout.projectDirectory.file("src/main/jniLibs/$abi/libc++_shared.so"))
        mustRunAfter(tasks.matching { it.name.startsWith("rustBuild") })
    }
}

val requestedAbiList = (findProperty("abiList") as? String)
    ?.split(",")
    ?.map { it.trim() }
    ?.filter { it.isNotEmpty() }
    ?: listOf("arm64-v8a", "x86_64")

tasks.matching { it.name.startsWith("merge") && it.name.endsWith("JniLibFolders") }.configureEach {
    when {
        name.startsWith("mergeArm64") -> dependsOn(copyLibcppTasks.getValue("arm64"))
        name.startsWith("mergeX86_64") -> dependsOn(copyLibcppTasks.getValue("x86_64"))
        name.startsWith("mergeUniversal") -> {
            if ("arm64-v8a" in requestedAbiList) {
                dependsOn(copyLibcppTasks.getValue("arm64"))
            }
            if ("x86_64" in requestedAbiList) {
                dependsOn(copyLibcppTasks.getValue("x86_64"))
            }
        }
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))

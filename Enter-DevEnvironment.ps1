param(
    [string]$NodeDirectory = (Join-Path $env:LOCALAPPDATA 'Programs\IELTS-Speaking-Studio\Node\26.13.1'),
    [string]$CMakeDirectory = (Join-Path $env:LOCALAPPDATA 'Programs\CMake\4.5.1\bin'),
    [string]$JavaHome = 'C:\Program Files\Eclipse Adoptium\jdk-25.0.4.7-hotspot',
    [string]$AndroidSdk = 'D:\Android\Sdk',
    [string]$NdkVersion = '30.0.16248370',
    [string]$AndroidStudioDirectory = 'D:\IELTS-dev-tools\studio-2026.2.2.10'
)

$javaBin = Join-Path $JavaHome 'bin'
$platformTools = Join-Path $AndroidSdk 'platform-tools'
$commandLineTools = Join-Path $AndroidSdk 'cmdline-tools\latest\bin'
$ndkHome = Join-Path $AndroidSdk "ndk\$NdkVersion"
$studioBin = Join-Path $AndroidStudioDirectory 'bin'
$requiredFiles = @(
    (Join-Path $NodeDirectory 'node.exe')
    (Join-Path $NodeDirectory 'npm.cmd')
    (Join-Path $CMakeDirectory 'cmake.exe')
    (Join-Path $javaBin 'java.exe')
    (Join-Path $platformTools 'adb.exe')
    (Join-Path $commandLineTools 'sdkmanager.bat')
    (Join-Path $ndkHome 'toolchains\llvm\prebuilt\windows-x86_64\bin\clang.exe')
    (Join-Path $studioBin 'studio64.exe')
)

foreach ($file in $requiredFiles) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
        throw "Development tool not found at $file. Pass the correct install path to Enter-DevEnvironment.ps1."
    }
}

$env:JAVA_HOME = $JavaHome
$env:ANDROID_HOME = $AndroidSdk
$env:NDK_HOME = $ndkHome
if (Test-Path Env:ANDROID_SDK_ROOT) {
    $env:ANDROID_SDK_ROOT = $AndroidSdk
}

$toolDirectories = @($NodeDirectory, $CMakeDirectory, $javaBin, $platformTools, $commandLineTools, $studioBin)
$existingEntries = @($env:Path -split ';' | Where-Object { $toolDirectories -notcontains $_.TrimEnd('\') })
$env:Path = ($toolDirectories + $existingEntries) -join ';'

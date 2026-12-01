fn main() {
    // rustc links macOS binaries with `-nodefaultlibs`, so Apple's compiler-rt
    // (libclang_rt.osx.a) is omitted when linking test/example targets against
    // prebuilt ort CoreML objects referencing ___isPlatformVersionAtLeast.
    if std::env::var("CARGO_CFG_TARGET_OS").is_ok_and(|os| os == "macos") {
        println!("cargo:rustc-link-arg=-fapple-link-rtlib");
    }
}

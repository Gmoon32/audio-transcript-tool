fn main() {
    // rustc links macOS binaries with `-nodefaultlibs`, so Apple's compiler-rt
    // (libclang_rt.osx.a) is omitted. The prebuilt ort/ONNX Runtime CoreML objects
    // reference ___isPlatformVersionAtLeast, which lives in that runtime. Ask the
    // clang driver to link the builtins runtime without re-adding default libs.
    if std::env::var("CARGO_CFG_TARGET_OS").is_ok_and(|os| os == "macos") {
        println!("cargo:rustc-link-arg=-fapple-link-rtlib");
    }
    tauri_build::build()
}

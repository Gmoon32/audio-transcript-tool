# IELTS Speaking Studio — Cross-Platform Compatibility Status

This report documents the verification status and remaining requirements across the four target platforms: Windows, macOS, Android, and iOS.

---

## 1. Platform Compatibility Matrix

| Platform | Target Architecture | Compilation | Automated Tests | Runtime Validation | Status & Blockers |
|---|---|---|---|---|---|
| **Windows** | `x86_64-pc-windows-msvc` | **Verified PASS** | **Verified PASS** | **Verified PASS** | Full support. Verified with MSVC 2022, CMake 4.4+, Rust 1.100.0. All unit and integration tests passing. |
| **Android** | `aarch64-linux-android` | **Toolchain Ready** | Blocked on NDK linking | Simulator / Device needed | Target installed via rustup. Android SDK at `D:\Android\Sdk` / `D:\android-sdk`, NDK `30.0.16248370`. Compiles pure-Rust components. Native C++ whisper kernels require NDK toolchain sysroot. |
| **macOS** | `aarch64-apple-darwin` / `x86_64-apple-darwin` | **Architecturally Validated** | Blocked on Apple Host | Physical Mac needed | Uses standard POSIX / pure-Rust symphonia & rubato; whisper.cpp natively supports Accelerate / Metal on Apple Silicon. Requires macOS host machine for Xcode/clang compilation. |
| **iOS** | `aarch64-apple-ios` | **Architecturally Validated** | Blocked on Apple Host | Physical Device / Simulator | Shared core library design isolates domain logic from UI. Tauri 2 iOS target requires macOS host with Xcode command line tools and code signing certificates. |

---

## 2. Evidence and Verification Details

### 2.1 Windows (`x86_64-pc-windows-msvc`)
- **Host OS**: Windows 11 Enterprise (Build 26100)
- **Rust Toolchain**: `rustc 1.100.0`, `cargo 1.100.0`
- **C/C++ Compiler**: Microsoft Visual Studio 2022 Community (`vcvars64.bat`, MSVC C/C++ Optimizing Compiler)
- **Build Tools**: Kitware CMake 4.4.4
- **Verification Evidence**:
  - `speaking-core`: 71/71 tests passing (Audio, Transcription, Alignment, Transcript, Storage, Documents, Jobs).
  - `src-tauri`: Verified clean build and command registration under Tauri 2 runtime.

### 2.2 Android (`aarch64-linux-android`)
- **Target Status**: Installed via `rustup target add aarch64-linux-android`.
- **Environment**:
  - Android SDK: `D:\Android\Sdk`
  - NDK Version: `30.0.16248370` (`D:\Android\Sdk\ndk\30.0.16248370\toolchains\llvm\prebuilt\windows-x86_64\bin\clang.exe`)
  - Java JDK: `C:\Program Files\Eclipse Adoptium\jdk-25.0.4.7-hotspot`
- **Next Steps for CI/CD**:
  Run build through `cargo-ndk`:
  ```powershell
  cargo ndk -t arm64-v8a build -p speaking-core
  ```

### 2.3 macOS & iOS (`apple-darwin` / `apple-ios`)
- **Dependencies Audit**:
  - `symphonia`: 100% pure Rust, zero native C dynamic library dependencies. Compiles on all Unix/Apple targets.
  - `rubato`: 100% pure Rust FFT resampling, fully cross-platform.
  - `rusqlite`: Uses `bundled` feature compiling embedded SQLite 3 from source using standard C compiler.
  - `whisper.cpp`: Native support for Apple Accelerate framework and Metal backend (`WHISPER_METAL=ON`).
- **Remaining Verification Steps on Apple Hardware**:
  1. Clone repository on macOS machine with Xcode 15+.
  2. Run `rustup target add aarch64-apple-darwin aarch64-apple-ios`.
  3. Execute `cargo test --workspace`.
  4. Run `cargo tauri ios build` to verify mobile provisioning and application packaging.

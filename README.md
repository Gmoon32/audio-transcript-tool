# IELTS Listening Studio

[![Tauri v2](https://img.shields.io/badge/Tauri-v2.0-blue.svg?logo=tauri)](https://tauri.app/)
[![Rust](https://img.shields.io/badge/Rust-1.100.0-orange.svg?logo=rust)](https://www.rust-lang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB.svg?logo=react)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-blue.svg?logo=typescript)](https://www.typescriptlang.org/)
[![SQLite](https://img.shields.io/badge/SQLite-Local_Storage-003B57.svg?logo=sqlite)](https://www.sqlite.org/)
[![Whisper.cpp](https://img.shields.io/badge/Whisper.cpp-Offline_ASR-green.svg)](https://github.com/ggerganov/whisper.cpp)
[![License](https://img.shields.io/badge/License-MIT%20OR%20Apache--2.0-lightgrey.svg)](LICENSE)

**IELTS Listening Studio** is a privacy-first, offline-capable desktop & Android study workspace built for IELTS Listening practice. It combines local `whisper.cpp` speech recognition, monotonic word-level audio alignment, 60fps karaoke transcripts, offline English–Vietnamese translation (Marian OPUS-MT INT8), and a split-screen Question Paper & interactive Answer View with automatic IELTS band scoring.

---

## 🌟 Key Features

### 🎙️ Native Audio & Playback Controls
- **Universal Audio Import**: Native file picker and drag-and-drop for `.mp3`, `.wav`, `.wave`, `.m4a`, `.aac`, `.flac`, and `.ogg` via [`symphonia`](https://github.com/pdeljanov/Symphonia) and 16 kHz mono resampling via [`rubato`](https://github.com/HEnquist/rubato).
- **Precision Study Player**: Play/Pause (`Space` shortcut, automatically suppressed inside inputs/modals), `-5s` / `+5s` skip, timeline scrubbing with timestamp hover preview, playback speed (`0.75x`, `1.0x`, `1.25x`, `1.5x`), mute/volume controls, and `MM:SS` / `MM:SS.mmm` display.

### 🤖 100% Offline AI Transcription & Alignment
- **Embedded Whisper ASR**: Runs locally on CPU via `whisper.cpp` (`whisper-rs`) with silence-aware parallel chunking, cooperative cancellation, live progress updates, and SQLite alignment caching.
- **Word-Level Monotonic Alignment**: Guarantees non-decreasing word bounds, preserves spoken English contractions, and reconciles spelled-out names and digits (e.g. `M-E-H-T-A`).
- **Dual Transcript Views & Karaoke**:
  - **Full Script View**: Paragraph flow with 60fps DOM-driven karaoke highlights, dead-zoned auto-scroll (2.8s manual scroll cooldown), and click-to-seek.
  - **Timeline View**: Timestamped speech blocks with silence/pause indicators (`Natural breath`, `Hesitation`, `Extended pause`).
  - **Search & Export**: Instant phrase highlighting (`Enter` / `Shift+Enter` / `Esc`) and export to `.txt`, `.srt`, `.vtt`, and `.json`.

### 🌐 Offline English–Vietnamese Translation (OPUS-MT)
- **Word, Phrase & Block Lookup**: Right-click a word, drag-select a phrase to open the floating **Translate** chip, or translate a Timeline segment via local quantized ONNX (`ort`).
- **SQLite Cache & Idiom Lexicon**: Caches valid translations locally with latency badge, cache bypass (**Retry**), copy button, and IELTS idiom hints.

### 📑 Question Paper & Interactive IELTS Answer View
- **Multi-Format Question Viewer**: Read `.pdf` (vector PDF.js canvas capped at `2.0x` DPR with zoom `50%–250%`), `.docx` (`docx-preview` with embedded images/tables), and `.txt` / `.md` in multi-tab split view (`WorkspaceDivider` resizable `28%–72%` + Swap panels + mobile tabs).
- **Interactive Answer View**: Parses IELTS question papers across 11 question types (note/table/form/flowchart completion, single & multi-select MCQ, matching, map/diagram labelling with `ImageLightbox` zoom, True/False/Not Given), plus `QuickNavigator`.
- **Answer Key & Grading**: Paste or import `.txt`, `.md`, or `.docx` answer keys, check answers with IELTS word-limit and variant-spelling normalization, inspect Band Score & feedback, filter **Wrong** / **Unanswered** / **Correct**, and use **Retry Wrong Only** or **Retake**.
- **Multi-Layer File Security**: Strict extension allowlist and magic-byte inspection blocking disguised executables and archives (`.exe`, `.dll`, `.iso`, `.zip`, ELF, etc.) plus a 50 MB per-document limit.

---

## 📦 Download & Supported Platforms

Prebuilt binaries are published on **[GitHub Releases](https://github.com/Gmoon32/audio-transcript-tool/releases)**:

| Platform | Package | Support Status & Notes |
|---|---|---|
| **Windows (x64)** | `*-setup.exe` (NSIS) | Supported (`Windows 10/11 x64`) |
| **macOS (Apple Silicon)** | `*_aarch64.dmg` / `.app` | Supported on **M1 / M2 / M3 / M4** (`aarch64-apple-darwin` only; Intel `x86_64` Mac is not supported due to `ort-sys` prebuilt availability) |
| **Linux (x64)** | `*.AppImage` / `*.deb` | Supported (`x86_64`, Ubuntu 24.04+ glibc baseline) |
| **Android (arm64-v8a)** | `*_android-arm64.apk` | Direct sideload APK (desktop auto-updater excluded) |
| **iOS** | — | Not currently supported |

### First-Time macOS Gatekeeper Note
macOS release bundles are not notarized with an Apple Developer ID. On first launch:
1. Open **System Settings → Privacy & Security** and click **Open Anyway** after attempting to launch, **or**
2. Clear the quarantine attribute in Terminal:
   ```bash
   xattr -cr "/Applications/IELTS Listening Studio.app"
   ```

---

## 🧠 Offline AI Models Setup (Required for Transcription & Translation)

Installers do **not** bundle multi-hundred-MB AI weights inside the app package. Audio playback, PDF/DOCX/TXT reading, and Answer View work immediately; to enable offline Whisper transcription and EN–VI translation, place the model files into your platform's `models` folder (also visible inside the app's **Models** toolbar popover):

| OS | Models Directory Path |
|---|---|
| **Windows** | `%APPDATA%\com.ieltslisteningstudio.client\models\` |
| **macOS** | `~/Library/Application Support/com.ieltslisteningstudio.client/models/` |
| **Linux** | `~/.local/share/com.ieltslisteningstudio.client/models/` |
| **Dev mode (`npm run dev`)** | `<repo>/models/` (gitignored) or the OS path above |

1. **Whisper ASR (`models/ggml-tiny.en.bin` or `models/ggml-base.en.bin`)**:
   - Download `ggml-tiny.en.bin` (~78 MB) or `ggml-base.en.bin` (~148 MB) from [`ggerganov/whisper.cpp`](https://huggingface.co/ggerganov/whisper.cpp/tree/main) and place the `.bin` file directly inside `models/`.
2. **OPUS-MT EN–VI (`models/opus-mt-en-vi/`)**:
   - Create `models/opus-mt-en-vi/` and place all required files together:
     - `config.json`
     - `encoder_model_quantized.onnx`
     - `decoder_model_quantized.onnx`
     - `decoder_with_past_model_quantized.onnx`
     - `tokenizer.json`
   - Compatible quantized ONNX exports of [`Helsinki-NLP/opus-mt-en-vi`](https://huggingface.co/Helsinki-NLP/opus-mt-en-vi) (such as Xenova's quantized ONNX files) work out of the box.

Click the **Models** button in the top toolbar and hit **Refresh** to verify detected model files without restarting.

---

## 🚀 Building from Source

### Prerequisites
- **Rust**: `1.100.0` (pinned in [rust-toolchain.toml](rust-toolchain.toml))
- **Node.js**: `20+` (CI uses Node `24`) and `npm`
- **CMake** and C/C++ build tools (Visual Studio 2022 C++ Build Tools on Windows; Xcode Command Line Tools on Apple Silicon macOS; `build-essential`, `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `patchelf`, `libxdo-dev`, `libgtk-3-dev`, `libssl-dev`, `pkg-config` on Ubuntu 24.04)

### Development & Tests
```bash
git clone https://github.com/Gmoon32/audio-transcript-tool.git
cd audio-transcript-tool
npm install

# Run the desktop app in development mode
npm run dev

# Run frontend unit tests, TypeScript check, and production bundle
npm test
npx tsc --noEmit
npm run build

# Run Rust workspace tests
cargo test --workspace
```

On Windows, you can place an absolute directory path on a drive with free space inside a gitignored `.desktop-build-root.local` file at the repository root so `npm run dev` stores build artifacts there.

---

## 📄 License

Licensed under either the **MIT License** or the **Apache License 2.0**, at your option.

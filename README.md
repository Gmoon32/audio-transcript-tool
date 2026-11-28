# IELTS Speaking Studio 🎙️

[![Tauri v2](https://img.shields.io/badge/Tauri-v2.0-blue.svg?logo=tauri)](https://tauri.app/)
[![Rust](https://img.shields.io/badge/Rust-2021_Edition-orange.svg?logo=rust)](https://www.rust-lang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB.svg?logo=react)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-blue.svg?logo=typescript)](https://www.typescriptlang.org/)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-v4-38B2AC.svg?logo=tailwind-css)](https://tailwindcss.com/)
[![SQLite](https://img.shields.io/badge/SQLite-Local_Storage-003B57.svg?logo=sqlite)](https://www.sqlite.org/)
[![Whisper.cpp](https://img.shields.io/badge/Whisper.cpp-Embedded_ASR-green.svg)](https://github.com/ggerganov/whisper.cpp)
[![License](https://img.shields.io/badge/License-MIT%20OR%20Apache--2.0-lightgrey.svg)](LICENSE)

**IELTS Speaking Studio** is a high-performance, privacy-first desktop application designed for IELTS candidates, language learners, and examiners. It combines native local AI speech recognition, word-level monotonic alignment, dual-view interactive transcripts, and a split-screen document study suite with PDF/DOCX viewing and visual annotations.

---

## 🌟 Key Features

### 🎙️ Native Audio Engine
- **Universal Format Support**: Decode WAV, MP3, M4A, AAC, FLAC, and OGG natively using [`symphonia`](https://github.com/pdeljanov/Symphonia).
- **Studio-Grade Resampling**: Automatic channel downmixing and high-fidelity resampling to 16 kHz mono using [`rubato`](https://github.com/HEnquist/rubato).
- **Accurate Timing & Duration**: Precise sample-accurate duration detection and metadata inspection.

### 🤖 100% Offline AI Transcription
- **Embedded Whisper ASR**: Powered by [`whisper.cpp`](https://github.com/ggerganov/whisper.cpp) via [`whisper-rs-sys`](crates/whisper-rs-sys) for low-latency, private speech-to-text.
- **Zero Cloud Dependence**: All audio processing and speech recognition runs locally on your machine—no audio data is ever transmitted over the network.
- **Background Worker Queue**: Asynchronous job scheduler with cooperative cancellation and real-time progress events.

### ⏱️ Monotonic Word Alignment & Dual-View Transcripts
- **Strict Monotonic Validation**: Mathematical reconciliation guarantees timestamps never run backwards.
- **Spoken English Handling**: Preserves hesitations, filler words (*um, uh*), and common conversational contractions.
- **Dual Presentation Modes**:
  - **Full Script View**: Natural reading layout with sentence-by-sentence formatting and click-to-seek audio playback.
  - **Timeline View**: Segmented view displaying exact timestamp bounds, silence gaps, and pause analysis.
- **Multi-Format Export**: Export your practice sessions to `.txt`, `.srt`, `.vtt`, `.json`, and `.csv`.

### 📑 Document Studio & Question Annotations
- **Split-Screen Studio**: Practice speaking while viewing IELTS cue cards, questions, or test materials side-by-side.
- **Multi-Format Reading**:
  - **PDF Documents**: High-resolution vector rendering powered by PDF.js with page navigation, zoom, and fit-width controls.
  - **Word DOCX**: Native document preview and formatting via `docx-preview`.
  - **Text & Markdown**: Clean plain text and markdown viewing with search and quick editing.
- **Visual PDF Annotations**: Non-destructive drawing layer (pen and highlighter with Bézier smoothing) saved directly to SQLite.
- **Semantic Cue Card Prompts**: Structured Part 1, Part 2 (Cue Card), and Part 3 topic notes with full revision history.
- **Multi-Layer File Security**: Rigorous extension whitelisting and deep magic-byte inspection blocking disguised executable binaries (`.exe`, `.iso`, `.zip`, `.dll`, Linux ELF).

### IELTS Listening Practice

1. Import a DOCX, TXT, or text-based PDF into **Question paper**. Switch between **Read** and **Answer View** in the document toolbar.
2. Use **Set Answer Key** to upload a TXT, Markdown, or DOCX key, or paste one numbered answer per line, such as `1. library` and `2. B`. The preview shows which question numbers match the current document.
3. Answer the questions and select **Check Answers** for your score and feedback. **Retake** clears the attempt and keeps the key. The app stores each document's attempt and key locally.

The parser uses the document's instructions, question numbers, blanks, choices, and layout to detect question types. Embedded maps and diagrams are supported in DOCX. [IELTS Listening test format](https://ielts.org/take-a-test/test-types/ielts-academic-test/ielts-academic-format-listening) · [British Council practice tasks](https://takeielts.britishcouncil.org/prepare/ielts-free-practice-mock-tests/academic/listening)

---

## 🏗️ Architecture & Technology Stack

```
┌─────────────────────────────────────────────────────────────────┐
│                    IELTS Speaking Studio UI                     │
│         React 19 • TypeScript • Tailwind CSS v4 • Vite          │
├───────────────────────────────┬─────────────────────────────────┤
│       Document Panel          │      Transcript & Audio         │
│  - PDF Viewer (Annotations)   │  - Waveform & Playback Controls │
│  - DOCX Viewer (docx-preview) │  - Full Script & Timeline Views │
│  - Cue Card Editor            │  - Word-level Seek & Export     │
└───────────────▲───────────────┴─────────────────▲───────────────┘
                │   Tauri 2 IPC Bridge (JSON)     │
┌───────────────▼─────────────────────────────────▼───────────────┐
│              src-tauri (Rust Desktop Shell)                     │
│          App Lifecycle • Windowing • IPC Command Handlers       │
└───────────────────────────────▲─────────────────────────────────┘
                                │
┌───────────────────────────────▼─────────────────────────────────┐
│                crates/speaking-core (Engine)                    │
├─────────────────┬─────────────────┬─────────────────────────────┤
│   audio::*      │ transcription::*│        alignment::*         │
│  Symphonia      │  whisper.cpp    │  Monotonic Reconciliation   │
│  Rubato 16kHz   │  whisper-rs-sys │  Spoken English Rules       │
├─────────────────┼─────────────────┼─────────────────────────────┤
│   storage::*    │  documents::*   │           jobs::*           │
│  SQLite3        │  Validator      │  Async Job Queue            │
│  Migrations 1-3 │  Annotations    │  Cooperative Cancellation   │
└─────────────────┴─────────────────┴─────────────────────────────┘
```

| Layer | Technologies |
|---|---|
| **Frontend** | React 19, TypeScript, Tailwind CSS v4, Vite, `pdfjs-dist`, `docx-preview` |
| **Desktop Shell** | Tauri v2, `@tauri-apps/api`, `@tauri-apps/plugin-dialog`, `@tauri-apps/plugin-fs` |
| **Core Engine** | Rust (Edition 2021), Tokio, Symphonia, Rubato, Rusqlite, Serde |
| **Speech Recognition** | `whisper.cpp` (embedded C++), `whisper-rs-sys` bindings |
| **Database** | Embedded SQLite 3 with transactional schema migrations |

---

## 📁 Repository Structure

```text
├── crates/
│   ├── speaking-core/         # Core Rust business engine
│   │   ├── src/
│   │   │   ├── alignment/     # Monotonic timing & spoken English rules
│   │   │   ├── audio/         # Audio decoding, metadata & 16kHz resampling
│   │   │   ├── documents/     # Document validator, parser & annotation manager
│   │   │   ├── jobs/          # Background worker queue & cancellation
│   │   │   ├── storage/       # SQLite migrations, cache & CRUD operations
│   │   │   ├── transcript/    # Timeline, segmentation & exporters (SRT, VTT, etc.)
│   │   │   └── transcription/ # Whisper engine abstraction & model discovery
│   │   └── tests/             # End-to-end integration tests
│   └── whisper-rs-sys/        # Vendored whisper.cpp C++ bindings
├── src-tauri/                 # Tauri 2 desktop shell & IPC commands
│   ├── src/
│   │   ├── commands/          # Document, audio, transcript & session commands
│   │   ├── state.rs           # Shared application state & DB handles
│   │   └── lib.rs             # Tauri application builder & plugins
│   └── tauri.conf.json        # Tauri configuration
├── src/                       # React 19 Frontend
│   ├── app/                   # App layout & split-screen studio container
│   └── features/
│       ├── questions/         # PdfViewer, DocxViewer, TextViewer, CueCardEditor
│       ├── transcript/        # Script & timeline visualization
│       └── audio/             # Playback and recording controls
├── package.json               # Node.js dependencies & scripts
└── Cargo.toml                 # Cargo workspace definition
```

---

## 🚀 Getting Started

### Prerequisites

Ensure you have the following tools installed on your operating system:

1. **Rust & Cargo** (Edition 2021 or newer):
   ```bash
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
   ```
2. **Node.js** (v18.x or newer) and **npm**:
   ```bash
   node --version
   npm --version
   ```
3. **CMake** and **C/C++ Compiler** (required to compile `whisper.cpp`):
   - **Windows**: Visual Studio C++ Build Tools or Clang + CMake.
   - **Linux**: `sudo apt install build-essential cmake`
   - **macOS**: Xcode Command Line Tools (`xcode-select --install`) + `brew install cmake`
4. **Tauri Dependencies**: Refer to the [Tauri Prerequisites Guide](https://v2.tauri.app/start/prerequisites/).

---

### Installation & Development

1. **Clone the repository**:
   ```bash
   git clone https://github.com/Gmoon32/audio-transcript-tool.git
   cd audio-transcript-tool
   ```

2. **Install frontend dependencies**:
   ```bash
   npm install
   ```

3. **Run the application in development mode**:
   ```bash
   npm run dev
   ```
   This opens the Tauri desktop window. Vite serves hot reload to the app on port 1422 without opening a browser. The first start may compile Rust dependencies. Run `npm run dev:web` separately for the browser preview on port 1420.

   On Windows, add an absolute directory path on a drive with free space to `.desktop-build-root.local` in the project root. This local file is gitignored. Desktop development uses the directory's `target` and `temp` folders and respects a `CARGO_TARGET_DIR` already set in your shell.

   For offline inference, place `ggml-tiny.en.bin` or `ggml-base.en.bin` under `models/`. Place the OPUS-MT EN–VI tokenizer and three quantized ONNX files together under `models/opus-mt-en-vi/`. On Windows, `%APPDATA%\com.ieltslisteningstudio.client\models` is also searched.

---

## 🧪 Testing & Verification

The project includes an extensive test suite covering audio decoding, transcription, monotonic alignment, SQLite migrations, and document validation.

### Backend Tests
```bash
# Run all workspace tests (65+ core tests + Tauri command tests)
cargo test --workspace

# Run tests for speaking-core only
cargo test -p speaking-core

# Run document and security validation tests
cargo test -p speaking-core -- documents::tests
```

### Frontend Typecheck & Build
```bash
# Typecheck TypeScript and build the production bundle
npm run build
```

---

## 📊 Supported File Formats

| Category | Formats | Processing Method |
|---|---|---|
| **Audio Inputs** | `.wav`, `.mp3`, `.m4a`, `.aac`, `.flac`, `.ogg` | Symphonia decoder + Rubato 16kHz mono resampler |
| **Documents** | `.pdf` | PDF.js vector canvas + visual annotation layer |
| | `.docx` | Native XML parsing via `docx-preview` |
| | `.txt`, `.text`, `.md` | Plain text UTF-8 parser & editor |
| **Export Formats** | `.txt` | Formatted script or timestamped dialogue |
| | `.srt` | SubRip subtitle format |
| | `.vtt` | WebVTT subtitle format |
| | `.json` | Full structured timeline tokens with confidences |
| | `.csv` | Tabular segment timestamps and durations |

---

## 🔒 Security & Privacy

- **Local Processing**: Audio, transcripts, and documents remain strictly local. No user data is sent to external servers or telemetry services.
- **Deep Magic-Byte Inspection**: Imported documents undergo strict content inspection. Files disguised with fake extensions (e.g., Windows PE `.exe`, Linux ELF `.elf`, `.iso`, or arbitrary `.zip` archives) are rejected immediately before parsing.
- **DoS Safeguards**: 50MB per-document limit, strict token parsing bounds, and GPU VRAM protection capped at 2.0x device pixel ratio.

---

## 📄 License

This project is licensed under either the **[MIT License](LICENSE)** or the **[Apache License 2.0](LICENSE)** at your option.

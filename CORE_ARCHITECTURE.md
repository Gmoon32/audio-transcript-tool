# IELTS Speaking Studio — Core Architecture

## 1. Architectural Overview

IELTS Speaking Studio is architected around an offline-first, cross-platform core engine implemented in pure Rust (`speaking-core`), completely decoupled from any UI technology. It targets Windows, macOS, Android, and iOS through a minimal Tauri 2 integration layer (`src-tauri`).

```mermaid
flowchart TD
    subgraph UI ["Frontend (Future React / TypeScript Layer)"]
        UI_Player["Audio Player & Timeline View"]
        UI_Script["Full Script View"]
        UI_Docs["IELTS Question Documents"]
    end

    subgraph IPC ["Tauri 2 IPC Layer (src-tauri)"]
        Cmds["Typed Commands & Payloads"]
        Events["Background Event Emitter"]
        AppState["AppState (Thread-safe Shared Context)"]
    end

    subgraph Core ["Shared Rust Core (crates/speaking-core)"]
        Audio["audio: Symphonia Decoding & Rubato Resampling"]
        Transcribe["transcription: Whisper Engine & Model Manager"]
        Align["alignment: Monotonic Alignment & Natural Speech"]
        Transcript["transcript: Script/Timeline, Binary Search Sync, Exports"]
        Storage["storage: SQLite Persistence & Deterministic Cache"]
        Docs["documents: Document Validator & Safe Storage"]
        Jobs["jobs: Async Task Queue & Cooperative Cancellation"]
    end

    UI -->|Invoke Command| Cmds
    Cmds --> AppState
    AppState --> Core
    Jobs -->|Emit Progress| Events
    Events -->|Push Event| UI
```

---

## 2. Module Decomposition

### 2.1 Audio Processing (`speaking_core::audio`)
- **Format Detection**: Detects file type from content magic bytes (WAV `RIFF....WAVE`, MP3 `ID3` or sync frames `0xFF 0xFB`, AAC/M4A `ftyp`, FLAC `fLaC`, Ogg `OggS`), not relying solely on file extensions.
- **Decoding**: Pure-Rust decoding via `Symphonia 0.6` with zero system multimedia framework dependencies.
- **Normalization**: Downmixes multichannel audio (mono, stereo, 5.1) to single-channel mono f32 in the $[-1.0, 1.0]$ amplitude range.
- **Resampling**: Uses `Rubato 5.1` (FFT-based asynchronous sinc resampler) to accurately resample arbitrary input sample rates (44.1 kHz, 48 kHz, 96 kHz) to 16.0 kHz required by Whisper.
- **Memory Safety**: Decodes in bounded frame buffers to prevent memory spikes on large recordings.

### 2.2 Speech Recognition (`speaking_core::transcription`)
- **Engine Trait**: Abstract `TranscriptionEngine` trait enabling future alternative engines (e.g., custom fine-tuned models) without modifying consumers:
  ```rust
  #[async_trait]
  pub trait TranscriptionEngine: Send + Sync {
      async fn transcribe(
          &self,
          audio: &NormalizedAudio,
          options: &TranscriptionOptions,
          cancellation: CancellationToken,
          progress_tx: Option<mpsc::Sender<TranscriptionProgress>>,
      ) -> Result<TranscriptionResult, TranscriptionError>;
  }
  ```
- **Whisper Integration**: Embedded `whisper-rs` (C++ `whisper.cpp` engine) compiled natively with MSVC and CMake, operating 100% offline with zero Python or CUDA requirements.
- **Context Reusability**: Shared `Arc<WhisperContext>` with per-task ephemeral `WhisperState` to safely run concurrent inferences without global locks.
- **Model Discovery & Integrity**: Discovers local `.bin` models (`ggml-base.en.bin`, `ggml-tiny.en.bin`), validates file sizes and SHA256 checksums before loading.

### 2.3 Word-Level Alignment & Natural Spoken English (`speaking_core::alignment`)
- **Token Reconstruction**: Merges subword tokens into valid linguistic words while handling contractions ("don't", "I'm"), apostrophes, and punctuation.
- **Monotonic Alignment**: Enforces mathematical invariants:
  - $t_{\text{start}} \ge 0$
  - $t_{\text{end}} \ge t_{\text{start}} + \Delta_{\min}$ (enforcing a minimum duration floor of 40 ms)
  - $t_{\text{start}, i+1} \ge t_{\text{end}, i}$
- **Fallback Interpolation**: Proportional character-based duration distribution when token-level confidence falls below threshold ($\tau < 0.15$), avoiding artificial even-spacing approximations.
- **Natural Spoken Reductions**: Handles spoken reductions ("wanna", "gonna", "gotta", "lemme", "gimme", "dunno", "kinda", "sorta") in dual modes:
  - `PreserveSpoken`: Retains exact spoken words for pronunciation/fluency assessment.
  - `ExpandCanonical`: Expands reductions into standard English ("want to", "going to") with split monotonic timestamps for grammatical analysis.

### 2.4 Transcript Data Model & Playhead Synchronization (`speaking_core::transcript`)
- **Timestamp Integrity**: All timestamps stored as integer milliseconds (`u64`) to eliminate floating-point drift and rounding anomalies.
- **Dual Presentation Modes**:
  - **Full Script (Mode 1)**: Continuous natural reading text with sentence-level indexing.
  - **Timeline (Mode 2)**: Formatted `[mm:ss - mm:ss]` timestamped speech blocks with word-level arrays.
- **High-Performance Playhead Synchronization**:
  Uses `slice::partition_point` binary search over monotonic word arrays to achieve $O(\log N)$ lookup performance. At 60 FPS playhead queries on a 1-hour recording (over 9,000 words), lookup takes under 200 nanoseconds with zero linear scan overhead.
- **Multi-Format Export**: Implements formatted export to TXT (continuous text), JSON (versioned schema with words and confidence), and SRT/VTT (subtitle segments with microsecond-formatted boundaries).

### 2.5 Persistence & Cache (`speaking_core::storage`)
- **Database Engine**: Embedded `SQLite 3` via `rusqlite` with static bundling, eliminating runtime database server dependencies.
- **Performance Configuration**: Configured with WAL (`Write-Ahead Logging`) mode, `synchronous = NORMAL`, foreign keys enabled, and a 5,000 ms busy timeout.
- **Deterministic Cache**: Computes deterministic SHA256 cache keys:
  $$\text{Key} = \text{SHA256}(\text{SHA256}(\text{AudioBytes}) \,\|\, \text{ModelName} \,\|\, \text{SHA256}(\text{SettingsJSON}))$$
  Subsequent requests with identical audio and settings return cached transcripts in $O(1)$ time ($< 1$ ms) without triggering CPU inference.

### 2.6 IELTS Question Documents (`speaking_core::documents`)
- **Supported Formats**: PDF (`.pdf`), Microsoft Word OpenXML (`.docx`), Plain Text (`.txt`).
- **Security & Integrity**:
  - Validates format headers against magic bytes (`%PDF-`, `PK\x03\x04` with Word XML components, valid UTF-8 without control null bytes).
  - Sanitizes filenames and enforces isolated UUID-prefixed file paths under the application's document store, completely eliminating directory traversal attacks (`../`).
  - Read-only document metadata extraction (page count, paragraph count, file size) without executing macros or scripts.

### 2.7 Background Job Manager (`speaking_core::jobs`)
- **Asynchronous Execution**: Tokio-based multi-threaded task runner with dedicated worker threads for CPU-heavy inference.
- **Concurrency Control**: Bounded semaphore (default concurrency limit = 1 or 2) ensuring CPU resources remain available for UI and system tasks.
- **Cooperative Cancellation**: `tokio_util::sync::CancellationToken` integrated into the audio decoder and transcription loop to abort jobs without thread killing or memory leaks.

---

## 3. Threading and Concurrency Model

```
[UI Thread / Tauri Event Loop]
         │
         │ (Invoke Command)
         ▼
[Async Tokio Runtime]
         │
         ├── Spawns non-blocking async command handlers
         ├── Queries SQLite database through thread-safe Mutex
         └── Dispatches heavy inference tasks to Semaphore-bounded Worker Pool
                     │
                     ▼
             [Inference Task]
             ├── Checks Cancellation Token
             ├── Decodes Audio (Symphonia)
             ├── Resamples (Rubato)
             ├── Runs Whisper.cpp (CPU)
             └── Emits Progress via Tokio Broadcast Channel
```

---

## 4. Memory Optimization Rules
1. **Zero Unnecessary Copies**: Audio buffers are passed as contiguous slices (`&[f32]`) and transformed in-place where possible.
2. **Immediate Decoder Deallocation**: The Symphonia decoder and stream format readers are dropped as soon as raw samples are extracted.
3. **Chunked Model Loading**: Whisper weights remain memory-mapped or pinned in `WhisperContext` across multiple jobs; only ephemeral `WhisperState` buffers are allocated during an active job.

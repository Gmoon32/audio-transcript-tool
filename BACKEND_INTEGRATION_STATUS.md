# Backend Integration Status — IELTS Listening Studio

> **Audit Basis**: Verified directly against Rust workspace sources (`Cargo.toml`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, `src-tauri/capabilities/default.json`, `src-tauri/src/{lib,state,events,commands/mod}.rs`, `crates/speaking-core/Cargo.toml`, `crates/speaking-core/src/{jobs,storage,models,transcription,translation}/*`) and frontend IPC clients (`src/features/*/api.ts`, `src/app/App.tsx`).
> **Verification Status**: `cargo check --workspace` PASS (0 errors), `cargo test --workspace` PASS (**108/108**: `commands_test` 12, `speaking-core` unit 86, `transcript_integration_tests` 5, `transcription_alignment_tests` 5), `cargo build --manifest-path src-tauri/Cargo.toml` PASS (desktop binary compiled cleanly), `npx tsc --noEmit` PASS (0 errors), `npm run build` PASS (930ms, 0 errors, 0 warnings).

---

## 1. Architecture Overview

IELTS Listening Studio is structured as a three-layer Tauri 2 desktop application with a strict, honest browser-preview boundary:

```text
React 19 + TypeScript UI (src/)
   │  Guard: isTauri() from @tauri-apps/api/core
   │  Outside Tauri -> throws typed BackendUnavailableError (zero fabricated data)
   ▼  Tauri 2 IPC (invoke / listen) + asset:// protocol (convertFileSrc)
Tauri 2 Desktop Shell (src-tauri/)
   │  33 registered IPC commands in src-tauri/src/lib.rs:133-167
   │  tauri = { version = "2", features = ["protocol-asset"] }
   │  tauri.conf.json: window 1280×800 (min 900×620), assetProtocol { enable: true, scope: ["**"] }
   │  Persistent App Data Dir: app.path().app_data_dir() (+ OS LOCALAPPDATA / HOME / temp fallback)
   │    -> studio.db (SQLite WAL), documents/, audio/
   │  Managed AppState (src-tauri/src/state.rs):
   │    - app_dir: PathBuf, audio_dir: PathBuf
   │    - Arc<Database> (rusqlite 0.43 bundled)
   │    - Arc<DocumentManager>
   │    - Arc<JobManager> (initialized via JobManager::with_database)
   │    - Arc<ModelResourceManager>
   │    - Arc<OpusMtEngine> (ONNX Runtime ort 2.0.0-rc.15, multi-dir model discovery)
   │    - Arc<RwLock<HashMap<Uuid, JobRuntimeMeta>>> (job_runtime)
   ▼
Core Rust Domain Crate (crates/speaking-core/)
   - Audio decode/resample: symphonia 0.6 + rubato 5.1 (16 kHz mono f32 PCM)
   - Offline ASR: whisper-rs 0.16.0 (patched locally via crates/whisper-rs-sys) + ModelManager + word alignment
   - Offline Translation: ort 2.0.0-rc.15 + tokenizers 0.21 + IELTS idiom/spoken normalizer
   - Persistence: rusqlite 0.43 (sessions, audio_files, transcripts, sentences, words,
                  silences, documents, document_annotations, translation_cache, jobs)
```

### Runtime Boundary (`isTauri()` & `BackendUnavailableError`)

Every frontend IPC module (`audio/api.ts`, `transcript/api.ts`, `translation/api.ts`, `questions/api.ts`, `sessions/api.ts`) checks `isTauri()` before invoking Rust:

- **Tauri Desktop Mode (`isTauri()`)**:
  - Uses persistent per-user storage via `resolve_persistent_app_dir()` (`src-tauri/src/lib.rs:12-38`, preferring `app.path().app_data_dir()` with OS `LOCALAPPDATA`/`HOME`/temp fallbacks) storing `studio.db`, `documents/`, and `audio/`.
  - Audio picked via `<input type="file">` or drag-and-drop invokes `import_audio_bytes` (`src/features/audio/api.ts:286-338`), writing sanitized bytes to `state.audio_dir`, decoding metadata via Symphonia, returning a real disk `filePath`, and streaming cleanly in `<audio>` via Tauri's enabled `assetProtocol` (`convertFileSrc`).
  - `start_transcription` executes the real offline Whisper pipeline on disk audio (`ModelManager` multi-dir discovery -> `decode_and_resample` -> `load_model_from_file` -> `WhisperEngine::transcribe` -> `align_words_with_options` -> `segment_sentences` -> SQLite `save_transcript` + deterministic cache), and fails honestly with an actionable message if local `.bin` weights are absent.
- **Browser Preview Mode (`!isTauri()`)**:
  - Audio import & playback work locally via Web Audio API (`decodeAudioData`) and `HTMLAudioElement` (`blob:` URLs).
  - Document viewing (PDF, DOCX, TXT) works locally in memory via `pdfjs-dist`, `docx-preview`, and `TextViewer`.
  - Session metadata persists locally in `localStorage` (`ielts_listening_sessions_v2`).
  - Native-only IPC commands throw a structured `BackendUnavailableError` (or return `runtimeAvailable: false` / `[]` for read-only inspection) — **never fake transcripts, fake progress, or mock translations**.

---

## 2. Complete Inventory of All 33 Registered Tauri IPC Commands

All 33 commands registered in `src-tauri/src/lib.rs:133-167` and implemented in `src-tauri/src/commands/mod.rs`:

> **Status Legend**
> - `INTEGRATED`: Rust handler executes real logic against `speaking-core`/SQLite, and wire types match frontend callers/normalizers end-to-end.
> - `INTEGRATED (NO ACTIVE UI CALLER)`: Compiled & wire-compatible, intentionally not exposed in the minimalist UI or handled faster client-side.
> - `INTEGRATED (AWAITING LOCAL MODEL WEIGHTS)`: Full Rust + frontend pipeline is wired and tested; live inference activates as soon as the user places local `.bin` / `.onnx` weight files into `models/`.
> - `PARTIAL (AUTO-RELEASED PER JOB)`: Rust handler updates resource state; native model memory is already dropped automatically when each inference task finishes.
> - `BLOCKED — MISSING DIALOG PLUGIN`: Rust handler works when passed an OS disk path, but native file-picker plugin is not registered in `src-tauri/Cargo.toml` / `capabilities/default.json` (frontend gracefully falls back to in-memory browser file picker).

| # | Command Name | Rust Handler (`src-tauri/src/commands/mod.rs`) | Frontend Caller (`src/features/*`) | Wire Serialization Notes | Integration Status |
| :-: | :--- | :--- | :--- | :--- | :--- |
| 1 | `import_audio` | `commands::import_audio` | `audio/api.ts:importAudio` (native dialog path in `AudioDropzone.tsx`) | Returns `ImportAudioResponse` (`camelCase`). | **INTEGRATED** *(Real Symphonia decode for OS disk paths; desktop picker/drag-drop without dialog plugin seamlessly uses `import_audio_bytes` #2)* |
| 2 | `import_audio_bytes` | `commands::import_audio_bytes` *(NEW)* | `audio/api.ts:importAudioBytes` (via `AudioDropzone.tsx`) | Accepts `{ fileName, bytes }`; sanitizes filename, saves to `state.audio_dir`, returns `ImportAudioBytesResponse` (`camelCase` incl. `filePath`); streamed via `assetProtocol` + `convertFileSrc`. | **INTEGRATED** *(Solves desktop audio import & disk `filePath` persistence for both file picker and drag-and-drop without `tauri-plugin-dialog`)* |
| 3 | `start_transcription` | `commands::start_transcription` | `transcript/api.ts:startTranscription` (via `App.tsx`) | Accepts `StartTranscriptionOptions` (`camelCase`, TS sends both); returns `StartTranscriptionResponse` (`camelCase`). | **INTEGRATED (AWAITING LOCAL MODEL WEIGHTS)** *(Real Whisper ASR pipeline wired via `submit_custom_job`: multi-dir `ModelManager` -> `decode_and_resample` -> `WhisperEngine::transcribe` -> `align_words_with_options` -> `segment_sentences` -> SQLite `save_transcript` + cache; fails honestly if no `.bin` model is on disk)* |
| 4 | `get_transcription_status` | `commands::get_transcription_status` | `transcript/api.ts:getTranscriptionStatus` (550ms backup poll in `App.tsx`) | Returns `TranscriptionStatusResponse` (`camelCase`, merging `job_runtime` metadata & `transcriptId`). | **INTEGRATED** |
| 5 | `cancel_transcription` | `commands::cancel_transcription` | `transcript/api.ts:cancelTranscription` (via `TranscriptionProgress.tsx` & `App.tsx`) | Takes `{ jobId }` (`Uuid`); sets cooperative `AtomicBool` cancel flag checked between every Whisper stage. | **INTEGRATED** |
| 6 | `get_transcript` | `commands::get_transcript` | `transcript/api.ts:getTranscript` (via `App.tsx` & `TranscriptRenderer.tsx`) | Returns core `speaking_core::models::Transcript` (**`snake_case`**); normalized by `normalizeTranscript()`. | **INTEGRATED** |
| 7 | `get_full_script` | `commands::get_full_script` | `transcript/api.ts:getFullScript` (via `App.tsx` & `TranscriptRenderer.tsx`) | Returns `FullScriptResponse` (`camelCase`); normalized by `normalizeFullScript()`. | **INTEGRATED** |
| 8 | `get_timeline` | `commands::get_timeline` | `transcript/api.ts:getTimeline` (via `App.tsx` & `TranscriptRenderer.tsx`) | Returns `TimelineResponse` (`camelCase`); normalized by `normalizeTimeline()`. | **INTEGRATED** |
| 9 | `get_word_at_time` | `commands::get_word_at_time` | `transcript/api.ts:getWordAtTime` *(not called by live UI)* | Returns `WordAtTimeResponse` (`camelCase`); normalized by `normalizeWordAtTime()`. | **INTEGRATED (NO ACTIVE UI CALLER)** *(Client uses faster local `O(log N)` binary search in `binarySearch.ts` for 60fps karaoke sync)* |
| 10 | `seek_to_word` | `commands::seek_to_word` | `transcript/api.ts:seekToWord` *(not called by live UI)* | Takes `{ sessionId, transcriptId, wordId, wordIndex }`; returns `u64` (`start_ms`). | **INTEGRATED (NO ACTIVE UI CALLER)** *(Client seeks directly via `word.startMs`)* |
| 11 | `seek_to_sentence` | `commands::seek_to_sentence` | `transcript/api.ts:seekToSentence` *(not called by live UI)* | Takes `{ sessionId, transcriptId, sentenceId, sentenceIndex }`; returns `u64` (`start_ms`). | **INTEGRATED (NO ACTIVE UI CALLER)** *(Client seeks directly via `sent.startMs`)* |
| 12 | `import_document` | `commands::import_document` | `questions/api.ts:importDocument` (via `QuestionPanel.tsx`) | Returns `ImportDocumentResponse` (`camelCase`); normalized by `normalizeDocumentMetadata()`. | **BLOCKED — MISSING DIALOG PLUGIN** *(Rust validation & SQLite/disk storage work when given a disk path; without `tauri-plugin-dialog`, `QuestionPanel.tsx` falls back cleanly to in-memory browser `File` viewing)* |
| 13 | `get_document_metadata` | `commands::get_document_metadata` | *None* | Returns `ImportDocumentResponse` (`camelCase`). | **INTEGRATED (NO ACTIVE UI CALLER)** *(UI uses `list_documents_for_session`)* |
| 14 | `read_document_content` | `commands::read_document_content` | `questions/api.ts:readDocumentContent` (via `QuestionPanel.tsx`) | Returns `Vec<u8>` (`Uint8Array`) for persisted PDF/DOCX documents. | **INTEGRATED** |
| 15 | `read_document_text` | `commands::read_document_text` | `questions/api.ts:readDocumentText` (via `QuestionPanel.tsx`) | Returns UTF-8 `String` for persisted TXT documents. | **INTEGRATED** |
| 16 | `save_document_text` | `commands::save_document_text` | `questions/api.ts:saveDocumentText` *(no UI trigger)* | Returns core `DocumentMetadata` (**`snake_case`**); normalized by `normalizeDocumentMetadata()`. | **INTEGRATED (NO ACTIVE UI CALLER)** *(Document panel is clean read-only viewer)* |
| 17 | `save_document_bytes` | `commands::save_document_bytes` | `questions/api.ts:saveDocumentBytes` *(no UI trigger)* | Accepts `bytes: Vec<u8>`; returns core `DocumentMetadata` (**`snake_case`**). | **INTEGRATED (NO ACTIVE UI CALLER)** |
| 18 | `get_document_annotations` | `commands::get_document_annotations` | `questions/api.ts:getDocumentAnnotations` *(no UI trigger)* | Returns `Vec<DocumentAnnotation>` (**`snake_case`**); normalized by `normalizeDocumentAnnotation()`. | **INTEGRATED (NO ACTIVE UI CALLER)** |
| 19 | `save_document_annotations` | `commands::save_document_annotations` | `questions/api.ts:saveDocumentAnnotations` *(no UI trigger)* | Expects `DocumentAnnotationInput` (**`snake_case`**); TS maps wire payload to `snake_case`. | **INTEGRATED (NO ACTIVE UI CALLER)** |
| 20 | `delete_document` | `commands::delete_document` | `questions/api.ts:deleteDocument` (via `QuestionPanel.tsx`) | Takes `{ documentId }` (`Uuid`); deletes persisted SQLite row & file on disk. | **INTEGRATED** |
| 21 | `list_documents_for_session` | `commands::list_documents_for_session` | `questions/api.ts:listDocumentsForSession` (via `QuestionPanel.tsx`) | Returns `Vec<DocumentMetadata>` (**`snake_case`**); normalized by `normalizeDocumentMetadata()`. | **INTEGRATED** |
| 22 | `list_learning_sessions` | `commands::list_learning_sessions` | `sessions/api.ts:listLearningSessions` (via `App.tsx`) | Returns `Vec<LearningSession>` (**`snake_case`** fields & `SessionStatus`); TS uses matching `snake_case` interface. | **INTEGRATED** |
| 23 | `save_learning_session` | `commands::save_learning_session` | `sessions/api.ts:saveLearningSession` (via `App.tsx`) | Accepts `{ session: LearningSession }` (**`snake_case`**, valid RFC 4122 UUIDs). | **INTEGRATED** |
| 24 | `delete_learning_session` | `commands::delete_learning_session` | `sessions/api.ts:deleteLearningSession` (via `App.tsx`) | Takes `{ sessionId }` (`Uuid`); removes session from SQLite & `localStorage`. | **INTEGRATED** |
| 25 | `export_transcript` | `commands::export_transcript` | `transcript/api.ts:exportTranscript` (via `TranscriptRenderer.tsx`) | Returns `ExportTranscriptResponse` (`camelCase`); supports `.srt`, `.vtt`, `.txt`, `.json` + client Blob download. | **INTEGRATED** |
| 26 | `translate_text` | `commands::translate_text` | `translation/api.ts:translateText` (via `TranslationPopover.tsx`) | Expects `TranslationOptions` (**`snake_case`**, TS sends both); returns `TranslationResponse` (`camelCase` outer, `IdiomMatch` **`snake_case`** inner). | **INTEGRATED (AWAITING LOCAL MODEL WEIGHTS)** *(Full `OpusMtEngine` + SQLite cache + idiom detector wired across multi-dir model discovery; requires `models/opus-mt-en-vi/*` ONNX weights)* |
| 27 | `translate_transcript` | `commands::translate_transcript` | `translation/api.ts:translateTranscript` *(no active bulk toggle)* | Returns `TranscriptTranslationResponse` (`camelCase` outer, `TranslatedSentence` **`snake_case`** inner). | **INTEGRATED (AWAITING LOCAL MODEL WEIGHTS)** *(Wired in backend; UI favors contextual selection translation)* |
| 28 | `get_transcript_translation` | `commands::get_transcript_translation` | `translation/api.ts:getTranscriptTranslation` *(no UI trigger)* | Returns `Option<TranscriptTranslationResponse>` (`camelCase` outer, **`snake_case`** inner). | **INTEGRATED (NO ACTIVE UI CALLER)** |
| 29 | `unload_translation_model` | `commands::unload_translation_model` | `translation/api.ts:unloadTranslationModel` & `sessions/api.ts:unloadTranslation` (via `ModelMonitorPopover.tsx`) | Returns `bool`. Drops ONNX encoder/decoder sessions and updates `ModelResourceManager`. | **INTEGRATED** |
| 30 | `unload_transcription_model` | `commands::unload_transcription_model` | `sessions/api.ts:unloadTranscription` (via `ModelMonitorPopover.tsx`) | Returns `bool`. Updates `ModelResourceManager`. | **PARTIAL (AUTO-RELEASED PER JOB)** *(`start_transcription` already drops `WhisperEngine` immediately after inference at `commands/mod.rs:813` and calls `on_whisper_unloaded()`, so no persistent Whisper context stays resident in `AppState`)* |
| 31 | `get_model_status` | `commands::get_model_status` | `translation/api.ts:getModelStatus` & `sessions/api.ts:fetchModelStatus` (via `ModelMonitorPopover.tsx`) | Returns `ModelStatusResponse` (`camelCase`); TS accepts both cases. | **INTEGRATED** |
| 32 | `clear_translation_cache` | `commands::clear_translation_cache` | `translation/api.ts:clearTranslationCache` *(no UI button)* | Returns `usize` (deleted SQLite rows). | **INTEGRATED (NO ACTIVE UI CALLER)** |
| 33 | `preload_translation_model` | `commands::preload_translation_model` | `translation/api.ts:preloadTranslationModel` & `sessions/api.ts:preloadTranslation` (via `ModelMonitorPopover.tsx`) | Returns `bool`. Also auto-attempted in background on startup (`src-tauri/src/lib.rs:99-113`). | **INTEGRATED (AWAITING LOCAL MODEL WEIGHTS)** *(Calls real `OpusMtEngine::preload()`; activates automatically when `models/opus-mt-en-vi/*` weights exist on disk)* |

**Summary Breakdown (33 Commands)**:
- **17** `INTEGRATED` (active UI / real desktop SQLite & Symphonia execution, including new `import_audio_bytes`)
- **10** `INTEGRATED (NO ACTIVE UI CALLER)` (compiled & wire-compatible, intentionally unused or replaced by client-side logic)
- **4** `INTEGRATED (AWAITING LOCAL MODEL WEIGHTS)` (`start_transcription`, `translate_text`, `translate_transcript`, `preload_translation_model` — code fully wired; only local model files needed on disk)
- **1** `PARTIAL (AUTO-RELEASED PER JOB)` (`unload_transcription_model` — Whisper engine is already dropped automatically at job completion)
- **1** `BLOCKED — MISSING DIALOG PLUGIN` (`import_document` disk persistence via native dialog; in-memory viewing works cleanly via HTML5 fallback)

---

## 3. Background Tauri Events (Fully Wired)

Defined in `src-tauri/src/events.rs` and forwarded in `setup_app` (`src-tauri/src/lib.rs:41-97`):

| Event Channel | Payload Struct (`camelCase`) | Emitted by Rust (`src-tauri/src/lib.rs`) | Frontend Listener |
| :--- | :--- | :--- | :--- |
| `transcription://progress` | `TranscriptionProgressPayload` (`jobId`, `progress`, `stage`, `message`, `updatedAt`) | **YES** (`lib.rs:71`) | `TranscriptionProgress.tsx:51` |
| `transcription-progress` *(legacy alias)* | `TranscriptionProgressPayload` | **YES** (`lib.rs:72`) | `TranscriptionProgress.tsx:61` |
| `transcription://state-changed` | `TranscriptionStateChangedPayload` (`jobId`, `state`, `timestamp`) | **YES** (`lib.rs:93` on `Completed`, `Failed`, `Cancelled`) | `TranscriptionProgress.tsx:71` |
| `transcription-state-changed` *(legacy alias)* | `TranscriptionStateChangedPayload` | **YES** (`lib.rs:94` on `Completed`, `Failed`, `Cancelled`) | `TranscriptionProgress.tsx:101` |

`App.tsx` also retains a `550ms` `get_transcription_status` backup poll as defense-in-depth in case a terminal event fires before a window listener finishes subscribing.

---

## 4. What Was Fixed vs. What Remains User-Supplied / Optional

### Completed Backend Integration Fixes (Verified via `108/108` Cargo Tests & `cargo build`)
1. **Local Audio Streaming (`protocol-asset`) & Window Defaults**:
   - `src-tauri/Cargo.toml:17`: enabled `tauri = { version = "2", features = ["protocol-asset"] }`.
   - `src-tauri/tauri.conf.json`: configured default window `1280×800` (`minWidth: 900`, `minHeight: 620`) and enabled `app.security.assetProtocol` (`enable: true`, `scope: ["**"]`) so `convertFileSrc(filePath)` streams local audio cleanly inside Tauri WebView.
2. **Disk-Backed Audio Import (`import_audio_bytes`)**:
   - `src-tauri/src/commands/mod.rs:543-591` & `src-tauri/src/lib.rs:135`: persists `<input type="file">` and drag-and-drop bytes into `state.audio_dir`, sanitizes filenames, decodes metadata via Symphonia, and returns `filePath`.
   - `src/features/audio/api.ts:286-338` & `AudioDropzone.tsx`: automatically invokes `import_audio_bytes` inside Tauri so audio playback and `Transcribe Audio` work without requiring `tauri-plugin-dialog`.
3. **Real Offline Whisper Pipeline in `start_transcription`**:
   - `src-tauri/src/state.rs:60, 95`: switched to `JobManager::with_database(concurrency_limit, database.clone())`, added `app_dir`, `audio_dir`, `job_runtime`, `resolve_model_search_dirs()`, and multi-directory OPUS-MT resolution.
   - `src-tauri/src/commands/mod.rs:594-900+`: replaced the legacy 60ms simulated stub with `submit_custom_job` executing real multi-directory `ModelManager` discovery (`./models`, `../models`, `<exe_dir>/models`, `<app_dir>/models`), `decode_and_resample`, `load_model_from_file`, `WhisperEngine::transcribe` in `spawn_blocking` (immediately dropping the engine afterward to protect 4 GB RAM devices), `align_words_with_options`, `segment_sentences`, deterministic SQLite caching, and honest missing-model failure when `.bin` weights are not found.
4. **Terminal State Events & Persistent User Storage**:
   - `src-tauri/src/lib.rs:12-38`: resolves persistent user storage via `app.path().app_data_dir()` (with OS `LOCALAPPDATA`/`HOME`/temp fallbacks) instead of an ephemeral temp directory.
   - `src-tauri/src/lib.rs:74-95`: emits `transcription://state-changed` and `transcription-state-changed` immediately on `Completed`, `Failed`, and `Cancelled` stages.

### Remaining User-Supplied Assets & Optional Enhancements

1. **User-Supplied Local AI Model Weights on Disk (`models/` — NOT bundled in Git)**:
   - **Whisper GGML ASR Weights** (searched in `./models`, `../models`, `<exe_dir>/models`, `<app_dir>/models`):
     - Place `ggml-base.en.bin` (default) or `ggml-tiny.en.bin` (recommended for 4 GB RAM devices) — or `ggml-small.en.bin` / `ggml-medium.en.bin` — into the project's `models/` folder.
     - Without a `.bin` file, `start_transcription` fails honestly with: *"Whisper model file not found. Place ggml-base.en.bin (or ggml-tiny.en.bin) in the project's models/ folder to enable offline transcription."*
   - **Marian OPUS-MT EN-VI INT8 ONNX Weights** (searched in `./models/opus-mt-en-vi`, `../models/opus-mt-en-vi`, `<exe_dir>/models/opus-mt-en-vi`, `<app_dir>/models/opus-mt-en-vi`):
     - Place `encoder_model_quantized.onnx`, `decoder_model_quantized.onnx`, `decoder_with_past_model_quantized.onnx`, and `tokenizer.json` into `models/opus-mt-en-vi/`.
     - Without these files, background preload logs a debug note, `ModelMonitorPopover` reports `Idle`, and `TranslationPopover` surfaces an honest error.
2. **Optional Native File Dialog Plugin (`tauri-plugin-dialog`) for Document Disk Persistence**:
   - `@tauri-apps/plugin-dialog` is present in `package.json`, while `tauri-plugin-dialog` is not yet registered in `src-tauri/Cargo.toml` / `src-tauri/capabilities/default.json` (`permissions: ["core:default"]`).
   - **Audio** is already unaffected thanks to `import_audio_bytes` (#2 above).
   - **Question Papers (PDF/DOCX/TXT)** render cleanly in-memory in both Tauri and browser preview via HTML5 `<input type="file">` / drag-and-drop; registering `tauri-plugin-dialog` (or adding an analogous `import_document_bytes` command) will additionally persist uploaded question papers across app restarts in SQLite.

---

## 5. How the Frontend Handles Each State Honestly

| Scenario | Exact Frontend Behavior |
| :--- | :--- |
| **Fresh Startup (Zero Sessions)** | Starts cleanly empty (`sessions = []`, `audioMetadata = null`, `transcript = null`, `documents = []`). Legacy `isDemo: true` records are filtered out by `sessions/api.ts:70`. |
| **Browser Preview (`!isTauri()`)** | `ModelMonitorPopover` displays `Offline Engine`, marks Whisper ASR and OPUS-MT as `Unavailable`, disables RAM buttons, and displays a desktop-runtime info banner. Clicking `Transcribe Audio` displays: *"Offline Whisper transcription runs inside the Tauri desktop app (launch with npm run tauri dev). Audio playback and document viewing work in browser preview."* Selecting text to translate opens `TranslationPopover` with `Translation Unavailable`. |
| **Tauri Desktop Without Local Model Files** | `start_transcription` transitions honestly to `Failed`; `App.tsx` (`isMissingModelError()`) maps messages mentioning `"model"` / `"not found"` to `AudioFileCard`'s amber `missing-model` (`Model unavailable`) state while surfacing the exact backend message verbatim. |
| **Real Progress & Race Safety** | `TranscriptionProgress.tsx` displays a numeric `%` only when `progress > 0`; otherwise renders `#E05A3A` `.animate-indeterminate`. `App.tsx` guards every async job with `activeRequestSeqRef`, `activeAudioIdRef`, `completedJobsRef`, and a double-click guard, cancelling any in-flight job on audio replace/remove or session switch. |

---

## 6. Quick Start Checklist for Live Offline AI on Desktop

1. **Place Local Model Weights in `models/`** (at workspace root):
   - Whisper ASR: `models/ggml-base.en.bin` (or `models/ggml-tiny.en.bin` for low-RAM machines).
   - OPUS-MT EN-VI Translation: `models/opus-mt-en-vi/{encoder_model_quantized.onnx, decoder_model_quantized.onnx, decoder_with_past_model_quantized.onnx, tokenizer.json}`.
2. **Launch the Tauri Desktop App**:
   - Run `npm run tauri dev` (the backend automatically resolves `../models` when launched from `src-tauri/`).
3. **Verify End-to-End Flow**:
   - Import an IELTS `.mp3`/`.wav`/`.m4a` audio file (persisted via `import_audio_bytes` and streamed via `assetProtocol`) -> click **Transcribe Audio** -> confirm real Whisper progress stages & persisted SQLite transcript -> click words to seek & select phrases to translate with OPUS-MT -> verify session & transcript survive restart.
4. *(Optional)* **Enable Cross-Restart Document Persistence**:
   - Add `tauri-plugin-dialog = "2"` to `src-tauri/Cargo.toml`, `.plugin(tauri_plugin_dialog::init())` in `src-tauri/src/lib.rs`, and `"dialog:default"` in `src-tauri/capabilities/default.json` (or add `import_document_bytes` mirroring `import_audio_bytes`).

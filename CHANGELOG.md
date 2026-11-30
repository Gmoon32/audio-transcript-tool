# Changelog

All notable changes to **IELTS Listening Studio** will be documented in this file.

## [0.1.0] - 2026-11-29

### Added
- **Offline Audio & Whisper ASR**: Symphonia multi-format audio import (`.mp3`, `.wav`, `.wave`, `.m4a`, `.aac`, `.flac`, `.ogg`), Rubato 16 kHz resampling, silence-aware parallel Whisper transcription, cancellation, and SQLite transcript caching.
- **Word-Level Alignment & Transcript Studio**: Monotonic alignment, spelled-name and digit reconciliation, 60fps DOM karaoke highlighting, dead-zoned smooth auto-scroll, search highlighting, and exports (`.txt`, `.srt`, `.vtt`, `.json`).
- **Offline OPUS-MT EN–VI Translation**: Quantized ONNX translation with SQLite caching, IELTS idiom hints, right-click word lookup, drag-selection Translate chip, and Timeline block translation.
- **Question Paper & Interactive IELTS Answer View**: Split-screen PDF/DOCX/TXT viewers, 11-type IELTS parser, Answer Key import/paste, IELTS word-limit and band-score grading, `ImageLightbox` zoom, and local attempt persistence.
- **Desktop & Android Support**: Session persistence in SQLite, `ModelMonitorPopover` disk availability & setup path indicator, multi-layer file security validation, auto-updater service for signed desktop releases, and Android `arm64-v8a` APK packaging.

### Fixed
- Fixed mouse-drag phrase selection across inline transcript tokens (`WordSpan`).
- Fixed OPUS-MT greedy decoding repetition loop causing repeated SQLite cache misses.
- Fixed PDF page counting on compressed `ObjStm` streams with incremental revisions.
- Fixed frontend LRU caching for session-hydrated documents on tab switch.
- Fixed bare PDF page-number footer blanks and duplicate React section keys in the IELTS parser.
- Updated Linux CI/Release workflows to `ubuntu-24.04` for `ort-sys` glibc/libstdc++ compatibility.

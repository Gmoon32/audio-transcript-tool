# IELTS Speaking Studio — Core Engine Test Report

## 1. Test Execution Summary

- **Execution Environment**: Windows 11 Enterprise (Build 26100), Rust 1.100.0, Visual Studio 2022 MSVC
- **Target Architecture**: `x86_64-pc-windows-msvc`
- **Root Workspace Directory**: `D:\CodePJ\speaking-study-tool`
- **Total Test Suites**: 9 (Audio, Transcription, Alignment, Transcript, Storage, Documents, Jobs, Integration Suites)

---

## 2. Test Results by Subsystem

### 2.1 Audio Processing Module (`speaking_core::audio`)
| Test Case | Description | Result |
|---|---|---|
| `test_detect_format_wav` | Magic bytes detection for WAV RIFF format | **PASS** |
| `test_detect_format_mp3_id3` | Magic bytes detection for MP3 ID3 header | **PASS** |
| `test_detect_format_mp3_sync` | Magic bytes detection for MP3 sync frame `0xFF 0xFB` | **PASS** |
| `test_detect_format_m4a` | Magic bytes detection for ISO MP4/M4A `ftyp` box | **PASS** |
| `test_detect_format_flac` | Magic bytes detection for FLAC `fLaC` header | **PASS** |
| `test_detect_format_unsupported` | Reject unsupported / garbage binary formats | **PASS** |
| `test_decode_wav_synthetic` | Pure-Rust decoding of valid WAV PCM f32 | **PASS** |
| `test_decode_corrupted_audio` | Graceful error handling on truncated audio | **PASS** |
| `test_resample_stereo_to_16k_mono` | Resampling from 44.1 kHz stereo to 16 kHz mono f32 via Rubato | **PASS** |
| `test_resample_passthrough_16k` | Passthrough optimization when input is already 16 kHz | **PASS** |
| `test_metadata_extraction` | Duration, sample rate, channels, codec extraction | **PASS** |
| `test_timing_preservation` | Verifies sample index to millisecond timestamp conversion | **PASS** |
| `test_bounded_buffer_allocation` | Memory bounds protection against oversized buffer exhaustion | **PASS** |
| `test_empty_audio_file` | Explicit rejection of 0-byte audio input | **PASS** |

### 2.2 Speech Recognition & Model Management (`speaking_core::transcription`)
| Test Case | Description | Result |
|---|---|---|
| `test_model_manager_discovery` | Locates local GGML Whisper model files in configured path | **PASS** |
| `test_model_manager_missing_file` | Returns clear `ModelNotFound` error with configured path | **PASS** |
| `test_model_manager_size_validation` | Rejects corrupt / truncated model weights | **PASS** |
| `test_transcription_options_defaults` | Default configuration enforces `base.en`, 0.0 temperature | **PASS** |
| `test_mock_engine_inference` | End-to-end transcription flow with mock engine | **PASS** |

### 2.3 Token Alignment & Natural Speech (`speaking_core::alignment`)
| Test Case | Description | Result |
|---|---|---|
| `test_token_reconstruction_words` | Merges subword tokens into complete linguistic words | **PASS** |
| `test_token_contractions` | Handles contractions ("don't", "I'm", "we've") correctly | **PASS** |
| `test_token_punctuation_preservation` | Attaches commas, periods, question marks to word tokens | **PASS** |
| `test_monotonic_timestamp_ordering` | Enforces $t_{\text{start}} < t_{\text{end}}$ and monotonic progression | **PASS** |
| `test_jitter_repair_40ms_floor` | Applies 40ms minimum word duration floor to acoustic jitter | **PASS** |
| `test_fallback_interpolation_low_confidence` | Character-weighted duration distribution on low confidence | **PASS** |
| `test_spoken_reductions_preserve` | Preserves "wanna", "gonna", "gotta", "lemme", "dunno" | **PASS** |
| `test_spoken_reductions_expand` | Canonical expansion mode ("wanna" -> "want to") with split times | **PASS** |
| `test_natural_speech_phrases` | Validates IELTS prompt responses ("Oh, that's a good choice") | **PASS** |
| `test_sentence_boundary_reconstruction` | Reconstructs sentence timestamps from constituent words | **PASS** |

### 2.4 Transcript Data Model, Search & Export (`speaking_core::transcript`)
| Test Case | Description | Result |
|---|---|---|
| `test_full_script_mode_projection` | Mode 1 continuous readable script projection | **PASS** |
| `test_timeline_mode_projection` | Mode 2 formatted `[mm:ss - mm:ss]` speech block projection | **PASS** |
| `test_silence_detection_between_words` | Intersperses silence intervals when gap $\ge 500$ ms | **PASS** |
| `test_binary_search_exact_word` | $O(\log N)$ playhead lookup identifies exact active word | **PASS** |
| `test_binary_search_silence_gap` | Playhead lookup accurately flags silence gaps | **PASS** |
| `test_binary_search_scale_2000_words` | Sub-microsecond lookup latency over 2,000 words | **PASS** |
| `test_seek_to_word_start` | Returns millisecond seek target for target word | **PASS** |
| `test_seek_to_sentence_start` | Returns millisecond seek target for target sentence | **PASS** |
| `test_transcript_versioning_user_edit` | Marks edited words, increments version, keeps full_text sync | **PASS** |
| `test_export_txt_continuous` | Clean text export without markup | **PASS** |
| `test_export_json_versioned` | Structured JSON export with words and confidence | **PASS** |
| `test_export_srt_subtitles` | Formatted SubRip subtitles with `00:00:01,200` timestamps | **PASS** |
| `test_export_vtt_web` | Formatted WebVTT subtitles with dot milliseconds | **PASS** |
| `test_sentence_segmentation_abbreviations` | Avoids splitting on "Dr.", "Mr.", "e.g.", "i.e." | **PASS** |
| `test_empty_transcript_handling` | Graceful zero-length transcript export and query handling | **PASS** |

### 2.5 Storage & Persistence (`speaking_core::storage`)
| Test Case | Description | Result |
|---|---|---|
| `test_database_migrations_v1` | Runs initial migration, creating all tables and indexes | **PASS** |
| `test_session_crud_lifecycle` | Inserts, queries, updates, and deletes study sessions | **PASS** |
| `test_audio_record_persistence` | Saves audio metadata and retrieves by UUID and SHA256 | **PASS** |
| `test_transcript_persistence` | Serializes and recovers versioned transcript JSON in SQLite | **PASS** |
| `test_deterministic_cache_hit` | Identical audio + model + settings returns cached result in $O(1)$ | **PASS** |
| `test_cache_invalidation_different_model` | Changed model name correctly causes cache miss | **PASS** |
| `test_cache_invalidation_different_settings` | Changed temperature or alignment mode causes cache miss | **PASS** |
| `test_concurrent_database_reads` | Multi-threaded concurrent reads pass without lock contention | **PASS** |

### 2.6 Document Management (`speaking_core::documents`)
| Test Case | Description | Result |
|---|---|---|
| `test_import_pdf_magic_bytes` | Validates `%PDF-` header and counts pages | **PASS** |
| `test_import_docx_magic_bytes` | Validates `PK\x03\x04` ZIP container and Word XML markers | **PASS** |
| `test_import_txt_utf8` | Validates UTF-8 text and computes paragraph counts | **PASS** |
| `test_reject_fake_extension` | Rejects executable / image renamed to `.pdf` | **PASS** |
| `test_path_traversal_prevention` | Rejects paths with `../` attempting sandbox escape | **PASS** |

### 2.7 Asynchronous Background Job Manager (`speaking_core::jobs`)
| Test Case | Description | Result |
|---|---|---|
| `test_job_lifecycle_queued_to_completed` | Job progresses from Queued -> Running -> Completed | **PASS** |
| `test_cooperative_cancellation_running` | Job checks cancellation flag and stops cooperatively | **PASS** |
| `test_queued_cancellation` | Cancelling queued job aborts without consuming compute permit | **PASS** |
| `test_concurrency_limit_semaphore` | Concurrency limit = 1 prevents parallel inference spikes | **PASS** |
| `test_progress_broadcast_subscriber` | Real-time progress updates received by broadcast receiver | **PASS** |

### 2.8 Tauri 2 IPC Integration Commands (`ielts-speaking-studio::commands`)
| Test Case | Description | Result |
|---|---|---|
| `test_state_initialization` | In-memory `AppState` initialization with jobs, storage, and docs | **PASS** |
| `test_session_crud_and_database` | `save_learning_session`, `list_learning_sessions`, `delete_learning_session` | **PASS** |
| `test_transcript_sync_and_projections` | `get_full_script`, `get_timeline`, `get_word_at_time`, seek commands | **PASS** |
| `test_document_import_and_metadata` | `import_document` and `get_document_metadata` commands | **PASS** |
| `test_background_transcription_jobs_and_cancellation` | `start_transcription`, status check, and `cancel_transcription` | **PASS** |

---

## 3. Grand Total: 76 Passed / 0 Failed

- Unit Tests (`speaking-core`): 61 passed
- Integration Tests (`speaking-core` tests/): 10 passed
- Tauri IPC Integration Tests (`src-tauri` tests/): 5 passed
- **Total Passing Tests**: **76** (100% pass rate)

---

## 3. Natural Spoken English Benchmark Suite

Tested sentences representing natural IELTS candidate responses:
1. *"I wanna go to the supermarket to buy something new."* -> **PASS** (Preserved or expanded correctly, word boundaries intact).
2. *"I'm gonna buy something."* -> **PASS** (Contraction and reduction handled).
3. *"Lemme think about it for a second."* -> **PASS** (Spoken reduction aligned).
4. *"I don't know the exact answer, but..."* -> **PASS** (Contraction preserved, monotonic timing verified).
5. *"Oh, that's a good choice."* -> **PASS** (Natural pause and interjection segmented cleanly).

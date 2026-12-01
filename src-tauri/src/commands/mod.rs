//! Tauri 2 IPC commands mapping frontend calls to speaking-core domain services.
//! Implements strict serialization matching API_CONTRACT.md and FRONTEND_HANDOFF.md.

pub mod updater;

use crate::state::{AppState, JobRuntimeMeta, MAX_RETAINED_JOB_RUNTIME};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use speaking_core::alignment::{align_words_with_options, AlignmentOptions, SpokenEnglishMode};
use speaking_core::audio::{
    decode_and_resample, decode_audio, detect_audio_format, detect_audio_format_from_bytes,
    read_audio_metadata, write_wav_pcm16_atomic,
};
use speaking_core::models::audio::AudioFormat;
use speaking_core::models::documents::{DocumentAnnotation, DocumentAnnotationInput, DocumentMetadata};
use speaking_core::models::jobs::{JobProgress, JobState};
use speaking_core::models::storage::LearningSession;
use speaking_core::models::transcript::{ExportFormat, SeekTarget, Transcript, TranscriptMode};
use speaking_core::models::transcription::{ModelKind, TranscriptionOptions, TranscriptionTask};
use speaking_core::transcript::{
    export_transcript as core_export_transcript, generate_timeline as core_generate_timeline,
    lookup_at_time as core_lookup_at_time, resolve_seek_target as core_resolve_seek_target,
    segment_sentences, SegmentationOptions,
};
use speaking_core::transcription::ModelManager;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::State;
use uuid::Uuid;

// ============================================================================
// Error Contract Payloads (API_CONTRACT.md § 4)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommandErrorDetail {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CommandError {
    pub error: CommandErrorDetail,
}

impl CommandError {
    pub fn new(code: impl Into<String>, message: impl Into<String>, details: Option<String>) -> Self {
        Self {
            error: CommandErrorDetail {
                code: code.into(),
                message: message.into(),
                details,
            },
        }
    }
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}]: {}", self.error.code, self.error.message)
    }
}

impl std::error::Error for CommandError {}

impl From<speaking_core::errors::AudioError> for CommandError {
    fn from(err: speaking_core::errors::AudioError) -> Self {
        use speaking_core::errors::AudioError;
        let code = match &err {
            AudioError::UnsupportedFormat(_) => "AUDIO_UNSUPPORTED_FORMAT",
            AudioError::DecodeError(_) => "AUDIO_CORRUPTED",
            AudioError::EmptyAudio => "AUDIO_EMPTY",
            AudioError::FileNotFound(_) => "AUDIO_NOT_FOUND",
            AudioError::ResampleError(_) => "AUDIO_RESAMPLE_ERROR",
            AudioError::InvalidChannelCount(_) => "AUDIO_INVALID_CHANNELS",
            AudioError::IoError(_) => "AUDIO_IO_ERROR",
            AudioError::Internal(_) => "AUDIO_INTERNAL_ERROR",
        };
        CommandError::new(code, err.to_string(), None)
    }
}

impl From<speaking_core::errors::TranscriptionError> for CommandError {
    fn from(err: speaking_core::errors::TranscriptionError) -> Self {
        use speaking_core::errors::TranscriptionError;
        let code = match &err {
            TranscriptionError::ModelNotFound(_) => "TRANSCRIPTION_MODEL_NOT_FOUND",
            TranscriptionError::Cancelled => "TRANSCRIPTION_CANCELLED",
            TranscriptionError::ModelLoadError(_) => "TRANSCRIPTION_LOAD_ERROR",
            TranscriptionError::InferenceFailed(_) => "TRANSCRIPTION_INFERENCE_ERROR",
            TranscriptionError::AlignmentFailed(_) => "TRANSCRIPTION_ALIGNMENT_ERROR",
            TranscriptionError::InvalidAudio(_) => "TRANSCRIPTION_INVALID_AUDIO",
            TranscriptionError::Internal(_) => "TRANSCRIPTION_INTERNAL_ERROR",
        };
        CommandError::new(code, err.to_string(), None)
    }
}

impl From<speaking_core::errors::StorageError> for CommandError {
    fn from(err: speaking_core::errors::StorageError) -> Self {
        use speaking_core::errors::StorageError;
        let code = match &err {
            StorageError::InvalidDocument(_) => "DOCUMENT_INVALID_FORMAT",
            StorageError::NotFound(_) => "NOT_FOUND",
            StorageError::DatabaseError(_) => "STORAGE_BUSY",
            StorageError::DocumentIo(_) => "DOCUMENT_IO_ERROR",
            _ => "STORAGE_ERROR",
        };
        CommandError::new(code, err.to_string(), None)
    }
}

impl From<speaking_core::errors::JobError> for CommandError {
    fn from(err: speaking_core::errors::JobError) -> Self {
        use speaking_core::errors::JobError;
        let code = match &err {
            JobError::NotFound(_) => "JOB_NOT_FOUND",
            JobError::AlreadyRunning(_) => "JOB_ALREADY_RUNNING",
            JobError::AlreadyFinished(_) => "JOB_ALREADY_FINISHED",
            JobError::QueueFull(_) => "JOB_QUEUE_FULL",
            JobError::Cancelled(_) => "TRANSCRIPTION_CANCELLED",
            _ => "JOB_ERROR",
        };
        CommandError::new(code, err.to_string(), None)
    }
}

impl From<speaking_core::errors::TranscriptError> for CommandError {
    fn from(err: speaking_core::errors::TranscriptError) -> Self {
        use speaking_core::errors::TranscriptError;
        let code = match &err {
            TranscriptError::WordNotFound(_) => "WORD_NOT_FOUND",
            TranscriptError::SentenceNotFound(_) => "SENTENCE_NOT_FOUND",
            TranscriptError::SegmentNotFound(_) => "SEGMENT_NOT_FOUND",
            TranscriptError::TimestampOutOfBounds(_, _) => "TIMESTAMP_OUT_OF_BOUNDS",
            TranscriptError::ExportError(_) => "EXPORT_ERROR",
            _ => "TRANSCRIPT_ERROR",
        };
        CommandError::new(code, err.to_string(), None)
    }
}

impl From<speaking_core::errors::TranslationError> for CommandError {
    fn from(err: speaking_core::errors::TranslationError) -> Self {
        use speaking_core::errors::TranslationError;
        let code = match &err {
            TranslationError::ModelNotFound(_) => "TRANSLATION_MODEL_NOT_FOUND",
            TranslationError::Tokenizer(_) => "TRANSLATION_TOKENIZER_ERROR",
            TranslationError::Ort(_) => "TRANSLATION_INFERENCE_ERROR",
            TranslationError::InvalidInput(_) => "TRANSLATION_INVALID_INPUT",
            TranslationError::ResourceConflict(_) => "TRANSLATION_RESOURCE_CONFLICT",
            TranslationError::Storage(e) => return CommandError::new("STORAGE_ERROR", e.to_string(), None),
            _ => "TRANSLATION_ERROR",
        };
        CommandError::new(code, err.to_string(), None)
    }
}

impl From<speaking_core::errors::CoreError> for CommandError {
    fn from(err: speaking_core::errors::CoreError) -> Self {
        match err {
            speaking_core::errors::CoreError::Audio(e) => e.into(),
            speaking_core::errors::CoreError::Transcription(e) => e.into(),
            speaking_core::errors::CoreError::Storage(e) => e.into(),
            speaking_core::errors::CoreError::Job(e) => e.into(),
            speaking_core::errors::CoreError::Transcript(e) => e.into(),
            speaking_core::errors::CoreError::Translation(e) => e.into(),
            speaking_core::errors::CoreError::Io(e) => CommandError::new("IO_ERROR", e.to_string(), None),
            speaking_core::errors::CoreError::Alignment(e) => {
                CommandError::new("ALIGNMENT_ERROR", e.to_string(), None)
            }
        }
    }
}

impl From<std::io::Error> for CommandError {
    fn from(err: std::io::Error) -> Self {
        CommandError::new("IO_ERROR", err.to_string(), None)
    }
}

impl From<String> for CommandError {
    fn from(msg: String) -> Self {
        CommandError::new("INTERNAL_ERROR", msg, None)
    }
}

impl From<&str> for CommandError {
    fn from(msg: &str) -> Self {
        CommandError::new("INTERNAL_ERROR", msg.to_string(), None)
    }
}

// ============================================================================
// DTOs & Serializable Payloads matching API_CONTRACT.md
// ============================================================================

/// Payload returned by `import_audio` command (API_CONTRACT.md § 2.1).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportAudioResponse {
    pub id: Uuid,
    pub file_name: String,
    pub format: String,
    pub duration_ms: u64,
    pub sample_rate: u32,
    pub channels: u16,
    pub file_size_bytes: u64,
    pub sha256: String,
    pub created_at: DateTime<Utc>,
    pub file_path: String,
}

/// Payload returned by `import_audio_bytes` command (persists browser/drag-drop bytes to local disk).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportAudioBytesResponse {
    pub id: Uuid,
    pub file_name: String,
    pub format: String,
    pub duration_ms: u64,
    pub sample_rate: u32,
    pub channels: u16,
    pub file_size_bytes: u64,
    pub sha256: String,
    pub created_at: DateTime<Utc>,
    pub file_path: String,
}

/// Options payload accepted by `start_transcription` command (API_CONTRACT.md § 2.2).
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StartTranscriptionOptions {
    pub model: Option<String>,
    pub language: Option<String>,
    pub temperature: Option<f32>,
    pub enable_dtw: Option<bool>,
    pub spoken_mode: Option<String>,
}

/// Response payload for `start_transcription` command (API_CONTRACT.md § 2.2).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StartTranscriptionResponse {
    pub job_id: Uuid,
    pub status: String,
    pub is_cached: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcript_id: Option<Uuid>,
}

/// Response payload for `get_transcription_status` command (API_CONTRACT.md § 2.3).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionStatusResponse {
    pub job_id: Uuid,
    pub status: String,
    pub progress: f32,
    pub stage: String,
    pub message: Option<String>,
    pub transcript_id: Option<Uuid>,
    pub error: Option<String>,
    pub updated_at: DateTime<Utc>,
}

/// Mode 1 (Full Script) sentence item payload (API_CONTRACT.md § 2.5).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FullScriptSentencePayload {
    pub index: usize,
    pub id: Uuid,
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub word_count: usize,
}

/// Mode 1 (Full Script) response payload (API_CONTRACT.md § 2.5).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FullScriptResponse {
    pub transcript_id: Uuid,
    pub full_text: String,
    pub sentences: Vec<FullScriptSentencePayload>,
    pub total_duration_ms: u64,
}

/// Mode 2 (Timeline) word item payload (API_CONTRACT.md § 2.6).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TimelineWordPayload {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub punctuated_text: Option<String>,
    pub start_ms: u64,
    pub end_ms: u64,
    pub confidence: f32,
}

/// Mode 2 (Timeline) block item payload (API_CONTRACT.md § 2.6).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TimelineBlockPayload {
    pub block_index: usize,
    pub formatted_time: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    pub words: Vec<TimelineWordPayload>,
    pub is_silence: bool,
}

/// Mode 2 (Timeline) response payload (API_CONTRACT.md § 2.6).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TimelineResponse {
    pub transcript_id: Uuid,
    pub blocks: Vec<TimelineBlockPayload>,
    pub total_duration_ms: u64,
}

/// Word at time word item payload (API_CONTRACT.md § 2.4).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CurrentWordPayload {
    pub index: usize,
    pub id: Uuid,
    pub text: String,
    #[serde(default)]
    pub punctuated_text: Option<String>,
    pub start_ms: u64,
    pub end_ms: u64,
    pub confidence: f32,
    pub status: String,
}

/// Word at time sentence item payload (API_CONTRACT.md § 2.4).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CurrentSentencePayload {
    pub index: usize,
    pub id: Uuid,
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
}

/// Word at time response payload (API_CONTRACT.md § 2.4).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WordAtTimeResponse {
    pub time_ms: u64,
    pub is_silence: bool,
    pub current_word: Option<CurrentWordPayload>,
    pub current_sentence: Option<CurrentSentencePayload>,
    pub current_segment_index: Option<usize>,
    pub next_word_start_ms: Option<u64>,
}

/// Document metadata response payload (API_CONTRACT.md § 2.7).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportDocumentResponse {
    pub id: Uuid,
    #[serde(default)]
    pub session_id: Option<Uuid>,
    pub file_name: String,
    pub file_type: String,
    #[serde(default)]
    pub mime_type: String,
    pub file_size_bytes: u64,
    #[serde(default)]
    pub file_hash: String,
    pub page_count: usize,
    pub paragraph_count: usize,
    pub storage_path: String,
    pub created_at: DateTime<Utc>,
}

/// Export transcript response payload (API_CONTRACT.md § 2.8).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportTranscriptResponse {
    pub success: bool,
    pub format: ExportFormat,
    pub output_path: Option<String>,
    pub bytes_written: usize,
    pub content: Option<String>,
}

// ============================================================================
// Helper Functions
// ============================================================================

/// Rejects mutating operations and new background jobs while an update installation is tearing down the app.
pub fn ensure_not_updating(state: &AppState) -> Result<(), CommandError> {
    if state.is_updating.load(Ordering::SeqCst) {
        return Err(CommandError::new(
            "APP_UPDATING",
            "Application is installing an update and cannot start new writes or jobs.",
            None,
        ));
    }
    Ok(())
}

/// Returns the canonical cache key label for the actually loaded Whisper model kind,
/// preventing fallback models from poisoning the cache entry of a missing requested model.
pub fn resolve_effective_cache_model_key(resolved_kind: &ModelKind) -> String {
    resolved_kind.to_string()
}

pub async fn resolve_transcript_inner(
    session_id: Option<Uuid>,
    transcript_id: Option<Uuid>,
    state: &AppState,
) -> Result<Transcript, CommandError> {
    let database = state.database.clone();
    tokio::task::spawn_blocking(move || {
        if let Some(t_id) = transcript_id {
            database.get_transcript(t_id).map_err(CommandError::from)
        } else if let Some(s_id) = session_id {
            database
                .get_transcript_by_session(s_id)
                .map_err(CommandError::from)?
                .ok_or_else(|| {
                    CommandError::new(
                        "TRANSCRIPT_NOT_FOUND",
                        format!("Transcript for session '{}' not found", s_id),
                        None,
                    )
                })
        } else {
            Err(CommandError::new(
                "INVALID_ARGUMENT",
                "Either 'transcriptId' or 'sessionId' must be provided",
                None,
            ))
        }
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

const ALLOWED_AUDIO_EXTENSIONS: &[&str] = &["mp3", "wav", "m4a", "ogg", "flac", "aac", "wave"];

/// Sanitizes an incoming audio filename from `<input type="file">` or drag-and-drop.
/// Returns `(display_name, safe_disk_filename)` after stripping path separators and validating extension.
fn sanitize_audio_file_name(raw_name: &str, bytes: &[u8]) -> Result<(String, String), CommandError> {
    let base = raw_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .replace('\0', "")
        .trim()
        .to_string();

    let (raw_stem, raw_ext) = match base.rsplit_once('.') {
        Some((stem, ext)) if !ext.is_empty() && !ext.contains(' ') => (stem, Some(ext.to_ascii_lowercase())),
        _ => (base.as_str(), None),
    };

    let safe_ext = if let Some(ext) = raw_ext {
        if !ALLOWED_AUDIO_EXTENSIONS.contains(&ext.as_str()) {
            return Err(CommandError::new(
                "AUDIO_UNSUPPORTED_FORMAT",
                format!(
                    "Unsupported audio format '.{}'. Supported formats: MP3, WAV, M4A, OGG, FLAC, AAC.",
                    ext
                ),
                None,
            ));
        }
        if ext == "wave" {
            "wav".to_string()
        } else {
            ext
        }
    } else {
        match detect_audio_format_from_bytes(bytes) {
            AudioFormat::Wav => "wav".to_string(),
            AudioFormat::Mp3 => "mp3".to_string(),
            AudioFormat::M4a => "m4a".to_string(),
            AudioFormat::Ogg => "ogg".to_string(),
            AudioFormat::Flac => "flac".to_string(),
            AudioFormat::Aac => "aac".to_string(),
            AudioFormat::Unknown => {
                return Err(CommandError::new(
                    "AUDIO_UNSUPPORTED_FORMAT",
                    "Audio file is missing a supported extension (.mp3, .wav, .m4a, .ogg, .flac, .aac).",
                    None,
                ));
            }
        }
    };

    let mut clean_stem = String::with_capacity(raw_stem.len().min(80));
    let mut last_was_underscore = false;
    for ch in raw_stem.chars() {
        if clean_stem.len() >= 80 {
            break;
        }
        if ch.is_ascii_alphanumeric() || ch == '-' {
            clean_stem.push(ch);
            last_was_underscore = false;
        } else if !last_was_underscore {
            clean_stem.push('_');
            last_was_underscore = true;
        }
    }

    let trimmed_stem = clean_stem.trim_matches(|c| c == '_' || c == '-' || c == '.');
    let final_stem = if trimmed_stem.is_empty() {
        "recording"
    } else {
        trimmed_stem
    };

    let safe_disk_name = format!("{}.{}", final_stem, safe_ext);

    let clean_display: String = base
        .chars()
        .filter(|c| !matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') && !c.is_control())
        .collect();
    let trimmed_display = clean_display.trim().trim_start_matches('.');
    let display_name = if trimmed_display.is_empty() || trimmed_display == ".." {
        safe_disk_name.clone()
    } else if !trimmed_display.contains('.') {
        format!("{}.{}", trimmed_display, safe_ext)
    } else {
        trimmed_display.to_string()
    };

    Ok((display_name, safe_disk_name))
}

fn parse_whisper_model_kind(model_name: &str) -> ModelKind {
    match model_name.trim().to_ascii_lowercase().as_str() {
        "tiny" | "tiny.en" | "ggml-tiny.en.bin" | "ggml-tiny.bin" => ModelKind::TinyEn,
        "base" | "base.en" | "ggml-base.en.bin" | "ggml-base.bin" => ModelKind::BaseEn,
        "small" | "small.en" | "ggml-small.en.bin" | "ggml-small.bin" => ModelKind::SmallEn,
        "medium" | "medium.en" | "ggml-medium.en.bin" | "ggml-medium.bin" => ModelKind::MediumEn,
        other => ModelKind::Custom(other.to_string()),
    }
}

/// Searches candidate `models/` directories for the requested Whisper model,
/// falling back to any downloaded `.bin` model available on local disk.
fn find_local_whisper_model(
    search_dirs: &[PathBuf],
    requested_kind: &ModelKind,
) -> Option<(PathBuf, PathBuf, ModelKind)> {
    // 1. Exact requested model match across candidate directories
    for dir in search_dirs {
        let manager = ModelManager::new(dir);
        if let Some(model_path) = manager.find_model_file(requested_kind) {
            return Some((dir.clone(), model_path, requested_kind.clone()));
        }
    }

    // 2. Fallback to any downloaded Whisper model present in candidate directories
    for dir in search_dirs {
        let manager = ModelManager::new(dir);
        if let Some(cfg) = manager
            .list_available_models()
            .into_iter()
            .find(|m| m.is_downloaded && Path::new(&m.model_path).is_file())
        {
            return Some((dir.clone(), PathBuf::from(cfg.model_path), cfg.kind));
        }
    }

    None
}

/// Decodes a percent-encoded UTF-8 header value (e.g. from JS `encodeURIComponent`) without extra crates.
pub fn percent_decode_utf8(input: &str) -> String {
    fn hex_val(b: u8) -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    }

    let bytes = input.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                decoded.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        decoded.push(bytes[i]);
        i += 1;
    }

    String::from_utf8_lossy(&decoded).into_owned()
}

fn extract_raw_extension(raw_name: &str) -> Option<String> {
    let base = raw_name.rsplit(['/', '\\']).next().unwrap_or("");
    let (_, ext) = base.rsplit_once('.')?;
    let trimmed = ext.replace('\0', "").trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.contains(' ') {
        None
    } else {
        Some(trimmed)
    }
}

fn needs_macos_wav_transcode(ext: Option<&str>, format: AudioFormat) -> bool {
    matches!(ext, Some("ogg" | "oga" | "wave")) || format == AudioFormat::Ogg
}

fn atomic_write_bytes(dest_path: &Path, bytes: &[u8]) -> Result<(), CommandError> {
    let parent = dest_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent)?;
    let stem = dest_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let temp_path = parent.join(format!(".{}.{}.tmp", stem, Uuid::new_v4()));
    if let Err(err) = std::fs::write(&temp_path, bytes) {
        let _ = std::fs::remove_file(&temp_path);
        return Err(CommandError::from(err));
    }
    speaking_core::storage::atomic_replace_file(&temp_path, dest_path).map_err(CommandError::from)
}

/// Decodes an audio file via `decode_audio` and writes a playable mono 16-bit PCM WAV
/// atomically via `write_wav_pcm16_atomic`. Used on macOS when importing `.ogg` or `.wave`
/// files so WKWebView has a reliable, standards-compliant WAV source.
pub fn convert_audio_file_to_wav_atomic(
    source_path: &Path,
    dest_wav_path: &Path,
) -> Result<(), speaking_core::errors::AudioError> {
    let (samples, sample_rate) = decode_audio(source_path)?;
    write_wav_pcm16_atomic(dest_wav_path, &samples, sample_rate)
}

fn refresh_translation_engine_blocking(
    translation_engine: &crate::state::ManagedTranslationEngine,
    app_dir: &Path,
    resource_dir: Option<&Path>,
    database: &Arc<speaking_core::storage::Database>,
) -> bool {
    let resolved = AppState::resolve_opus_model_dir_with_resources(app_dir, resource_dir);
    translation_engine.refresh_dir_if_needed(resolved, database)
}

/// Core testable implementation of `import_audio_bytes`.
pub async fn import_audio_bytes_inner(
    file_name: String,
    bytes: &[u8],
    state: &AppState,
) -> Result<ImportAudioBytesResponse, CommandError> {
    import_audio_bytes_with_platform(file_name, bytes, state, cfg!(target_os = "macos")).await
}

/// Platform-parameterised implementation of `import_audio_bytes`. When `is_macos` is true and
/// the payload is `.ogg`/`.wave`, decodes via `decode_audio` and saves a playable `.wav` copy
/// via `write_wav_pcm16_atomic`.
pub async fn import_audio_bytes_with_platform(
    file_name: String,
    bytes: &[u8],
    state: &AppState,
    is_macos: bool,
) -> Result<ImportAudioBytesResponse, CommandError> {
    ensure_not_updating(state)?;

    if bytes.is_empty() {
        return Err(CommandError::new(
            "AUDIO_EMPTY",
            "Audio file is empty (0 bytes).",
            None,
        ));
    }

    let original_ext = extract_raw_extension(&file_name);
    let (mut display_name, safe_disk_name) = sanitize_audio_file_name(&file_name, bytes)?;
    let audio_dir = state.audio_dir.clone();
    let owned_bytes = bytes.to_vec();

    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&audio_dir)?;
        let audio_id = Uuid::new_v4();
        let detected_fmt = detect_audio_format_from_bytes(&owned_bytes);
        let should_transcode =
            is_macos && needs_macos_wav_transcode(original_ext.as_deref(), detected_fmt);

        let (saved_path, sha256) = if should_transcode {
            let wav_disk_name = {
                let path = Path::new(&safe_disk_name);
                let stem = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("recording");
                format!("{}.wav", stem)
            };
            let wav_dest = audio_dir.join(format!("{}_{}", audio_id, wav_disk_name));
            let raw_temp = audio_dir.join(format!(".{}_raw.tmp", audio_id));
            if let Err(err) = std::fs::write(&raw_temp, &owned_bytes) {
                let _ = std::fs::remove_file(&raw_temp);
                return Err(CommandError::from(err));
            }
            let convert_res = convert_audio_file_to_wav_atomic(&raw_temp, &wav_dest);
            let _ = std::fs::remove_file(&raw_temp);
            convert_res.map_err(CommandError::from)?;

            if let Some(stem) = Path::new(&display_name).file_stem().and_then(|s| s.to_str()) {
                if !stem.is_empty() {
                    display_name = format!("{}.wav", stem);
                }
            }
            let hash = speaking_core::storage::cache::compute_file_sha256(&wav_dest)
                .unwrap_or_else(|_| speaking_core::storage::cache::compute_sha256(&owned_bytes));
            (wav_dest, hash)
        } else {
            let saved_path = audio_dir.join(format!("{}_{}", audio_id, safe_disk_name));
            atomic_write_bytes(&saved_path, &owned_bytes)?;
            // Hash in-memory buffer directly instead of re-reading from disk after writing
            let hash = speaking_core::storage::cache::compute_sha256(&owned_bytes);
            (saved_path, hash)
        };

        let metadata = match read_audio_metadata(&saved_path) {
            Ok(meta) => meta,
            Err(err) => {
                let _ = std::fs::remove_file(&saved_path);
                return Err(CommandError::from(err));
            }
        };

        let duration_ms = if metadata.duration_secs.is_finite() && metadata.duration_secs > 0.0 {
            (metadata.duration_secs * 1000.0).round() as u64
        } else {
            0
        };

        Ok(ImportAudioBytesResponse {
            id: audio_id,
            file_name: display_name,
            format: format!("{:?}", metadata.format),
            duration_ms,
            sample_rate: metadata.sample_rate,
            channels: metadata.channels,
            file_size_bytes: metadata.file_size_bytes,
            sha256,
            created_at: Utc::now(),
            file_path: saved_path.to_string_lossy().to_string(),
        })
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// Core testable implementation of `import_document_bytes`.
pub async fn import_document_bytes_inner(
    file_name: String,
    bytes: &[u8],
    session_id: Option<Uuid>,
    state: &AppState,
) -> Result<DocumentMetadata, CommandError> {
    ensure_not_updating(state)?;

    if bytes.is_empty() {
        return Err(CommandError::new(
            "DOCUMENT_INVALID_FORMAT",
            "Document file is empty (0 bytes).",
            None,
        ));
    }

    let clean_name = file_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("document")
        .replace('\0', "")
        .trim()
        .to_string();
    let effective_name = if clean_name.is_empty() {
        "document".to_string()
    } else {
        clean_name
    };

    let document_manager = state.document_manager.clone();
    let owned_bytes = bytes.to_vec();
    tokio::task::spawn_blocking(move || {
        document_manager
            .import_document_bytes(&effective_name, &owned_bytes, session_id)
            .map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// Core testable implementation of `attach_document_to_session`.
pub async fn attach_document_to_session_inner(
    document_id: Uuid,
    session_id: Uuid,
    state: &AppState,
) -> Result<DocumentMetadata, CommandError> {
    ensure_not_updating(state)?;

    let document_manager = state.document_manager.clone();
    let database = state.database.clone();
    tokio::task::spawn_blocking(move || {
        let mut meta = document_manager
            .get_document_metadata(document_id)
            .map_err(CommandError::from)?;

        meta.session_id = Some(session_id);
        database
            .save_document_metadata(&meta)
            .map_err(CommandError::from)?;
        document_manager
            .associate_session(document_id, session_id)
            .map_err(CommandError::from)?;

        Ok(meta)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// Alignment version mixed into cache keys so re-transcription picks up new corrections.
pub const TRANSCRIPT_ALIGNMENT_CACHE_VERSION: &str = "align_v4_spelling_confirmation";

/// Computes a deterministic transcription settings hash including the alignment/DTW version.
pub fn compute_transcription_settings_hash(
    options: &Option<StartTranscriptionOptions>,
) -> String {
    speaking_core::storage::cache::compute_settings_hash(&(
        options,
        TRANSCRIPT_ALIGNMENT_CACHE_VERSION,
    ))
    .unwrap_or_default()
}

/// Maps Whisper inference progress `0.0..=1.0` into the job pipeline's `0.25..=0.90` window.
#[inline]
fn map_inference_progress(raw_progress: f32) -> f32 {
    if !raw_progress.is_finite() {
        return 0.25;
    }
    (0.25 + raw_progress.clamp(0.0, 1.0) * 0.65).clamp(0.25, 0.90)
}

/// Core testable implementation of `start_transcription` with explicit Whisper model search directories.
#[allow(clippy::too_many_arguments)]
pub async fn start_transcription_with_model_dirs(
    audio_path: Option<String>,
    file_path: Option<String>,
    audio_id: Option<Uuid>,
    model: Option<String>,
    session_id: Option<Uuid>,
    options: Option<StartTranscriptionOptions>,
    state: &AppState,
    model_search_dirs: Vec<PathBuf>,
) -> Result<StartTranscriptionResponse, CommandError> {
    ensure_not_updating(state)?;

    let model_name = options
        .as_ref()
        .and_then(|o| o.model.clone())
        .or(model)
        .unwrap_or_else(|| "base.en".to_string());

    let target_path = if let Some(p) = audio_path.or(file_path) {
        p
    } else if let Some(sid) = session_id {
        let db = state.database.clone();
        tokio::task::spawn_blocking(move || {
            db.get_session(sid)
                .ok()
                .and_then(|s| s.audio_file_path)
                .unwrap_or_default()
        })
        .await
        .unwrap_or_default()
    } else if let Some(aid) = audio_id {
        aid.to_string()
    } else {
        String::new()
    };

    if target_path.trim().is_empty() {
        return Err(CommandError::new(
            "AUDIO_NOT_FOUND",
            "No audio path or valid session specified for transcription",
            None,
        ));
    }

    let settings_hash = compute_transcription_settings_hash(&options);
    let requested_cache_model = resolve_effective_cache_model_key(&parse_whisper_model_kind(&model_name));

    // Compute audio SHA-256 ONCE on a blocking worker thread and reuse it for both cache lookup and worker.
    let hash_target = PathBuf::from(&target_path);
    let precomputed_audio_hash = tokio::task::spawn_blocking(move || {
        speaking_core::storage::cache::compute_file_sha256(&hash_target).ok()
    })
    .await
    .ok()
    .flatten();

    // Deterministic caching check: sha256 + canonical model + settings
    if let Some(ref audio_hash) = precomputed_audio_hash {
        let cache_db = state.database.clone();
        let cache_key = speaking_core::models::storage::CacheKey::new(
            audio_hash,
            &requested_cache_model,
            &settings_hash,
        );

        let cached_hit = tokio::task::spawn_blocking(move || {
            if let Ok(Some(mut cached_transcript)) = cache_db.get_cached_transcript(&cache_key) {
                let needs_persist = match session_id {
                    Some(sid) if cached_transcript.session_id != Some(sid) => {
                        cached_transcript.id = Uuid::new_v4();
                        cached_transcript.session_id = Some(sid);
                        cached_transcript.updated_at = Utc::now();
                        true
                    }
                    _ => cache_db.get_transcript(cached_transcript.id).is_err(),
                };

                if needs_persist {
                    let _ = cache_db.save_transcript(&cached_transcript);
                }

                Some(cached_transcript.id)
            } else {
                None
            }
        })
        .await
        .ok()
        .flatten();

        if let Some(transcript_id) = cached_hit {
            return Ok(StartTranscriptionResponse {
                job_id: Uuid::new_v4(),
                status: "Completed".to_string(),
                is_cached: true,
                transcript_id: Some(transcript_id),
            });
        }
    }

    let database = state.database.clone();
    let resource_manager = state.resource_manager.clone();
    let translation_engine = state.translation_engine.clone();
    let job_runtime = state.job_runtime.clone();
    let worker_audio_path = target_path.clone();
    let worker_model_name = model_name.clone();
    let worker_options = options.clone();
    let worker_settings_hash = settings_hash.clone();

    let job_id = state
        .job_manager
        .submit_custom_job(target_path, move |cancel_flag, progress_tx, job_id| {
            Box::pin(async move {
                let job_runtime_for_cleanup = job_runtime.clone();

                let work_result: Result<(), String> = async {
                    let record_progress = |runtime: &Arc<tokio::sync::RwLock<std::collections::HashMap<Uuid, JobRuntimeMeta>>>,
                                           tx: &tokio::sync::broadcast::Sender<JobProgress>,
                                           progress_val: f32,
                                           stage: &str,
                                           message: String| {
                        let runtime = runtime.clone();
                        let tx = tx.clone();
                        let stage_str = stage.to_string();
                        async move {
                            let now = Utc::now();
                            let progress_evt = JobProgress {
                                job_id,
                                progress: progress_val,
                                stage: stage_str,
                                message: Some(message),
                                updated_at: now,
                            };
                            {
                                let mut guard = runtime.write().await;
                                let entry = guard.entry(job_id).or_default();
                                entry.session_id = session_id;
                                entry.latest_progress = Some(progress_evt.clone());
                                entry.updated_at = now;
                            }
                            let _ = tx.send(progress_evt);
                        }
                    };

                    if cancel_flag.load(Ordering::SeqCst) {
                        return Ok(());
                    }

                    // Open audio directly off the async runtime without `.exists()` / `.is_file()`
                    // pre-checks so macOS TCC PermissionDenied is never masked as missing file.
                    let check_audio_path = PathBuf::from(&worker_audio_path);
                    tokio::task::spawn_blocking(move || {
                        let file = std::fs::File::open(&check_audio_path).map_err(|err| {
                            if err.kind() == std::io::ErrorKind::NotFound {
                                format!("Audio file not found on disk: {}", check_audio_path.display())
                            } else {
                                format!(
                                    "Cannot open audio file '{}': {}",
                                    check_audio_path.display(),
                                    err
                                )
                            }
                        })?;
                        let meta = file.metadata().map_err(|err| {
                            format!(
                                "Cannot inspect audio file '{}': {}",
                                check_audio_path.display(),
                                err
                            )
                        })?;
                        if !meta.is_file() {
                            return Err(format!(
                                "Audio path is not a regular file: {}",
                                check_audio_path.display()
                            ));
                        }
                        Ok::<_, String>(())
                    })
                    .await
                    .map_err(|e| format!("Audio preflight task failed: {}", e))??;

                    // Unload OPUS-MT ONNX sessions before loading Whisper so unified/low RAM
                    // devices never hold both translation and ASR models resident together.
                    let te_unload = translation_engine.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        te_unload.unload();
                    })
                    .await;
                    resource_manager.on_translation_unloaded().await;

                    // 1. Locate a real local Whisper GGML `.bin` model on disk
                    let requested_kind = parse_whisper_model_kind(&worker_model_name);
                    let search_dirs_clone = model_search_dirs.clone();
                    let requested_kind_clone = requested_kind.clone();
                    let found_model = tokio::task::spawn_blocking(move || {
                        find_local_whisper_model(&search_dirs_clone, &requested_kind_clone)
                    })
                    .await
                    .map_err(|e| format!("Whisper model lookup task failed: {}", e))?;
                    let (resolved_dir, resolved_model_path, resolved_kind) = match found_model {
                        Some(found) => found,
                        None => {
                            return Err(
                                "Whisper model file not found. Place ggml-base.en.bin (or ggml-tiny.en.bin) in the project's models/ folder to enable offline transcription."
                                    .to_string(),
                            );
                        }
                    };

                    if cancel_flag.load(Ordering::SeqCst) {
                        return Ok(());
                    }

                    // 2. Overlap audio decode+resample with Whisper model loading
                    let loaded_model_label = resolve_effective_cache_model_key(&resolved_kind);
                    let enable_dtw = worker_options
                        .as_ref()
                        .and_then(|o| o.enable_dtw)
                        .unwrap_or(true);

                    record_progress(
                        &job_runtime,
                        &progress_tx,
                        0.15,
                        "Decoding audio",
                        format!(
                            "Decoding audio and loading Whisper model ({})",
                            loaded_model_label
                        ),
                    )
                    .await;

                    let decode_path = PathBuf::from(&worker_audio_path);
                    let decode_handle = tokio::task::spawn_blocking(move || {
                        let hash = precomputed_audio_hash.unwrap_or_else(|| {
                            speaking_core::storage::cache::compute_file_sha256(&decode_path)
                                .unwrap_or_default()
                        });
                        let pcm = decode_and_resample(&decode_path)?;
                        Ok::<_, speaking_core::errors::AudioError>((pcm, hash))
                    });

                    let model_path_clone = resolved_model_path.clone();
                    let model_kind_clone = resolved_kind.clone();
                    let model_handle = tokio::task::spawn_blocking(move || {
                        let manager = ModelManager::new(&resolved_dir);
                        manager.load_model_from_file_with_dtw(
                            &model_path_clone,
                            Some(model_kind_clone),
                            enable_dtw,
                        )
                    });

                    let (decode_join, model_join) = tokio::join!(decode_handle, model_handle);

                    if cancel_flag.load(Ordering::SeqCst) {
                        return Ok(());
                    }

                    let (pcm, audio_hash) = decode_join
                        .map_err(|e| format!("Audio decoding task failed: {}", e))?
                        .map_err(|e| format!("Failed to decode audio file: {}", e))?;
                    let engine = model_join
                        .map_err(|e| format!("Whisper model loading task failed: {}", e))?
                        .map_err(|e| format!("Failed to load Whisper model: {}", e))?;

                    resource_manager.on_whisper_loaded(&loaded_model_label).await;

                    if cancel_flag.load(Ordering::SeqCst) {
                        drop(engine);
                        resource_manager.on_whisper_unloaded().await;
                        return Ok(());
                    }

                    // 3. Execute real offline Whisper speech-to-text inference with streaming progress & cancel
                    record_progress(
                        &job_runtime,
                        &progress_tx,
                        0.25,
                        "Transcribing speech",
                        format!("Running offline Whisper inference ({})", loaded_model_label),
                    )
                    .await;

                    let tx_options = TranscriptionOptions {
                        language: worker_options
                            .as_ref()
                            .and_then(|o| o.language.clone())
                            .or_else(|| Some("en".to_string())),
                        task: TranscriptionTask::Transcribe,
                        temperature: worker_options
                            .as_ref()
                            .and_then(|o| o.temperature)
                            .or(Some(0.0)),
                        initial_prompt: None,
                        word_timestamps: true,
                        speed_up: false,
                    };

                    let cb_runtime = job_runtime.clone();
                    let cb_tx = progress_tx.clone();
                    let cb_cancel = cancel_flag.clone();
                    let cb_model_label = loaded_model_label.clone();
                    let progress_cb: Arc<dyn Fn(f32) + Send + Sync> = Arc::new(move |raw_p: f32| {
                        let mapped = map_inference_progress(raw_p);
                        let pct = (mapped * 100.0).round() as u32;
                        let mut guard = cb_runtime.blocking_write();
                        if cb_cancel.load(Ordering::SeqCst) {
                            return;
                        }
                        let entry = guard.entry(job_id).or_default();
                        if entry.latest_progress.as_ref().is_some_and(|previous| {
                            pct <= (previous.progress * 100.0).round() as u32
                        }) {
                            return;
                        }

                        let progress_evt = JobProgress {
                            job_id,
                            progress: mapped,
                            stage: "Transcribing speech".to_string(),
                            message: Some(format!(
                                "Running offline Whisper inference ({}, {}%)",
                                cb_model_label, pct
                            )),
                            updated_at: Utc::now(),
                        };

                        entry.session_id = session_id;
                        entry.updated_at = progress_evt.updated_at;
                        entry.latest_progress = Some(progress_evt.clone());
                        let _ = cb_tx.send(progress_evt);
                    });

                    let samples = pcm.samples;
                    let cancel_flag_infer = cancel_flag.clone();
                    let inference_res = tokio::task::spawn_blocking(move || {
                        let res = engine.transcribe_with_progress(
                            &samples,
                            &tx_options,
                            Some(cancel_flag_infer),
                            Some(progress_cb),
                        );
                        drop(engine);
                        res
                    })
                    .await;

                    resource_manager.on_whisper_unloaded().await;

                    let transcription_result = match inference_res {
                        Ok(Ok(res)) => res,
                        Ok(Err(speaking_core::errors::TranscriptionError::Cancelled)) => {
                            return Ok(());
                        }
                        Ok(Err(e)) => {
                            if cancel_flag.load(Ordering::SeqCst) {
                                return Ok(());
                            }
                            return Err(format!("Whisper transcription failed: {}", e));
                        }
                        Err(e) => return Err(format!("Whisper inference task failed: {}", e)),
                    };

                    if cancel_flag.load(Ordering::SeqCst) {
                        return Ok(());
                    }

                    // 4. Align word timestamps and build natural sentence segments
                    record_progress(
                        &job_runtime,
                        &progress_tx,
                        0.92,
                        "Aligning timestamps",
                        "Aligning word timestamps and segmenting sentences".to_string(),
                    )
                    .await;

                    let spoken_mode = match worker_options
                        .as_ref()
                        .and_then(|o| o.spoken_mode.as_deref())
                        .map(|s| s.to_ascii_lowercase())
                        .as_deref()
                    {
                        Some("expand") | Some("expand_canonical") | Some("canonical") => {
                            SpokenEnglishMode::ExpandCanonical
                        }
                        _ => SpokenEnglishMode::PreserveSpoken,
                    };

                    let align_options = AlignmentOptions {
                        spoken_english_mode: spoken_mode,
                        ..Default::default()
                    };

                    let words =
                        align_words_with_options(&transcription_result.segments, &align_options)
                            .map_err(|e| format!("Word timestamp alignment failed: {}", e))?;

                    let sentences = segment_sentences(&words, &SegmentationOptions::default());

                    let full_text = if !sentences.is_empty() {
                        sentences
                            .iter()
                            .map(|s| s.text.as_str())
                            .collect::<Vec<_>>()
                            .join(" ")
                    } else {
                        transcription_result.text.trim().to_string()
                    };

                    let language = transcription_result
                        .language
                        .or_else(|| worker_options.as_ref().and_then(|o| o.language.clone()))
                        .unwrap_or_else(|| "en".to_string());

                    let now = Utc::now();
                    let transcript = Transcript {
                        id: Uuid::new_v4(),
                        session_id,
                        audio_hash: audio_hash.clone(),
                        mode: TranscriptMode::RawAsr,
                        language,
                        full_text,
                        words,
                        sentences,
                        version: 1,
                        created_at: now,
                        updated_at: now,
                    };

                    if cancel_flag.load(Ordering::SeqCst) {
                        return Ok(());
                    }

                    // 6. Persist transcript & populate deterministic SQLite cache under `loaded_model_label`
                    let transcript_id = transcript.id;
                    let save_db = database.clone();
                    let cache_model_label = loaded_model_label.clone();
                    let cache_settings_hash = worker_settings_hash.clone();
                    let cache_audio_hash = audio_hash.clone();

                    tokio::task::spawn_blocking(move || {
                        save_db
                            .save_transcript(&transcript)
                            .map_err(|e| format!("Failed to save transcript to SQLite: {}", e))?;

                        if !cache_audio_hash.is_empty() {
                            let cache_key = speaking_core::models::storage::CacheKey::new(
                                &cache_audio_hash,
                                &cache_model_label,
                                &cache_settings_hash,
                            );
                            let _ = save_db.cache_transcript_direct(&cache_key, &transcript);
                        }
                        Ok::<_, String>(())
                    })
                    .await
                    .map_err(|e| format!("Transcript persistence task failed: {}", e))??;

                    {
                        let mut guard = job_runtime.write().await;
                        let entry = guard.entry(job_id).or_default();
                        entry.session_id = session_id;
                        entry.transcript_id = Some(transcript_id);
                        entry.updated_at = Utc::now();
                    }

                    Ok(())
                }
                .await;

                {
                    let mut guard = job_runtime_for_cleanup.write().await;
                    let entry = guard.entry(job_id).or_default();
                    entry.finished = true;
                    entry.updated_at = Utc::now();
                    AppState::prune_finished_job_runtime(&mut guard, MAX_RETAINED_JOB_RUNTIME);
                }

                work_result
            })
        })
        .await
        .map_err(CommandError::from)?;

    {
        let mut guard = state.job_runtime.write().await;
        AppState::prune_finished_job_runtime(&mut guard, MAX_RETAINED_JOB_RUNTIME);
        let entry = guard.entry(job_id).or_default();
        entry.session_id = session_id;
        entry.updated_at = Utc::now();
    }

    Ok(StartTranscriptionResponse {
        job_id,
        status: "Queued".to_string(),
        is_cached: false,
        transcript_id: None,
    })
}

// ============================================================================
// Tauri 2 IPC Command Implementations
// ============================================================================

/// Core testable implementation of path-based zero-copy `import_audio`.
pub async fn import_audio_inner(raw_path: String) -> Result<ImportAudioResponse, CommandError> {
    import_audio_with_options(raw_path, None, false).await
}

/// Platform-parameterised path-based `import_audio`. On macOS (`is_macos = true`), `.ogg` /
/// `.wave` inputs are decoded via `decode_audio` and saved atomically as a playable `.wav`
/// copy inside `transcode_dir` via `write_wav_pcm16_atomic` for WKWebView.
pub async fn import_audio_with_options(
    raw_path: String,
    transcode_dir: Option<PathBuf>,
    is_macos: bool,
) -> Result<ImportAudioResponse, CommandError> {
    if raw_path.trim().is_empty() {
        return Err(CommandError::new(
            "AUDIO_INVALID_INPUT",
            "Missing filePath parameter",
            None,
        ));
    }

    tokio::task::spawn_blocking(move || {
        let path_buf = PathBuf::from(&raw_path);
        // Inspect metadata directly without `.exists()` so TCC PermissionDenied is not masked.
        let fs_meta = std::fs::metadata(&path_buf).map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                CommandError::from(speaking_core::errors::AudioError::FileNotFound(
                    path_buf.display().to_string(),
                ))
            } else {
                CommandError::from(err)
            }
        })?;
        if fs_meta.is_dir() || !fs_meta.is_file() {
            return Err(CommandError::new(
                "AUDIO_UNSUPPORTED_FORMAT",
                "Cannot import a folder as audio. Please drop an audio file (MP3, WAV, M4A, OGG, FLAC, AAC).",
                None,
            ));
        }

        let original_ext = path_buf
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase());
        if let Some(ref ext_lower) = original_ext {
            if !ALLOWED_AUDIO_EXTENSIONS.contains(&ext_lower.as_str()) {
                return Err(CommandError::new(
                    "AUDIO_UNSUPPORTED_FORMAT",
                    format!(
                        "Unsupported audio format '.{}'. Supported formats: MP3, WAV, M4A, OGG, FLAC, AAC.",
                        ext_lower
                    ),
                    None,
                ));
            }
        } else if detect_audio_format(&path_buf)? == AudioFormat::Unknown {
            return Err(CommandError::new(
                "AUDIO_UNSUPPORTED_FORMAT",
                "Audio file is missing a supported extension (.mp3, .wav, .m4a, .ogg, .flac, .aac).",
                None,
            ));
        }

        if fs_meta.len() == 0 {
            return Err(CommandError::new(
                "AUDIO_EMPTY",
                "Audio file is empty (0 bytes).",
                None,
            ));
        }

        let mut metadata = read_audio_metadata(&path_buf)?;
        let should_transcode =
            is_macos && needs_macos_wav_transcode(original_ext.as_deref(), metadata.format);

        let mut final_path = path_buf.clone();
        let mut final_file_path_str = raw_path;
        let mut final_file_name = path_buf
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "recording.wav".to_string());

        if should_transcode {
            let out_dir = transcode_dir
                .or_else(|| path_buf.parent().map(Path::to_path_buf))
                .unwrap_or_else(std::env::temp_dir);
            std::fs::create_dir_all(&out_dir)?;
            let audio_id = Uuid::new_v4();
            let stem = path_buf
                .file_stem()
                .and_then(|s| s.to_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("recording");
            let wav_name = format!("{}.wav", stem);
            let wav_dest = out_dir.join(format!("{}_{}", audio_id, wav_name));
            convert_audio_file_to_wav_atomic(&path_buf, &wav_dest)?;
            metadata = read_audio_metadata(&wav_dest)?;
            final_file_path_str = wav_dest.to_string_lossy().to_string();
            final_file_name = wav_name;
            final_path = wav_dest;
        }

        let sha256 =
            speaking_core::storage::cache::compute_file_sha256(&final_path).unwrap_or_default();
        let duration_ms = if metadata.duration_secs.is_finite() && metadata.duration_secs > 0.0 {
            (metadata.duration_secs * 1000.0).round() as u64
        } else {
            0
        };

        Ok(ImportAudioResponse {
            id: Uuid::new_v4(),
            file_name: final_file_name,
            format: format!("{:?}", metadata.format),
            duration_ms,
            sample_rate: metadata.sample_rate,
            channels: metadata.channels,
            file_size_bytes: metadata.file_size_bytes,
            sha256,
            created_at: Utc::now(),
            file_path: final_file_path_str,
        })
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("Audio import task failed: {}", e), None))?
}

/// 1. `import_audio`: Validates and probes input audio on disk, returning normalized metadata + `filePath`.
#[tauri::command]
pub async fn import_audio(
    file_path: Option<String>,
    path: Option<String>,
    state: State<'_, AppState>,
) -> Result<ImportAudioResponse, CommandError> {
    let raw_path = file_path
        .or(path)
        .ok_or_else(|| CommandError::new("AUDIO_INVALID_INPUT", "Missing filePath parameter", None))?;

    import_audio_with_options(
        raw_path,
        Some(state.audio_dir.clone()),
        cfg!(target_os = "macos"),
    )
    .await
}

/// 1b. `import_audio_bytes`: Accepts Tauri v2 raw binary `InvokeBody::Raw` bytes + `x-file-name` header
/// (zero JSON serialization overhead for large 25+ MB MP3/WAV files), persists into `audio_dir`,
/// probes metadata, and returns metadata + local `filePath`.
#[tauri::command]
pub async fn import_audio_bytes(
    request: tauri::ipc::Request<'_>,
    state: State<'_, AppState>,
) -> Result<ImportAudioBytesResponse, CommandError> {
    let raw_bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.as_slice(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err(CommandError::new(
                "AUDIO_INVALID_INPUT",
                "import_audio_bytes requires a raw binary Uint8Array/ArrayBuffer IPC body with an x-file-name header.",
                None,
            ));
        }
    };

    let file_name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode_utf8)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "recording.wav".to_string());

    import_audio_bytes_inner(file_name, raw_bytes, &state).await
}

/// 2. `start_transcription`: Enqueues a real offline Whisper ASR transcription job or returns cached transcript.
#[tauri::command]
pub async fn start_transcription(
    audio_path: Option<String>,
    file_path: Option<String>,
    audio_id: Option<Uuid>,
    model: Option<String>,
    session_id: Option<Uuid>,
    options: Option<StartTranscriptionOptions>,
    state: State<'_, AppState>,
) -> Result<StartTranscriptionResponse, CommandError> {
    let model_search_dirs = state.resolve_model_search_dirs();
    start_transcription_with_model_dirs(
        audio_path,
        file_path,
        audio_id,
        model,
        session_id,
        options,
        &state,
        model_search_dirs,
    )
    .await
}

/// 3. `get_transcription_status`: Returns current progress and state of an active job.
#[tauri::command]
pub async fn get_transcription_status(
    job_id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<TranscriptionStatusResponse, CommandError> {
    let id = job_id.ok_or_else(|| {
        CommandError::new("INVALID_ARGUMENT", "Missing jobId parameter", None)
    })?;

    let job = state.job_manager.get_job(id).await.map_err(CommandError::from)?;
    let runtime = state.job_runtime.read().await.get(&id).cloned();

    let (status_str, error_str) = match &job.state {
        JobState::Queued => ("Queued", None),
        JobState::Running { .. } => ("Running", None),
        JobState::Completed => ("Completed", None),
        JobState::Failed { error } => ("Failed", Some(error.clone())),
        JobState::Cancelled => ("Cancelled", None),
    };

    let (progress, stage, message, updated_at) = match (&job.state, runtime.as_ref().and_then(|r| r.latest_progress.as_ref())) {
        (JobState::Running { .. }, Some(latest)) => (
            latest.progress,
            latest.stage.clone(),
            latest.message.clone(),
            latest.updated_at,
        ),
        _ => (
            job.progress.progress,
            job.progress.stage,
            job.progress.message,
            job.progress.updated_at,
        ),
    };

    let transcript_id = if let Some(tid) = runtime.as_ref().and_then(|r| r.transcript_id) {
        Some(tid)
    } else if let Some(sid) = runtime.as_ref().and_then(|r| r.session_id).or(job.session_id) {
        let db = state.database.clone();
        tokio::task::spawn_blocking(move || {
            db.get_transcript_by_session(sid)
                .ok()
                .flatten()
                .map(|t| t.id)
        })
        .await
        .ok()
        .flatten()
    } else {
        None
    };

    Ok(TranscriptionStatusResponse {
        job_id: job.id,
        status: status_str.to_string(),
        progress,
        stage,
        message,
        transcript_id,
        error: error_str,
        updated_at,
    })
}

/// 4. `cancel_transcription`: Cooperatively cancels an in-progress transcription job.
#[tauri::command]
pub async fn cancel_transcription(
    job_id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let id = job_id.ok_or_else(|| {
        CommandError::new("INVALID_ARGUMENT", "Missing jobId parameter", None)
    })?;

    state.job_manager.cancel_job(id).await.map_err(CommandError::from)
}

/// 5. `get_transcript`: Retrieves a full versioned transcript by ID or session ID.
#[tauri::command]
pub async fn get_transcript(
    session_id: Option<Uuid>,
    transcript_id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<Transcript, CommandError> {
    resolve_transcript_inner(session_id, transcript_id, &state).await
}

/// 6. `get_full_script`: Formats transcript into continuous Full Script reading view (Mode 1).
#[tauri::command]
pub async fn get_full_script(
    session_id: Option<Uuid>,
    transcript_id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<FullScriptResponse, CommandError> {
    let transcript = resolve_transcript_inner(session_id, transcript_id, &state).await?;

    let sentences = transcript
        .sentences
        .iter()
        .enumerate()
        .map(|(idx, s)| FullScriptSentencePayload {
            index: idx,
            id: s.id,
            text: s.text.clone(),
            start_ms: s.start_ms,
            end_ms: s.end_ms,
            word_count: s.words.len(),
        })
        .collect();

    let total_duration_ms = transcript.sentences.last().map(|s| s.end_ms).unwrap_or(0);

    Ok(FullScriptResponse {
        transcript_id: transcript.id,
        full_text: transcript.full_text,
        sentences,
        total_duration_ms,
    })
}

/// Core testable implementation of `get_timeline` (Mode 2 Timeline view).
pub async fn get_timeline_inner(
    session_id: Option<Uuid>,
    transcript_id: Option<Uuid>,
    state: &AppState,
) -> Result<TimelineResponse, CommandError> {
    let transcript = resolve_transcript_inner(session_id, transcript_id, state).await?;
    let timeline = core_generate_timeline(&transcript);

    let blocks = timeline
        .segments
        .iter()
        .enumerate()
        .map(|(idx, seg)| {
            let start_sec = seg.start_ms / 1000;
            let end_sec = seg.end_ms / 1000;
            let formatted_time = format!(
                "[{:02}:{:02} - {:02}:{:02}]",
                start_sec / 60,
                start_sec % 60,
                end_sec / 60,
                end_sec % 60
            );

            let words = seg
                .words
                .iter()
                .map(|w| TimelineWordPayload {
                    id: w.id.to_string(),
                    text: w.text.clone(),
                    punctuated_text: w.punctuated_text.clone(),
                    start_ms: w.start_ms,
                    end_ms: w.end_ms,
                    confidence: w.confidence,
                })
                .collect();

            TimelineBlockPayload {
                block_index: idx,
                formatted_time,
                start_ms: seg.start_ms,
                end_ms: seg.end_ms,
                text: seg.text.clone(),
                words,
                is_silence: seg.is_silence,
            }
        })
        .collect();

    Ok(TimelineResponse {
        transcript_id: transcript.id,
        blocks,
        total_duration_ms: timeline.total_duration_ms,
    })
}

/// Core testable implementation of `get_word_at_time`.
pub async fn get_word_at_time_inner(
    session_id: Option<Uuid>,
    transcript_id: Option<Uuid>,
    time_ms: u64,
    state: &AppState,
) -> Result<WordAtTimeResponse, CommandError> {
    let transcript = resolve_transcript_inner(session_id, transcript_id, state).await?;
    let lookup = core_lookup_at_time(&transcript, time_ms);

    let current_word = lookup.word.as_ref().map(|w| {
        let index = lookup.word_index.unwrap_or(0);
        CurrentWordPayload {
            index,
            id: w.id,
            text: w.text.clone(),
            punctuated_text: w.punctuated_text.clone(),
            start_ms: w.start_ms,
            end_ms: w.end_ms,
            confidence: w.confidence,
            status: if w.is_user_edited {
                "UserEdited".to_string()
            } else {
                "AcousticAligned".to_string()
            },
        }
    });

    let current_segment_index = lookup.sentence_index;

    let current_sentence = lookup.sentence.as_ref().map(|s| {
        let index = lookup.sentence_index.unwrap_or(0);
        CurrentSentencePayload {
            index,
            id: s.id,
            text: s.text.clone(),
            start_ms: s.start_ms,
            end_ms: s.end_ms,
        }
    });

    let next_word_start_ms = current_word
        .as_ref()
        .and_then(|cw| transcript.words.get(cw.index + 1).map(|w| w.start_ms));

    Ok(WordAtTimeResponse {
        time_ms,
        is_silence: lookup.is_in_silence,
        current_word,
        current_sentence,
        current_segment_index,
        next_word_start_ms,
    })
}

/// 7. `get_timeline`: Formats transcript into timestamped Timeline block view (Mode 2).
#[tauri::command]
pub async fn get_timeline(
    session_id: Option<Uuid>,
    transcript_id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<TimelineResponse, CommandError> {
    get_timeline_inner(session_id, transcript_id, &state).await
}

/// 8. `get_word_at_time`: High-speed O(log N) binary search lookup for active word at playback time.
#[tauri::command]
pub async fn get_word_at_time(
    session_id: Option<Uuid>,
    transcript_id: Option<Uuid>,
    time_ms: u64,
    state: State<'_, AppState>,
) -> Result<WordAtTimeResponse, CommandError> {
    get_word_at_time_inner(session_id, transcript_id, time_ms, &state).await
}

/// 9. `seek_to_word`: Returns exact start timestamp (ms) for a target word ID or index.
#[tauri::command]
pub async fn seek_to_word(
    session_id: Option<Uuid>,
    transcript_id: Option<Uuid>,
    word_id: Option<Uuid>,
    word_index: Option<usize>,
    state: State<'_, AppState>,
) -> Result<u64, CommandError> {
    let transcript = resolve_transcript_inner(session_id, transcript_id, &state).await?;

    if let Some(idx) = word_index {
        transcript
            .words
            .get(idx)
            .map(|w| w.start_ms)
            .ok_or_else(|| {
                CommandError::new(
                    "WORD_NOT_FOUND",
                    format!("Word index {} out of bounds (count: {})", idx, transcript.words.len()),
                    None,
                )
            })
    } else if let Some(id) = word_id {
        core_resolve_seek_target(&transcript, SeekTarget::Word(id)).map_err(CommandError::from)
    } else {
        Err(CommandError::new(
            "INVALID_ARGUMENT",
            "Either 'wordIndex' or 'wordId' must be provided",
            None,
        ))
    }
}

/// 10. `seek_to_sentence`: Returns exact start timestamp (ms) for a target sentence ID or index.
#[tauri::command]
pub async fn seek_to_sentence(
    session_id: Option<Uuid>,
    transcript_id: Option<Uuid>,
    sentence_id: Option<Uuid>,
    sentence_index: Option<usize>,
    state: State<'_, AppState>,
) -> Result<u64, CommandError> {
    let transcript = resolve_transcript_inner(session_id, transcript_id, &state).await?;

    if let Some(idx) = sentence_index {
        transcript
            .sentences
            .get(idx)
            .map(|s| s.start_ms)
            .ok_or_else(|| {
                CommandError::new(
                    "SENTENCE_NOT_FOUND",
                    format!("Sentence index {} out of bounds (count: {})", idx, transcript.sentences.len()),
                    None,
                )
            })
    } else if let Some(id) = sentence_id {
        core_resolve_seek_target(&transcript, SeekTarget::Sentence(id)).map_err(CommandError::from)
    } else {
        Err(CommandError::new(
            "INVALID_ARGUMENT",
            "Either 'sentenceIndex' or 'sentenceId' must be provided",
            None,
        ))
    }
}

/// Core testable implementation of path-based `import_document`.
pub async fn import_document_inner(
    resolved_path: String,
    session_id: Option<Uuid>,
    state: &AppState,
) -> Result<ImportDocumentResponse, CommandError> {
    ensure_not_updating(state)?;

    if resolved_path.trim().is_empty() {
        return Err(CommandError::new(
            "INVALID_ARGUMENT",
            "Missing filePath parameter",
            None,
        ));
    }

    let document_manager = state.document_manager.clone();
    let meta = tokio::task::spawn_blocking(move || {
        document_manager
            .import_document(&resolved_path, session_id)
            .map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", format!("Document import task failed: {}", e), None))??;

    let page_count = meta.page_count.unwrap_or(1);
    let paragraph_count = page_count.max(1) * 4;

    Ok(ImportDocumentResponse {
        id: meta.id,
        session_id: meta.session_id,
        file_name: meta.original_filename,
        file_type: format!("{:?}", meta.format),
        mime_type: meta.mime_type,
        file_size_bytes: meta.file_size_bytes,
        file_hash: meta.file_hash,
        page_count,
        paragraph_count,
        storage_path: meta.stored_filename,
        created_at: meta.created_at,
    })
}

/// 11. `import_document`: Validates, stores, and registers an IELTS question document (PDF/DOCX/TXT).
#[tauri::command]
pub async fn import_document(
    file_path: Option<String>,
    path: Option<String>,
    session_id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<ImportDocumentResponse, CommandError> {
    ensure_not_updating(&state)?;

    let resolved_path = file_path
        .or(path)
        .ok_or_else(|| CommandError::new("INVALID_ARGUMENT", "Missing filePath parameter", None))?;

    import_document_inner(resolved_path, session_id, &state).await
}

/// 11b. `import_document_bytes`: Accepts Tauri v2 raw binary `InvokeBody::Raw` bytes +
/// `x-file-name` (percent-encoded UTF-8) and optional `x-session-id` headers, validates & persists
/// the DOCX/PDF/TXT document into managed SQLite + disk storage, returning `DocumentMetadata`.
#[tauri::command]
pub async fn import_document_bytes(
    request: tauri::ipc::Request<'_>,
    state: State<'_, AppState>,
) -> Result<DocumentMetadata, CommandError> {
    let raw_bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.as_slice(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err(CommandError::new(
                "DOCUMENT_INVALID_FORMAT",
                "import_document_bytes requires a raw binary Uint8Array/ArrayBuffer IPC body with an x-file-name header.",
                None,
            ));
        }
    };

    let file_name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode_utf8)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "document".to_string());

    let session_id = match request
        .headers()
        .get("x-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw_sid) => {
            let parsed = Uuid::parse_str(raw_sid).map_err(|_| {
                CommandError::new(
                    "INVALID_ARGUMENT",
                    format!("Invalid x-session-id UUID header: '{}'", raw_sid),
                    None,
                )
            })?;
            Some(parsed)
        }
        None => None,
    };

    import_document_bytes_inner(file_name, raw_bytes, session_id, &state).await
}

/// 11c. `attach_document_to_session`: Associates an already-persisted document with a learning session.
#[tauri::command]
pub async fn attach_document_to_session(
    document_id: Uuid,
    session_id: Uuid,
    state: State<'_, AppState>,
) -> Result<DocumentMetadata, CommandError> {
    attach_document_to_session_inner(document_id, session_id, &state).await
}

/// 12. `get_document_metadata`: Retrieves metadata and page/word counts for a stored document.
#[tauri::command]
pub async fn get_document_metadata(
    document_id: Option<Uuid>,
    id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<ImportDocumentResponse, CommandError> {
    let target_id = document_id
        .or(id)
        .ok_or_else(|| CommandError::new("INVALID_ARGUMENT", "Missing documentId parameter", None))?;

    let document_manager = state.document_manager.clone();
    let meta = tokio::task::spawn_blocking(move || {
        document_manager
            .get_document_metadata(target_id)
            .map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))??;

    let page_count = meta.page_count.unwrap_or(1);
    let paragraph_count = page_count.max(1) * 4;

    Ok(ImportDocumentResponse {
        id: meta.id,
        session_id: meta.session_id,
        file_name: meta.original_filename,
        file_type: format!("{:?}", meta.format),
        mime_type: meta.mime_type,
        file_size_bytes: meta.file_size_bytes,
        file_hash: meta.file_hash,
        page_count,
        paragraph_count,
        storage_path: meta.stored_filename,
        created_at: meta.created_at,
    })
}

/// Core testable implementation of `read_document_content`.
pub async fn read_document_content_inner(
    document_id: Uuid,
    state: &AppState,
) -> Result<Vec<u8>, CommandError> {
    let document_manager = state.document_manager.clone();
    tokio::task::spawn_blocking(move || {
        document_manager
            .read_document_bytes(document_id)
            .map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// Core testable implementation of `save_document_bytes`.
pub async fn save_document_bytes_inner(
    document_id: Uuid,
    bytes: Vec<u8>,
    summary: Option<String>,
    state: &AppState,
) -> Result<DocumentMetadata, CommandError> {
    ensure_not_updating(state)?;

    let document_manager = state.document_manager.clone();
    tokio::task::spawn_blocking(move || {
        document_manager
            .save_document_bytes(document_id, &bytes, summary.as_deref())
            .map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// Reads raw binary bytes of a document via Tauri v2 raw binary `Response`
/// (zero JSON array serialization overhead for large PDF/DOCX files).
#[tauri::command]
pub async fn read_document_content(
    document_id: Uuid,
    state: State<'_, AppState>,
) -> Result<tauri::ipc::Response, CommandError> {
    let bytes = read_document_content_inner(document_id, &state).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Reads document text content as a UTF-8 string (specifically for TXT IELTS prompt files).
#[tauri::command]
pub async fn read_document_text(
    document_id: Uuid,
    state: State<'_, AppState>,
) -> Result<String, CommandError> {
    let document_manager = state.document_manager.clone();
    tokio::task::spawn_blocking(move || {
        document_manager
            .read_document_text(document_id)
            .map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// Saves updated text content to a document, recording a new revision and updating metadata.
#[tauri::command]
pub async fn save_document_text(
    document_id: Uuid,
    content: String,
    summary: Option<String>,
    state: State<'_, AppState>,
) -> Result<DocumentMetadata, CommandError> {
    ensure_not_updating(&state)?;

    let document_manager = state.document_manager.clone();
    tokio::task::spawn_blocking(move || {
        document_manager
            .save_document_text(document_id, &content, summary.as_deref())
            .map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// Saves updated raw bytes to a document via Tauri v2 raw binary `InvokeBody::Raw`,
/// reading `x-document-id` (required UUID) and optional percent-encoded `x-summary` headers.
#[tauri::command]
pub async fn save_document_bytes(
    request: tauri::ipc::Request<'_>,
    state: State<'_, AppState>,
) -> Result<DocumentMetadata, CommandError> {
    ensure_not_updating(&state)?;

    let raw_bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err(CommandError::new(
                "DOCUMENT_INVALID_FORMAT",
                "save_document_bytes requires a raw binary Uint8Array/ArrayBuffer IPC body with an x-document-id header.",
                None,
            ));
        }
    };

    let raw_doc_id = request
        .headers()
        .get("x-document-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CommandError::new(
                "INVALID_ARGUMENT",
                "Missing required x-document-id header for save_document_bytes.",
                None,
            )
        })?;

    let document_id = Uuid::parse_str(raw_doc_id).map_err(|_| {
        CommandError::new(
            "INVALID_ARGUMENT",
            format!("Invalid x-document-id UUID header: '{}'", raw_doc_id),
            None,
        )
    })?;

    let summary = request
        .headers()
        .get("x-summary")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode_utf8)
        .filter(|s| !s.is_empty());

    save_document_bytes_inner(document_id, raw_bytes, summary, &state).await
}

/// Retrieves all annotations (highlights, freetext, pen drawings) for a document.
#[tauri::command]
pub async fn get_document_annotations(
    document_id: Uuid,
    state: State<'_, AppState>,
) -> Result<Vec<DocumentAnnotation>, CommandError> {
    let document_manager = state.document_manager.clone();
    tokio::task::spawn_blocking(move || {
        document_manager
            .get_document_annotations(document_id)
            .map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// Saves or updates annotations for a document, returning the complete current list.
#[tauri::command]
pub async fn save_document_annotations(
    document_id: Uuid,
    annotations: Vec<DocumentAnnotationInput>,
    state: State<'_, AppState>,
) -> Result<Vec<DocumentAnnotation>, CommandError> {
    ensure_not_updating(&state)?;

    let document_manager = state.document_manager.clone();
    tokio::task::spawn_blocking(move || {
        document_manager
            .save_document_annotations(document_id, &annotations)
            .map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// Deletes a document from both local storage and database.
#[tauri::command]
pub async fn delete_document(
    document_id: Uuid,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    ensure_not_updating(&state)?;

    let document_manager = state.document_manager.clone();
    tokio::task::spawn_blocking(move || {
        document_manager
            .delete_document(document_id)
            .map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// Lists all documents associated with a learning session.
#[tauri::command]
pub async fn list_documents_for_session(
    session_id: Uuid,
    state: State<'_, AppState>,
) -> Result<Vec<DocumentMetadata>, CommandError> {
    let document_manager = state.document_manager.clone();
    tokio::task::spawn_blocking(move || {
        document_manager
            .list_documents_for_session(session_id)
            .map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// 13. `list_learning_sessions`: Lists all persisted learning study sessions.
#[tauri::command]
pub async fn list_learning_sessions(
    state: State<'_, AppState>,
) -> Result<Vec<LearningSession>, CommandError> {
    let database = state.database.clone();
    tokio::task::spawn_blocking(move || database.list_sessions().map_err(CommandError::from))
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// 14. `save_learning_session`: Persists or updates a session associating audio, transcript, and documents.
#[tauri::command]
pub async fn save_learning_session(
    session: LearningSession,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    ensure_not_updating(&state)?;

    let database = state.database.clone();
    tokio::task::spawn_blocking(move || database.save_session(&session).map_err(CommandError::from))
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// 15. `delete_learning_session`: Deletes a study session and unlinks associated assets.
#[tauri::command]
pub async fn delete_learning_session(
    session_id: Option<Uuid>,
    id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    ensure_not_updating(&state)?;

    let target_id = session_id
        .or(id)
        .ok_or_else(|| CommandError::new("INVALID_ARGUMENT", "Missing sessionId parameter", None))?;

    let database = state.database.clone();
    tokio::task::spawn_blocking(move || {
        database
            .delete_session(target_id)
            .map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// 16. `export_transcript`: Exports transcript in standard format (`txt`, `json`, `srt`, `vtt`).
#[tauri::command]
pub async fn export_transcript(
    session_id: Option<Uuid>,
    transcript_id: Option<Uuid>,
    format: ExportFormat,
    output_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<ExportTranscriptResponse, CommandError> {
    if output_path.is_some() {
        ensure_not_updating(&state)?;
    }

    let transcript = resolve_transcript_inner(session_id, transcript_id, &state).await?;
    let path_for_write = output_path.clone();

    let (content, bytes_written) = tokio::task::spawn_blocking(move || {
        let content = core_export_transcript(&transcript, format).map_err(CommandError::from)?;
        let bytes_written = content.len();
        if let Some(ref path_str) = path_for_write {
            std::fs::write(path_str, &content).map_err(CommandError::from)?;
        }
        Ok::<_, CommandError>((content, bytes_written))
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))??;

    Ok(ExportTranscriptResponse {
        success: true,
        format,
        output_path,
        bytes_written,
        content: Some(content),
    })
}

// ============================================================================
// Translation Payloads & Commands (OPUS-MT EN-VI INT8)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranslationResponse {
    pub original_text: String,
    pub normalized_text: String,
    pub translated_text: String,
    pub model_name: String,
    pub latency_ms: u64,
    pub cached: bool,
    pub idioms_detected: Vec<speaking_core::models::translation::IdiomMatch>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTranslationResponse {
    pub session_id: Uuid,
    pub sentences: Vec<speaking_core::models::translation::TranslatedSentence>,
    pub total_sentences: usize,
    pub cached_sentences: usize,
    pub duration_ms: u64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatusResponse {
    pub whisper_loaded: bool,
    pub translation_loaded: bool,
    pub whisper_model: Option<String>,
    pub translation_model: Option<String>,
    #[serde(default)]
    pub models_dir: String,
    #[serde(default)]
    pub whisper_models_found: Vec<String>,
    #[serde(default)]
    pub translation_available: bool,
}

/// Core testable implementation of `translate_text` running CPU-bound inference off the async runtime.
pub async fn translate_text_inner(
    text: String,
    options: Option<speaking_core::models::translation::TranslationOptions>,
    state: &AppState,
) -> Result<TranslationResponse, CommandError> {
    use speaking_core::translation::TranslationEngine;

    let opts = options.unwrap_or_default();
    let model_name = opts
        .model
        .clone()
        .unwrap_or_else(|| "opus-mt-en-vi-int8".to_string());

    let translation_engine = state.translation_engine.clone();
    let app_dir = state.app_dir.clone();
    let resource_dir = state.resource_dir.clone();
    let database = state.database.clone();
    let (task_res, is_loaded) = tokio::task::spawn_blocking(move || {
        refresh_translation_engine_blocking(
            &translation_engine,
            &app_dir,
            resource_dir.as_deref(),
            &database,
        );
        let engine = translation_engine.engine();
        let res = engine.translate(&text, &opts);
        let loaded = translation_engine.is_loaded();
        (res, loaded)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?;

    if is_loaded {
        state.resource_manager.on_translation_loaded(&model_name).await;
    }

    let res = task_res.map_err(CommandError::from)?;

    Ok(TranslationResponse {
        original_text: res.original_text,
        normalized_text: res.normalized_text,
        translated_text: res.translated_text,
        model_name: res.model_name,
        latency_ms: res.latency_ms,
        cached: res.cached,
        idioms_detected: res.idioms_detected,
    })
}

/// Core testable implementation of `translate_transcript` running CPU-bound inference off the async runtime.
pub async fn translate_transcript_inner(
    session_id: Uuid,
    options: Option<speaking_core::models::translation::TranslationOptions>,
    state: &AppState,
) -> Result<TranscriptTranslationResponse, CommandError> {
    use speaking_core::translation::TranslationEngine;

    ensure_not_updating(state)?;

    let start_time = std::time::Instant::now();
    let opts = options.unwrap_or_default();
    let model_name = opts
        .model
        .clone()
        .unwrap_or_else(|| "opus-mt-en-vi-int8".to_string());

    let transcript = resolve_transcript_inner(Some(session_id), None, state).await?;
    let translation_engine = state.translation_engine.clone();
    let app_dir = state.app_dir.clone();
    let resource_dir = state.resource_dir.clone();
    let database = state.database.clone();
    let sentences = transcript.sentences;

    let (task_res, is_loaded) = tokio::task::spawn_blocking(move || {
        refresh_translation_engine_blocking(
            &translation_engine,
            &app_dir,
            resource_dir.as_deref(),
            &database,
        );
        let engine = translation_engine.engine();
        let mut translated_sentences = Vec::with_capacity(sentences.len());
        let mut cached_count = 0usize;
        let mut db_records = Vec::with_capacity(sentences.len());

        for (idx, sentence) in sentences.into_iter().enumerate() {
            let res = match engine.translate(&sentence.text, &opts) {
                Ok(r) => r,
                Err(err) => {
                    return (
                        Err(CommandError::from(err)),
                        translation_engine.is_loaded(),
                    );
                }
            };
            if res.cached {
                cached_count += 1;
            }

            db_records.push((idx, sentence.text.clone(), res.translated_text.clone()));

            translated_sentences.push(speaking_core::models::translation::TranslatedSentence {
                sentence_index: idx,
                start_time: sentence.start_ms as f64 / 1000.0,
                end_time: sentence.end_ms as f64 / 1000.0,
                original_text: sentence.text,
                translated_text: res.translated_text,
                idioms: res.idioms_detected,
            });
        }

        (
            Ok::<_, CommandError>((translated_sentences, cached_count, db_records)),
            translation_engine.is_loaded(),
        )
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?;

    if is_loaded {
        state.resource_manager.on_translation_loaded(&model_name).await;
    }

    let (translated_sentences, cached_count, db_records) = task_res?;
    let total_sentences = translated_sentences.len();

    let save_db = state.database.clone();
    let sid_str = session_id.to_string();
    let _ = tokio::task::spawn_blocking(move || {
        save_db.save_transcript_translations(&sid_str, &db_records)
    })
    .await;

    Ok(TranscriptTranslationResponse {
        session_id,
        total_sentences,
        cached_sentences: cached_count,
        sentences: translated_sentences,
        duration_ms: start_time.elapsed().as_millis() as u64,
        created_at: chrono::Utc::now().to_rfc3339(),
    })
}

/// 17. `translate_text`: Translates English text to Vietnamese using offline OPUS-MT INT8.
#[tauri::command]
pub async fn translate_text(
    text: String,
    options: Option<speaking_core::models::translation::TranslationOptions>,
    state: State<'_, AppState>,
) -> Result<TranslationResponse, CommandError> {
    translate_text_inner(text, options, &state).await
}

/// 18. `translate_transcript`: Translates all sentences of a study session transcript.
#[tauri::command]
pub async fn translate_transcript(
    session_id: Uuid,
    options: Option<speaking_core::models::translation::TranslationOptions>,
    state: State<'_, AppState>,
) -> Result<TranscriptTranslationResponse, CommandError> {
    translate_transcript_inner(session_id, options, &state).await
}

/// Core testable implementation of `get_transcript_translation`, hydrating sentence timestamps from the session's `Transcript`.
pub async fn get_transcript_translation_inner(
    session_id: Uuid,
    state: &AppState,
) -> Result<Option<TranscriptTranslationResponse>, CommandError> {
    let database = state.database.clone();
    let sid_str = session_id.to_string();

    let (rows, transcript) = tokio::task::spawn_blocking(move || {
        let rows = database
            .get_transcript_translations(&sid_str)
            .map_err(CommandError::from)?;
        let transcript = if rows.is_empty() {
            None
        } else {
            database.get_transcript_by_session(session_id).ok().flatten()
        };
        Ok::<_, CommandError>((rows, transcript))
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))??;

    if rows.is_empty() {
        return Ok(None);
    }

    let normalizer = speaking_core::translation::TranslationNormalizer::new();
    let sentences = rows
        .into_iter()
        .map(|(idx, src, trans)| {
            let idioms = normalizer.detect_idioms(&src);
            let (start_time, end_time) = transcript
                .as_ref()
                .and_then(|t| t.sentences.get(idx))
                .map(|s| (s.start_ms as f64 / 1000.0, s.end_ms as f64 / 1000.0))
                .unwrap_or((0.0, 0.0));
            speaking_core::models::translation::TranslatedSentence {
                sentence_index: idx,
                start_time,
                end_time,
                original_text: src,
                translated_text: trans,
                idioms,
            }
        })
        .collect::<Vec<_>>();

    let total = sentences.len();
    Ok(Some(TranscriptTranslationResponse {
        session_id,
        sentences,
        total_sentences: total,
        cached_sentences: total,
        duration_ms: 0,
        created_at: chrono::Utc::now().to_rfc3339(),
    }))
}

/// 19. `get_transcript_translation`: Retrieves cached sentence translations for a session.
#[tauri::command]
pub async fn get_transcript_translation(
    session_id: Uuid,
    state: State<'_, AppState>,
) -> Result<Option<TranscriptTranslationResponse>, CommandError> {
    get_transcript_translation_inner(session_id, &state).await
}

/// 20. `unload_translation_model`: Frees OPUS-MT ONNX models from RAM to reclaim memory.
#[tauri::command]
pub async fn unload_translation_model(
    state: State<'_, AppState>,
) -> Result<bool, CommandError> {
    let translation_engine = state.translation_engine.clone();
    tokio::task::spawn_blocking(move || {
        translation_engine.unload();
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?;
    state.resource_manager.on_translation_unloaded().await;
    Ok(true)
}

/// Core testable implementation of `unload_transcription_model` guarded against active jobs.
pub async fn unload_transcription_model_inner(state: &AppState) -> Result<bool, CommandError> {
    if state.job_manager.active_job_count().await > 0 {
        return Ok(false);
    }
    state.resource_manager.on_whisper_unloaded().await;
    Ok(true)
}

/// 21. `unload_transcription_model`: Frees Whisper context status when no transcription job is active.
#[tauri::command]
pub async fn unload_transcription_model(
    state: State<'_, AppState>,
) -> Result<bool, CommandError> {
    unload_transcription_model_inner(&state).await
}

fn collect_downloaded_whisper_models(search_dirs: &[PathBuf]) -> Vec<String> {
    let mut found = Vec::new();
    for dir in search_dirs {
        let manager = ModelManager::new(dir);
        for cfg in manager.list_available_models() {
            if cfg.is_downloaded && Path::new(&cfg.model_path).is_file() {
                if let Some(name) = Path::new(&cfg.model_path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(ToString::to_string)
                {
                    if !found.contains(&name) {
                        found.push(name);
                    }
                }
            }
        }
    }
    found
}

/// Core testable implementation of `get_model_status`.
pub async fn get_model_status_inner(
    state: &AppState,
) -> Result<ModelStatusResponse, CommandError> {
    let search_dirs = state.resolve_model_search_dirs();
    let translation_engine = state.translation_engine.clone();
    let app_dir = state.app_dir.clone();
    let resource_dir = state.resource_dir.clone();
    let database = state.database.clone();

    let (whisper_models_found, opus_files_present) = tokio::task::spawn_blocking(move || {
        refresh_translation_engine_blocking(
            &translation_engine,
            &app_dir,
            resource_dir.as_deref(),
            &database,
        );
        let found = collect_downloaded_whisper_models(&search_dirs);
        let opus_ok = AppState::has_required_opus_files(&translation_engine.current_models_dir());
        (found, opus_ok)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?;

    let status = state.resource_manager.get_memory_status().await;
    let models_dir = state.app_dir.join("models").to_string_lossy().to_string();
    let translation_available = status.translation_loaded || opus_files_present;

    Ok(ModelStatusResponse {
        whisper_loaded: status.whisper_loaded,
        translation_loaded: status.translation_loaded,
        whisper_model: status.whisper_model,
        translation_model: status.translation_model,
        models_dir,
        whisper_models_found,
        translation_available,
    })
}

/// 22. `get_model_status`: Returns current RAM status and disk availability of Whisper and OPUS-MT models.
#[tauri::command]
pub async fn get_model_status(
    state: State<'_, AppState>,
) -> Result<ModelStatusResponse, CommandError> {
    get_model_status_inner(&state).await
}

/// 23. `clear_translation_cache`: Clears all cached translations in the SQLite database.
#[tauri::command]
pub async fn clear_translation_cache(
    state: State<'_, AppState>,
) -> Result<usize, CommandError> {
    ensure_not_updating(&state)?;

    let database = state.database.clone();
    tokio::task::spawn_blocking(move || {
        database
            .clear_translation_cache()
            .map_err(CommandError::from)
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

/// 24. `preload_translation_model`: Eagerly warms up OPUS-MT ONNX models into RAM ahead of time,
/// re-resolving candidate directories first so weights dropped into `<app_dir>/models/opus-mt-en-vi`
/// after startup are detected without restarting.
#[tauri::command]
pub async fn preload_translation_model(
    state: State<'_, AppState>,
) -> Result<bool, CommandError> {
    ensure_not_updating(&state)?;

    let translation_engine = state.translation_engine.clone();
    let app_dir = state.app_dir.clone();
    let resource_dir = state.resource_dir.clone();
    let database = state.database.clone();

    let res = tokio::task::spawn_blocking(move || {
        refresh_translation_engine_blocking(
            &translation_engine,
            &app_dir,
            resource_dir.as_deref(),
            &database,
        );
        let engine = translation_engine.engine();
        engine.preload()
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?;

    res.map_err(CommandError::from)?;
    state.resource_manager.on_translation_loaded("opus-mt-en-vi-int8").await;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_map_inference_progress_bounds_and_monotonicity() {
        assert!((map_inference_progress(-0.5) - 0.25).abs() < 1e-6);
        assert!((map_inference_progress(0.0) - 0.25).abs() < 1e-6);
        assert!((map_inference_progress(0.5) - 0.575).abs() < 1e-6);
        assert!((map_inference_progress(1.0) - 0.90).abs() < 1e-6);
        assert!((map_inference_progress(1.5) - 0.90).abs() < 1e-6);
        assert!((map_inference_progress(f32::NAN) - 0.25).abs() < 1e-6);
    }

    #[test]
    fn test_enable_dtw_options_produce_distinct_cache_hashes() {
        let opts_default = Some(StartTranscriptionOptions::default());
        let opts_dtw_false = Some(StartTranscriptionOptions {
            enable_dtw: Some(false),
            ..Default::default()
        });
        let opts_dtw_true = Some(StartTranscriptionOptions {
            enable_dtw: Some(true),
            ..Default::default()
        });

        assert_ne!(
            compute_transcription_settings_hash(&opts_default),
            compute_transcription_settings_hash(&opts_dtw_false)
        );
        assert_ne!(
            compute_transcription_settings_hash(&opts_dtw_true),
            compute_transcription_settings_hash(&opts_dtw_false)
        );
    }
}



//! Tauri 2 IPC commands mapping frontend calls to speaking-core domain services.
//! Implements strict serialization matching API_CONTRACT.md and FRONTEND_HANDOFF.md.

use crate::state::{AppState, JobRuntimeMeta};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use speaking_core::alignment::{align_words_with_options, AlignmentOptions, SpokenEnglishMode};
use speaking_core::audio::{decode_and_resample, detect_audio_format_from_bytes, read_audio_metadata};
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
use std::sync::atomic::{AtomicU32, Ordering};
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
    pub file_name: String,
    pub file_type: String,
    pub file_size_bytes: u64,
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

pub async fn resolve_transcript_inner(
    session_id: Option<Uuid>,
    transcript_id: Option<Uuid>,
    state: &AppState,
) -> Result<Transcript, CommandError> {
    if let Some(t_id) = transcript_id {
        state.database.get_transcript(t_id).map_err(CommandError::from)
    } else if let Some(s_id) = session_id {
        state
            .database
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
}

const ALLOWED_AUDIO_EXTENSIONS: &[&str] = &["mp3", "wav", "m4a", "ogg", "flac", "aac", "wave"];

/// Sanitizes an incoming audio filename from `<input type="file">` or drag-and-drop.
/// Returns `(display_name, safe_disk_filename)` after stripping path separators and validating extension.
fn sanitize_audio_file_name(raw_name: &str, bytes: &[u8]) -> Result<(String, String), CommandError> {
    let base = raw_name
        .rsplit(|c| c == '/' || c == '\\')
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

/// Core testable implementation of `import_audio_bytes`.
pub async fn import_audio_bytes_inner(
    file_name: String,
    bytes: &[u8],
    state: &AppState,
) -> Result<ImportAudioBytesResponse, CommandError> {
    if bytes.is_empty() {
        return Err(CommandError::new(
            "AUDIO_EMPTY",
            "Audio file is empty (0 bytes).",
            None,
        ));
    }

    let (display_name, safe_disk_name) = sanitize_audio_file_name(&file_name, bytes)?;

    std::fs::create_dir_all(&state.audio_dir)?;
    let audio_id = Uuid::new_v4();
    let saved_path = state.audio_dir.join(format!("{}_{}", audio_id, safe_disk_name));

    std::fs::write(&saved_path, bytes)?;

    let metadata = match read_audio_metadata(&saved_path) {
        Ok(meta) => meta,
        Err(err) => {
            let _ = std::fs::remove_file(&saved_path);
            return Err(CommandError::from(err));
        }
    };

    let sha256 = speaking_core::storage::cache::compute_file_sha256(&saved_path).unwrap_or_default();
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
}

/// Core testable implementation of `import_document_bytes`.
pub async fn import_document_bytes_inner(
    file_name: String,
    bytes: &[u8],
    session_id: Option<Uuid>,
    state: &AppState,
) -> Result<DocumentMetadata, CommandError> {
    if bytes.is_empty() {
        return Err(CommandError::new(
            "DOCUMENT_INVALID_FORMAT",
            "Document file is empty (0 bytes).",
            None,
        ));
    }

    let clean_name = file_name
        .rsplit(|c| c == '/' || c == '\\')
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

    state
        .document_manager
        .import_document_bytes(&effective_name, bytes, session_id)
        .map_err(CommandError::from)
}

/// Core testable implementation of `attach_document_to_session`.
pub async fn attach_document_to_session_inner(
    document_id: Uuid,
    session_id: Uuid,
    state: &AppState,
) -> Result<DocumentMetadata, CommandError> {
    let mut meta = state
        .document_manager
        .get_document_metadata(document_id)
        .map_err(CommandError::from)?;

    meta.session_id = Some(session_id);
    state
        .database
        .save_document_metadata(&meta)
        .map_err(CommandError::from)?;
    state
        .document_manager
        .associate_session(document_id, session_id)
        .map_err(CommandError::from)?;

    Ok(meta)
}

/// Alignment/DTW schema version mixed into `transcript_cache` settings hashes so pre-DTW
/// cached transcripts are automatically invalidated on re-transcription.
pub const TRANSCRIPT_ALIGNMENT_CACHE_VERSION: &str = "align_v2_dtw";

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
    let model_name = options
        .as_ref()
        .and_then(|o| o.model.clone())
        .or(model)
        .unwrap_or_else(|| "base.en".to_string());

    let target_path = if let Some(p) = audio_path.or(file_path) {
        p
    } else if let Some(sid) = session_id {
        if let Ok(session) = state.database.get_session(sid) {
            session.audio_file_path.unwrap_or_default()
        } else {
            String::new()
        }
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

    let hash_path = target_path.clone();
    let precomputed_audio_hash = tokio::task::spawn_blocking(move || {
        speaking_core::storage::cache::compute_file_sha256(&hash_path).ok()
    })
    .await
    .ok()
    .flatten();

    // Deterministic caching check: sha256 + model + settings
    if let Some(ref audio_hash) = precomputed_audio_hash {
        let cache_key = speaking_core::models::storage::CacheKey::new(
            audio_hash,
            &model_name,
            &settings_hash,
        );

        if let Ok(Some(mut cached_transcript)) = state.database.get_cached_transcript(&cache_key) {
            let needs_persist = match session_id {
                Some(sid) if cached_transcript.session_id != Some(sid) => {
                    cached_transcript.id = Uuid::new_v4();
                    cached_transcript.session_id = Some(sid);
                    cached_transcript.updated_at = Utc::now();
                    true
                }
                _ => state.database.get_transcript(cached_transcript.id).is_err(),
            };

            if needs_persist {
                let _ = state.database.save_transcript(&cached_transcript);
            }

            return Ok(StartTranscriptionResponse {
                job_id: Uuid::new_v4(),
                status: "Completed".to_string(),
                is_cached: true,
                transcript_id: Some(cached_transcript.id),
            });
        }
    }

    let database = state.database.clone();
    let resource_manager = state.resource_manager.clone();
    let job_runtime = state.job_runtime.clone();
    let worker_audio_path = target_path.clone();
    let worker_model_name = model_name.clone();
    let worker_options = options.clone();
    let worker_settings_hash = settings_hash.clone();
    let worker_audio_hash = precomputed_audio_hash;

    let job_id = state
        .job_manager
        .submit_custom_job(target_path, move |cancel_flag, progress_tx, job_id| {
            Box::pin(async move {
                let record_progress = |runtime: &Arc<tokio::sync::RwLock<std::collections::HashMap<Uuid, JobRuntimeMeta>>>,
                                       tx: &tokio::sync::broadcast::Sender<JobProgress>,
                                       progress_val: f32,
                                       stage: &str,
                                       message: String| {
                    let runtime = runtime.clone();
                    let tx = tx.clone();
                    let stage_str = stage.to_string();
                    async move {
                        let progress_evt = JobProgress {
                            job_id,
                            progress: progress_val,
                            stage: stage_str,
                            message: Some(message),
                            updated_at: Utc::now(),
                        };
                        {
                            let mut guard = runtime.write().await;
                            let entry = guard.entry(job_id).or_default();
                            entry.session_id = session_id;
                            entry.latest_progress = Some(progress_evt.clone());
                        }
                        let _ = tx.send(progress_evt);
                    }
                };

                if cancel_flag.load(Ordering::SeqCst) {
                    return Ok(());
                }

                // Verify audio file exists before decoding
                if !Path::new(&worker_audio_path).is_file() {
                    return Err(format!("Audio file not found on disk: {}", worker_audio_path));
                }

                // 1. Locate a real local Whisper GGML `.bin` model on disk
                let requested_kind = parse_whisper_model_kind(&worker_model_name);
                let (resolved_dir, resolved_model_path, resolved_kind) =
                    match find_local_whisper_model(&model_search_dirs, &requested_kind) {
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
                let loaded_model_label = resolved_kind.to_string();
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
                    let hash = match worker_audio_hash {
                        Some(h) if !h.is_empty() => h,
                        _ => speaking_core::storage::cache::compute_file_sha256(&decode_path)
                            .unwrap_or_default(),
                    };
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

                let decode_res = decode_join
                    .map_err(|e| format!("Audio decoding task failed: {}", e))?;
                let model_res = model_join
                    .map_err(|e| format!("Whisper model loading task failed: {}", e))?;

                let (pcm, audio_hash, engine) = match (decode_res, model_res) {
                    (Ok(decoded), Ok(engine)) => (decoded.0, decoded.1, engine),
                    (Err(audio_err), Ok(engine)) => {
                        drop(engine);
                        return Err(format!("Failed to decode audio file: {}", audio_err));
                    }
                    (Ok(_), Err(model_err)) => {
                        return Err(format!("Failed to load Whisper model: {}", model_err));
                    }
                    (Err(audio_err), Err(_)) => {
                        return Err(format!("Failed to decode audio file: {}", audio_err));
                    }
                };

                if cancel_flag.load(Ordering::SeqCst) {
                    drop(engine);
                    return Ok(());
                }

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

                let last_pct = Arc::new(AtomicU32::new(25));
                let cb_runtime = job_runtime.clone();
                let cb_tx = progress_tx.clone();
                let cb_cancel = cancel_flag.clone();
                let cb_model_label = loaded_model_label.clone();
                let progress_cb: Arc<dyn Fn(f32) + Send + Sync> = Arc::new(move |raw_p: f32| {
                    if cb_cancel.load(Ordering::SeqCst) {
                        return;
                    }
                    let mapped = map_inference_progress(raw_p);
                    let pct = (mapped * 100.0).round() as u32;
                    let prev = last_pct.fetch_max(pct, Ordering::SeqCst);
                    if pct <= prev {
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

                    {
                        let mut guard = cb_runtime.blocking_write();
                        let entry = guard.entry(job_id).or_default();
                        entry.session_id = session_id;
                        entry.latest_progress = Some(progress_evt.clone());
                    }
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
                    Err(e) => {
                        return Err(format!("Whisper inference task failed: {}", e));
                    }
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

                let words = align_words_with_options(&transcription_result.segments, &align_options)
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

                // 6. Persist transcript & populate deterministic SQLite cache
                database
                    .save_transcript(&transcript)
                    .map_err(|e| format!("Failed to save transcript to SQLite: {}", e))?;

                if !audio_hash.is_empty() {
                    let cache_key = speaking_core::models::storage::CacheKey::new(
                        &audio_hash,
                        &worker_model_name,
                        &worker_settings_hash,
                    );
                    let _ = database.cache_transcript_direct(&cache_key, &transcript);
                }

                {
                    let mut guard = job_runtime.write().await;
                    let entry = guard.entry(job_id).or_default();
                    entry.session_id = session_id;
                    entry.transcript_id = Some(transcript.id);
                }

                Ok(())
            })
        })
        .await
        .map_err(CommandError::from)?;

    {
        let mut guard = state.job_runtime.write().await;
        let entry = guard.entry(job_id).or_default();
        entry.session_id = session_id;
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

/// 1. `import_audio`: Validates and decodes input audio, returning normalized metadata.
#[tauri::command]
pub async fn import_audio(
    file_path: Option<String>,
    path: Option<String>,
) -> Result<ImportAudioResponse, CommandError> {
    let raw_path = file_path
        .or(path)
        .ok_or_else(|| CommandError::new("AUDIO_INVALID_INPUT", "Missing filePath parameter", None))?;

    let path_buf = PathBuf::from(&raw_path);
    let metadata = read_audio_metadata(&path_buf)?;

    let file_name = path_buf
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("recording.wav")
        .to_string();

    let sha256 = speaking_core::storage::cache::compute_file_sha256(&path_buf).unwrap_or_default();
    let duration_ms = (metadata.duration_secs * 1000.0).round() as u64;

    Ok(ImportAudioResponse {
        id: Uuid::new_v4(),
        file_name,
        format: format!("{:?}", metadata.format),
        duration_ms,
        sample_rate: metadata.sample_rate,
        channels: metadata.channels,
        file_size_bytes: metadata.file_size_bytes,
        sha256,
        created_at: Utc::now(),
    })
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
        state.database.get_transcript_by_session(sid).ok().flatten().map(|t| t.id)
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
        let index = transcript.words.iter().position(|tw| tw.id == w.id).unwrap_or(0);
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

    let current_segment_index = lookup.sentence.as_ref().and_then(|s| {
        transcript.sentences.iter().position(|ts| ts.id == s.id)
    });

    let current_sentence = lookup.sentence.as_ref().map(|s| {
        let index = transcript.sentences.iter().position(|ts| ts.id == s.id).unwrap_or(0);
        CurrentSentencePayload {
            index,
            id: s.id,
            text: s.text.clone(),
            start_ms: s.start_ms,
            end_ms: s.end_ms,
        }
    });

    let next_word_start_ms = current_word.as_ref().and_then(|cw| {
        transcript.words.get(cw.index + 1).map(|w| w.start_ms)
    });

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

/// 11. `import_document`: Validates, stores, and registers an IELTS question document (PDF/DOCX/TXT).
#[tauri::command]
pub async fn import_document(
    file_path: Option<String>,
    path: Option<String>,
    session_id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<ImportDocumentResponse, CommandError> {
    let resolved_path = file_path
        .or(path)
        .ok_or_else(|| CommandError::new("INVALID_ARGUMENT", "Missing filePath parameter", None))?;

    let meta = state
        .document_manager
        .import_document(&resolved_path, session_id)
        .map_err(CommandError::from)?;

    let page_count = meta.page_count.unwrap_or(1);
    let paragraph_count = page_count.max(1) * 4;

    Ok(ImportDocumentResponse {
        id: meta.id,
        file_name: meta.original_filename,
        file_type: format!("{:?}", meta.format),
        file_size_bytes: meta.file_size_bytes,
        page_count,
        paragraph_count,
        storage_path: meta.stored_filename,
        created_at: meta.created_at,
    })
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

    let meta = state
        .document_manager
        .get_document_metadata(target_id)
        .map_err(CommandError::from)?;

    let page_count = meta.page_count.unwrap_or(1);
    let paragraph_count = page_count.max(1) * 4;

    Ok(ImportDocumentResponse {
        id: meta.id,
        file_name: meta.original_filename,
        file_type: format!("{:?}", meta.format),
        file_size_bytes: meta.file_size_bytes,
        page_count,
        paragraph_count,
        storage_path: meta.stored_filename,
        created_at: meta.created_at,
    })
}

/// Reads raw binary bytes of a document (for PDF rendering in pdfjs-dist or DOCX in docx-preview).
#[tauri::command]
pub async fn read_document_content(
    document_id: Uuid,
    state: State<'_, AppState>,
) -> Result<Vec<u8>, String> {
    state
        .document_manager
        .read_document_bytes(document_id)
        .map_err(|e| e.to_string())
}

/// Reads document text content as a UTF-8 string (specifically for TXT IELTS prompt files).
#[tauri::command]
pub async fn read_document_text(
    document_id: Uuid,
    state: State<'_, AppState>,
) -> Result<String, String> {
    state
        .document_manager
        .read_document_text(document_id)
        .map_err(|e| e.to_string())
}

/// Saves updated text content to a document, recording a new revision and updating metadata.
#[tauri::command]
pub async fn save_document_text(
    document_id: Uuid,
    content: String,
    summary: Option<String>,
    state: State<'_, AppState>,
) -> Result<DocumentMetadata, String> {
    state
        .document_manager
        .save_document_text(document_id, &content, summary.as_deref())
        .map_err(|e| e.to_string())
}

/// Saves updated raw bytes to a document, recording a new revision and updating metadata.
#[tauri::command]
pub async fn save_document_bytes(
    document_id: Uuid,
    bytes: Vec<u8>,
    summary: Option<String>,
    state: State<'_, AppState>,
) -> Result<DocumentMetadata, String> {
    state
        .document_manager
        .save_document_bytes(document_id, &bytes, summary.as_deref())
        .map_err(|e| e.to_string())
}

/// Retrieves all annotations (highlights, freetext, pen drawings) for a document.
#[tauri::command]
pub async fn get_document_annotations(
    document_id: Uuid,
    state: State<'_, AppState>,
) -> Result<Vec<DocumentAnnotation>, String> {
    state
        .document_manager
        .get_document_annotations(document_id)
        .map_err(|e| e.to_string())
}

/// Saves or updates annotations for a document, returning the complete current list.
#[tauri::command]
pub async fn save_document_annotations(
    document_id: Uuid,
    annotations: Vec<DocumentAnnotationInput>,
    state: State<'_, AppState>,
) -> Result<Vec<DocumentAnnotation>, String> {
    state
        .document_manager
        .save_document_annotations(document_id, &annotations)
        .map_err(|e| e.to_string())
}

/// Deletes a document from both local storage and database.
#[tauri::command]
pub async fn delete_document(
    document_id: Uuid,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .document_manager
        .delete_document(document_id)
        .map_err(|e| e.to_string())
}

/// Lists all documents associated with a learning session.
#[tauri::command]
pub async fn list_documents_for_session(
    session_id: Uuid,
    state: State<'_, AppState>,
) -> Result<Vec<DocumentMetadata>, String> {
    state
        .document_manager
        .list_documents_for_session(session_id)
        .map_err(|e| e.to_string())
}

/// 13. `list_learning_sessions`: Lists all persisted learning study sessions.
#[tauri::command]
pub async fn list_learning_sessions(
    state: State<'_, AppState>,
) -> Result<Vec<LearningSession>, CommandError> {
    state.database.list_sessions().map_err(CommandError::from)
}

/// 14. `save_learning_session`: Persists or updates a session associating audio, transcript, and documents.
#[tauri::command]
pub async fn save_learning_session(
    session: LearningSession,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    state.database.save_session(&session).map_err(CommandError::from)
}

/// 15. `delete_learning_session`: Deletes a study session and unlinks associated assets.
#[tauri::command]
pub async fn delete_learning_session(
    session_id: Option<Uuid>,
    id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let target_id = session_id
        .or(id)
        .ok_or_else(|| CommandError::new("INVALID_ARGUMENT", "Missing sessionId parameter", None))?;

    state.database.delete_session(target_id).map_err(CommandError::from)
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
    let transcript = resolve_transcript_inner(session_id, transcript_id, &state).await?;
    let content = core_export_transcript(&transcript, format).map_err(CommandError::from)?;
    let bytes_written = content.as_bytes().len();

    if let Some(ref path_str) = output_path {
        std::fs::write(path_str, &content).map_err(CommandError::from)?;
    }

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

    let engine = state.translation_engine.clone();
    let task_res = tokio::task::spawn_blocking(move || engine.translate(&text, &opts))
        .await
        .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?;

    if state.translation_engine.is_loaded() {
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

    let start_time = std::time::Instant::now();
    let opts = options.unwrap_or_default();
    let model_name = opts
        .model
        .clone()
        .unwrap_or_else(|| "opus-mt-en-vi-int8".to_string());

    let transcript = resolve_transcript_inner(Some(session_id), None, state).await?;
    let engine = state.translation_engine.clone();
    let sentences = transcript.sentences;

    let task_res = tokio::task::spawn_blocking(move || {
        let mut translated_sentences = Vec::with_capacity(sentences.len());
        let mut cached_count = 0usize;
        let mut db_records = Vec::with_capacity(sentences.len());

        for (idx, sentence) in sentences.into_iter().enumerate() {
            let res = engine
                .translate(&sentence.text, &opts)
                .map_err(CommandError::from)?;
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

        Ok::<_, CommandError>((translated_sentences, cached_count, db_records))
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?;

    if state.translation_engine.is_loaded() {
        state.resource_manager.on_translation_loaded(&model_name).await;
    }

    let (translated_sentences, cached_count, db_records) = task_res?;
    let total_sentences = translated_sentences.len();

    let _ = state
        .database
        .save_transcript_translations(&session_id.to_string(), &db_records);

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

/// 19. `get_transcript_translation`: Retrieves cached sentence translations for a session.
#[tauri::command]
pub async fn get_transcript_translation(
    session_id: Uuid,
    state: State<'_, AppState>,
) -> Result<Option<TranscriptTranslationResponse>, CommandError> {
    let rows = state.database.get_transcript_translations(&session_id.to_string())
        .map_err(CommandError::from)?;

    if rows.is_empty() {
        return Ok(None);
    }

    let normalizer = speaking_core::translation::TranslationNormalizer::new();
    let sentences = rows
        .into_iter()
        .map(|(idx, src, trans)| {
            let idioms = normalizer.detect_idioms(&src);
            speaking_core::models::translation::TranslatedSentence {
                sentence_index: idx,
                start_time: 0.0,
                end_time: 0.0,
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

/// 20. `unload_translation_model`: Frees OPUS-MT ONNX models from RAM to reclaim memory.
#[tauri::command]
pub async fn unload_translation_model(
    state: State<'_, AppState>,
) -> Result<bool, CommandError> {
    state.translation_engine.unload();
    state.resource_manager.on_translation_unloaded().await;
    Ok(true)
}

/// 21. `unload_transcription_model`: Frees Whisper context from RAM.
#[tauri::command]
pub async fn unload_transcription_model(
    state: State<'_, AppState>,
) -> Result<bool, CommandError> {
    state.resource_manager.on_whisper_unloaded().await;
    Ok(true)
}

/// 22. `get_model_status`: Returns current RAM status of Whisper and OPUS-MT models.
#[tauri::command]
pub async fn get_model_status(
    state: State<'_, AppState>,
) -> Result<ModelStatusResponse, CommandError> {
    let status = state.resource_manager.get_memory_status().await;
    Ok(ModelStatusResponse {
        whisper_loaded: status.whisper_loaded,
        translation_loaded: status.translation_loaded,
        whisper_model: status.whisper_model,
        translation_model: status.translation_model,
    })
}

/// 23. `clear_translation_cache`: Clears all cached translations in the SQLite database.
#[tauri::command]
pub async fn clear_translation_cache(
    state: State<'_, AppState>,
) -> Result<usize, CommandError> {
    state.database.clear_translation_cache().map_err(CommandError::from)
}

/// 24. `preload_translation_model`: Eagerly warms up OPUS-MT ONNX models into RAM ahead of time.
#[tauri::command]
pub async fn preload_translation_model(
    state: State<'_, AppState>,
) -> Result<bool, CommandError> {
    let engine = state.translation_engine.clone();
    let res = tokio::task::spawn_blocking(move || {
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



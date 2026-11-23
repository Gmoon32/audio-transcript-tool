//! Tauri 2 IPC commands mapping frontend calls to speaking-core domain services.
//! Implements strict serialization matching API_CONTRACT.md and FRONTEND_HANDOFF.md.

use crate::state::AppState;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use speaking_core::audio::read_audio_metadata;
use speaking_core::models::documents::{DocumentAnnotation, DocumentAnnotationInput, DocumentMetadata};
use speaking_core::models::jobs::JobState;
use speaking_core::models::storage::LearningSession;
use speaking_core::models::transcript::{ExportFormat, SeekTarget, Transcript};
use speaking_core::transcript::{
    export_transcript as core_export_transcript, generate_timeline as core_generate_timeline,
    lookup_at_time as core_lookup_at_time, resolve_seek_target as core_resolve_seek_target,
};
use std::path::PathBuf;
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

// ============================================================================
// 16 Tauri 2 IPC Command Implementations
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

/// 2. `start_transcription`: Enqueues an offline ASR transcription job or returns cached transcript.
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

    if target_path.is_empty() {
        return Err(CommandError::new(
            "AUDIO_NOT_FOUND",
            "No audio path or valid session specified for transcription",
            None,
        ));
    }

    // Deterministic caching check: sha256 + model + settings
    if let Ok(audio_hash) = speaking_core::storage::cache::compute_file_sha256(&target_path) {
        let settings_hash = speaking_core::storage::cache::compute_settings_hash(&options).unwrap_or_default();
        let cache_key = speaking_core::models::storage::CacheKey::new(
            &audio_hash,
            &model_name,
            &settings_hash,
        );

        if let Ok(Some(cached_transcript)) = state.database.get_cached_transcript(&cache_key) {
            return Ok(StartTranscriptionResponse {
                job_id: Uuid::new_v4(),
                status: "Completed".to_string(),
                is_cached: true,
                transcript_id: Some(cached_transcript.id),
            });
        }
    }

    let job_id = state
        .job_manager
        .submit_transcription_job(target_path, model_name, session_id)
        .await
        .map_err(CommandError::from)?;

    Ok(StartTranscriptionResponse {
        job_id,
        status: "Queued".to_string(),
        is_cached: false,
        transcript_id: None,
    })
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

    let (status_str, error_str) = match &job.state {
        JobState::Queued => ("Queued", None),
        JobState::Running { .. } => ("Running", None),
        JobState::Completed => ("Completed", None),
        JobState::Failed { error } => ("Failed", Some(error.clone())),
        JobState::Cancelled => ("Cancelled", None),
    };

    let transcript_id = if let Some(sid) = job.session_id {
        state.database.get_transcript_by_session(sid).ok().flatten().map(|t| t.id)
    } else {
        None
    };

    Ok(TranscriptionStatusResponse {
        job_id: job.id,
        status: status_str.to_string(),
        progress: job.progress.progress,
        stage: job.progress.stage,
        message: job.progress.message,
        transcript_id,
        error: error_str,
        updated_at: job.progress.updated_at,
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

/// 7. `get_timeline`: Formats transcript into timestamped Timeline block view (Mode 2).
#[tauri::command]
pub async fn get_timeline(
    session_id: Option<Uuid>,
    transcript_id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<TimelineResponse, CommandError> {
    let transcript = resolve_transcript_inner(session_id, transcript_id, &state).await?;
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

/// 8. `get_word_at_time`: High-speed O(log N) binary search lookup for active word at playback time.
#[tauri::command]
pub async fn get_word_at_time(
    session_id: Option<Uuid>,
    transcript_id: Option<Uuid>,
    time_ms: u64,
    state: State<'_, AppState>,
) -> Result<WordAtTimeResponse, CommandError> {
    let transcript = resolve_transcript_inner(session_id, transcript_id, &state).await?;
    let lookup = core_lookup_at_time(&transcript, time_ms);

    let current_word = lookup.word.as_ref().map(|w| {
        let index = transcript.words.iter().position(|tw| tw.id == w.id).unwrap_or(0);
        CurrentWordPayload {
            index,
            id: w.id,
            text: w.text.clone(),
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

/// 17. `translate_text`: Translates English text to Vietnamese using offline OPUS-MT INT8.
#[tauri::command]
pub async fn translate_text(
    text: String,
    options: Option<speaking_core::models::translation::TranslationOptions>,
    state: State<'_, AppState>,
) -> Result<TranslationResponse, CommandError> {
    use speaking_core::translation::TranslationEngine;

    let opts = options.unwrap_or_default();
    let model_name = opts.model.clone().unwrap_or_else(|| "opus-mt-en-vi-int8".to_string());

    state.resource_manager.on_translation_loaded(&model_name).await;
    let res = state.translation_engine.translate(&text, &opts).map_err(CommandError::from)?;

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

/// 18. `translate_transcript`: Translates all sentences of a study session transcript.
#[tauri::command]
pub async fn translate_transcript(
    session_id: Uuid,
    options: Option<speaking_core::models::translation::TranslationOptions>,
    state: State<'_, AppState>,
) -> Result<TranscriptTranslationResponse, CommandError> {
    use speaking_core::translation::TranslationEngine;

    let start_time = std::time::Instant::now();
    let opts = options.unwrap_or_default();
    let model_name = opts.model.clone().unwrap_or_else(|| "opus-mt-en-vi-int8".to_string());

    let transcript = resolve_transcript_inner(Some(session_id), None, &state).await?;
    let mut translated_sentences = Vec::with_capacity(transcript.sentences.len());
    let mut cached_count = 0;
    let mut db_records = Vec::with_capacity(transcript.sentences.len());

    state.resource_manager.on_translation_loaded(&model_name).await;

    for (idx, sentence) in transcript.sentences.iter().enumerate() {
        let res = state.translation_engine.translate(&sentence.text, &opts).map_err(CommandError::from)?;
        if res.cached {
            cached_count += 1;
        }

        db_records.push((idx, sentence.text.clone(), res.translated_text.clone()));

        translated_sentences.push(speaking_core::models::translation::TranslatedSentence {
            sentence_index: idx,
            start_time: sentence.start_ms as f64 / 1000.0,
            end_time: sentence.end_ms as f64 / 1000.0,
            original_text: sentence.text.clone(),
            translated_text: res.translated_text,
            idioms: res.idioms_detected,
        });
    }

    let _ = state.database.save_transcript_translations(&session_id.to_string(), &db_records);

    Ok(TranscriptTranslationResponse {
        session_id,
        total_sentences: transcript.sentences.len(),
        cached_sentences: cached_count,
        sentences: translated_sentences,
        duration_ms: start_time.elapsed().as_millis() as u64,
        created_at: chrono::Utc::now().to_rfc3339(),
    })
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



//! Tauri 2 IPC commands mapping frontend calls to speaking-core domain services.

use crate::state::AppState;
use speaking_core::audio::read_audio_metadata;
use speaking_core::models::audio::AudioMetadata;
use speaking_core::models::documents::{DocumentAnnotation, DocumentAnnotationInput, DocumentMetadata};
use speaking_core::models::jobs::JobState;
use speaking_core::models::storage::LearningSession;
use speaking_core::models::transcript::{
    ExportFormat, FullScript, SeekTarget, Timeline, Transcript, WordLookupResult,
};
use speaking_core::transcript::{
    export_transcript as core_export_transcript, generate_full_script as core_generate_full_script,
    generate_timeline as core_generate_timeline, lookup_at_time as core_lookup_at_time,
    resolve_seek_target as core_resolve_seek_target,
};
use tauri::State;
use uuid::Uuid;

/// Imports and analyzes an audio file, returning format and duration metadata.
#[tauri::command]
pub async fn import_audio(path: String) -> Result<AudioMetadata, String> {
    read_audio_metadata(&path).map_err(|e| e.to_string())
}

/// Enqueues an asynchronous background transcription job.
#[tauri::command]
pub async fn start_transcription(
    audio_path: String,
    model: String,
    session_id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<Uuid, String> {
    state
        .job_manager
        .submit_transcription_job(audio_path, model, session_id)
        .await
        .map_err(|e| e.to_string())
}

/// Retrieves the current status and progress of a background transcription job.
#[tauri::command]
pub async fn get_transcription_status(
    job_id: Uuid,
    state: State<'_, AppState>,
) -> Result<JobState, String> {
    state
        .job_manager
        .get_job_status(job_id)
        .await
        .map_err(|e| e.to_string())
}

/// Cooperatively cancels an active or queued transcription job.
#[tauri::command]
pub async fn cancel_transcription(
    job_id: Uuid,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .job_manager
        .cancel_job(job_id)
        .await
        .map_err(|e| e.to_string())
}

/// Fetches the stored transcript associated with a learning session.
#[tauri::command]
pub async fn get_transcript(
    session_id: Uuid,
    state: State<'_, AppState>,
) -> Result<Transcript, String> {
    state
        .database
        .get_transcript_by_session(session_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Transcript for session '{}' not found", session_id))
}

/// Generates Mode 1 (Full Script) view for a session's transcript.
#[tauri::command]
pub async fn get_full_script(
    session_id: Uuid,
    state: State<'_, AppState>,
) -> Result<FullScript, String> {
    let transcript = get_transcript(session_id, state).await?;
    Ok(core_generate_full_script(&transcript))
}

/// Generates Mode 2 (Timeline) view with silence intervals for a session's transcript.
#[tauri::command]
pub async fn get_timeline(
    session_id: Uuid,
    state: State<'_, AppState>,
) -> Result<Timeline, String> {
    let transcript = get_transcript(session_id, state).await?;
    Ok(core_generate_timeline(&transcript))
}

/// Performs O(log N) binary search lookup of word/sentence/silence at playback time `time_ms`.
#[tauri::command]
pub async fn get_word_at_time(
    session_id: Uuid,
    time_ms: u64,
    state: State<'_, AppState>,
) -> Result<WordLookupResult, String> {
    let transcript = get_transcript(session_id, state).await?;
    Ok(core_lookup_at_time(&transcript, time_ms))
}

/// Resolves the playback timestamp for seeking to a specific word ID.
#[tauri::command]
pub async fn seek_to_word(
    session_id: Uuid,
    word_id: Uuid,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    let transcript = get_transcript(session_id, state).await?;
    core_resolve_seek_target(&transcript, SeekTarget::Word(word_id))
        .map_err(|e| e.to_string())
}

/// Resolves the playback timestamp for seeking to a specific sentence ID.
#[tauri::command]
pub async fn seek_to_sentence(
    session_id: Uuid,
    sentence_id: Uuid,
    state: State<'_, AppState>,
) -> Result<u64, String> {
    let transcript = get_transcript(session_id, state).await?;
    core_resolve_seek_target(&transcript, SeekTarget::Sentence(sentence_id))
        .map_err(|e| e.to_string())
}

/// Imports and validates an IELTS question document (PDF, DOCX, TXT) and stores it safely.
#[tauri::command]
pub async fn import_document(
    file_path: String,
    session_id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<DocumentMetadata, String> {
    state
        .document_manager
        .import_document(&file_path, session_id)
        .map_err(|e| e.to_string())
}

/// Retrieves stored metadata for an IELTS question document.
#[tauri::command]
pub async fn get_document_metadata(
    document_id: Uuid,
    state: State<'_, AppState>,
) -> Result<DocumentMetadata, String> {
    state
        .document_manager
        .get_document_metadata(document_id)
        .map_err(|e| e.to_string())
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

/// Lists all learning sessions in SQLite database.
#[tauri::command]
pub async fn list_learning_sessions(
    state: State<'_, AppState>,
) -> Result<Vec<LearningSession>, String> {
    state.database.list_sessions().map_err(|e| e.to_string())
}

/// Saves or updates a learning session in the database.
#[tauri::command]
pub async fn save_learning_session(
    session: LearningSession,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.database.save_session(&session).map_err(|e| e.to_string())
}

/// Deletes a learning session and its associated document references.
#[tauri::command]
pub async fn delete_learning_session(
    session_id: Uuid,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.database.delete_session(session_id).map_err(|e| e.to_string())
}

/// Exports a session's transcript into TXT, JSON, SRT, or VTT.
#[tauri::command]
pub async fn export_transcript(
    session_id: Uuid,
    format: ExportFormat,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let transcript = get_transcript(session_id, state).await?;
    core_export_transcript(&transcript, format).map_err(|e| e.to_string())
}

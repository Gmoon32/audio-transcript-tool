//! Typed backend events emitted by Tauri to the frontend.

use crate::commands::CommandErrorDetail;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use speaking_core::models::jobs::JobState;
use uuid::Uuid;

pub const EVENT_TRANSCRIPTION_PROGRESS: &str = "transcription://progress";
pub const EVENT_TRANSCRIPTION_PROGRESS_LEGACY: &str = "transcription-progress";
pub const EVENT_TRANSCRIPTION_STATE_CHANGED: &str = "transcription://state-changed";
pub const EVENT_TRANSCRIPTION_STATE_CHANGED_LEGACY: &str = "transcription-state-changed";
pub const EVENT_MODEL_STARTUP_PRELOAD_FINISHED: &str = "models://startup-preload-finished";
pub const EVENT_UPDATER_DOWNLOAD_PROGRESS: &str = "updater://download-progress";

/// Event payload for real-time transcription progress updates.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionProgressPayload {
    pub job_id: Uuid,
    pub progress: f32, // 0.0 to 1.0
    pub stage: String,
    pub message: Option<String>,
    pub updated_at: DateTime<Utc>,
}

/// Event payload for transcription job state transitions.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionStateChangedPayload {
    pub job_id: Uuid,
    pub state: JobState,
    pub timestamp: DateTime<Utc>,
}

/// Event payload for Rust-owned auto-updater download progress & terminal states.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterDownloadProgressPayload {
    pub download_id: Uuid,
    pub event: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_length: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chunk_length: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub downloaded_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<CommandErrorDetail>,
}

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Created,
    Transcribing,
    Transcribed,
    Completed,
    Archived,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LearningSession {
    pub id: Uuid,
    pub title: String,
    pub audio_file_path: Option<String>,
    pub audio_hash: Option<String>,
    pub document_ids: Vec<Uuid>,
    pub transcript_id: Option<Uuid>,
    pub status: SessionStatus,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub metadata: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct CacheKey {
    pub audio_hash: String,
    pub model_name: String,
    pub settings_hash: String,
}

impl CacheKey {
    pub fn new(audio_hash: impl Into<String>, model_name: impl Into<String>, settings_hash: impl Into<String>) -> Self {
        Self {
            audio_hash: audio_hash.into(),
            model_name: model_name.into(),
            settings_hash: settings_hash.into(),
        }
    }

    pub fn to_key_string(&self) -> String {
        format!("{}:{}:{}", self.audio_hash, self.model_name, self.settings_hash)
    }

    pub fn from_key_string(s: &str) -> Option<Self> {
        let parts: Vec<&str> = s.splitn(3, ':').collect();
        if parts.len() == 3 {
            Some(Self::new(parts[0], parts[1], parts[2]))
        } else {
            None
        }
    }
}

impl std::fmt::Display for CacheKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}:{}", self.audio_hash, self.model_name, self.settings_hash)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CacheEntry {
    pub cache_key: String,
    pub audio_hash: String,
    pub model_name: String,
    pub settings_hash: String,
    pub transcript_json: String,
    pub created_at: DateTime<Utc>,
}

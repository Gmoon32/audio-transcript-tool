use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TranscriptMode {
    RawAsr,
    UserCorrected,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Word {
    pub id: Uuid,
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub confidence: f32,
    pub is_user_edited: bool,
    pub punctuated_text: Option<String>,
}

impl Word {
    pub fn new(text: impl Into<String>, start_ms: u64, end_ms: u64, confidence: f32) -> Self {
        Self {
            id: Uuid::new_v4(),
            text: text.into(),
            start_ms,
            end_ms,
            confidence,
            is_user_edited: false,
            punctuated_text: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Sentence {
    pub id: Uuid,
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub words: Vec<Word>,
}

impl Sentence {
    pub fn new(text: impl Into<String>, start_ms: u64, end_ms: u64, words: Vec<Word>) -> Self {
        Self {
            id: Uuid::new_v4(),
            text: text.into(),
            start_ms,
            end_ms,
            words,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SilenceInterval {
    pub start_ms: u64,
    pub end_ms: u64,
    pub duration_ms: u64,
}

impl SilenceInterval {
    pub fn new(start_ms: u64, end_ms: u64) -> Self {
        Self {
            start_ms,
            end_ms,
            duration_ms: end_ms.saturating_sub(start_ms),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FullScript {
    pub text: String,
    pub sentences: Vec<Sentence>,
    pub word_count: usize,
    pub total_duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TimelineSegment {
    pub id: Uuid,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    pub words: Vec<Word>,
    pub is_silence: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Timeline {
    pub segments: Vec<TimelineSegment>,
    pub silences: Vec<SilenceInterval>,
    pub total_duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WordLookupResult {
    pub word: Option<Word>,
    pub word_index: Option<usize>,
    pub at_time_ms: u64,
    pub sentence: Option<Sentence>,
    pub sentence_index: Option<usize>,
    pub is_in_silence: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "target", content = "id")]
pub enum SeekTarget {
    Word(Uuid),
    Sentence(Uuid),
    Segment(Uuid),
    TimestampMs(u64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Txt,
    Json,
    Srt,
    Vtt,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Transcript {
    pub id: Uuid,
    pub session_id: Option<Uuid>,
    pub audio_hash: String,
    pub mode: TranscriptMode,
    pub language: String,
    pub full_text: String,
    pub words: Vec<Word>,
    pub sentences: Vec<Sentence>,
    pub version: u32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

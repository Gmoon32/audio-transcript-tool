use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelKind {
    TinyEn,
    BaseEn,
    SmallEn,
    MediumEn,
    Custom(String),
}

impl std::fmt::Display for ModelKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TinyEn => write!(f, "tiny.en"),
            Self::BaseEn => write!(f, "base.en"),
            Self::SmallEn => write!(f, "small.en"),
            Self::MediumEn => write!(f, "medium.en"),
            Self::Custom(name) => write!(f, "{}", name),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ModelConfig {
    pub kind: ModelKind,
    pub model_path: String,
    pub is_downloaded: bool,
    pub file_size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "status", content = "detail")]
pub enum ModelStatus {
    NotDownloaded,
    Ready,
    Loading,
    Error(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TranscriptionTask {
    Transcribe,
    Translate,
}

impl Default for TranscriptionTask {
    fn default() -> Self {
        Self::Transcribe
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranscriptionOptions {
    pub language: Option<String>,
    pub task: TranscriptionTask,
    pub temperature: Option<f32>,
    pub initial_prompt: Option<String>,
    pub word_timestamps: bool,
    pub speed_up: bool,
}

impl Default for TranscriptionOptions {
    fn default() -> Self {
        Self {
            language: Some("en".to_string()),
            task: TranscriptionTask::Transcribe,
            temperature: Some(0.0),
            initial_prompt: None,
            word_timestamps: true,
            speed_up: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RawToken {
    pub id: u32,
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub probability: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RawSegment {
    pub id: u32,
    pub seek: u32,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    pub tokens: Vec<RawToken>,
    pub avg_logprob: f32,
    pub no_speech_prob: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TranscriptionResult {
    pub text: String,
    pub segments: Vec<RawSegment>,
    pub language: Option<String>,
    pub duration_ms: u64,
}

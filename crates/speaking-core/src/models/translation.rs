use serde::{Deserialize, Serialize};

/// Configuration options for English → Vietnamese translation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranslationOptions {
    /// Target model identifier (default: "opus-mt-en-vi-int8").
    pub model: Option<String>,
    /// Number of intra-operator CPU threads (default: 1, max recommended: 2 for low-end hardware).
    pub intra_threads: Option<usize>,
    /// Maximum generated tokens per sentence (default: 128).
    pub max_tokens: Option<usize>,
    /// Whether to normalize informal spoken English reductions (e.g., "wanna" → "want to") (default: true).
    pub normalize_spoken_reductions: Option<bool>,
    /// Whether to detect and contextually adapt IELTS idioms and phrasal verbs (default: true).
    pub adapt_ielts_idioms: Option<bool>,
    /// Whether to check and write to the persistent SQLite translation cache (default: true).
    pub use_cache: Option<bool>,
}

impl Default for TranslationOptions {
    fn default() -> Self {
        Self {
            model: Some("opus-mt-en-vi-int8".to_string()),
            intra_threads: Some(1),
            max_tokens: Some(128),
            normalize_spoken_reductions: Some(true),
            adapt_ielts_idioms: Some(true),
            use_cache: Some(true),
        }
    }
}

/// Result of translating a single text segment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranslationResult {
    pub original_text: String,
    pub normalized_text: String,
    pub translated_text: String,
    pub model_name: String,
    pub latency_ms: u64,
    pub cached: bool,
    pub idioms_detected: Vec<IdiomMatch>,
}

/// An IELTS idiom or phrasal verb match detected in the source text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IdiomMatch {
    pub phrase: String,
    pub ielts_meaning: String,
    pub vietnamese_meaning: String,
}

/// Translated transcript for an entire learning session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranscriptTranslation {
    pub session_id: String,
    pub sentences: Vec<TranslatedSentence>,
    pub total_sentences: usize,
    pub cached_sentences: usize,
    pub duration_ms: u64,
    pub created_at: String,
}

/// Sentence-level translation with timing metadata.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranslatedSentence {
    pub sentence_index: usize,
    pub start_time: f64,
    pub end_time: f64,
    pub original_text: String,
    pub translated_text: String,
    pub idioms: Vec<IdiomMatch>,
}

/// Memory status of machine learning models in RAM.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelMemoryStatus {
    pub whisper_loaded: bool,
    pub translation_loaded: bool,
    pub whisper_model: Option<String>,
    pub translation_model: Option<String>,
}

/// Persistent SQLite cached translation record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CachedTranslation {
    pub source_hash: String,
    pub source_text: String,
    pub translated_text: String,
    pub model_name: String,
    pub metadata: Option<String>,
    pub created_at: String,
}

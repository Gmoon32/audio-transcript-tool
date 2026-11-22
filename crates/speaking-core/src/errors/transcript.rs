use thiserror::Error;

#[derive(Error, Debug)]
pub enum TranscriptError {
    #[error("Word not found with ID: {0}")]
    WordNotFound(uuid::Uuid),

    #[error("Sentence not found with ID: {0}")]
    SentenceNotFound(uuid::Uuid),

    #[error("Segment not found with ID: {0}")]
    SegmentNotFound(uuid::Uuid),

    #[error("Timestamp {0}ms is out of audio bounds (max: {1}ms)")]
    TimestampOutOfBounds(u64, u64),

    #[error("Export formatting error: {0}")]
    ExportError(String),

    #[error("Transcript serialization error: {0}")]
    SerializationError(#[from] serde_json::Error),

    #[error("Invalid transcript operation: {0}")]
    InvalidOperation(String),
}

use thiserror::Error;

#[derive(Error, Debug)]
pub enum TranscriptionError {
    #[error("Model file not found: {0}")]
    ModelNotFound(String),

    #[error("Failed to load or initialize Whisper model: {0}")]
    ModelLoadError(String),

    #[error("Transcription inference failed: {0}")]
    InferenceFailed(String),

    #[error("Monotonic timing alignment failed: {0}")]
    AlignmentFailed(String),

    #[error("Invalid audio buffer for transcription: {0}")]
    InvalidAudio(String),

    #[error("Transcription job was cancelled")]
    Cancelled,

    #[error("Internal engine error: {0}")]
    Internal(String),
}

#[derive(Error, Debug)]
pub enum AlignmentError {
    #[error("Non-monotonic timestamp detected at segment {index}: start {start_ms}ms > end {end_ms}ms")]
    NonMonotonic {
        index: usize,
        start_ms: u64,
        end_ms: u64,
    },

    #[error("Confidence score too low ({score:.3}) for alignment fallback")]
    LowConfidence { score: f32 },

    #[error("Alignment token reconstruction failed: {0}")]
    TokenReconstructionFailed(String),
}

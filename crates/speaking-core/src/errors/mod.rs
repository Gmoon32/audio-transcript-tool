pub mod audio;
pub mod jobs;
pub mod storage;
pub mod transcript;
pub mod transcription;
pub mod translation;

pub use audio::AudioError;
pub use jobs::JobError;
pub use storage::StorageError;
pub use transcript::TranscriptError;
pub use transcription::{AlignmentError, TranscriptionError};
pub use translation::TranslationError;

use thiserror::Error;

#[derive(Error, Debug)]
pub enum CoreError {
    #[error("Audio error: {0}")]
    Audio(#[from] AudioError),

    #[error("Transcription error: {0}")]
    Transcription(#[from] TranscriptionError),

    #[error("Alignment error: {0}")]
    Alignment(#[from] AlignmentError),

    #[error("Transcript error: {0}")]
    Transcript(#[from] TranscriptError),

    #[error("Storage error: {0}")]
    Storage(#[from] StorageError),

    #[error("Job error: {0}")]
    Job(#[from] JobError),

    #[error("Translation error: {0}")]
    Translation(#[from] TranslationError),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, CoreError>;

use thiserror::Error;

#[derive(Error, Debug)]
pub enum AudioError {
    #[error("Audio file not found: {0}")]
    FileNotFound(String),

    #[error("Failed to read audio file: {0}")]
    IoError(#[from] std::io::Error),

    #[error("Unsupported audio format or unrecognized container: {0}")]
    UnsupportedFormat(String),

    #[error("Failed to decode audio track: {0}")]
    DecodeError(String),

    #[error("Audio track contains no supported stream or is empty")]
    EmptyAudio,

    #[error("Audio resampling failed: {0}")]
    ResampleError(String),

    #[error("Invalid channel count ({0}), expected at least 1 channel")]
    InvalidChannelCount(u16),

    #[error("Internal audio processing error: {0}")]
    Internal(String),
}

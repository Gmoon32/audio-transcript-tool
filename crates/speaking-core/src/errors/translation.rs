use thiserror::Error;

#[derive(Error, Debug)]
pub enum TranslationError {
    #[error("ONNX Runtime error: {0}")]
    Ort(String),

    #[error("Tokenizer error: {0}")]
    Tokenizer(String),

    #[error("Model file not found: {0}")]
    ModelNotFound(String),

    #[error("Invalid input: {0}")]
    InvalidInput(String),

    #[error("Storage error: {0}")]
    Storage(#[from] crate::errors::StorageError),

    #[error("Resource manager error: {0}")]
    ResourceConflict(String),

    #[error("Internal error: {0}")]
    Internal(String),
}

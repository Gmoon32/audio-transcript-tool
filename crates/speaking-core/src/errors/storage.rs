use thiserror::Error;

#[derive(Error, Debug)]
pub enum StorageError {
    #[error("SQLite database error: {0}")]
    DatabaseError(#[from] rusqlite::Error),

    #[error("Database migration error: {0}")]
    MigrationError(String),

    #[error("Record not found: {0}")]
    NotFound(String),

    #[error("Cache miss for key: {0}")]
    CacheMiss(String),

    #[error("Document storage I/O error: {0}")]
    DocumentIo(#[from] std::io::Error),

    #[error("Invalid document file type or corruption: {0}")]
    InvalidDocument(String),

    #[error("Storage serialization error: {0}")]
    SerializationError(#[from] serde_json::Error),
}

//! IELTS question document handling (PDF, DOCX, TXT validation, storage, and metadata).
//! Owned by `@storage-dev`.

pub mod validator;

#[cfg(test)]
pub mod tests;

use crate::errors::StorageError;
use crate::models::documents::{
    DocumentAnnotation, DocumentAnnotationInput, DocumentFormat, DocumentMetadata, DocumentRevision,
};
use crate::storage::cache::compute_sha256;
use crate::storage::{atomic_replace_file, Database};
use chrono::Utc;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use uuid::Uuid;

/// Manages local storage, metadata validation, and retrieval of IELTS question documents.
pub struct DocumentManager {
    pub storage_dir: PathBuf,
    db: Arc<Database>,
}

impl DocumentManager {
    /// Creates a DocumentManager with an embedded SQLite database located at `storage_dir/documents.db`.
    pub fn new<P: AsRef<Path>>(storage_dir: P) -> Self {
        let storage_path = storage_dir.as_ref().to_path_buf();
        let _ = fs::create_dir_all(&storage_path);
        let _ = fs::create_dir_all(storage_path.join("documents"));

        let db_path = storage_path.join("documents.db");
        let db = Database::open(&db_path).unwrap_or_else(|_| {
            Database::open_in_memory().expect("in-memory database fallback")
        });

        Self {
            storage_dir: storage_path,
            db: Arc::new(db),
        }
    }

    /// Creates a DocumentManager sharing an existing `Database` instance.
    pub fn with_database<P: AsRef<Path>>(storage_dir: P, db: Arc<Database>) -> Self {
        let storage_path = storage_dir.as_ref().to_path_buf();
        let _ = fs::create_dir_all(&storage_path);
        let _ = fs::create_dir_all(storage_path.join("documents"));

        Self {
            storage_dir: storage_path,
            db,
        }
    }

    /// Creates an in-memory document manager for ephemeral testing.
    pub fn in_memory<P: AsRef<Path>>(storage_dir: P) -> Result<Self, StorageError> {
        let storage_path = storage_dir.as_ref().to_path_buf();
        fs::create_dir_all(&storage_path)?;
        fs::create_dir_all(storage_path.join("documents"))?;

        let db = Database::open_in_memory()?;
        Ok(Self {
            storage_dir: storage_path,
            db: Arc::new(db),
        })
    }

    /// Returns the root storage directory.
    pub fn storage_dir(&self) -> &Path {
        &self.storage_dir
    }

    /// Returns the documents subfolder where files are safely stored.
    pub fn documents_dir(&self) -> PathBuf {
        self.storage_dir.join("documents")
    }

    /// Access the underlying Database.
    pub fn database(&self) -> &Database {
        &self.db
    }

    /// Imports an IELTS question document from a local filesystem path.
    /// Performs format validation, computes SHA-256, copies to safe storage, and records metadata in SQLite.
    pub fn import_document<P: AsRef<Path>>(
        &self,
        file_path: P,
        session_id: Option<Uuid>,
    ) -> Result<DocumentMetadata, StorageError> {
        let path_ref = file_path.as_ref();
        let filename = path_ref
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "document".to_string());

        let file_meta = fs::metadata(path_ref).map_err(|e| {
            StorageError::DocumentIo(std::io::Error::new(
                e.kind(),
                format!("Failed to stat source document '{}': {}", path_ref.display(), e),
            ))
        })?;

        if file_meta.is_dir() || !file_meta.is_file() {
            return Err(StorageError::InvalidDocument(format!(
                "Cannot import folder '{}'. Please drop a PDF (.pdf), Word (.docx), or plain text (.txt, .md) file.",
                filename
            )));
        }

        let ext = path_ref
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase());

        if let Some(ref e) = ext {
            validator::validate_extension(e, &filename)?;
        }

        if file_meta.len() > validator::MAX_DOCUMENT_SIZE_BYTES as u64 {
            return Err(StorageError::InvalidDocument(format!(
                "Document '{}' exceeds maximum allowed size of 50 MB (got {:.2} MB).",
                filename,
                file_meta.len() as f64 / (1024.0 * 1024.0)
            )));
        }

        let bytes = fs::read(path_ref).map_err(|e| {
            StorageError::DocumentIo(std::io::Error::new(
                e.kind(),
                format!("Failed to read source document '{}': {}", path_ref.display(), e),
            ))
        })?;

        self.import_document_bytes(&filename, &bytes, session_id)
    }

    /// Imports document bytes directly.
    /// Validates file magic bytes (PDF, DOCX, TXT), sanitizes original filename to prevent path traversal,
    /// writes atomically to safe local storage, and inserts metadata in SQLite.
    pub fn import_document_bytes(
        &self,
        original_filename: &str,
        data: &[u8],
        session_id: Option<Uuid>,
    ) -> Result<DocumentMetadata, StorageError> {
        // 1. Validate format & extract metadata
        let (format, mime_type, page_count) =
            validator::detect_and_validate(data, Some(original_filename))?;

        // 2. Compute file hash and generate unique ID
        let file_hash = compute_sha256(data);
        let doc_id = Uuid::new_v4();

        // 3. Safe stored filename sanitization
        let sanitized = validator::sanitize_filename(original_filename);
        let stored_filename = format!("{}_{}", doc_id, sanitized);

        // 4. Atomic write to storage directory
        let docs_dir = self.documents_dir();
        fs::create_dir_all(&docs_dir)?;

        let temp_filename = format!("{}.tmp", Uuid::new_v4());
        let temp_path = docs_dir.join(&temp_filename);
        let dest_path = docs_dir.join(&stored_filename);

        if let Err(err) = fs::write(&temp_path, data) {
            let _ = fs::remove_file(&temp_path);
            return Err(StorageError::DocumentIo(err));
        }
        atomic_replace_file(&temp_path, &dest_path)?;

        // 5. Construct metadata object
        let metadata = DocumentMetadata {
            id: doc_id,
            session_id,
            original_filename: original_filename.to_string(),
            stored_filename,
            mime_type: mime_type.to_string(),
            format,
            file_size_bytes: data.len() as u64,
            file_hash,
            page_count,
            created_at: Utc::now(),
        };

        // 6. Persist metadata in database
        self.db.save_document_metadata(&metadata)?;

        // 7. If linked to a session, record in association table
        if let Some(sid) = session_id {
            let _ = self.db.associate_document_with_session(doc_id, sid);
        }

        Ok(metadata)
    }

    /// Ensures a stored filename is strictly a single normal filename component within the sandbox.
    fn validate_stored_filename(stored_filename: &str) -> Result<(), StorageError> {
        if stored_filename.is_empty()
            || stored_filename.contains('/')
            || stored_filename.contains('\\')
            || Path::new(stored_filename)
                .components()
                .any(|c| !matches!(c, std::path::Component::Normal(_)))
        {
            return Err(StorageError::InvalidDocument(
                "Document path escapes storage sandbox".into(),
            ));
        }
        Ok(())
    }

    /// Retrieves document metadata by UUID.
    pub fn get_document_metadata(&self, id: Uuid) -> Result<DocumentMetadata, StorageError> {
        self.db.get_document_metadata(id)
    }

    /// Resolves the absolute filesystem path of a stored document, failing closed on canonicalize errors.
    pub fn get_document_path(&self, id: Uuid) -> Result<PathBuf, StorageError> {
        let meta = self.get_document_metadata(id)?;
        Self::validate_stored_filename(&meta.stored_filename)?;
        let docs_dir = self.documents_dir();
        let path = docs_dir.join(&meta.stored_filename);

        let canon_dir = docs_dir.canonicalize()?;
        let canon_path = path.canonicalize().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                StorageError::NotFound(format!(
                    "Stored file for document {} ('{}') not found on disk",
                    id, meta.stored_filename
                ))
            } else {
                StorageError::DocumentIo(e)
            }
        })?;

        if !canon_path.starts_with(&canon_dir) {
            return Err(StorageError::InvalidDocument(
                "Document path escapes storage sandbox".into(),
            ));
        }

        Ok(path)
    }

    /// Reads document raw content bytes from safe storage.
    pub fn read_document_bytes(&self, id: Uuid) -> Result<Vec<u8>, StorageError> {
        let path = self.get_document_path(id)?;
        fs::read(&path).map_err(StorageError::DocumentIo)
    }

    /// Reads document text content (specifically for plain text .txt IELTS prompts).
    pub fn read_document_text(&self, id: Uuid) -> Result<String, StorageError> {
        let bytes = self.read_document_bytes(id)?;
        String::from_utf8(bytes).map_err(|e| {
            StorageError::InvalidDocument(format!("Document {} is not valid UTF-8 text: {}", id, e))
        })
    }

    /// Saves updated text content to a document, recording a new revision and updating metadata.
    pub fn save_document_text(
        &self,
        id: Uuid,
        content: &str,
        summary: Option<&str>,
    ) -> Result<DocumentMetadata, StorageError> {
        self.save_document_bytes(id, content.as_bytes(), summary)
    }

    /// Saves updated raw bytes to a document, recording a new revision and updating metadata.
    pub fn save_document_bytes(
        &self,
        id: Uuid,
        bytes: &[u8],
        summary: Option<&str>,
    ) -> Result<DocumentMetadata, StorageError> {
        if bytes.len() > validator::MAX_DOCUMENT_SIZE_BYTES {
            return Err(StorageError::InvalidDocument(format!(
                "Document exceeds maximum allowed size of 50 MB (got {:.2} MB).",
                bytes.len() as f64 / (1024.0 * 1024.0)
            )));
        }

        let mut meta = self.get_document_metadata(id)?;

        // Verify stored filename is strictly a single normal filename component (no path traversal)
        Self::validate_stored_filename(&meta.stored_filename)?;

        // Safe atomic write to documents directory
        let docs_dir = self.documents_dir();
        fs::create_dir_all(&docs_dir)?;

        let dest_path = docs_dir.join(&meta.stored_filename);
        let canon_dir = docs_dir.canonicalize()?;
        if dest_path.exists() {
            let canon_dest = dest_path.canonicalize()?;
            if !canon_dest.starts_with(&canon_dir) {
                return Err(StorageError::InvalidDocument(
                    "Document path escapes storage sandbox".into(),
                ));
            }
        } else if let Some(parent) = dest_path.parent() {
            let canon_parent = parent.canonicalize()?;
            if !canon_parent.starts_with(&canon_dir) {
                return Err(StorageError::InvalidDocument(
                    "Document path escapes storage sandbox".into(),
                ));
            }
        }

        let file_hash = compute_sha256(bytes);

        let temp_filename = format!("{}.tmp", Uuid::new_v4());
        let temp_path = docs_dir.join(&temp_filename);

        if let Err(err) = fs::write(&temp_path, bytes) {
            let _ = fs::remove_file(&temp_path);
            return Err(StorageError::DocumentIo(err));
        }
        atomic_replace_file(&temp_path, &dest_path)?;

        // Record revision history
        let next_rev = self.db.get_latest_revision_number(id)? + 1;
        let rev = DocumentRevision {
            id: Uuid::new_v4(),
            document_id: id,
            revision_number: next_rev,
            file_hash: file_hash.clone(),
            file_size_bytes: bytes.len() as u64,
            summary: summary.map(|s| s.to_string()),
            created_at: Utc::now(),
        };
        self.db.save_document_revision(&rev)?;

        // Update metadata
        meta.file_hash = file_hash;
        meta.file_size_bytes = bytes.len() as u64;
        if meta.format == DocumentFormat::Txt {
            if let Ok(text) = std::str::from_utf8(bytes) {
                let lines = text.lines().count();
                meta.page_count = Some((lines / 45).max(1));
            }
        }
        self.db.save_document_metadata(&meta)?;

        Ok(meta)
    }

    /// Saves or updates annotations for a document, returning the complete current list.
    pub fn save_document_annotations(
        &self,
        doc_id: Uuid,
        annotations: &[DocumentAnnotationInput],
    ) -> Result<Vec<DocumentAnnotation>, StorageError> {
        self.db.save_document_annotations(doc_id, annotations)
    }

    /// Retrieves all annotations for a document.
    pub fn get_document_annotations(&self, doc_id: Uuid) -> Result<Vec<DocumentAnnotation>, StorageError> {
        self.db.get_document_annotations(doc_id)
    }

    /// Deletes a document annotation by UUID.
    pub fn delete_document_annotation(&self, id: Uuid) -> Result<(), StorageError> {
        self.db.delete_document_annotation(id)
    }

    /// Deletes a document both from the filesystem and the database, failing closed when canonicalize() fails.
    pub fn delete_document(&self, id: Uuid) -> Result<(), StorageError> {
        let meta_res = self.get_document_metadata(id);

        if let Ok(meta) = meta_res {
            Self::validate_stored_filename(&meta.stored_filename)?;
            let docs_dir = self.documents_dir();
            let canon_dir = docs_dir.canonicalize()?;
            let file_path = docs_dir.join(&meta.stored_filename);

            match fs::symlink_metadata(&file_path) {
                Ok(_) => {
                    let canon_path = file_path.canonicalize()?;
                    if !canon_path.starts_with(&canon_dir) {
                        return Err(StorageError::InvalidDocument(
                            "Document path escapes storage sandbox".into(),
                        ));
                    }
                    fs::remove_file(&canon_path)?;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(StorageError::DocumentIo(e)),
            }
        }

        self.db.delete_document_metadata(id)
    }

    /// Lists all documents managed in this storage.
    pub fn list_documents(&self) -> Result<Vec<DocumentMetadata>, StorageError> {
        self.db.list_documents()
    }

    /// Lists documents associated with a learning session.
    pub fn list_documents_for_session(&self, session_id: Uuid) -> Result<Vec<DocumentMetadata>, StorageError> {
        self.db.list_documents_for_session(session_id)
    }

    /// Associates an existing document with a learning session.
    pub fn associate_session(&self, document_id: Uuid, session_id: Uuid) -> Result<(), StorageError> {
        self.db.associate_document_with_session(document_id, session_id)
    }

    /// Disassociates a document from a learning session.
    pub fn disassociate_session(&self, document_id: Uuid, session_id: Uuid) -> Result<(), StorageError> {
        self.db.disassociate_document_from_session(document_id, session_id)
    }
}

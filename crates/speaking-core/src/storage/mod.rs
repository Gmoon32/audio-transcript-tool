//! SQLite persistence, schema migrations, and audio/transcript cache management.
//! Owned by `@storage-dev`.

pub mod cache;
pub mod migrations;

#[cfg(test)]
pub mod tests;

use crate::errors::StorageError;
use crate::models::documents::{
    CueCardPrompt, DocumentAnnotation, DocumentAnnotationInput, DocumentFormat, DocumentMetadata,
    DocumentRevision,
};
use crate::models::jobs::TranscriptionJob;
use crate::models::storage::{CacheEntry, CacheKey, LearningSession, SessionStatus};
use crate::models::transcript::{Sentence, Transcript, TranscriptMode, Word};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection};
use std::path::Path;
use std::sync::Mutex;
use uuid::Uuid;

/// Thread-safe SQLite persistence engine.
pub struct Database {
    conn: Mutex<Connection>,
}

impl Database {
    /// Opens or creates an embedded SQLite database at the specified filesystem path.
    /// Enables WAL mode, enables foreign keys, and executes all pending schema migrations.
    pub fn open<P: AsRef<Path>>(path: P) -> Result<Self, StorageError> {
        let path_ref = path.as_ref();
        if let Some(parent) = path_ref.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }

        let mut conn = Connection::open(path_ref)?;
        Self::configure_connection(&mut conn)?;
        migrations::run_migrations(&mut conn)?;

        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Creates an in-memory SQLite database instance (primarily for testing and ephemeral workflows).
    pub fn open_in_memory() -> Result<Self, StorageError> {
        let mut conn = Connection::open_in_memory()?;
        Self::configure_connection(&mut conn)?;
        migrations::run_migrations(&mut conn)?;

        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Creates a Database instance from an existing Connection and runs migrations.
    pub fn from_connection(mut conn: Connection) -> Result<Self, StorageError> {
        Self::configure_connection(&mut conn)?;
        migrations::run_migrations(&mut conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn configure_connection(conn: &mut Connection) -> Result<(), StorageError> {
        conn.execute_batch(
            r#"
            PRAGMA foreign_keys = ON;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;
            "#,
        )?;
        Ok(())
    }

    /// Access the underlying connection mutex guard.
    pub fn conn(&self) -> Result<std::sync::MutexGuard<'_, Connection>, StorageError> {
        self.conn
            .lock()
            .map_err(|e| StorageError::MigrationError(format!("Database mutex poisoned: {}", e)))
    }

    /// Runs all pending schema migrations.
    pub fn run_migrations(&self) -> Result<(), StorageError> {
        let mut conn = self.conn()?;
        migrations::run_migrations(&mut conn)
    }

    /// Gets the current schema version recorded in the database.
    pub fn current_schema_version(&self) -> Result<i32, StorageError> {
        let conn = self.conn()?;
        migrations::get_current_version(&conn)
    }

    // =========================================================================
    // LEARNING SESSION OPERATIONS (Transactional Writes)
    // =========================================================================

    /// Saves or updates a learning session and its associated document references transactionally.
    pub fn save_session(&self, session: &LearningSession) -> Result<(), StorageError> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;

        let status_str = match session.status {
            SessionStatus::Created => "created",
            SessionStatus::Transcribing => "transcribing",
            SessionStatus::Transcribed => "transcribed",
            SessionStatus::Completed => "completed",
            SessionStatus::Archived => "archived",
        };

        let metadata_str = serde_json::to_string(&session.metadata)?;
        let session_id_str = session.id.to_string();
        let transcript_id_str = session.transcript_id.map(|u| u.to_string());
        let created_at_str = session.created_at.to_rfc3339();
        let updated_at_str = session.updated_at.to_rfc3339();

        tx.execute(
            r#"
            INSERT INTO learning_sessions (
                id, title, audio_file_path, audio_hash, transcript_id, status, metadata, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
            ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                audio_file_path = excluded.audio_file_path,
                audio_hash = excluded.audio_hash,
                transcript_id = excluded.transcript_id,
                status = excluded.status,
                metadata = excluded.metadata,
                updated_at = excluded.updated_at;
            "#,
            params![
                session_id_str,
                session.title,
                session.audio_file_path,
                session.audio_hash,
                transcript_id_str,
                status_str,
                metadata_str,
                created_at_str,
                updated_at_str,
            ],
        )?;

        // Synchronize associated document IDs in session_documents table
        tx.execute(
            "DELETE FROM session_documents WHERE session_id = ?1",
            params![session_id_str],
        )?;

        let now_str = Utc::now().to_rfc3339();
        for doc_id in &session.document_ids {
            tx.execute(
                r#"
                INSERT INTO session_documents (session_id, document_id, created_at)
                VALUES (?1, ?2, ?3)
                ON CONFLICT(session_id, document_id) DO NOTHING;
                "#,
                params![session_id_str, doc_id.to_string(), now_str],
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    /// Retrieves a learning session by UUID, including its associated document IDs.
    pub fn get_session(&self, id: Uuid) -> Result<LearningSession, StorageError> {
        let conn = self.conn()?;
        let id_str = id.to_string();

        let mut stmt = conn.prepare(
            r#"
            SELECT id, title, audio_file_path, audio_hash, transcript_id, status, metadata, created_at, updated_at
            FROM learning_sessions
            WHERE id = ?1
            "#,
        )?;

        let session_res = stmt.query_row(params![id_str], |row| {
            let id_raw: String = row.get(0)?;
            let title: String = row.get(1)?;
            let audio_file_path: Option<String> = row.get(2)?;
            let audio_hash: Option<String> = row.get(3)?;
            let transcript_id_raw: Option<String> = row.get(4)?;
            let status_raw: String = row.get(5)?;
            let metadata_raw: String = row.get(6)?;
            let created_at_raw: String = row.get(7)?;
            let updated_at_raw: String = row.get(8)?;

            Ok((
                id_raw,
                title,
                audio_file_path,
                audio_hash,
                transcript_id_raw,
                status_raw,
                metadata_raw,
                created_at_raw,
                updated_at_raw,
            ))
        });

        let (
            id_raw,
            title,
            audio_file_path,
            audio_hash,
            transcript_id_raw,
            status_raw,
            metadata_raw,
            created_at_raw,
            updated_at_raw,
        ) = match session_res {
            Ok(tuple) => tuple,
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                return Err(StorageError::NotFound(format!("Session {} not found", id)))
            }
            Err(e) => return Err(StorageError::DatabaseError(e)),
        };

        // Query associated document IDs
        let mut doc_stmt = conn.prepare(
            "SELECT document_id FROM session_documents WHERE session_id = ?1 ORDER BY created_at ASC",
        )?;
        let doc_rows = doc_stmt.query_map(params![id_str], |row| {
            let doc_id_str: String = row.get(0)?;
            Ok(doc_id_str)
        })?;

        let mut document_ids = Vec::new();
        for doc_res in doc_rows {
            if let Ok(doc_str) = doc_res {
                if let Ok(doc_uuid) = Uuid::parse_str(&doc_str) {
                    document_ids.push(doc_uuid);
                }
            }
        }

        let session_id = Uuid::parse_str(&id_raw).unwrap_or(id);
        let transcript_id = transcript_id_raw.and_then(|s| Uuid::parse_str(&s).ok());
        let status = match status_raw.as_str() {
            "transcribing" => SessionStatus::Transcribing,
            "transcribed" => SessionStatus::Transcribed,
            "completed" => SessionStatus::Completed,
            "archived" => SessionStatus::Archived,
            _ => SessionStatus::Created,
        };

        let metadata: serde_json::Value =
            serde_json::from_str(&metadata_raw).unwrap_or_else(|_| serde_json::json!({}));
        let created_at = DateTime::parse_from_rfc3339(&created_at_raw)
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or_else(|_| Utc::now());
        let updated_at = DateTime::parse_from_rfc3339(&updated_at_raw)
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or_else(|_| Utc::now());

        Ok(LearningSession {
            id: session_id,
            title,
            audio_file_path,
            audio_hash,
            document_ids,
            transcript_id,
            status,
            created_at,
            updated_at,
            metadata,
        })
    }

    /// Lists all learning sessions, sorted with newest update first.
    pub fn list_sessions(&self) -> Result<Vec<LearningSession>, StorageError> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare("SELECT id FROM learning_sessions ORDER BY updated_at DESC")?;
        let rows = stmt.query_map([], |row| {
            let id_str: String = row.get(0)?;
            Ok(id_str)
        })?;

        let mut ids = Vec::new();
        for row in rows {
            if let Ok(id_str) = row {
                if let Ok(uuid) = Uuid::parse_str(&id_str) {
                    ids.push(uuid);
                }
            }
        }
        drop(stmt);
        drop(conn);

        let mut sessions = Vec::with_capacity(ids.len());
        for id in ids {
            if let Ok(session) = self.get_session(id) {
                sessions.push(session);
            }
        }

        Ok(sessions)
    }

    /// Deletes a learning session and its document links and transcripts transactionally.
    pub fn delete_session(&self, id: Uuid) -> Result<(), StorageError> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let id_str = id.to_string();

        tx.execute(
            "DELETE FROM session_documents WHERE session_id = ?1",
            params![id_str],
        )?;
        tx.execute(
            "DELETE FROM transcripts WHERE session_id = ?1",
            params![id_str],
        )?;
        let rows_affected = tx.execute(
            "DELETE FROM learning_sessions WHERE id = ?1",
            params![id_str],
        )?;

        if rows_affected == 0 {
            return Err(StorageError::NotFound(format!("Session {} not found", id)));
        }

        tx.commit()?;
        Ok(())
    }

    // =========================================================================
    // TRANSCRIPT PERSISTENCE
    // =========================================================================

    /// Saves or updates a transcript record transactionally.
    pub fn save_transcript(&self, transcript: &Transcript) -> Result<(), StorageError> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;

        let mode_str = match transcript.mode {
            TranscriptMode::RawAsr => "raw_asr",
            TranscriptMode::UserCorrected => "user_corrected",
        };

        let words_json = serde_json::to_string(&transcript.words)?;
        let sentences_json = serde_json::to_string(&transcript.sentences)?;
        let session_id_str = transcript.session_id.map(|u| u.to_string());
        let id_str = transcript.id.to_string();
        let created_at_str = transcript.created_at.to_rfc3339();
        let updated_at_str = transcript.updated_at.to_rfc3339();

        tx.execute(
            r#"
            INSERT INTO transcripts (
                id, session_id, audio_hash, mode, language, full_text, words_json, sentences_json, version, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
            ON CONFLICT(id) DO UPDATE SET
                session_id = excluded.session_id,
                audio_hash = excluded.audio_hash,
                mode = excluded.mode,
                language = excluded.language,
                full_text = excluded.full_text,
                words_json = excluded.words_json,
                sentences_json = excluded.sentences_json,
                version = excluded.version,
                updated_at = excluded.updated_at;
            "#,
            params![
                id_str,
                session_id_str,
                transcript.audio_hash,
                mode_str,
                transcript.language,
                transcript.full_text,
                words_json,
                sentences_json,
                transcript.version,
                created_at_str,
                updated_at_str,
            ],
        )?;

        // If session_id is provided, optionally link back to learning_sessions
        if let Some(ref sid_str) = session_id_str {
            tx.execute(
                "UPDATE learning_sessions SET transcript_id = ?1 WHERE id = ?2",
                params![id_str, sid_str],
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    /// Retrieves a transcript by its unique UUID.
    pub fn get_transcript(&self, id: Uuid) -> Result<Transcript, StorageError> {
        let conn = self.conn()?;
        let id_str = id.to_string();

        let mut stmt = conn.prepare(
            r#"
            SELECT id, session_id, audio_hash, mode, language, full_text, words_json, sentences_json, version, created_at, updated_at
            FROM transcripts
            WHERE id = ?1
            "#,
        )?;

        let row_res = stmt.query_row(params![id_str], |row| {
            let id_raw: String = row.get(0)?;
            let session_id_raw: Option<String> = row.get(1)?;
            let audio_hash: String = row.get(2)?;
            let mode_raw: String = row.get(3)?;
            let language: String = row.get(4)?;
            let full_text: String = row.get(5)?;
            let words_json: String = row.get(6)?;
            let sentences_json: String = row.get(7)?;
            let version: u32 = row.get(8)?;
            let created_at_raw: String = row.get(9)?;
            let updated_at_raw: String = row.get(10)?;

            Ok((
                id_raw,
                session_id_raw,
                audio_hash,
                mode_raw,
                language,
                full_text,
                words_json,
                sentences_json,
                version,
                created_at_raw,
                updated_at_raw,
            ))
        });

        let (
            id_raw,
            session_id_raw,
            audio_hash,
            mode_raw,
            language,
            full_text,
            words_json,
            sentences_json,
            version,
            created_at_raw,
            updated_at_raw,
        ) = match row_res {
            Ok(tuple) => tuple,
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                return Err(StorageError::NotFound(format!("Transcript {} not found", id)))
            }
            Err(e) => return Err(StorageError::DatabaseError(e)),
        };

        let transcript_id = Uuid::parse_str(&id_raw).unwrap_or(id);
        let session_id = session_id_raw.and_then(|s| Uuid::parse_str(&s).ok());
        let mode = if mode_raw == "user_corrected" {
            TranscriptMode::UserCorrected
        } else {
            TranscriptMode::RawAsr
        };

        let words: Vec<Word> = serde_json::from_str(&words_json)?;
        let sentences: Vec<Sentence> = serde_json::from_str(&sentences_json)?;

        let created_at = DateTime::parse_from_rfc3339(&created_at_raw)
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or_else(|_| Utc::now());
        let updated_at = DateTime::parse_from_rfc3339(&updated_at_raw)
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or_else(|_| Utc::now());

        Ok(Transcript {
            id: transcript_id,
            session_id,
            audio_hash,
            mode,
            language,
            full_text,
            words,
            sentences,
            version,
            created_at,
            updated_at,
        })
    }

    /// Finds a transcript associated with a given learning session.
    pub fn get_transcript_by_session(&self, session_id: Uuid) -> Result<Option<Transcript>, StorageError> {
        let conn = self.conn()?;
        let sid_str = session_id.to_string();

        let id_res: rusqlite::Result<String> = conn.query_row(
            "SELECT id FROM transcripts WHERE session_id = ?1 ORDER BY updated_at DESC LIMIT 1",
            params![sid_str],
            |row| row.get(0),
        );

        match id_res {
            Ok(id_str) => {
                drop(conn);
                let id = Uuid::parse_str(&id_str).map_err(|e| {
                    StorageError::NotFound(format!("Invalid UUID in transcripts: {}", e))
                })?;
                self.get_transcript(id).map(Some)
            }
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(StorageError::DatabaseError(e)),
        }
    }

    /// Lists all stored transcripts.
    pub fn list_transcripts(&self) -> Result<Vec<Transcript>, StorageError> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare("SELECT id FROM transcripts ORDER BY updated_at DESC")?;
        let rows = stmt.query_map([], |row| {
            let id_str: String = row.get(0)?;
            Ok(id_str)
        })?;

        let mut ids = Vec::new();
        for r in rows {
            if let Ok(id_str) = r {
                if let Ok(uuid) = Uuid::parse_str(&id_str) {
                    ids.push(uuid);
                }
            }
        }
        drop(stmt);
        drop(conn);

        let mut list = Vec::with_capacity(ids.len());
        for id in ids {
            if let Ok(t) = self.get_transcript(id) {
                list.push(t);
            }
        }
        Ok(list)
    }

    /// Deletes a transcript by UUID.
    pub fn delete_transcript(&self, id: Uuid) -> Result<(), StorageError> {
        let conn = self.conn()?;
        let rows = conn.execute("DELETE FROM transcripts WHERE id = ?1", params![id.to_string()])?;
        if rows == 0 {
            return Err(StorageError::NotFound(format!("Transcript {} not found", id)));
        }
        Ok(())
    }

    // =========================================================================
    // AUDIO & TRANSCRIPT CACHING
    // =========================================================================

    /// Retrieves a cached transcript corresponding to the audio hash, model, and settings.
    pub fn get_cached_transcript(&self, key: &CacheKey) -> Result<Option<Transcript>, StorageError> {
        let conn = self.conn()?;
        let cache_key_str = key.to_key_string();

        let json_res: rusqlite::Result<String> = conn.query_row(
            "SELECT transcript_json FROM transcript_cache WHERE cache_key = ?1",
            params![cache_key_str],
            |row| row.get(0),
        );

        match json_res {
            Ok(json_str) => {
                let transcript: Transcript = serde_json::from_str(&json_str)?;
                Ok(Some(transcript))
            }
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(StorageError::DatabaseError(e)),
        }
    }

    /// Stores a cache entry in SQLite.
    pub fn cache_transcript(&self, key: &CacheKey, entry: &CacheEntry) -> Result<(), StorageError> {
        let conn = self.conn()?;
        let cache_key_str = key.to_key_string();
        let created_at_str = entry.created_at.to_rfc3339();

        conn.execute(
            r#"
            INSERT OR REPLACE INTO transcript_cache (
                cache_key, audio_hash, model_name, settings_hash, transcript_json, created_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6);
            "#,
            params![
                cache_key_str,
                entry.audio_hash,
                entry.model_name,
                entry.settings_hash,
                entry.transcript_json,
                created_at_str,
            ],
        )?;

        Ok(())
    }

    /// Direct helper to cache a Transcript struct under a CacheKey.
    pub fn cache_transcript_direct(&self, key: &CacheKey, transcript: &Transcript) -> Result<(), StorageError> {
        let json = serde_json::to_string(transcript)?;
        let entry = CacheEntry {
            cache_key: key.to_key_string(),
            audio_hash: key.audio_hash.clone(),
            model_name: key.model_name.clone(),
            settings_hash: key.settings_hash.clone(),
            transcript_json: json,
            created_at: Utc::now(),
        };
        self.cache_transcript(key, &entry)
    }

    /// Checks if a valid cache entry exists for the given key without parsing full JSON.
    pub fn has_cached_transcript(&self, key: &CacheKey) -> Result<bool, StorageError> {
        let conn = self.conn()?;
        let cache_key_str = key.to_key_string();
        let exists: bool = conn
            .query_row(
                "SELECT 1 FROM transcript_cache WHERE cache_key = ?1",
                params![cache_key_str],
                |_| Ok(true),
            )
            .unwrap_or(false);
        Ok(exists)
    }

    /// Retrieves raw CacheEntry without parsing the transcript.
    pub fn get_cache_entry(&self, key: &CacheKey) -> Result<Option<CacheEntry>, StorageError> {
        let conn = self.conn()?;
        let cache_key_str = key.to_key_string();

        let mut stmt = conn.prepare(
            r#"
            SELECT cache_key, audio_hash, model_name, settings_hash, transcript_json, created_at
            FROM transcript_cache
            WHERE cache_key = ?1
            "#,
        )?;

        let entry_res = stmt.query_row(params![cache_key_str], |row| {
            let k: String = row.get(0)?;
            let ah: String = row.get(1)?;
            let mn: String = row.get(2)?;
            let sh: String = row.get(3)?;
            let json: String = row.get(4)?;
            let created_raw: String = row.get(5)?;
            Ok((k, ah, mn, sh, json, created_raw))
        });

        match entry_res {
            Ok((k, ah, mn, sh, json, created_raw)) => {
                let created_at = DateTime::parse_from_rfc3339(&created_raw)
                    .map(|dt| dt.with_timezone(&Utc))
                    .unwrap_or_else(|_| Utc::now());

                Ok(Some(CacheEntry {
                    cache_key: k,
                    audio_hash: ah,
                    model_name: mn,
                    settings_hash: sh,
                    transcript_json: json,
                    created_at,
                }))
            }
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(StorageError::DatabaseError(e)),
        }
    }

    /// Deletes a specific cache entry. Returns true if an entry was deleted.
    pub fn delete_cached_transcript(&self, key: &CacheKey) -> Result<bool, StorageError> {
        let conn = self.conn()?;
        let rows = conn.execute(
            "DELETE FROM transcript_cache WHERE cache_key = ?1",
            params![key.to_key_string()],
        )?;
        Ok(rows > 0)
    }

    /// Clears the entire transcript cache. Returns number of removed rows.
    pub fn clear_cache(&self) -> Result<usize, StorageError> {
        let conn = self.conn()?;
        let count = conn.execute("DELETE FROM transcript_cache", [])?;
        Ok(count)
    }

    /// Returns the number of cached items.
    pub fn cache_count(&self) -> Result<usize, StorageError> {
        let conn = self.conn()?;
        let count: usize = conn.query_row("SELECT COUNT(*) FROM transcript_cache", [], |row| {
            let count_i64: i64 = row.get(0)?;
            Ok(count_i64 as usize)
        })?;
        Ok(count)
    }

    // =========================================================================
    // DOCUMENT METADATA PERSISTENCE
    // =========================================================================

    /// Saves or updates document metadata in the database.
    pub fn save_document_metadata(&self, doc: &DocumentMetadata) -> Result<(), StorageError> {
        let conn = self.conn()?;
        let id_str = doc.id.to_string();
        let session_id_str = doc.session_id.map(|u| u.to_string());
        let format_str = doc.format.to_string();
        let page_count_i64 = doc.page_count.map(|c| c as i64);
        let created_at_str = doc.created_at.to_rfc3339();

        conn.execute(
            r#"
            INSERT INTO documents (
                id, session_id, original_filename, stored_filename, mime_type, format, file_size_bytes, file_hash, page_count, created_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
            ON CONFLICT(id) DO UPDATE SET
                session_id = excluded.session_id,
                original_filename = excluded.original_filename,
                stored_filename = excluded.stored_filename,
                mime_type = excluded.mime_type,
                format = excluded.format,
                file_size_bytes = excluded.file_size_bytes,
                file_hash = excluded.file_hash,
                page_count = excluded.page_count;
            "#,
            params![
                id_str,
                session_id_str,
                doc.original_filename,
                doc.stored_filename,
                doc.mime_type,
                format_str,
                doc.file_size_bytes as i64,
                doc.file_hash,
                page_count_i64,
                created_at_str,
            ],
        )?;

        Ok(())
    }

    /// Retrieves document metadata by UUID.
    pub fn get_document_metadata(&self, id: Uuid) -> Result<DocumentMetadata, StorageError> {
        let conn = self.conn()?;
        let id_str = id.to_string();

        let mut stmt = conn.prepare(
            r#"
            SELECT id, session_id, original_filename, stored_filename, mime_type, format, file_size_bytes, file_hash, page_count, created_at
            FROM documents
            WHERE id = ?1
            "#,
        )?;

        let row_res = stmt.query_row(params![id_str], |row| {
            let id_raw: String = row.get(0)?;
            let session_id_raw: Option<String> = row.get(1)?;
            let original_filename: String = row.get(2)?;
            let stored_filename: String = row.get(3)?;
            let mime_type: String = row.get(4)?;
            let format_raw: String = row.get(5)?;
            let file_size: i64 = row.get(6)?;
            let file_hash: String = row.get(7)?;
            let page_count_raw: Option<i64> = row.get(8)?;
            let created_at_raw: String = row.get(9)?;

            Ok((
                id_raw,
                session_id_raw,
                original_filename,
                stored_filename,
                mime_type,
                format_raw,
                file_size,
                file_hash,
                page_count_raw,
                created_at_raw,
            ))
        });

        let (
            id_raw,
            session_id_raw,
            original_filename,
            stored_filename,
            mime_type,
            format_raw,
            file_size,
            file_hash,
            page_count_raw,
            created_at_raw,
        ) = match row_res {
            Ok(tuple) => tuple,
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                return Err(StorageError::NotFound(format!("Document {} not found", id)))
            }
            Err(e) => return Err(StorageError::DatabaseError(e)),
        };

        let doc_id = Uuid::parse_str(&id_raw).unwrap_or(id);
        let session_id = session_id_raw.and_then(|s| Uuid::parse_str(&s).ok());
        let format = match format_raw.as_str() {
            "pdf" => DocumentFormat::Pdf,
            "docx" => DocumentFormat::Docx,
            "txt" => DocumentFormat::Txt,
            _ => DocumentFormat::Unknown,
        };

        let created_at = DateTime::parse_from_rfc3339(&created_at_raw)
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or_else(|_| Utc::now());

        Ok(DocumentMetadata {
            id: doc_id,
            session_id,
            original_filename,
            stored_filename,
            mime_type,
            format,
            file_size_bytes: file_size as u64,
            file_hash,
            page_count: page_count_raw.map(|c| c as usize),
            created_at,
        })
    }

    /// Lists all documents stored in the database.
    pub fn list_documents(&self) -> Result<Vec<DocumentMetadata>, StorageError> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare("SELECT id FROM documents ORDER BY created_at DESC")?;
        let rows = stmt.query_map([], |row| {
            let id_str: String = row.get(0)?;
            Ok(id_str)
        })?;

        let mut ids = Vec::new();
        for r in rows {
            if let Ok(id_str) = r {
                if let Ok(uuid) = Uuid::parse_str(&id_str) {
                    ids.push(uuid);
                }
            }
        }
        drop(stmt);
        drop(conn);

        let mut list = Vec::with_capacity(ids.len());
        for id in ids {
            if let Ok(doc) = self.get_document_metadata(id) {
                list.push(doc);
            }
        }
        Ok(list)
    }

    /// Lists documents associated with a specific learning session.
    pub fn list_documents_for_session(&self, session_id: Uuid) -> Result<Vec<DocumentMetadata>, StorageError> {
        let conn = self.conn()?;
        let sid_str = session_id.to_string();

        let mut stmt = conn.prepare(
            r#"
            SELECT DISTINCT d.id
            FROM documents d
            LEFT JOIN session_documents sd ON d.id = sd.document_id
            WHERE d.session_id = ?1 OR sd.session_id = ?1
            ORDER BY d.created_at DESC
            "#,
        )?;

        let rows = stmt.query_map(params![sid_str], |row| {
            let id_str: String = row.get(0)?;
            Ok(id_str)
        })?;

        let mut ids = Vec::new();
        for r in rows {
            if let Ok(id_str) = r {
                if let Ok(uuid) = Uuid::parse_str(&id_str) {
                    ids.push(uuid);
                }
            }
        }
        drop(stmt);
        drop(conn);

        let mut list = Vec::with_capacity(ids.len());
        for id in ids {
            if let Ok(doc) = self.get_document_metadata(id) {
                list.push(doc);
            }
        }
        Ok(list)
    }

    /// Deletes document metadata and session associations.
    pub fn delete_document_metadata(&self, id: Uuid) -> Result<(), StorageError> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let id_str = id.to_string();

        tx.execute(
            "DELETE FROM session_documents WHERE document_id = ?1",
            params![id_str],
        )?;
        let rows = tx.execute("DELETE FROM documents WHERE id = ?1", params![id_str])?;

        if rows == 0 {
            return Err(StorageError::NotFound(format!("Document {} not found", id)));
        }

        tx.commit()?;
        Ok(())
    }

    /// Associates a document with a session in both documents table and session_documents.
    pub fn associate_document_with_session(&self, document_id: Uuid, session_id: Uuid) -> Result<(), StorageError> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let doc_id_str = document_id.to_string();
        let session_id_str = session_id.to_string();
        let now_str = Utc::now().to_rfc3339();

        tx.execute(
            "UPDATE documents SET session_id = ?1 WHERE id = ?2",
            params![session_id_str, doc_id_str],
        )?;

        tx.execute(
            r#"
            INSERT INTO session_documents (session_id, document_id, created_at)
            VALUES (?1, ?2, ?3)
            ON CONFLICT(session_id, document_id) DO NOTHING;
            "#,
            params![session_id_str, doc_id_str, now_str],
        )?;

        tx.commit()?;
        Ok(())
    }

    /// Removes association between a document and a session.
    pub fn disassociate_document_from_session(&self, document_id: Uuid, session_id: Uuid) -> Result<(), StorageError> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let doc_id_str = document_id.to_string();
        let session_id_str = session_id.to_string();

        tx.execute(
            "DELETE FROM session_documents WHERE session_id = ?1 AND document_id = ?2",
            params![session_id_str, doc_id_str],
        )?;

        tx.execute(
            "UPDATE documents SET session_id = NULL WHERE id = ?1 AND session_id = ?2",
            params![doc_id_str, session_id_str],
        )?;

        tx.commit()?;
        Ok(())
    }

    // =========================================================================
    // DOCUMENT ANNOTATIONS & REVISIONS
    // =========================================================================

    /// Saves or updates a single document annotation.
    pub fn save_document_annotation(&self, annotation: &DocumentAnnotation) -> Result<(), StorageError> {
        let conn = self.conn()?;
        let id_str = annotation.id.to_string();
        let doc_id_str = annotation.document_id.to_string();
        let page_num = annotation.page_number as i64;
        let created_at_str = annotation.created_at.to_rfc3339();
        let updated_at_str = annotation.updated_at.to_rfc3339();

        conn.execute(
            r#"
            INSERT INTO document_annotations (
                id, document_id, page_number, annotation_type, data_json, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
            ON CONFLICT(id) DO UPDATE SET
                page_number = excluded.page_number,
                annotation_type = excluded.annotation_type,
                data_json = excluded.data_json,
                updated_at = excluded.updated_at;
            "#,
            params![
                id_str,
                doc_id_str,
                page_num,
                annotation.annotation_type,
                annotation.data_json,
                created_at_str,
                updated_at_str,
            ],
        )?;

        Ok(())
    }

    /// Batch saves or updates document annotations for a document, returning the current complete list.
    pub fn save_document_annotations(
        &self,
        doc_id: Uuid,
        annotations: &[DocumentAnnotationInput],
    ) -> Result<Vec<DocumentAnnotation>, StorageError> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let doc_id_str = doc_id.to_string();
        let now = Utc::now();
        let now_str = now.to_rfc3339();

        for input in annotations {
            let id = input.id.unwrap_or_else(Uuid::new_v4);
            let id_str = id.to_string();
            let page_num = input.page_number as i64;

            tx.execute(
                r#"
                INSERT INTO document_annotations (
                    id, document_id, page_number, annotation_type, data_json, created_at, updated_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                ON CONFLICT(id) DO UPDATE SET
                    page_number = excluded.page_number,
                    annotation_type = excluded.annotation_type,
                    data_json = excluded.data_json,
                    updated_at = excluded.updated_at;
                "#,
                params![
                    id_str,
                    doc_id_str,
                    page_num,
                    input.annotation_type,
                    input.data_json,
                    now_str,
                    now_str,
                ],
            )?;
        }

        tx.commit()?;
        drop(conn);

        self.get_document_annotations(doc_id)
    }

    /// Retrieves all annotations for a document, ordered by page and creation time.
    pub fn get_document_annotations(&self, doc_id: Uuid) -> Result<Vec<DocumentAnnotation>, StorageError> {
        let conn = self.conn()?;
        let doc_id_str = doc_id.to_string();

        let mut stmt = conn.prepare(
            r#"
            SELECT id, document_id, page_number, annotation_type, data_json, created_at, updated_at
            FROM document_annotations
            WHERE document_id = ?1
            ORDER BY page_number ASC, created_at ASC
            "#,
        )?;

        let rows = stmt.query_map(params![doc_id_str], |row| {
            let id_raw: String = row.get(0)?;
            let doc_id_raw: String = row.get(1)?;
            let page_number_raw: i64 = row.get(2)?;
            let annotation_type: String = row.get(3)?;
            let data_json: String = row.get(4)?;
            let created_at_raw: String = row.get(5)?;
            let updated_at_raw: String = row.get(6)?;

            Ok((
                id_raw,
                doc_id_raw,
                page_number_raw,
                annotation_type,
                data_json,
                created_at_raw,
                updated_at_raw,
            ))
        })?;

        let mut annotations = Vec::new();
        for r in rows {
            let (
                id_raw,
                doc_id_raw,
                page_number_raw,
                annotation_type,
                data_json,
                created_at_raw,
                updated_at_raw,
            ) = r.map_err(StorageError::DatabaseError)?;

            let id = Uuid::parse_str(&id_raw).unwrap_or_else(|_| Uuid::new_v4());
            let document_id = Uuid::parse_str(&doc_id_raw).unwrap_or(doc_id);
            let created_at = DateTime::parse_from_rfc3339(&created_at_raw)
                .map(|dt| dt.with_timezone(&Utc))
                .unwrap_or_else(|_| Utc::now());
            let updated_at = DateTime::parse_from_rfc3339(&updated_at_raw)
                .map(|dt| dt.with_timezone(&Utc))
                .unwrap_or_else(|_| Utc::now());

            annotations.push(DocumentAnnotation {
                id,
                document_id,
                page_number: page_number_raw as usize,
                annotation_type,
                data_json,
                created_at,
                updated_at,
            });
        }

        Ok(annotations)
    }

    /// Deletes a document annotation by UUID.
    pub fn delete_document_annotation(&self, id: Uuid) -> Result<(), StorageError> {
        let conn = self.conn()?;
        let id_str = id.to_string();
        let rows = conn.execute("DELETE FROM document_annotations WHERE id = ?1", params![id_str])?;
        if rows == 0 {
            return Err(StorageError::NotFound(format!("Annotation {} not found", id)));
        }
        Ok(())
    }

    /// Saves a document revision history entry.
    pub fn save_document_revision(&self, rev: &DocumentRevision) -> Result<(), StorageError> {
        let conn = self.conn()?;
        let id_str = rev.id.to_string();
        let doc_id_str = rev.document_id.to_string();
        let created_at_str = rev.created_at.to_rfc3339();

        conn.execute(
            r#"
            INSERT INTO document_revisions (
                id, document_id, revision_number, file_hash, file_size_bytes, summary, created_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
            ON CONFLICT(id) DO UPDATE SET
                revision_number = excluded.revision_number,
                file_hash = excluded.file_hash,
                file_size_bytes = excluded.file_size_bytes,
                summary = excluded.summary;
            "#,
            params![
                id_str,
                doc_id_str,
                rev.revision_number as i64,
                rev.file_hash,
                rev.file_size_bytes as i64,
                rev.summary,
                created_at_str,
            ],
        )?;

        Ok(())
    }

    /// Gets the highest revision number recorded for a document.
    pub fn get_latest_revision_number(&self, doc_id: Uuid) -> Result<u32, StorageError> {
        let conn = self.conn()?;
        let doc_id_str = doc_id.to_string();
        let rev: i64 = conn.query_row(
            "SELECT COALESCE(MAX(revision_number), 0) FROM document_revisions WHERE document_id = ?1",
            params![doc_id_str],
            |row| row.get(0),
        ).unwrap_or(0);
        Ok(rev as u32)
    }

    /// Gets all revision records for a document in descending order.
    pub fn get_document_revisions(&self, doc_id: Uuid) -> Result<Vec<DocumentRevision>, StorageError> {
        let conn = self.conn()?;
        let doc_id_str = doc_id.to_string();

        let mut stmt = conn.prepare(
            r#"
            SELECT id, document_id, revision_number, file_hash, file_size_bytes, summary, created_at
            FROM document_revisions
            WHERE document_id = ?1
            ORDER BY revision_number DESC
            "#,
        )?;

        let rows = stmt.query_map(params![doc_id_str], |row| {
            let id_raw: String = row.get(0)?;
            let doc_id_raw: String = row.get(1)?;
            let rev_num: i64 = row.get(2)?;
            let file_hash: String = row.get(3)?;
            let file_size: i64 = row.get(4)?;
            let summary: Option<String> = row.get(5)?;
            let created_at_raw: String = row.get(6)?;

            Ok((id_raw, doc_id_raw, rev_num, file_hash, file_size, summary, created_at_raw))
        })?;

        let mut revisions = Vec::new();
        for r in rows {
            let (id_raw, doc_id_raw, rev_num, file_hash, file_size, summary, created_at_raw) =
                r.map_err(StorageError::DatabaseError)?;
            let id = Uuid::parse_str(&id_raw).unwrap_or_else(|_| Uuid::new_v4());
            let document_id = Uuid::parse_str(&doc_id_raw).unwrap_or(doc_id);
            let created_at = DateTime::parse_from_rfc3339(&created_at_raw)
                .map(|dt| dt.with_timezone(&Utc))
                .unwrap_or_else(|_| Utc::now());

            revisions.push(DocumentRevision {
                id,
                document_id,
                revision_number: rev_num as u32,
                file_hash,
                file_size_bytes: file_size as u64,
                summary,
                created_at,
            });
        }

        Ok(revisions)
    }

    /// Saves or updates an IELTS Cue Card prompt.
    pub fn save_cue_card_prompt(&self, prompt: &CueCardPrompt) -> Result<(), StorageError> {
        let conn = self.conn()?;
        let id_str = prompt.id.to_string();
        let doc_id_str = prompt.document_id.map(|u| u.to_string());
        let session_id_str = prompt.session_id.map(|u| u.to_string());
        let cue_questions_json = serde_json::to_string(&prompt.cue_questions)?;
        let created_at_str = prompt.created_at.to_rfc3339();
        let updated_at_str = prompt.updated_at.to_rfc3339();

        conn.execute(
            r#"
            INSERT INTO cue_card_prompts (
                id, document_id, session_id, part, topic, cue_questions, preparation_notes, candidate_notes, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
            ON CONFLICT(id) DO UPDATE SET
                document_id = excluded.document_id,
                session_id = excluded.session_id,
                part = excluded.part,
                topic = excluded.topic,
                cue_questions = excluded.cue_questions,
                preparation_notes = excluded.preparation_notes,
                candidate_notes = excluded.candidate_notes,
                updated_at = excluded.updated_at;
            "#,
            params![
                id_str,
                doc_id_str,
                session_id_str,
                prompt.part as i64,
                prompt.topic,
                cue_questions_json,
                prompt.preparation_notes,
                prompt.candidate_notes,
                created_at_str,
                updated_at_str,
            ],
        )?;

        Ok(())
    }

    /// Retrieves cue card prompts associated with a document.
    pub fn get_cue_card_prompts_for_document(&self, doc_id: Uuid) -> Result<Vec<CueCardPrompt>, StorageError> {
        let conn = self.conn()?;
        let doc_id_str = doc_id.to_string();

        let mut stmt = conn.prepare(
            r#"
            SELECT id, document_id, session_id, part, topic, cue_questions, preparation_notes, candidate_notes, created_at, updated_at
            FROM cue_card_prompts
            WHERE document_id = ?1
            ORDER BY part ASC, created_at ASC
            "#,
        )?;

        let rows = stmt.query_map(params![doc_id_str], |row| {
            let id_raw: String = row.get(0)?;
            let doc_id_raw: Option<String> = row.get(1)?;
            let session_id_raw: Option<String> = row.get(2)?;
            let part_raw: i64 = row.get(3)?;
            let topic: String = row.get(4)?;
            let cue_questions_raw: String = row.get(5)?;
            let prep_notes: Option<String> = row.get(6)?;
            let cand_notes: Option<String> = row.get(7)?;
            let created_at_raw: String = row.get(8)?;
            let updated_at_raw: String = row.get(9)?;

            Ok((
                id_raw,
                doc_id_raw,
                session_id_raw,
                part_raw,
                topic,
                cue_questions_raw,
                prep_notes,
                cand_notes,
                created_at_raw,
                updated_at_raw,
            ))
        })?;

        let mut list = Vec::new();
        for r in rows {
            let (
                id_raw,
                doc_id_raw,
                session_id_raw,
                part_raw,
                topic,
                cue_questions_raw,
                prep_notes,
                cand_notes,
                created_at_raw,
                updated_at_raw,
            ) = r.map_err(StorageError::DatabaseError)?;

            let id = Uuid::parse_str(&id_raw).unwrap_or_else(|_| Uuid::new_v4());
            let document_id = doc_id_raw.and_then(|s| Uuid::parse_str(&s).ok());
            let session_id = session_id_raw.and_then(|s| Uuid::parse_str(&s).ok());
            let cue_questions: Vec<String> = serde_json::from_str(&cue_questions_raw).unwrap_or_default();
            let created_at = DateTime::parse_from_rfc3339(&created_at_raw)
                .map(|dt| dt.with_timezone(&Utc))
                .unwrap_or_else(|_| Utc::now());
            let updated_at = DateTime::parse_from_rfc3339(&updated_at_raw)
                .map(|dt| dt.with_timezone(&Utc))
                .unwrap_or_else(|_| Utc::now());

            list.push(CueCardPrompt {
                id,
                document_id,
                session_id,
                part: part_raw as u8,
                topic,
                cue_questions,
                preparation_notes: prep_notes,
                candidate_notes: cand_notes,
                created_at,
                updated_at,
            });
        }

        Ok(list)
    }

    /// Deletes a cue card prompt by UUID.
    pub fn delete_cue_card_prompt(&self, id: Uuid) -> Result<(), StorageError> {
        let conn = self.conn()?;
        let id_str = id.to_string();
        let rows = conn.execute("DELETE FROM cue_card_prompts WHERE id = ?1", params![id_str])?;
        if rows == 0 {
            return Err(StorageError::NotFound(format!("Cue card prompt {} not found", id)));
        }
        Ok(())
    }

    // =========================================================================
    // BACKGROUND JOBS PERSISTENCE
    // =========================================================================

    /// Saves or updates a background transcription job.
    pub fn save_job(&self, job: &TranscriptionJob) -> Result<(), StorageError> {
        let conn = self.conn()?;
        let id_str = job.id.to_string();
        let session_id_str = job.session_id.map(|u| u.to_string());
        let state_json = serde_json::to_string(&job.state)?;
        let progress_json = serde_json::to_string(&job.progress)?;
        let created_at_str = job.created_at.to_rfc3339();
        let finished_at_str = job.finished_at.map(|dt| dt.to_rfc3339());

        conn.execute(
            r#"
            INSERT INTO jobs (
                id, session_id, audio_path, model, state_json, progress_json, created_at, finished_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            ON CONFLICT(id) DO UPDATE SET
                session_id = excluded.session_id,
                audio_path = excluded.audio_path,
                model = excluded.model,
                state_json = excluded.state_json,
                progress_json = excluded.progress_json,
                finished_at = excluded.finished_at;
            "#,
            params![
                id_str,
                session_id_str,
                job.audio_path,
                job.model,
                state_json,
                progress_json,
                created_at_str,
                finished_at_str,
            ],
        )?;

        Ok(())
    }

    /// Retrieves a background transcription job by UUID.
    pub fn get_job(&self, id: Uuid) -> Result<TranscriptionJob, StorageError> {
        let conn = self.conn()?;
        let id_str = id.to_string();

        let mut stmt = conn.prepare(
            r#"
            SELECT id, session_id, audio_path, model, state_json, progress_json, created_at, finished_at
            FROM jobs
            WHERE id = ?1
            "#,
        )?;

        let row_res = stmt.query_row(params![id_str], |row| {
            let id_raw: String = row.get(0)?;
            let session_id_raw: Option<String> = row.get(1)?;
            let audio_path: String = row.get(2)?;
            let model: String = row.get(3)?;
            let state_json: String = row.get(4)?;
            let progress_json: String = row.get(5)?;
            let created_at_raw: String = row.get(6)?;
            let finished_at_raw: Option<String> = row.get(7)?;

            Ok((
                id_raw,
                session_id_raw,
                audio_path,
                model,
                state_json,
                progress_json,
                created_at_raw,
                finished_at_raw,
            ))
        });

        let (
            id_raw,
            session_id_raw,
            audio_path,
            model,
            state_json,
            progress_json,
            created_at_raw,
            finished_at_raw,
        ) = match row_res {
            Ok(t) => t,
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                return Err(StorageError::NotFound(format!("Job {} not found", id)))
            }
            Err(e) => return Err(StorageError::DatabaseError(e)),
        };

        let job_id = Uuid::parse_str(&id_raw).unwrap_or(id);
        let session_id = session_id_raw.and_then(|s| Uuid::parse_str(&s).ok());
        let state = serde_json::from_str(&state_json)?;
        let progress = serde_json::from_str(&progress_json)?;
        let created_at = DateTime::parse_from_rfc3339(&created_at_raw)
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or_else(|_| Utc::now());
        let finished_at = finished_at_raw.and_then(|s| {
            DateTime::parse_from_rfc3339(&s)
                .map(|dt| dt.with_timezone(&Utc))
                .ok()
        });

        Ok(TranscriptionJob {
            id: job_id,
            session_id,
            audio_path,
            model,
            state,
            progress,
            created_at,
            finished_at,
        })
    }

    /// Lists all transcription jobs.
    pub fn list_jobs(&self) -> Result<Vec<TranscriptionJob>, StorageError> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare("SELECT id FROM jobs ORDER BY created_at DESC")?;
        let rows = stmt.query_map([], |row| {
            let id_str: String = row.get(0)?;
            Ok(id_str)
        })?;

        let mut ids = Vec::new();
        for r in rows {
            if let Ok(id_str) = r {
                if let Ok(uuid) = Uuid::parse_str(&id_str) {
                    ids.push(uuid);
                }
            }
        }
        drop(stmt);
        drop(conn);

        let mut list = Vec::with_capacity(ids.len());
        for id in ids {
            if let Ok(job) = self.get_job(id) {
                list.push(job);
            }
        }
        Ok(list)
    }

    /// Deletes a transcription job by UUID.
    pub fn delete_job(&self, id: Uuid) -> Result<(), StorageError> {
        let conn = self.conn()?;
        let rows = conn.execute("DELETE FROM jobs WHERE id = ?1", params![id.to_string()])?;
        if rows == 0 {
            return Err(StorageError::NotFound(format!("Job {} not found", id)));
        }
        Ok(())
    }

    // --- Translation Cache & Sentence Translations ---

    /// Retrieves a cached translation by source hash.
    pub fn get_cached_translation(&self, source_hash: &str) -> Result<Option<crate::models::translation::CachedTranslation>, StorageError> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT source_hash, source_text, translated_text, model_name, metadata, created_at \
             FROM translation_cache WHERE source_hash = ?1"
        )?;

        let mut rows = stmt.query(params![source_hash])?;
        if let Some(row) = rows.next()? {
            let entry = crate::models::translation::CachedTranslation {
                source_hash: row.get(0)?,
                source_text: row.get(1)?,
                translated_text: row.get(2)?,
                model_name: row.get(3)?,
                metadata: row.get(4)?,
                created_at: row.get(5)?,
            };
            Ok(Some(entry))
        } else {
            Ok(None)
        }
    }

    /// Saves a translation entry into the persistent SQLite cache.
    pub fn save_translation(&self, entry: &crate::models::translation::CachedTranslation) -> Result<(), StorageError> {
        let conn = self.conn()?;
        conn.execute(
            "INSERT OR REPLACE INTO translation_cache (source_hash, source_text, translated_text, model_name, metadata, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                entry.source_hash,
                entry.source_text,
                entry.translated_text,
                entry.model_name,
                entry.metadata,
                entry.created_at,
            ],
        )?;
        Ok(())
    }

    /// Clears the translation cache. Returns the number of cleared entries.
    pub fn clear_translation_cache(&self) -> Result<usize, StorageError> {
        let conn = self.conn()?;
        let count = conn.execute("DELETE FROM translation_cache", [])?;
        Ok(count)
    }

    /// Saves sentence-level translations for a transcript session.
    pub fn save_transcript_translations(
        &self,
        session_id: &str,
        translations: &[(usize, String, String)],
    ) -> Result<(), StorageError> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let now = chrono::Utc::now().to_rfc3339();

        for (idx, src, trans) in translations {
            tx.execute(
                "INSERT OR REPLACE INTO transcript_translations (session_id, sentence_index, source_sentence, translated_sentence, created_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![session_id, *idx as i64, src, trans, now],
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    /// Retrieves all sentence translations for a given session, ordered by sentence index.
    pub fn get_transcript_translations(
        &self,
        session_id: &str,
    ) -> Result<Vec<(usize, String, String)>, StorageError> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT sentence_index, source_sentence, translated_sentence \
             FROM transcript_translations WHERE session_id = ?1 ORDER BY sentence_index ASC"
        )?;

        let rows = stmt.query_map(params![session_id], |row| {
            let idx: i64 = row.get(0)?;
            let src: String = row.get(1)?;
            let trans: String = row.get(2)?;
            Ok((idx as usize, src, trans))
        })?;

        let mut result = Vec::new();
        for r in rows {
            result.push(r?);
        }
        Ok(result)
    }
}

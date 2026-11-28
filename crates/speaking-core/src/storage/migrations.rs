//! Versioned SQLite schema migrations.
//!
//! Provides transactional forward migrations, automatic migration execution on open,
//! and schema version tracking for the IELTS Speaking Studio persistence layer.

use crate::errors::StorageError;
use chrono::Utc;
use rusqlite::Connection;

pub struct Migration {
    pub version: i32,
    pub description: &'static str,
    pub sql: &'static str,
}

pub static MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        description: "Initial schema: sessions, documents, session_documents, transcripts, cache, jobs",
        sql: r#"
-- Schema migrations tracker
CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    description TEXT NOT NULL,
    applied_at TEXT NOT NULL
);

-- Learning sessions
CREATE TABLE IF NOT EXISTS learning_sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    audio_file_path TEXT,
    audio_hash TEXT,
    transcript_id TEXT,
    status TEXT NOT NULL,
    metadata TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Question documents metadata
CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    original_filename TEXT NOT NULL,
    stored_filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    format TEXT NOT NULL,
    file_size_bytes INTEGER NOT NULL,
    file_hash TEXT NOT NULL,
    page_count INTEGER,
    created_at TEXT NOT NULL
);

-- Session to document association (many-to-many relationship)
CREATE TABLE IF NOT EXISTS session_documents (
    session_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (session_id, document_id)
);

-- Full transcript records
CREATE TABLE IF NOT EXISTS transcripts (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    audio_hash TEXT NOT NULL,
    mode TEXT NOT NULL,
    language TEXT NOT NULL,
    full_text TEXT NOT NULL,
    words_json TEXT NOT NULL,
    sentences_json TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Audio/Transcript caching table
CREATE TABLE IF NOT EXISTS transcript_cache (
    cache_key TEXT PRIMARY KEY,
    audio_hash TEXT NOT NULL,
    model_name TEXT NOT NULL,
    settings_hash TEXT NOT NULL,
    transcript_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

-- Background transcription jobs
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    audio_path TEXT NOT NULL,
    model TEXT NOT NULL,
    state_json TEXT NOT NULL,
    progress_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    finished_at TEXT
);

-- Optimized query indexes
CREATE INDEX IF NOT EXISTS idx_transcript_cache_audio_hash ON transcript_cache(audio_hash);
CREATE INDEX IF NOT EXISTS idx_documents_session_id ON documents(session_id);
CREATE INDEX IF NOT EXISTS idx_transcripts_session_id ON transcripts(session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON learning_sessions(updated_at DESC);
"#,
    },
    Migration {
        version: 2,
        description: "Secondary indexes for audio hash lookups and document hash deduplication",
        sql: r#"
CREATE INDEX IF NOT EXISTS idx_transcripts_audio_hash ON transcripts(audio_hash);
CREATE INDEX IF NOT EXISTS idx_documents_file_hash ON documents(file_hash);
"#,
    },
    Migration {
        version: 3,
        description: "Document annotations, revisions, and cue card prompts",
        sql: r#"
-- Document annotations for PDF / document markups
CREATE TABLE IF NOT EXISTS document_annotations (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL,
    page_number INTEGER NOT NULL,
    annotation_type TEXT NOT NULL,
    data_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
);

-- Document revision history (tracks versions of edited documents)
CREATE TABLE IF NOT EXISTS document_revisions (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL,
    revision_number INTEGER NOT NULL,
    file_hash TEXT NOT NULL,
    file_size_bytes INTEGER NOT NULL,
    summary TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
);

-- IELTS Cue Card Prompts (Part 1, Part 2 cue cards, Part 3 follow-ups)
CREATE TABLE IF NOT EXISTS cue_card_prompts (
    id TEXT PRIMARY KEY,
    document_id TEXT,
    session_id TEXT,
    part INTEGER NOT NULL,
    topic TEXT NOT NULL,
    cue_questions TEXT NOT NULL,
    preparation_notes TEXT,
    candidate_notes TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_document_annotations_doc_id ON document_annotations(document_id);
CREATE INDEX IF NOT EXISTS idx_document_revisions_doc_id ON document_revisions(document_id);
CREATE INDEX IF NOT EXISTS idx_cue_card_prompts_doc_id ON cue_card_prompts(document_id);
CREATE INDEX IF NOT EXISTS idx_cue_card_prompts_session_id ON cue_card_prompts(session_id);
"#,
    },
    Migration {
        version: 4,
        description: "Translation cache and transcript sentence translation tables",
        sql: r#"
CREATE TABLE IF NOT EXISTS translation_cache (
    source_hash TEXT PRIMARY KEY,
    source_text TEXT NOT NULL,
    translated_text TEXT NOT NULL,
    model_name TEXT NOT NULL,
    metadata TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_translation_cache_source_hash ON translation_cache(source_hash);

CREATE TABLE IF NOT EXISTS transcript_translations (
    session_id TEXT NOT NULL,
    sentence_index INTEGER NOT NULL,
    source_sentence TEXT NOT NULL,
    translated_sentence TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (session_id, sentence_index)
);
CREATE INDEX IF NOT EXISTS idx_transcript_translations_session ON transcript_translations(session_id);
"#,
    },
    Migration {
        version: 5,
        description: "Drop duplicate primary-key indexes and add composite transcript session/updated index",
        sql: r#"
DROP INDEX IF EXISTS idx_translation_cache_source_hash;
DROP INDEX IF EXISTS idx_transcript_translations_session;
CREATE INDEX IF NOT EXISTS idx_transcripts_session_updated ON transcripts(session_id, updated_at DESC);
"#,
    },
];

/// Runs all pending schema migrations inside atomic transactions.
pub fn run_migrations(conn: &mut Connection) -> Result<(), StorageError> {
    // Ensure migrations table exists first
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            description TEXT NOT NULL,
            applied_at TEXT NOT NULL
        );
        "#,
    )?;

    // Query current max version
    let current_version: i32 = conn
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);

    for migration in MIGRATIONS {
        if migration.version > current_version {
            let tx = conn.transaction()?;
            tx.execute_batch(migration.sql).map_err(|e| {
                StorageError::MigrationError(format!(
                    "Migration {} ('{}') failed: {}",
                    migration.version, migration.description, e
                ))
            })?;

            let now = Utc::now().to_rfc3339();
            tx.execute(
                "INSERT INTO schema_migrations (version, description, applied_at) VALUES (?1, ?2, ?3)",
                rusqlite::params![migration.version, migration.description, now],
            ).map_err(|e| {
                StorageError::MigrationError(format!(
                    "Failed to record migration {}: {}",
                    migration.version, e
                ))
            })?;

            tx.commit()?;
        }
    }

    Ok(())
}

/// Returns the latest applied schema version.
pub fn get_current_version(conn: &Connection) -> Result<i32, StorageError> {
    let exists: bool = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
            [],
            |_| Ok(true),
        )
        .unwrap_or(false);

    if !exists {
        return Ok(0);
    }

    let version: i32 = conn
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);

    Ok(version)
}

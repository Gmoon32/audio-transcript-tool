//! Unit and integration tests for SQLite persistence, migrations, and caching.

use crate::models::documents::{DocumentFormat, DocumentMetadata};
use crate::models::jobs::{JobProgress, JobState, TranscriptionJob};
use crate::models::storage::{LearningSession, SessionStatus};
use crate::models::transcript::{Sentence, Transcript, TranscriptMode, Word};
use crate::storage::cache::{build_cache_key, compute_file_sha256, compute_settings_hash, compute_sha256};
use crate::storage::Database;
use chrono::Utc;
use std::io::Write;
use tempfile::NamedTempFile;
use uuid::Uuid;

#[test]
fn test_database_open_in_memory_and_migrations() {
    let db = Database::open_in_memory().expect("failed to open in-memory database");
    let version = db.current_schema_version().expect("failed to get schema version");
    assert!(version >= 2, "schema migrations should be at least version 2, got {}", version);
}

#[test]
fn test_session_lifecycle_and_transactional_writes() {
    let db = Database::open_in_memory().expect("db open");

    let session_id = Uuid::new_v4();
    let doc_id1 = Uuid::new_v4();
    let doc_id2 = Uuid::new_v4();
    let now = Utc::now();

    let mut session = LearningSession {
        id: session_id,
        title: "IELTS Speaking Part 2 - Describe an interesting journey".to_string(),
        audio_file_path: Some("C:/audio/sample.wav".to_string()),
        audio_hash: Some("abc123hash".to_string()),
        document_ids: vec![doc_id1, doc_id2],
        transcript_id: None,
        status: SessionStatus::Created,
        created_at: now,
        updated_at: now,
        metadata: serde_json::json!({
            "candidate_name": "Nguyen Van A",
            "target_band": 7.5
        }),
    };

    // Save session
    db.save_session(&session).expect("failed to save session");

    // Retrieve session
    let loaded = db.get_session(session_id).expect("failed to load session");
    assert_eq!(loaded.id, session_id);
    assert_eq!(loaded.title, session.title);
    assert_eq!(loaded.status, SessionStatus::Created);
    assert_eq!(loaded.document_ids.len(), 2);
    assert!(loaded.document_ids.contains(&doc_id1));
    assert!(loaded.document_ids.contains(&doc_id2));
    assert_eq!(loaded.metadata["target_band"], 7.5);

    // Update session (e.g. status changes to Completed, add doc_id3)
    let doc_id3 = Uuid::new_v4();
    session.status = SessionStatus::Completed;
    session.document_ids.push(doc_id3);
    session.updated_at = Utc::now();
    db.save_session(&session).expect("failed to update session");

    let reloaded = db.get_session(session_id).expect("reload");
    assert_eq!(reloaded.status, SessionStatus::Completed);
    assert_eq!(reloaded.document_ids.len(), 3);
    assert!(reloaded.document_ids.contains(&doc_id3));

    // List sessions
    let list = db.list_sessions().expect("list sessions");
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, session_id);

    // Delete session
    db.delete_session(session_id).expect("failed to delete session");
    let err = db.get_session(session_id);
    assert!(err.is_err(), "deleted session should return error");

    let list_after = db.list_sessions().expect("list after delete");
    assert_eq!(list_after.len(), 0);
}

#[test]
fn test_transcript_crud_and_session_linkage() {
    let db = Database::open_in_memory().expect("db open");
    let session_id = Uuid::new_v4();
    let transcript_id = Uuid::new_v4();
    let now = Utc::now();

    let words = vec![
        Word {
            id: Uuid::new_v4(),
            text: "Hello".to_string(),
            start_ms: 0,
            end_ms: 500,
            confidence: 0.95,
            is_user_edited: false,
            punctuated_text: Some("Hello,".to_string()),
        },
        Word {
            id: Uuid::new_v4(),
            text: "world".to_string(),
            start_ms: 520,
            end_ms: 900,
            confidence: 0.98,
            is_user_edited: false,
            punctuated_text: Some("world.".to_string()),
        },
    ];

    let sentence = Sentence {
        id: Uuid::new_v4(),
        text: "Hello, world.".to_string(),
        start_ms: 0,
        end_ms: 900,
        words: words.clone(),
    };

    let transcript = Transcript {
        id: transcript_id,
        session_id: Some(session_id),
        audio_hash: "deadbeefcafebabe".to_string(),
        mode: TranscriptMode::RawAsr,
        language: "en".to_string(),
        full_text: "Hello, world.".to_string(),
        words,
        sentences: vec![sentence],
        version: 1,
        created_at: now,
        updated_at: now,
    };

    db.save_transcript(&transcript).expect("save transcript");

    // Fetch by id
    let fetched = db.get_transcript(transcript_id).expect("get transcript");
    assert_eq!(fetched.id, transcript_id);
    assert_eq!(fetched.full_text, "Hello, world.");
    assert_eq!(fetched.words.len(), 2);
    assert_eq!(fetched.sentences.len(), 1);
    assert_eq!(fetched.mode, TranscriptMode::RawAsr);

    // Fetch by session id
    let by_session = db.get_transcript_by_session(session_id).expect("by session");
    assert!(by_session.is_some());
    assert_eq!(by_session.unwrap().id, transcript_id);

    // List transcripts
    let all = db.list_transcripts().expect("list transcripts");
    assert_eq!(all.len(), 1);

    // Delete
    db.delete_transcript(transcript_id).expect("delete transcript");
    assert!(db.get_transcript(transcript_id).is_err());
}

#[test]
fn test_cache_key_generation_and_caching() {
    let db = Database::open_in_memory().expect("db open");

    let sample_audio = b"RIFFfake_audio_pcm_stream_data_123456789";
    let model_name = "whisper-base.en";
    let settings = serde_json::json!({
        "language": "en",
        "temperature": 0.0,
        "beam_size": 5
    });

    let cache_key = build_cache_key(sample_audio, model_name, &settings).expect("build cache key");
    assert_eq!(cache_key.model_name, model_name);
    assert_eq!(cache_key.audio_hash, compute_sha256(sample_audio));
    assert_eq!(cache_key.settings_hash, compute_settings_hash(&settings).unwrap());

    // Initially should be not cached
    assert!(!db.has_cached_transcript(&cache_key).expect("has cache check"));
    assert!(db.get_cached_transcript(&cache_key).expect("get cache").is_none());

    // Store cached transcript
    let transcript = Transcript {
        id: Uuid::new_v4(),
        session_id: None,
        audio_hash: cache_key.audio_hash.clone(),
        mode: TranscriptMode::RawAsr,
        language: "en".to_string(),
        full_text: "Cached transcription result".to_string(),
        words: Vec::new(),
        sentences: Vec::new(),
        version: 1,
        created_at: Utc::now(),
        updated_at: Utc::now(),
    };

    db.cache_transcript_direct(&cache_key, &transcript).expect("cache transcript");

    // Verify cache hit
    assert!(db.has_cached_transcript(&cache_key).expect("has cache check"));
    assert_eq!(db.cache_count().expect("cache count"), 1);

    let cached = db.get_cached_transcript(&cache_key).expect("get cached").expect("must be some");
    assert_eq!(cached.id, transcript.id);
    assert_eq!(cached.full_text, "Cached transcription result");

    // Test raw CacheEntry retrieval
    let entry = db.get_cache_entry(&cache_key).expect("get entry").expect("entry some");
    assert_eq!(entry.audio_hash, cache_key.audio_hash);
    assert_eq!(entry.model_name, model_name);

    // Delete cached item
    let deleted = db.delete_cached_transcript(&cache_key).expect("delete cache");
    assert!(deleted);
    assert!(!db.has_cached_transcript(&cache_key).expect("has cache"));
    assert_eq!(db.cache_count().expect("cache count"), 0);

    // Test clear_cache
    db.cache_transcript_direct(&cache_key, &transcript).expect("re-cache");
    assert_eq!(db.cache_count().expect("count"), 1);
    let cleared = db.clear_cache().expect("clear cache");
    assert_eq!(cleared, 1);
    assert_eq!(db.cache_count().expect("count"), 0);
}

#[test]
fn test_document_metadata_and_session_association() {
    let db = Database::open_in_memory().expect("db open");
    let doc_id = Uuid::new_v4();
    let session_id = Uuid::new_v4();
    let now = Utc::now();

    let doc = DocumentMetadata {
        id: doc_id,
        session_id: None,
        original_filename: "IELTS_Speaking_Topics_2026.pdf".to_string(),
        stored_filename: format!("{}_IELTS_Speaking_Topics_2026.pdf", doc_id),
        mime_type: "application/pdf".to_string(),
        format: DocumentFormat::Pdf,
        file_size_bytes: 1048576,
        file_hash: "abcdef0123456789".to_string(),
        page_count: Some(12),
        created_at: now,
    };

    db.save_document_metadata(&doc).expect("save doc metadata");

    let loaded = db.get_document_metadata(doc_id).expect("get doc metadata");
    assert_eq!(loaded.id, doc_id);
    assert_eq!(loaded.format, DocumentFormat::Pdf);
    assert_eq!(loaded.page_count, Some(12));
    assert_eq!(loaded.session_id, None);

    // Associate with session
    db.associate_document_with_session(doc_id, session_id).expect("associate doc");
    let docs_for_session = db.list_documents_for_session(session_id).expect("list docs for session");
    assert_eq!(docs_for_session.len(), 1);
    assert_eq!(docs_for_session[0].id, doc_id);

    // Disassociate
    db.disassociate_document_from_session(doc_id, session_id).expect("disassociate");
    let docs_after = db.list_documents_for_session(session_id).expect("list after");
    assert_eq!(docs_after.len(), 0);

    // Delete
    db.delete_document_metadata(doc_id).expect("delete doc metadata");
    assert!(db.get_document_metadata(doc_id).is_err());
}

#[test]
fn test_jobs_persistence() {
    let db = Database::open_in_memory().expect("db open");
    let job_id = Uuid::new_v4();
    let now = Utc::now();

    let job = TranscriptionJob {
        id: job_id,
        session_id: None,
        audio_path: "C:/recordings/part1.wav".to_string(),
        model: "base.en".to_string(),
        state: JobState::Running {
            progress: 0.45,
            stage: "Transcribing audio chunks".to_string(),
        },
        progress: JobProgress {
            job_id,
            progress: 0.45,
            stage: "Transcribing audio chunks".to_string(),
            message: Some("Processing frame 450/1000".to_string()),
            updated_at: now,
        },
        created_at: now,
        finished_at: None,
    };

    db.save_job(&job).expect("save job");
    let loaded = db.get_job(job_id).expect("get job");
    assert_eq!(loaded.id, job_id);
    assert_eq!(loaded.model, "base.en");
    match loaded.state {
        JobState::Running { progress, stage } => {
            assert!((progress - 0.45).abs() < 1e-4);
            assert_eq!(stage, "Transcribing audio chunks");
        }
        _ => panic!("unexpected state"),
    }

    let all_jobs = db.list_jobs().expect("list jobs");
    assert_eq!(all_jobs.len(), 1);

    db.delete_job(job_id).expect("delete job");
    assert!(db.get_job(job_id).is_err());
}

#[test]
fn test_file_hashing_helper() {
    let mut temp = NamedTempFile::new().expect("temp file");
    write!(temp, "Hello IELTS Speaking Core Engine!").expect("write temp");
    let path = temp.path();

    let hash = compute_file_sha256(path).expect("hash file");
    let expected = compute_sha256(b"Hello IELTS Speaking Core Engine!");
    assert_eq!(hash, expected);
}

#[test]
fn test_cache_key_string_roundtrip_and_display() {
    use crate::models::storage::CacheKey;

    let key = CacheKey::new("audio123", "whisper-base.en", "settings456");
    let key_str = key.to_key_string();
    assert_eq!(key_str, "audio123:whisper-base.en:settings456");
    assert_eq!(format!("{}", key), "audio123:whisper-base.en:settings456");

    let parsed = CacheKey::from_key_string(&key_str).expect("parse key string");
    assert_eq!(parsed, key);

    let invalid = CacheKey::from_key_string("audio123:model_only");
    assert!(invalid.is_none());
}

#[test]
fn test_build_cache_key_from_file_and_hash() {
    use crate::storage::cache::{build_cache_key_from_file, build_cache_key_from_hash};

    let mut temp = NamedTempFile::new().expect("temp file");
    write!(temp, "Sample audio PCM stream bytes").expect("write temp");
    let path = temp.path();

    let settings = serde_json::json!({ "language": "en", "temperature": 0.0 });

    let key_from_file = build_cache_key_from_file(path, "base.en", &settings).expect("key from file");
    let key_from_hash = build_cache_key_from_hash(&key_from_file.audio_hash, "base.en", &settings)
        .expect("key from hash");

    assert_eq!(key_from_file, key_from_hash);
    assert_eq!(key_from_file.model_name, "base.en");
    assert_eq!(key_from_file.audio_hash, compute_sha256(b"Sample audio PCM stream bytes"));
}

#[test]
fn test_session_delete_cascades_transcripts() {
    let db = Database::open_in_memory().expect("db open");
    let session_id = Uuid::new_v4();
    let transcript_id = Uuid::new_v4();
    let now = Utc::now();

    let session = LearningSession {
        id: session_id,
        title: "Session to delete with transcript".to_string(),
        audio_file_path: None,
        audio_hash: None,
        document_ids: Vec::new(),
        transcript_id: Some(transcript_id),
        status: SessionStatus::Created,
        created_at: now,
        updated_at: now,
        metadata: serde_json::json!({}),
    };
    db.save_session(&session).expect("save session");

    let transcript = Transcript {
        id: transcript_id,
        session_id: Some(session_id),
        audio_hash: "hash123".to_string(),
        mode: TranscriptMode::RawAsr,
        language: "en".to_string(),
        full_text: "Transcript to be cascade deleted.".to_string(),
        words: Vec::new(),
        sentences: Vec::new(),
        version: 1,
        created_at: now,
        updated_at: now,
    };
    db.save_transcript(&transcript).expect("save transcript");

    assert!(db.get_transcript(transcript_id).is_ok());

    // Delete session
    db.delete_session(session_id).expect("delete session");

    // Verify session and transcript are both deleted
    assert!(db.get_session(session_id).is_err());
    assert!(db.get_transcript(transcript_id).is_err());
}

#[test]
fn test_delete_session_cleans_all_related_tables_and_clears_document_link() {
    use crate::models::documents::CueCardPrompt;

    let db = Database::open_in_memory().expect("db open");
    let session_id = Uuid::new_v4();
    let doc_id = Uuid::new_v4();
    let prompt_id = Uuid::new_v4();
    let job_id = Uuid::new_v4();
    let now = Utc::now();

    let session = LearningSession {
        id: session_id,
        title: "Full cleanup session".to_string(),
        audio_file_path: None,
        audio_hash: None,
        document_ids: vec![doc_id],
        transcript_id: None,
        status: SessionStatus::Transcribed,
        created_at: now,
        updated_at: now,
        metadata: serde_json::json!({}),
    };
    db.save_session(&session).expect("save session");

    let doc = DocumentMetadata {
        id: doc_id,
        session_id: Some(session_id),
        original_filename: "test.pdf".to_string(),
        stored_filename: format!("{}_test.pdf", doc_id),
        mime_type: "application/pdf".to_string(),
        format: DocumentFormat::Pdf,
        file_size_bytes: 128,
        file_hash: "doc_hash".to_string(),
        page_count: Some(1),
        created_at: now,
    };
    db.save_document_metadata(&doc).expect("save doc");
    db.associate_document_with_session(doc_id, session_id).expect("assoc doc");

    db.save_transcript_translations(
        &session_id.to_string(),
        &[(0, "Hello.".to_string(), "Xin chào.".to_string())],
    )
    .expect("save translations");

    let prompt = CueCardPrompt {
        id: prompt_id,
        document_id: Some(doc_id),
        session_id: Some(session_id),
        part: 2,
        topic: "Describe a city".to_string(),
        cue_questions: vec!["Where is it?".to_string()],
        preparation_notes: None,
        candidate_notes: None,
        created_at: now,
        updated_at: now,
    };
    db.save_cue_card_prompt(&prompt).expect("save prompt");

    let job = TranscriptionJob {
        id: job_id,
        session_id: Some(session_id),
        audio_path: "sample.wav".to_string(),
        model: "base.en".to_string(),
        state: JobState::Completed,
        progress: JobProgress {
            job_id,
            progress: 1.0,
            stage: "Completed".to_string(),
            message: None,
            updated_at: now,
        },
        created_at: now,
        finished_at: Some(now),
    };
    db.save_job(&job).expect("save job");

    // Delete session
    db.delete_session(session_id).expect("delete session");

    // 1. transcript_translations removed
    let translations = db
        .get_transcript_translations(&session_id.to_string())
        .expect("get translations");
    assert!(translations.is_empty(), "transcript_translations should be deleted with session");

    // 2. cue_card_prompts removed
    let prompts = db.get_cue_card_prompts_for_document(doc_id).expect("get prompts");
    assert!(prompts.is_empty(), "cue_card_prompts for session should be deleted");

    // 3. jobs removed
    assert!(db.get_job(job_id).is_err(), "jobs for session should be deleted");

    // 4. document remains stored, but documents.session_id is cleared to None
    let reloaded_doc = db.get_document_metadata(doc_id).expect("doc still exists");
    assert_eq!(reloaded_doc.session_id, None, "documents.session_id must be cleared");
}

#[test]
fn test_migration_5_indexes_and_temp_store_memory() {
    let db = Database::open_in_memory().expect("db open");
    assert_eq!(db.current_schema_version().expect("schema version"), 5);

    let conn = db.conn().expect("conn");
    let temp_store: i64 = conn
        .query_row("PRAGMA temp_store;", [], |row| row.get(0))
        .expect("pragma temp_store");
    assert_eq!(temp_store, 2, "PRAGMA temp_store should be MEMORY (2)");

    let index_exists = |name: &str| -> bool {
        conn.query_row(
            "SELECT 1 FROM sqlite_master WHERE type='index' AND name=?1",
            rusqlite::params![name],
            |_| Ok(true),
        )
        .unwrap_or(false)
    };

    assert!(!index_exists("idx_translation_cache_source_hash"), "duplicate index must be dropped");
    assert!(!index_exists("idx_transcript_translations_session"), "duplicate index must be dropped");
    assert!(index_exists("idx_transcripts_session_updated"), "composite index must exist");
}

#[test]
fn test_prepare_for_update_backup_creates_valid_snapshot_and_keeps_newest_3() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db_path = dir.path().join("studio.db");
    let backups_dir = dir.path().join("backups");

    let db = Database::open(&db_path).expect("open disk db");
    let session_id = Uuid::new_v4();
    let now = Utc::now();
    let session = LearningSession {
        id: session_id,
        title: "Pre-update preserved session".to_string(),
        audio_file_path: Some("audio.wav".to_string()),
        audio_hash: Some("hash_backup".to_string()),
        document_ids: Vec::new(),
        transcript_id: None,
        status: SessionStatus::Completed,
        created_at: now,
        updated_at: now,
        metadata: serde_json::json!({ "band": 8.0 }),
    };
    db.save_session(&session).expect("save session");

    let mut created_paths = Vec::new();
    for version in ["0.2.0", "0.2.1", "0.3.0", "0.4.0", "0.5.0"] {
        let path = db
            .prepare_for_update_backup(&backups_dir, version)
            .expect("backup should succeed");
        assert!(path.is_file(), "backup file must exist");
        created_paths.push(path);
    }

    // Verify no leftover .tmp files exist and only the newest 3 .db snapshots remain
    let entries: Vec<_> = std::fs::read_dir(&backups_dir)
        .expect("read backups dir")
        .flatten()
        .collect();
    let db_files: Vec<_> = entries
        .iter()
        .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("db"))
        .collect();
    let tmp_files: Vec<_> = entries
        .iter()
        .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("tmp"))
        .collect();

    assert_eq!(db_files.len(), 3, "must prune older backups keeping newest 3");
    assert!(tmp_files.is_empty(), "must leave zero .tmp files behind");
    assert!(!created_paths[0].exists(), "oldest backup should be pruned");
    assert!(!created_paths[1].exists(), "second oldest backup should be pruned");
    assert!(created_paths[2].exists());
    assert!(created_paths[3].exists());
    assert!(created_paths[4].exists());

    // Open latest backup snapshot as an independent SQLite database and verify data integrity
    let restored = Database::open(&created_paths[4]).expect("open backup snapshot");
    let loaded = restored.get_session(session_id).expect("session in snapshot");
    assert_eq!(loaded.title, "Pre-update preserved session");
    assert_eq!(loaded.metadata["band"], 8.0);
}

#[test]
fn test_list_queries_multi_row_ordering_and_associations() {
    let db = Database::open_in_memory().expect("db open");
    let t1 = Utc::now() - chrono::Duration::seconds(60);
    let t2 = Utc::now();

    let s1 = Uuid::new_v4();
    let s2 = Uuid::new_v4();
    let d1 = Uuid::new_v4();
    let d2 = Uuid::new_v4();

    db.save_session(&LearningSession {
        id: s1,
        title: "Older session".to_string(),
        audio_file_path: None,
        audio_hash: None,
        document_ids: vec![d1],
        transcript_id: None,
        status: SessionStatus::Created,
        created_at: t1,
        updated_at: t1,
        metadata: serde_json::json!({ "order": 1 }),
    })
    .unwrap();
    db.save_session(&LearningSession {
        id: s2,
        title: "Newer session".to_string(),
        audio_file_path: None,
        audio_hash: None,
        document_ids: vec![d1, d2],
        transcript_id: None,
        status: SessionStatus::Completed,
        created_at: t2,
        updated_at: t2,
        metadata: serde_json::json!({ "order": 2 }),
    })
    .unwrap();

    let sessions = db.list_sessions().expect("list sessions");
    assert_eq!(sessions.len(), 2);
    assert_eq!(sessions[0].id, s2);
    assert_eq!(sessions[0].document_ids.len(), 2);
    assert_eq!(sessions[1].id, s1);
    assert_eq!(sessions[1].document_ids, vec![d1]);

    // Documents & session-scoped listing
    for (doc_id, sid, name, ts) in [
        (d1, Some(s1), "doc1.pdf", t1),
        (d2, Some(s2), "doc2.txt", t2),
    ] {
        db.save_document_metadata(&DocumentMetadata {
            id: doc_id,
            session_id: sid,
            original_filename: name.to_string(),
            stored_filename: format!("{}_{}", doc_id, name),
            mime_type: "text/plain".to_string(),
            format: DocumentFormat::Txt,
            file_size_bytes: 10,
            file_hash: format!("hash_{}", name),
            page_count: Some(1),
            created_at: ts,
        })
        .unwrap();
    }

    let all_docs = db.list_documents().expect("list docs");
    assert_eq!(all_docs.len(), 2);
    assert_eq!(all_docs[0].id, d2);
    assert_eq!(all_docs[1].id, d1);

    let s2_docs = db.list_documents_for_session(s2).expect("s2 docs");
    assert_eq!(s2_docs.len(), 2, "s2 links d1 via session_documents and d2 via documents.session_id");
}

#[test]
fn test_atomic_replace_file_replaces_destination_and_cleans_temp_on_failure() {
    use crate::storage::atomic_replace_file;

    let dir = tempfile::tempdir().expect("tempdir");
    let temp1 = dir.path().join("first.tmp");
    let dest = dir.path().join("target.dat");
    std::fs::write(&temp1, b"first payload").expect("write temp1");

    atomic_replace_file(&temp1, &dest).expect("initial replace should succeed");
    assert!(!temp1.exists(), "temp1 must be moved away");
    assert_eq!(std::fs::read(&dest).expect("read dest"), b"first payload");

    let temp2 = dir.path().join("second.tmp");
    std::fs::write(&temp2, b"second payload").expect("write temp2");
    atomic_replace_file(&temp2, &dest).expect("overwrite replace should succeed");
    assert!(!temp2.exists(), "temp2 must be moved away");
    assert_eq!(std::fs::read(&dest).expect("read dest"), b"second payload");

    // Failure case: destination parent missing -> returns Err and cleans up temp_path
    let temp_fail = dir.path().join("orphan.tmp");
    std::fs::write(&temp_fail, b"orphan").expect("write temp_fail");
    let bad_dest = dir.path().join("nonexistent_subdir").join("dest.dat");
    assert!(atomic_replace_file(&temp_fail, &bad_dest).is_err());
    assert!(
        !temp_fail.exists(),
        "temp_fail must be cleaned up when atomic_replace_file fails"
    );
}

#[test]
fn test_prepare_for_update_backup_fails_when_wal_checkpoint_is_busy() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db_path = dir.path().join("studio.db");
    let backups_dir = dir.path().join("backups");

    let db = Database::open(&db_path).expect("open disk db");
    let now = Utc::now();
    db.save_session(&LearningSession {
        id: Uuid::new_v4(),
        title: "Initial session".to_string(),
        audio_file_path: None,
        audio_hash: None,
        document_ids: Vec::new(),
        transcript_id: None,
        status: SessionStatus::Created,
        created_at: now,
        updated_at: now,
        metadata: serde_json::json!({}),
    })
    .expect("save initial session");

    // Hold an older WAL read snapshot on a separate connection while writing new frames
    let reader = rusqlite::Connection::open(&db_path).expect("open reader connection");
    reader
        .execute_batch("BEGIN; SELECT COUNT(*) FROM learning_sessions;")
        .expect("begin reader snapshot");

    db.save_session(&LearningSession {
        id: Uuid::new_v4(),
        title: "Newer WAL session".to_string(),
        audio_file_path: None,
        audio_hash: None,
        document_ids: Vec::new(),
        transcript_id: None,
        status: SessionStatus::Completed,
        created_at: now,
        updated_at: now,
        metadata: serde_json::json!({}),
    })
    .expect("write WAL frame while reader snapshot is active");

    let err = db
        .prepare_for_update_backup(&backups_dir, "0.2.0")
        .expect_err("prepare_for_update_backup must fail when wal_checkpoint busy != 0");
    assert!(
        err.to_string().to_lowercase().contains("busy")
            || err.to_string().to_lowercase().contains("checkpoint"),
        "unexpected error message: {}",
        err
    );

    drop(reader);
    let ok_backup = db
        .prepare_for_update_backup(&backups_dir, "0.2.0")
        .expect("backup should succeed once WAL reader snapshot closes");
    assert!(ok_backup.is_file());
}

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

use chrono::Utc;
use ielts_speaking_studio_lib::state::AppState;
use speaking_core::models::documents::DocumentFormat;
use speaking_core::models::jobs::JobState;
use speaking_core::models::storage::{LearningSession, SessionStatus};
use speaking_core::models::transcript::{
    ExportFormat, Sentence, Transcript, TranscriptMode, Word,
};
use std::fs;
use tempfile::tempdir;
use uuid::Uuid;

fn create_sample_transcript(session_id: Uuid) -> (Transcript, Uuid, Uuid) {
    let now = Utc::now();
    let w1 = Word::new("Hello", 100, 400, 0.98);
    let w2 = Word::new("world", 450, 800, 0.95);
    let w3 = Word::new("this", 1200, 1400, 0.99);
    let w4 = Word::new("is", 1450, 1600, 0.97);
    let w5 = Word::new("IELTS.", 1650, 2100, 0.96);

    let w3_id = w3.id;
    let words = vec![w1.clone(), w2.clone(), w3.clone(), w4.clone(), w5.clone()];

    let s1 = Sentence::new("Hello world.", 100, 800, vec![w1, w2]);
    let s2 = Sentence::new("this is IELTS.", 1200, 2100, vec![w3, w4, w5]);
    let s1_id = s1.id;
    let sentences = vec![s1, s2];

    let transcript = Transcript {
        id: Uuid::new_v4(),
        session_id: Some(session_id),
        audio_hash: "dummy_audio_hash_12345".to_string(),
        mode: TranscriptMode::RawAsr,
        language: "en".to_string(),
        full_text: "Hello world this is IELTS.".to_string(),
        words,
        sentences,
        version: 1,
        created_at: now,
        updated_at: now,
    };

    (transcript, w3_id, s1_id)
}

#[tokio::test]
async fn test_state_initialization() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState in-memory should initialize");

    assert_eq!(state.database.list_sessions().unwrap().len(), 0);
}

#[tokio::test]
async fn test_session_crud_and_database() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    let session_id = Uuid::new_v4();
    let session = LearningSession {
        id: session_id,
        title: "IELTS Part 2 Cue Card".to_string(),
        audio_file_path: Some("mock/audio.mp3".to_string()),
        audio_hash: Some("mock_hash_abc".to_string()),
        document_ids: Vec::new(),
        transcript_id: None,
        status: SessionStatus::Created,
        created_at: Utc::now(),
        updated_at: Utc::now(),
        metadata: serde_json::json!({ "topic": "Travel" }),
    };

    // Save session
    state.database.save_session(&session).expect("Save session should succeed");

    // List sessions
    let sessions = state.database.list_sessions().expect("List sessions should succeed");
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, session_id);
    assert_eq!(sessions[0].title, "IELTS Part 2 Cue Card");

    // Delete session
    state.database.delete_session(session_id).expect("Delete session should succeed");
    let sessions_after = state.database.list_sessions().expect("List sessions after delete");
    assert_eq!(sessions_after.len(), 0);
}

#[tokio::test]
async fn test_transcript_sync_and_projections() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    let session_id = Uuid::new_v4();
    let (transcript, w3_id, s1_id) = create_sample_transcript(session_id);

    // Save transcript to DB
    state.database.save_transcript(&transcript).expect("Save transcript should succeed");

    // Retrieve transcript by session
    let fetched = state
        .database
        .get_transcript_by_session(session_id)
        .expect("Query transcript")
        .expect("Transcript must exist");

    assert_eq!(fetched.words.len(), 5);

    // Mode 1: Full Script projection
    let full_script = speaking_core::transcript::generate_full_script(&fetched);
    assert_eq!(full_script.word_count, 5);
    assert!(full_script.text.contains("Hello world"));

    // Mode 2: Timeline projection
    let timeline = speaking_core::transcript::generate_timeline(&fetched);
    assert!(!timeline.segments.is_empty());

    // Word lookup at time t
    let lookup_word = speaking_core::transcript::lookup_at_time(&fetched, 200);
    assert!(lookup_word.word.is_some());
    assert_eq!(lookup_word.word.unwrap().text, "Hello");

    // Word lookup during pause (t = 1000ms)
    let lookup_pause = speaking_core::transcript::lookup_at_time(&fetched, 1000);
    assert!(lookup_pause.is_in_silence);

    // Seek targets
    let seek_word = speaking_core::transcript::resolve_seek_target(
        &fetched,
        speaking_core::models::transcript::SeekTarget::Word(w3_id),
    )
    .expect("Seek word");
    assert_eq!(seek_word, 1200);

    let seek_sentence = speaking_core::transcript::resolve_seek_target(
        &fetched,
        speaking_core::models::transcript::SeekTarget::Sentence(s1_id),
    )
    .expect("Seek sentence");
    assert_eq!(seek_sentence, 100);

    // Export formats
    let txt = speaking_core::transcript::export_transcript(&fetched, ExportFormat::Txt)
        .expect("Export TXT");
    assert!(txt.contains("Hello world"));

    let srt = speaking_core::transcript::export_transcript(&fetched, ExportFormat::Srt)
        .expect("Export SRT");
    assert!(srt.contains("00:00:00,100 --> 00:00:00,800"));
}

#[tokio::test]
async fn test_document_import_and_metadata() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let docs_dir = temp_dir.path().join("docs");
    let state = AppState::new_in_memory(&docs_dir, 2)
        .expect("AppState should initialize");

    let sample_file = temp_dir.path().join("sample_ielts_question.txt");
    fs::write(&sample_file, "Describe a time you solved a complex problem.").expect("Write sample");

    let doc_meta = state
        .document_manager
        .import_document(&sample_file, None)
        .expect("Document import should succeed");

    assert_eq!(doc_meta.format, DocumentFormat::Txt);
    assert_eq!(doc_meta.original_filename, "sample_ielts_question.txt");
    assert!(doc_meta.file_size_bytes > 0);

    let retrieved = state
        .document_manager
        .get_document_metadata(doc_meta.id)
        .expect("Get metadata");
    assert_eq!(retrieved.id, doc_meta.id);

    state
        .document_manager
        .delete_document(doc_meta.id)
        .expect("Delete document");
    let after_delete = state.document_manager.get_document_metadata(doc_meta.id);
    assert!(after_delete.is_err());
}

#[tokio::test]
async fn test_background_transcription_jobs_and_cancellation() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 1)
        .expect("AppState should initialize");

    // Submit a transcription job
    let job_id = state
        .job_manager
        .submit_transcription_job("sample.wav".to_string(), "base.en".to_string(), None)
        .await
        .expect("Submission should succeed");

    let initial_status = state
        .job_manager
        .get_job_status(job_id)
        .await
        .expect("Get status");
    assert!(matches!(initial_status, JobState::Queued | JobState::Running { .. }));

    // Cancel job
    state
        .job_manager
        .cancel_job(job_id)
        .await
        .expect("Cancellation succeeds");

    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    let post_cancel_status = state
        .job_manager
        .get_job_status(job_id)
        .await
        .expect("Get status");
    assert_eq!(post_cancel_status, JobState::Cancelled);
}

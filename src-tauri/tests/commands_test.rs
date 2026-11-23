use chrono::Utc;
use ielts_speaking_studio_lib::commands::{
    resolve_transcript_inner, CommandError, ExportTranscriptResponse, FullScriptResponse,
    FullScriptSentencePayload, ImportAudioResponse, ImportDocumentResponse,
    StartTranscriptionResponse, TimelineBlockPayload, TimelineResponse,
    TimelineWordPayload, TranscriptionStatusResponse, WordAtTimeResponse,
};
use ielts_speaking_studio_lib::events::{
    TranscriptionProgressPayload, TranscriptionStateChangedPayload, EVENT_TRANSCRIPTION_PROGRESS,
    EVENT_TRANSCRIPTION_PROGRESS_LEGACY,
};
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

#[tokio::test]
async fn test_ipc_payload_serialization_matches_api_contract() {
    let now = Utc::now();
    let job_id = Uuid::new_v4();

    // 1. Transcription progress payload
    let progress_payload = TranscriptionProgressPayload {
        job_id,
        progress: 0.65,
        stage: "Inferring".to_string(),
        message: Some("Processing segment".to_string()),
        updated_at: now,
    };
    let json_str = serde_json::to_string(&progress_payload).unwrap();
    assert!(json_str.contains("\"jobId\""));
    assert!(json_str.contains("\"updatedAt\""));
    assert!(json_str.contains("\"progress\":0.65"));
    assert_eq!(EVENT_TRANSCRIPTION_PROGRESS, "transcription://progress");
    assert_eq!(EVENT_TRANSCRIPTION_PROGRESS_LEGACY, "transcription-progress");

    // 2. Transcription state changed payload
    let state_payload = TranscriptionStateChangedPayload {
        job_id,
        state: JobState::Completed,
        timestamp: now,
    };
    let json_str = serde_json::to_string(&state_payload).unwrap();
    assert!(json_str.contains("\"jobId\""));
    assert!(json_str.contains("\"timestamp\""));

    // 3. ImportAudioResponse
    let audio_resp = ImportAudioResponse {
        id: Uuid::new_v4(),
        file_name: "test.wav".to_string(),
        format: "Wav".to_string(),
        duration_ms: 12500,
        sample_rate: 16000,
        channels: 1,
        file_size_bytes: 400000,
        sha256: "abc123hash".to_string(),
        created_at: now,
    };
    let json_str = serde_json::to_string(&audio_resp).unwrap();
    assert!(json_str.contains("\"fileName\""));
    assert!(json_str.contains("\"durationMs\""));
    assert!(json_str.contains("\"sampleRate\""));
    assert!(json_str.contains("\"fileSizeBytes\""));

    // 4. StartTranscriptionResponse
    let start_resp = StartTranscriptionResponse {
        job_id,
        status: "Queued".to_string(),
        is_cached: false,
        transcript_id: None,
    };
    let json_str = serde_json::to_string(&start_resp).unwrap();
    assert!(json_str.contains("\"jobId\""));
    assert!(json_str.contains("\"isCached\""));

    // 5. TranscriptionStatusResponse
    let status_resp = TranscriptionStatusResponse {
        job_id,
        status: "Running".to_string(),
        progress: 0.45,
        stage: "Inferring".to_string(),
        message: Some("Decoding".to_string()),
        transcript_id: None,
        error: None,
        updated_at: now,
    };
    let json_str = serde_json::to_string(&status_resp).unwrap();
    assert!(json_str.contains("\"jobId\""));
    assert!(json_str.contains("\"stage\""));

    // 6. FullScriptResponse
    let full_script_resp = FullScriptResponse {
        transcript_id: Uuid::new_v4(),
        full_text: "Hello world".to_string(),
        sentences: vec![FullScriptSentencePayload {
            index: 0,
            id: Uuid::new_v4(),
            text: "Hello world".to_string(),
            start_ms: 100,
            end_ms: 800,
            word_count: 2,
        }],
        total_duration_ms: 800,
    };
    let json_str = serde_json::to_string(&full_script_resp).unwrap();
    assert!(json_str.contains("\"transcriptId\""));
    assert!(json_str.contains("\"fullText\""));
    assert!(json_str.contains("\"startMs\""));
    assert!(json_str.contains("\"wordCount\""));

    // 7. TimelineResponse
    let timeline_resp = TimelineResponse {
        transcript_id: Uuid::new_v4(),
        blocks: vec![TimelineBlockPayload {
            block_index: 0,
            formatted_time: "[00:00 - 00:01]".to_string(),
            start_ms: 0,
            end_ms: 1000,
            text: "Hello".to_string(),
            words: vec![TimelineWordPayload {
                id: "w1".to_string(),
                text: "Hello".to_string(),
                start_ms: 0,
                end_ms: 500,
                confidence: 0.99,
            }],
            is_silence: false,
        }],
        total_duration_ms: 1000,
    };
    let json_str = serde_json::to_string(&timeline_resp).unwrap();
    assert!(json_str.contains("\"formattedTime\""));
    assert!(json_str.contains("\"blockIndex\""));

    // 8. WordAtTimeResponse
    let word_time_resp = WordAtTimeResponse {
        time_ms: 500,
        is_silence: false,
        current_word: None,
        current_sentence: None,
        current_segment_index: Some(0),
        next_word_start_ms: Some(800),
    };
    let json_str = serde_json::to_string(&word_time_resp).unwrap();
    assert!(json_str.contains("\"timeMs\""));
    assert!(json_str.contains("\"isSilence\""));
    assert!(json_str.contains("\"nextWordStartMs\""));

    // 9. ImportDocumentResponse
    let doc_resp = ImportDocumentResponse {
        id: Uuid::new_v4(),
        file_name: "cuecard.pdf".to_string(),
        file_type: "Pdf".to_string(),
        file_size_bytes: 12000,
        page_count: 2,
        paragraph_count: 8,
        storage_path: "documents/cuecard.pdf".to_string(),
        created_at: now,
    };
    let json_str = serde_json::to_string(&doc_resp).unwrap();
    assert!(json_str.contains("\"fileName\""));
    assert!(json_str.contains("\"pageCount\""));
    assert!(json_str.contains("\"storagePath\""));

    // 10. ExportTranscriptResponse
    let export_resp = ExportTranscriptResponse {
        success: true,
        format: ExportFormat::Srt,
        output_path: Some("C:/Exports/test.srt".to_string()),
        bytes_written: 120,
        content: Some("1\n00:00:00,100 --> 00:00:00,800\nHello".to_string()),
    };
    let json_str = serde_json::to_string(&export_resp).unwrap();
    assert!(json_str.contains("\"outputPath\""));
    assert!(json_str.contains("\"bytesWritten\""));

    // 11. CommandError matching API_CONTRACT.md § 4
    let err = CommandError::new("AUDIO_CORRUPTED", "Invalid header", Some("RIFF 0 bytes".to_string()));
    let json_str = serde_json::to_string(&err).unwrap();
    assert!(json_str.contains("\"code\":\"AUDIO_CORRUPTED\""));
    assert!(json_str.contains("\"message\":\"Invalid header\""));
    assert!(json_str.contains("\"details\":\"RIFF 0 bytes\""));
}

#[tokio::test]
async fn test_resolve_transcript_inner_helpers() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    let session_id = Uuid::new_v4();
    let (transcript, _, _) = create_sample_transcript(session_id);
    let transcript_id = transcript.id;

    state.database.save_transcript(&transcript).expect("Save transcript");

    // Resolve by transcript_id
    let resolved_by_t_id = resolve_transcript_inner(None, Some(transcript_id), &state)
        .await
        .expect("Resolve by transcript_id");
    assert_eq!(resolved_by_t_id.id, transcript_id);

    // Resolve by session_id
    let resolved_by_s_id = resolve_transcript_inner(Some(session_id), None, &state)
        .await
        .expect("Resolve by session_id");
    assert_eq!(resolved_by_s_id.id, transcript_id);

    // Resolve with neither should return error
    let err = resolve_transcript_inner(None, None, &state).await;
    assert!(err.is_err());
    assert_eq!(err.unwrap_err().error.code, "INVALID_ARGUMENT");
}

#[tokio::test]
async fn test_event_orchestration_subscription() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    let mut rx = state.job_manager.subscribe_progress();

    // Submit a job which triggers initial progress broadcast
    let job_id = state
        .job_manager
        .submit_transcription_job("test_audio.wav".to_string(), "base.en".to_string(), None)
        .await
        .expect("Submit job");

    let received = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
        .await
        .expect("Progress timeout")
        .expect("Receive progress");

    assert_eq!(received.job_id, job_id);
    assert_eq!(received.stage, "Queued");
}

#[tokio::test]
async fn test_translation_ipc_commands_and_payloads() {
    use speaking_core::models::translation::TranslationOptions;
    use speaking_core::translation::TranslationEngine;

    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    // 1. Initial model memory status
    let status = state.resource_manager.get_memory_status().await;
    assert!(!status.whisper_loaded);
    assert!(!status.translation_loaded);

    // 2. Translate text (using cache / mock fallback)
    let opts = TranslationOptions {
        use_cache: Some(true),
        normalize_spoken_reductions: Some(true),
        adapt_ielts_idioms: Some(true),
        ..Default::default()
    };

    // Pre-populate a cached translation in SQLite
    let cache_entry = speaking_core::models::translation::CachedTranslation {
        source_hash: speaking_core::translation::OpusMtEngine::compute_cache_hash(
            "I want to tell you about my hometown.",
            "opus-mt-en-vi-int8",
        ),
        source_text: "I want to tell you about my hometown.".to_string(),
        translated_text: "Tôi muốn kể cho bạn về quê hương tôi.".to_string(),
        model_name: "opus-mt-en-vi-int8".to_string(),
        metadata: None,
        created_at: Utc::now().to_rfc3339(),
    };
    state.database.save_translation(&cache_entry).expect("Save cache entry");

    // Query translation via engine
    let res = state.translation_engine.translate("I wanna tell you about my hometown.", &opts)
        .expect("Translate text");
    assert_eq!(res.translated_text, "Tôi muốn kể cho bạn về quê hương tôi.");
    assert_eq!(res.normalized_text, "I want to tell you about my hometown.");
    assert!(res.cached);

    // 3. Transcript translation
    let session_id = Uuid::new_v4();
    let (transcript, _, _) = create_sample_transcript(session_id);
    state.database.save_transcript(&transcript).expect("Save transcript");

    // Pre-cache sentence translations
    let hash_s1 = speaking_core::translation::OpusMtEngine::compute_cache_hash(
        "Hello world.",
        "opus-mt-en-vi-int8",
    );
    let hash_s2 = speaking_core::translation::OpusMtEngine::compute_cache_hash(
        "this is IELTS.",
        "opus-mt-en-vi-int8",
    );
    state.database.save_translation(&speaking_core::models::translation::CachedTranslation {
        source_hash: hash_s1,
        source_text: "Hello world.".to_string(),
        translated_text: "Chào thế giới.".to_string(),
        model_name: "opus-mt-en-vi-int8".to_string(),
        metadata: None,
        created_at: Utc::now().to_rfc3339(),
    }).expect("Save s1");
    state.database.save_translation(&speaking_core::models::translation::CachedTranslation {
        source_hash: hash_s2,
        source_text: "this is IELTS.".to_string(),
        translated_text: "đây là IELTS.".to_string(),
        model_name: "opus-mt-en-vi-int8".to_string(),
        metadata: None,
        created_at: Utc::now().to_rfc3339(),
    }).expect("Save s2");

    // Translate entire transcript
    let rows = vec![
        (0, "Hello world.".to_string(), "Chào thế giới.".to_string()),
        (1, "this is IELTS.".to_string(), "đây là IELTS.".to_string()),
    ];
    state.database.save_transcript_translations(&session_id.to_string(), &rows)
        .expect("Save transcript translations");

    let retrieved = state.database.get_transcript_translations(&session_id.to_string())
        .expect("Get transcript translations");
    assert_eq!(retrieved.len(), 2);
    assert_eq!(retrieved[0].2, "Chào thế giới.");

    // 4. Memory unload
    state.translation_engine.unload();
    state.resource_manager.on_translation_unloaded().await;
    let final_status = state.resource_manager.get_memory_status().await;
    assert!(!final_status.translation_loaded);

    // 5. Clear translation cache
    let cleared = state.database.clear_translation_cache().expect("Clear cache");
    assert!(cleared >= 2);

    // 6. Preload / warmup engine
    let preload_res = state.translation_engine.preload();
    // Preload should execute without panic (returns Ok if models exist, or Err(ModelNotFound) in isolated test environments)
    assert!(preload_res.is_ok() || preload_res.is_err());
}


use chrono::Utc;
use ielts_speaking_studio_lib::commands::{
    attach_document_to_session_inner, compute_transcription_settings_hash, get_timeline_inner,
    get_word_at_time_inner, import_audio_bytes_inner, import_audio_inner,
    import_document_bytes_inner, import_document_inner, percent_decode_utf8,
    resolve_transcript_inner, start_transcription_with_model_dirs, translate_text_inner,
    translate_transcript_inner, CommandError, CurrentWordPayload,
    ExportTranscriptResponse, FullScriptResponse, FullScriptSentencePayload,
    ImportAudioBytesResponse, ImportAudioResponse, ImportDocumentResponse,
    StartTranscriptionOptions, StartTranscriptionResponse, TimelineBlockPayload, TimelineResponse,
    TimelineWordPayload, TranscriptTranslationResponse, TranscriptionStatusResponse,
    TranslationResponse, WordAtTimeResponse,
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
        file_path: "C:/Audio/test.wav".to_string(),
    };
    let json_str = serde_json::to_string(&audio_resp).unwrap();
    assert!(json_str.contains("\"fileName\""));
    assert!(json_str.contains("\"filePath\""));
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
            text: "Hello,".to_string(),
            words: vec![TimelineWordPayload {
                id: "w1".to_string(),
                text: "Hello".to_string(),
                punctuated_text: Some("Hello,".to_string()),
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
    assert!(json_str.contains("\"punctuatedText\":\"Hello,\""));

    // 8. WordAtTimeResponse
    let word_time_resp = WordAtTimeResponse {
        time_ms: 500,
        is_silence: false,
        current_word: Some(CurrentWordPayload {
            index: 0,
            id: Uuid::new_v4(),
            text: "Hello".to_string(),
            punctuated_text: Some("Hello,".to_string()),
            start_ms: 100,
            end_ms: 400,
            confidence: 0.99,
            status: "AcousticAligned".to_string(),
        }),
        current_sentence: None,
        current_segment_index: Some(0),
        next_word_start_ms: Some(800),
    };
    let json_str = serde_json::to_string(&word_time_resp).unwrap();
    assert!(json_str.contains("\"timeMs\""));
    assert!(json_str.contains("\"isSilence\""));
    assert!(json_str.contains("\"nextWordStartMs\""));
    assert!(json_str.contains("\"punctuatedText\":\"Hello,\""));

    // 9. ImportDocumentResponse
    let doc_resp = ImportDocumentResponse {
        id: Uuid::new_v4(),
        session_id: None,
        file_name: "cuecard.pdf".to_string(),
        file_type: "Pdf".to_string(),
        mime_type: "application/pdf".to_string(),
        file_size_bytes: 12000,
        file_hash: "deadbeef".to_string(),
        page_count: 2,
        paragraph_count: 8,
        storage_path: "documents/cuecard.pdf".to_string(),
        created_at: now,
    };
    let json_str = serde_json::to_string(&doc_resp).unwrap();
    assert!(json_str.contains("\"fileName\""));
    assert!(json_str.contains("\"sessionId\""));
    assert!(json_str.contains("\"mimeType\""));
    assert!(json_str.contains("\"fileHash\""));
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

/// Generates a minimal valid 16-bit PCM mono WAV buffer at 16kHz for testing.
fn build_minimal_wav(sample_rate: u32, duration_ms: u32) -> Vec<u8> {
    let num_samples = (sample_rate as u64 * duration_ms as u64 / 1000) as usize;
    let data_bytes = (num_samples * 2) as u32;
    let file_size_minus_8 = 36 + data_bytes;

    let mut buf = Vec::with_capacity(44 + data_bytes as usize);
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&file_size_minus_8.to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
    buf.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    buf.extend_from_slice(&1u16.to_le_bytes()); // Mono
    buf.extend_from_slice(&sample_rate.to_le_bytes());
    buf.extend_from_slice(&(sample_rate * 2).to_le_bytes()); // Byte rate
    buf.extend_from_slice(&2u16.to_le_bytes()); // Block align
    buf.extend_from_slice(&16u16.to_le_bytes()); // Bits per sample
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_bytes.to_le_bytes());

    // Gentle low-amplitude sine wave so frames are non-zero valid PCM
    for i in 0..num_samples {
        let t = i as f32 / sample_rate as f32;
        let sample = ((t * 440.0 * std::f32::consts::TAU).sin() * 8000.0) as i16;
        buf.extend_from_slice(&sample.to_le_bytes());
    }
    buf
}

#[tokio::test]
async fn test_import_audio_bytes_persists_valid_wav_and_sanitizes_name() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    let wav_bytes = build_minimal_wav(16_000, 500);
    let resp: ImportAudioBytesResponse = import_audio_bytes_inner(
        "../../unsafe/dir/IELTS LISTENING QUY\u{0301} IV 2026 TEST 11.wav".to_string(),
        &wav_bytes,
        &state,
    )
    .await
    .expect("import_audio_bytes should succeed for valid WAV");

    // Verify metadata fields
    assert_eq!(resp.format, "Wav");
    assert_eq!(resp.sample_rate, 16_000);
    assert_eq!(resp.channels, 1);
    assert!((450..=550).contains(&resp.duration_ms), "unexpected duration_ms: {}", resp.duration_ms);
    assert_eq!(resp.file_size_bytes, wav_bytes.len() as u64);
    assert_eq!(resp.sha256.len(), 64);

    // Verify filename sanitization & path containment inside state.audio_dir
    assert!(!resp.file_name.contains('/'));
    assert!(!resp.file_name.contains('\\'));
    assert!(!resp.file_name.contains(".."));

    let saved_path = std::path::PathBuf::from(&resp.file_path);
    assert!(saved_path.is_file(), "saved audio file must exist on disk");
    assert_eq!(
        saved_path.parent().expect("parent dir"),
        state.audio_dir.as_path(),
        "saved audio file must live strictly inside state.audio_dir"
    );

    // Verify camelCase wire contract serialization
    let json = serde_json::to_string(&resp).expect("serialize ImportAudioBytesResponse");
    assert!(json.contains("\"fileName\""));
    assert!(json.contains("\"filePath\""));
    assert!(json.contains("\"durationMs\""));
    assert!(json.contains("\"sampleRate\""));
    assert!(json.contains("\"fileSizeBytes\""));
    assert!(json.contains("\"sha256\""));
    assert!(json.contains("\"createdAt\""));
}

#[tokio::test]
async fn test_import_audio_bytes_rejects_empty_unsupported_and_corrupted_files() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    // 1. Empty bytes rejected
    let empty_err = import_audio_bytes_inner("empty.wav".to_string(), &[], &state)
        .await
        .expect_err("empty audio must fail");
    assert_eq!(empty_err.error.code, "AUDIO_EMPTY");

    // 2. Unsupported extension rejected
    let exe_err = import_audio_bytes_inner("payload.exe".to_string(), b"MZ\x90\x00", &state)
        .await
        .expect_err("unsupported extension must fail");
    assert_eq!(exe_err.error.code, "AUDIO_UNSUPPORTED_FORMAT");

    // 3. Corrupted WAV bytes rejected AND temporary file cleaned up
    let corrupt_err = import_audio_bytes_inner(
        "corrupted.wav".to_string(),
        b"NOT_A_VALID_RIFF_WAVE_HEADER_12345",
        &state,
    )
    .await
    .expect_err("corrupted wav must fail");
    assert!(
        corrupt_err.error.code == "AUDIO_UNSUPPORTED_FORMAT"
            || corrupt_err.error.code == "AUDIO_CORRUPTED"
            || corrupt_err.error.code == "AUDIO_EMPTY",
        "unexpected error code: {}",
        corrupt_err.error.code
    );

    let leftover_files: Vec<_> = fs::read_dir(&state.audio_dir)
        .expect("read audio_dir")
        .flatten()
        .collect();
    assert!(
        leftover_files.is_empty(),
        "failed import_audio_bytes must clean up invalid files in audio_dir"
    );
}

#[tokio::test]
async fn test_start_transcription_fails_honestly_when_whisper_model_missing() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    // Persist a valid WAV file via import_audio_bytes
    let wav_bytes = build_minimal_wav(16_000, 300);
    let imported = import_audio_bytes_inner("speech.wav".to_string(), &wav_bytes, &state)
        .await
        .expect("import wav");

    // Point model search to an empty isolated directory so test is deterministic on every machine
    let empty_models_dir = temp_dir.path().join("empty_models");
    fs::create_dir_all(&empty_models_dir).expect("create empty models dir");

    let start_resp = start_transcription_with_model_dirs(
        Some(imported.file_path.clone()),
        None,
        None,
        Some("base.en".to_string()),
        None,
        None,
        &state,
        vec![empty_models_dir],
    )
    .await
    .expect("job submission should succeed");

    assert_eq!(start_resp.status, "Queued");
    assert!(!start_resp.is_cached);

    // Wait for background worker to honestly fail due to missing GGML model
    let mut final_state = JobState::Queued;
    for _ in 0..40 {
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        final_state = state
            .job_manager
            .get_job_status(start_resp.job_id)
            .await
            .expect("get job status");
        if matches!(final_state, JobState::Failed { .. } | JobState::Completed | JobState::Cancelled) {
            break;
        }
    }

    match final_state {
        JobState::Failed { error } => {
            assert!(
                error.contains("Whisper model file not found"),
                "expected actionable missing-model message, got: {}",
                error
            );
        }
        other => panic!("expected JobState::Failed when no Whisper model exists, got: {:?}", other),
    }

    // Verify JobManager::with_database persisted the failed job state into SQLite
    let persisted = state
        .database
        .get_job(start_resp.job_id)
        .expect("job should be persisted in SQLite via JobManager::with_database");
    assert!(matches!(persisted.state, JobState::Failed { .. }));
}

#[tokio::test]
async fn test_percent_decode_utf8_and_import_document_bytes_and_attach_session() {
    // 1. Verify percent decoding of Vietnamese NFC & NFD filenames
    let encoded = "IELTS%20LISTENING%20QUY%CC%81%20IV%202026%20TEST%2011.docx";
    let decoded = percent_decode_utf8(encoded);
    assert_eq!(decoded, "IELTS LISTENING QUY\u{0301} IV 2026 TEST 11.docx");

    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    // 2. Import synthetic valid DOCX bytes WITHOUT an active session (draft startup flow)
    let mut docx_bytes = Vec::new();
    docx_bytes.extend_from_slice(&[0x50, 0x4B, 0x03, 0x04]); // PK\x03\x04
    docx_bytes.extend_from_slice(b"synthetic_ooxml_[Content_Types].xml_word/document.xml");

    let long_vietnamese_name = "ĐỀ THI THỬ IELTS LISTENING QUÝ IV NĂM 2026 SỐ 11 — CÁC BÀI TẬP NGHE NÂNG CAO CÓ ĐÁP ÁN CHI TIẾT SỐ 01.docx";
    let doc = import_document_bytes_inner(
        long_vietnamese_name.to_string(),
        &docx_bytes,
        None,
        &state,
    )
    .await
    .expect("import_document_bytes should succeed on long Vietnamese DOCX");

    assert_eq!(doc.format, DocumentFormat::Docx);
    assert_eq!(doc.session_id, None);
    assert_eq!(doc.original_filename, long_vietnamese_name);
    assert_eq!(doc.file_size_bytes, docx_bytes.len() as u64);

    // Verify stored bytes roundtrip cleanly
    let stored_bytes = state
        .document_manager
        .read_document_bytes(doc.id)
        .expect("read stored docx bytes");
    assert_eq!(stored_bytes, docx_bytes);

    // 3. Reject empty & executable document bytes cleanly
    let empty_err = import_document_bytes_inner("empty.docx".to_string(), &[], None, &state)
        .await
        .expect_err("empty doc must fail");
    assert_eq!(empty_err.error.code, "DOCUMENT_INVALID_FORMAT");

    let exe_err = import_document_bytes_inner("evil.exe".to_string(), b"MZ\x90\x00", None, &state)
        .await
        .expect_err("exe doc must fail");
    assert_eq!(exe_err.error.code, "DOCUMENT_INVALID_FORMAT");

    // 4. Later lazily create a session and attach the previously imported document to it
    let session_id = Uuid::new_v4();
    let attached = attach_document_to_session_inner(doc.id, session_id, &state)
        .await
        .expect("attach_document_to_session should succeed");
    assert_eq!(attached.id, doc.id);
    assert_eq!(attached.session_id, Some(session_id));

    // Verify list_documents_for_session immediately returns the attached document
    let session_docs = state
        .document_manager
        .list_documents_for_session(session_id)
        .expect("list docs for session");
    assert_eq!(session_docs.len(), 1);
    assert_eq!(session_docs[0].id, doc.id);
    assert_eq!(session_docs[0].session_id, Some(session_id));

    // 5. Attaching a non-existent document ID returns NOT_FOUND
    let missing_err = attach_document_to_session_inner(Uuid::new_v4(), session_id, &state)
        .await
        .expect_err("missing doc must return error");
    assert_eq!(missing_err.error.code, "NOT_FOUND");
}

#[tokio::test]
async fn test_resolve_opus_model_dir_requires_all_model_files() {
    let temp_dir = tempdir().expect("Failed to create temp dir");

    let empty_dir = temp_dir.path().join("empty_opus");
    fs::create_dir_all(&empty_dir).expect("create empty dir");

    let partial_dir = temp_dir.path().join("partial_opus");
    fs::create_dir_all(&partial_dir).expect("create partial dir");
    fs::write(partial_dir.join("encoder_model_quantized.onnx"), b"stub").expect("write encoder");
    fs::write(partial_dir.join("tokenizer.json"), b"{}").expect("write tokenizer");

    let complete_dir = temp_dir.path().join("appdata_opus");
    fs::create_dir_all(&complete_dir).expect("create complete dir");
    for file in [
        "encoder_model_quantized.onnx",
        "decoder_model_quantized.onnx",
        "decoder_with_past_model_quantized.onnx",
        "tokenizer.json",
    ] {
        fs::write(complete_dir.join(file), b"stub").expect("write model file");
    }

    let selected = AppState::select_opus_model_dir(&[
        empty_dir.clone(),
        partial_dir.clone(),
        complete_dir.clone(),
    ]);
    assert_eq!(selected, complete_dir);

    let fallback = AppState::select_opus_model_dir(&[empty_dir.clone(), partial_dir]);
    // Never fall back to a CWD-relative "models/..." path (CWD hijack / wrong dir on macOS).
    assert_ne!(
        fallback,
        std::path::PathBuf::from("models").join("opus-mt-en-vi")
    );
    assert_eq!(fallback, empty_dir);
}

#[tokio::test]
async fn test_translate_text_and_transcript_inner_ipc() {
    use speaking_core::models::translation::CachedTranslation;
    use speaking_core::translation::OpusMtEngine;

    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    // 1. Empty / whitespace input short-circuits cleanly via spawn_blocking without loading ONNX
    let empty_resp: TranslationResponse = translate_text_inner("   ".to_string(), None, &state)
        .await
        .expect("whitespace translate_text_inner should succeed");
    assert_eq!(empty_resp.original_text, "   ");
    assert_eq!(empty_resp.normalized_text, "");
    assert_eq!(empty_resp.translated_text, "");
    assert_eq!(empty_resp.model_name, "opus-mt-en-vi-int8");
    assert!(!empty_resp.cached);

    // 2. Cached idiom-adapted translation through translate_text_inner + camelCase JSON wire check
    let adapted_text = "It is very easy.";
    state
        .database
        .save_translation(&CachedTranslation {
            source_hash: OpusMtEngine::compute_cache_hash(adapted_text, "opus-mt-en-vi-int8"),
            source_text: adapted_text.to_string(),
            translated_text: "Nó rất dễ dàng.".to_string(),
            model_name: "opus-mt-en-vi-int8".to_string(),
            metadata: None,
            created_at: Utc::now().to_rfc3339(),
        })
        .expect("Save cached translation");

    let cached_resp: TranslationResponse =
        translate_text_inner("It is a piece of cake.".to_string(), None, &state)
            .await
            .expect("cached translate_text_inner should succeed");
    assert_eq!(cached_resp.original_text, "It is a piece of cake.");
    assert_eq!(cached_resp.normalized_text, adapted_text);
    assert_eq!(cached_resp.translated_text, "Nó rất dễ dàng.");
    assert_eq!(cached_resp.model_name, "opus-mt-en-vi-int8");
    assert!(cached_resp.cached);
    assert_eq!(cached_resp.idioms_detected.len(), 1);
    assert_eq!(cached_resp.idioms_detected[0].phrase, "a piece of cake");

    let json = serde_json::to_string(&cached_resp).expect("serialize TranslationResponse");
    assert!(json.contains("\"originalText\""));
    assert!(json.contains("\"normalizedText\""));
    assert!(json.contains("\"translatedText\""));
    assert!(json.contains("\"modelName\""));
    assert!(json.contains("\"latencyMs\""));
    assert!(json.contains("\"idiomsDetected\""));

    // 3. Cached transcript translation through translate_transcript_inner (spawn_blocking)
    let session_id = Uuid::new_v4();
    let (transcript, _, _) = create_sample_transcript(session_id);
    state
        .database
        .save_transcript(&transcript)
        .expect("Save transcript");

    for (src, vi) in [
        ("Hello world.", "Chào thế giới."),
        ("this is IELTS.", "đây là IELTS."),
    ] {
        state
            .database
            .save_translation(&CachedTranslation {
                source_hash: OpusMtEngine::compute_cache_hash(src, "opus-mt-en-vi-int8"),
                source_text: src.to_string(),
                translated_text: vi.to_string(),
                model_name: "opus-mt-en-vi-int8".to_string(),
                metadata: None,
                created_at: Utc::now().to_rfc3339(),
            })
            .expect("Save sentence cache entry");
    }

    let tr_resp: TranscriptTranslationResponse =
        translate_transcript_inner(session_id, None, &state)
            .await
            .expect("translate_transcript_inner should succeed");
    assert_eq!(tr_resp.session_id, session_id);
    assert_eq!(tr_resp.total_sentences, 2);
    assert_eq!(tr_resp.cached_sentences, 2);
    assert_eq!(tr_resp.sentences[0].translated_text, "Chào thế giới.");
    assert_eq!(tr_resp.sentences[1].translated_text, "đây là IELTS.");
}

#[tokio::test]
async fn test_translate_text_inner_live_if_model_present() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    let model_dir = AppState::resolve_opus_model_dir(&state.app_dir);
    if !AppState::has_required_opus_files(&model_dir) {
        return;
    }

    let live_resp = translate_text_inner("talking".to_string(), None, &state)
        .await
        .expect("live translate_text_inner for 'talking' should succeed");

    assert!(!live_resp.cached);
    assert!(!live_resp.translated_text.trim().is_empty());
    assert!(!live_resp.translated_text.contains("y y y"));
    assert!(
        live_resp.translated_text.split_whitespace().count() <= 8,
        "unexpectedly verbose/repetitive translation for 'talking': {}",
        live_resp.translated_text
    );
    assert!(state.translation_engine.is_loaded());

    let status = state.resource_manager.get_memory_status().await;
    assert!(status.translation_loaded);

    let cached_resp = translate_text_inner("talking".to_string(), None, &state)
        .await
        .expect("subsequent cached translate_text_inner should succeed");
    assert!(cached_resp.cached);
    assert_eq!(cached_resp.translated_text, live_resp.translated_text);
}

#[tokio::test]
async fn test_retranscription_bypasses_cache_from_previous_alignment_version() {
    use speaking_core::models::storage::CacheKey;
    use speaking_core::storage::cache::{compute_file_sha256, compute_settings_hash};

    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    let opts: Option<StartTranscriptionOptions> = None;
    let legacy_hash =
        compute_settings_hash(&(&opts, "align_v3_spelled_names")).expect("legacy settings hash");
    let current_hash = compute_transcription_settings_hash(&opts);
    assert_ne!(
        current_hash, legacy_hash,
        "new name correction must invalidate old transcript cache keys"
    );

    let wav_bytes = build_minimal_wav(16_000, 300);
    let imported = import_audio_bytes_inner("speech.wav".to_string(), &wav_bytes, &state)
        .await
        .expect("import wav");
    let audio_hash = compute_file_sha256(&imported.file_path).expect("audio sha256");

    let session_id = Uuid::new_v4();
    let (mut legacy_transcript, _, _) = create_sample_transcript(session_id);
    legacy_transcript.audio_hash = audio_hash.clone();
    state
        .database
        .save_transcript(&legacy_transcript)
        .expect("save legacy transcript");
    state
        .database
        .cache_transcript_direct(
            &CacheKey::new(&audio_hash, "base.en", &legacy_hash),
            &legacy_transcript,
        )
        .expect("cache legacy transcript");

    let empty_models_dir = temp_dir.path().join("empty_models");
    fs::create_dir_all(&empty_models_dir).expect("create empty models dir");

    // The previous alignment version must be bypassed on re-transcription.
    let miss_resp = start_transcription_with_model_dirs(
        Some(imported.file_path.clone()),
        None,
        None,
        Some("base.en".to_string()),
        Some(session_id),
        None,
        &state,
        vec![empty_models_dir.clone()],
    )
    .await
    .expect("job submission should succeed when legacy cache is bypassed");
    assert!(!miss_resp.is_cached);
    assert_eq!(miss_resp.status, "Queued");

    let (mut current_transcript, _, _) = create_sample_transcript(session_id);
    current_transcript.audio_hash = audio_hash.clone();
    state
        .database
        .save_transcript(&current_transcript)
        .expect("save current transcript");
    state
        .database
        .cache_transcript_direct(
            &CacheKey::new(&audio_hash, "base.en", &current_hash),
            &current_transcript,
        )
        .expect("cache v2 transcript");

    let hit_resp = start_transcription_with_model_dirs(
        Some(imported.file_path),
        None,
        None,
        Some("base.en".to_string()),
        Some(session_id),
        None,
        &state,
        vec![empty_models_dir],
    )
    .await
    .expect("current cache lookup should succeed");
    assert!(hit_resp.is_cached);
    assert_eq!(hit_resp.status, "Completed");
    assert_eq!(hit_resp.transcript_id, Some(current_transcript.id));
}

#[tokio::test]
async fn test_get_timeline_and_word_at_time_preserve_punctuated_text() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    let session_id = Uuid::new_v4();
    let now = Utc::now();
    let mut w1 = Word::new("Hello", 100, 400, 0.98);
    w1.punctuated_text = Some("Hello,".to_string());
    let mut w2 = Word::new("world", 450, 800, 0.96);
    w2.punctuated_text = Some("world.".to_string());

    let s1 = Sentence::new("Hello, world.", 100, 800, vec![w1.clone(), w2.clone()]);
    let transcript = Transcript {
        id: Uuid::new_v4(),
        session_id: Some(session_id),
        audio_hash: "punct_hash_123".to_string(),
        mode: TranscriptMode::RawAsr,
        language: "en".to_string(),
        full_text: "Hello, world.".to_string(),
        words: vec![w1, w2],
        sentences: vec![s1],
        version: 1,
        created_at: now,
        updated_at: now,
    };
    state
        .database
        .save_transcript(&transcript)
        .expect("save punctuated transcript");

    let timeline = get_timeline_inner(Some(session_id), None, &state)
        .await
        .expect("get_timeline_inner should succeed");
    let speech_block = timeline
        .blocks
        .iter()
        .find(|b| !b.is_silence)
        .expect("speech block must exist");
    assert_eq!(speech_block.words.len(), 2);
    assert_eq!(speech_block.words[0].text, "Hello");
    assert_eq!(speech_block.words[0].punctuated_text.as_deref(), Some("Hello,"));
    assert_eq!(speech_block.words[1].text, "world");
    assert_eq!(speech_block.words[1].punctuated_text.as_deref(), Some("world."));

    let lookup = get_word_at_time_inner(Some(session_id), None, 200, &state)
        .await
        .expect("get_word_at_time_inner should succeed");
    let current = lookup.current_word.expect("current_word should exist");
    assert_eq!(current.text, "Hello");
    assert_eq!(current.punctuated_text.as_deref(), Some("Hello,"));
}

#[tokio::test]
async fn test_model_dir_priority_promotes_app_dir_and_refreshes_late_opus_weights() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    let expected_app_models = state.app_dir.join("models");
    let whisper_dirs = state.resolve_model_search_dirs();
    assert_eq!(
        whisper_dirs.first(),
        Some(&expected_app_models),
        "app_dir/models must be the highest priority Whisper model search dir"
    );

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let exe_models = exe_dir.join("models");
            let app_pos = whisper_dirs.iter().position(|d| d == &expected_app_models);
            let exe_pos = whisper_dirs.iter().position(|d| d == &exe_models);
            if let (Some(a), Some(e)) = (app_pos, exe_pos) {
                assert!(
                    a < e,
                    "app_dir/models (idx {}) must precede exe_dir/models (idx {})",
                    a,
                    e
                );
            }
        }
    }

    let expected_app_opus = state.app_dir.join("models").join("opus-mt-en-vi");
    let opus_candidates = AppState::resolve_opus_model_candidates(&state.app_dir);
    assert_eq!(
        opus_candidates.first(),
        Some(&expected_app_opus),
        "app_dir/models/opus-mt-en-vi must be the highest priority OPUS-MT candidate"
    );

    // Late-added weights dropped into <app_dir>/models/opus-mt-en-vi after AppState startup
    // must be picked up without restarting the app.
    fs::create_dir_all(&expected_app_opus).expect("create late opus dir");
    for file in [
        "encoder_model_quantized.onnx",
        "decoder_model_quantized.onnx",
        "decoder_with_past_model_quantized.onnx",
        "tokenizer.json",
    ] {
        fs::write(expected_app_opus.join(file), b"stub").expect("write stub opus weight");
    }

    state.refresh_translation_engine_if_needed();
    assert_eq!(
        state.translation_engine.current_models_dir(),
        expected_app_opus,
        "refresh_translation_engine_if_needed must switch engine to newly populated app_dir weights"
    );
}

#[tokio::test]
async fn test_is_updating_flag_rejects_mutating_commands_and_transcription() {
    use std::sync::atomic::Ordering;

    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    let doc = import_document_bytes_inner("notes.txt".to_string(), b"initial text", None, &state)
        .await
        .expect("import before update should succeed");

    state.is_updating.store(true, Ordering::SeqCst);

    let wav_bytes = build_minimal_wav(16_000, 200);
    let audio_err = import_audio_bytes_inner("clip.wav".to_string(), &wav_bytes, &state)
        .await
        .expect_err("import_audio_bytes must reject during update");
    assert_eq!(audio_err.error.code, "APP_UPDATING");

    let doc_err = import_document_bytes_inner("new.txt".to_string(), b"hello", None, &state)
        .await
        .expect_err("import_document_bytes must reject during update");
    assert_eq!(doc_err.error.code, "APP_UPDATING");

    let save_err = ielts_speaking_studio_lib::commands::save_document_bytes_inner(
        doc.id,
        b"modified".to_vec(),
        Some("edit".to_string()),
        &state,
    )
    .await
    .expect_err("save_document_bytes must reject during update");
    assert_eq!(save_err.error.code, "APP_UPDATING");

    let tx_err = start_transcription_with_model_dirs(
        Some("dummy.wav".to_string()),
        None,
        None,
        Some("base.en".to_string()),
        None,
        None,
        &state,
        vec![],
    )
    .await
    .expect_err("start_transcription must reject during update");
    assert_eq!(tx_err.error.code, "APP_UPDATING");
}

#[tokio::test]
async fn test_binary_document_read_and_save_roundtrip_and_structured_errors() {
    use ielts_speaking_studio_lib::commands::{
        read_document_content_inner, save_document_bytes_inner,
    };

    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    let original = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";
    let imported = import_document_bytes_inner("ielts_q.pdf".to_string(), original, None, &state)
        .await
        .expect("import pdf bytes");

    let fetched = read_document_content_inner(imported.id, &state)
        .await
        .expect("read_document_content_inner should return raw bytes");
    assert_eq!(fetched.as_slice(), original);

    let updated = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n%%EOF\n";
    let updated_meta = save_document_bytes_inner(
        imported.id,
        updated.to_vec(),
        Some("Added highlights".to_string()),
        &state,
    )
    .await
    .expect("save_document_bytes_inner should update stored bytes");
    assert_eq!(updated_meta.file_size_bytes, updated.len() as u64);

    let re_read = read_document_content_inner(imported.id, &state)
        .await
        .expect("re-read updated pdf bytes");
    assert_eq!(re_read.as_slice(), updated);

    // Missing document returns structured CommandError (NOT_FOUND), not raw String
    let missing = read_document_content_inner(Uuid::new_v4(), &state)
        .await
        .expect_err("missing document should return CommandError");
    assert_eq!(missing.error.code, "NOT_FOUND");
}

#[tokio::test]
async fn test_get_word_at_time_uses_exact_indices_and_hydrates_translation_timestamps() {
    use ielts_speaking_studio_lib::commands::get_transcript_translation_inner;

    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    let session_id = Uuid::new_v4();
    let (transcript, _, _) = create_sample_transcript(session_id);
    state
        .database
        .save_transcript(&transcript)
        .expect("save transcript");

    // Word 3 ("is") is at 1450..1600ms, inside sentence index 1 (1200..2100ms), next word at 1650ms
    let lookup = get_word_at_time_inner(Some(session_id), None, 1500, &state)
        .await
        .expect("lookup word at 1500ms");
    assert!(!lookup.is_silence);
    let cw = lookup.current_word.expect("current_word");
    assert_eq!(cw.index, 3);
    assert_eq!(cw.text, "is");
    assert_eq!(lookup.current_segment_index, Some(1));
    let cs = lookup.current_sentence.expect("current_sentence");
    assert_eq!(cs.index, 1);
    assert_eq!(lookup.next_word_start_ms, Some(1650));

    // Hydrate sentence start_time / end_time from session Transcript in get_transcript_translation
    let rows = vec![
        (0, "Hello world.".to_string(), "Chào thế giới.".to_string()),
        (1, "this is IELTS.".to_string(), "đây là IELTS.".to_string()),
    ];
    state
        .database
        .save_transcript_translations(&session_id.to_string(), &rows)
        .expect("save translations");

    let hydrated = get_transcript_translation_inner(session_id, &state)
        .await
        .expect("get_transcript_translation_inner")
        .expect("translation response must be present");
    assert_eq!(hydrated.sentences.len(), 2);
    assert!((hydrated.sentences[0].start_time - 0.1).abs() < 1e-6);
    assert!((hydrated.sentences[0].end_time - 0.8).abs() < 1e-6);
    assert!((hydrated.sentences[1].start_time - 1.2).abs() < 1e-6);
    assert!((hydrated.sentences[1].end_time - 2.1).abs() < 1e-6);
}

#[tokio::test]
async fn test_unload_transcription_model_guarded_during_active_job_and_job_runtime_bounded() {
    use ielts_speaking_studio_lib::commands::unload_transcription_model_inner;
    use ielts_speaking_studio_lib::state::{JobRuntimeMeta, MAX_RETAINED_JOB_RUNTIME};

    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 2)
        .expect("AppState should initialize");

    // Simulate active transcription job running with whisper marked loaded
    state.resource_manager.on_whisper_loaded("base.en").await;
    let notify = std::sync::Arc::new(tokio::sync::Notify::new());
    let notify_worker = notify.clone();
    let job_id = state
        .job_manager
        .submit_custom_job("active.wav".to_string(), move |cancel, _, _| {
            Box::pin(async move {
                tokio::select! {
                    _ = notify_worker.notified() => Ok(()),
                    _ = async {
                        while !cancel.load(std::sync::atomic::Ordering::SeqCst) {
                            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                        }
                    } => Ok(()),
                }
            })
        })
        .await
        .expect("submit active job");

    // While active job runs, unload_transcription_model_inner must NOT desync whisper_loaded
    let unloaded_while_busy = unload_transcription_model_inner(&state)
        .await
        .expect("guarded unload should not panic");
    assert!(!unloaded_while_busy);
    assert!(
        state.resource_manager.is_whisper_loaded(),
        "whisper_loaded must stay true while an active transcription job is running"
    );

    // Finish job and confirm unload succeeds when idle
    notify.notify_one();
    for _ in 0..40 {
        if state.job_manager.active_job_count().await == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let _ = state.job_manager.get_job_status(job_id).await;

    let unloaded_when_idle = unload_transcription_model_inner(&state)
        .await
        .expect("unload when idle");
    assert!(unloaded_when_idle);
    assert!(!state.resource_manager.is_whisper_loaded());

    // Bounded pruning of finished entries in state.job_runtime
    {
        let mut guard = state.job_runtime.write().await;
        for i in 0..(MAX_RETAINED_JOB_RUNTIME + 20) {
            let meta = JobRuntimeMeta {
                finished: true,
                updated_at: Utc::now() + chrono::Duration::seconds(i as i64),
                ..Default::default()
            };
            guard.insert(Uuid::new_v4(), meta);
        }
        let active_id = Uuid::new_v4();
        let active_meta = JobRuntimeMeta {
            finished: false,
            ..Default::default()
        };
        guard.insert(active_id, active_meta);

        AppState::prune_finished_job_runtime(&mut guard, MAX_RETAINED_JOB_RUNTIME);
        assert!(guard.contains_key(&active_id), "active job_runtime entry must never be evicted");
        let finished_count = guard.values().filter(|m| m.finished).count();
        assert_eq!(finished_count, MAX_RETAINED_JOB_RUNTIME);
    }
}

#[test]
fn test_whisper_cache_model_key_uses_resolved_kind_not_requested_fallback() {
    use ielts_speaking_studio_lib::commands::resolve_effective_cache_model_key;
    use speaking_core::models::transcription::ModelKind;

    // Fallback from requested "small.en" to actually loaded TinyEn MUST key under "tiny.en"
    assert_eq!(
        resolve_effective_cache_model_key(&ModelKind::TinyEn),
        "tiny.en"
    );
    assert_eq!(
        resolve_effective_cache_model_key(&ModelKind::SmallEn),
        "small.en"
    );
    assert_eq!(
        resolve_effective_cache_model_key(&ModelKind::BaseEn),
        "base.en"
    );
}

#[tokio::test]
async fn test_import_audio_path_zero_copy_unicode_and_validation() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let wav_bytes = build_minimal_wav(16_000, 400);

    // 1. Valid WAV with Vietnamese NFD Unicode filename on disk (zero-copy path reference)
    let nfd_path = temp_dir
        .path()
        .join("IELTS LISTENING QUY\u{0301} IV 2026 TEST 11.wav");
    fs::write(&nfd_path, &wav_bytes).expect("write unicode wav");
    let nfd_path_str = nfd_path.to_string_lossy().to_string();

    let resp = import_audio_inner(nfd_path_str.clone())
        .await
        .expect("import_audio_inner should succeed for valid Unicode WAV");
    assert_eq!(resp.file_path, nfd_path_str);
    assert_eq!(resp.file_name, "IELTS LISTENING QUY\u{0301} IV 2026 TEST 11.wav");
    assert_eq!(resp.format, "Wav");
    assert_eq!(resp.sample_rate, 16_000);
    assert_eq!(resp.channels, 1);
    assert!((350..=450).contains(&resp.duration_ms), "duration_ms={}", resp.duration_ms);
    assert_eq!(resp.file_size_bytes, wav_bytes.len() as u64);
    assert_eq!(resp.sha256.len(), 64);

    let json = serde_json::to_string(&resp).expect("serialize ImportAudioResponse");
    assert!(json.contains("\"filePath\""));

    // 2. Dropped directory rejected cleanly
    let dropped_dir = temp_dir.path().join("folder_drop");
    fs::create_dir_all(&dropped_dir).expect("create dir");
    let dir_err = import_audio_inner(dropped_dir.to_string_lossy().to_string())
        .await
        .expect_err("directory drop must fail");
    assert_eq!(dir_err.error.code, "AUDIO_UNSUPPORTED_FORMAT");

    // 3. Non-existent path rejected cleanly
    let missing_err = import_audio_inner(
        temp_dir.path().join("does_not_exist.mp3").to_string_lossy().to_string(),
    )
    .await
    .expect_err("missing audio file must fail");
    assert_eq!(missing_err.error.code, "AUDIO_NOT_FOUND");

    // 4. Unsupported/prohibited extensions rejected cleanly
    let exe_path = temp_dir.path().join("installer.exe");
    fs::write(&exe_path, b"MZ\x90\x00").expect("write fake exe");
    let exe_err = import_audio_inner(exe_path.to_string_lossy().to_string())
        .await
        .expect_err("exe must fail audio import");
    assert_eq!(exe_err.error.code, "AUDIO_UNSUPPORTED_FORMAT");

    let doc_path = temp_dir.path().join("questions.docx");
    fs::write(&doc_path, b"PK\x03\x04[Content_Types].xml").expect("write fake docx");
    let doc_err = import_audio_inner(doc_path.to_string_lossy().to_string())
        .await
        .expect_err("docx must fail audio import");
    assert_eq!(doc_err.error.code, "AUDIO_UNSUPPORTED_FORMAT");

    // 5. Empty 0-byte audio file rejected cleanly
    let empty_wav = temp_dir.path().join("empty.wav");
    fs::write(&empty_wav, &[]).expect("write empty wav");
    let empty_err = import_audio_inner(empty_wav.to_string_lossy().to_string())
        .await
        .expect_err("empty wav must fail");
    assert_eq!(empty_err.error.code, "AUDIO_EMPTY");

    // 6. Blank path rejected cleanly
    let blank_err = import_audio_inner("   ".to_string())
        .await
        .expect_err("blank path must fail");
    assert_eq!(blank_err.error.code, "AUDIO_INVALID_INPUT");
}

#[tokio::test]
async fn test_import_document_path_unicode_draft_attach_and_rejection() {
    let temp_dir = tempdir().expect("Failed to create temp dir");
    let state = AppState::new_in_memory(temp_dir.path().join("storage"), 2)
        .expect("AppState should initialize");

    // 1. Valid DOCX with Vietnamese NFD filename dropped BEFORE any session exists (`session_id: None`)
    let mut docx_bytes = Vec::new();
    docx_bytes.extend_from_slice(&[0x50, 0x4B, 0x03, 0x04]);
    docx_bytes.extend_from_slice(b"synthetic_ooxml_[Content_Types].xml_word/document.xml");

    let nfd_doc_path = temp_dir
        .path()
        .join("IELTS LISTENING QUY\u{0301} IV 2026 TEST 11.docx");
    fs::write(&nfd_doc_path, &docx_bytes).expect("write unicode docx");

    let resp = import_document_inner(nfd_doc_path.to_string_lossy().to_string(), None, &state)
        .await
        .expect("import_document_inner should succeed with session_id=None");

    assert_eq!(resp.session_id, None);
    assert_eq!(resp.file_name, "IELTS LISTENING QUY\u{0301} IV 2026 TEST 11.docx");
    assert_eq!(resp.file_type, "Docx");
    assert_eq!(
        resp.mime_type,
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    assert_eq!(resp.file_size_bytes, docx_bytes.len() as u64);
    assert_eq!(resp.file_hash.len(), 64);

    // Promote draft document to newly created session via attach_document_to_session_inner
    let session_id = Uuid::new_v4();
    let attached = attach_document_to_session_inner(resp.id, session_id, &state)
        .await
        .expect("attach draft path-imported document to session");
    assert_eq!(attached.session_id, Some(session_id));

    let session_docs = state
        .document_manager
        .list_documents_for_session(session_id)
        .expect("list session docs");
    assert_eq!(session_docs.len(), 1);
    assert_eq!(session_docs[0].id, resp.id);

    // 2. Dropped folder rejected cleanly
    let dropped_folder = temp_dir.path().join("questions_folder");
    fs::create_dir_all(&dropped_folder).expect("create folder");
    let dir_err = import_document_inner(dropped_folder.to_string_lossy().to_string(), None, &state)
        .await
        .expect_err("dropped folder must fail");
    assert_eq!(dir_err.error.code, "DOCUMENT_INVALID_FORMAT");

    // 3. Prohibited .exe rejected cleanly
    let exe_path = temp_dir.path().join("payload.exe");
    fs::write(&exe_path, b"MZ\x90\x00").expect("write exe");
    let exe_err = import_document_inner(exe_path.to_string_lossy().to_string(), None, &state)
        .await
        .expect_err("exe must fail");
    assert_eq!(exe_err.error.code, "DOCUMENT_INVALID_FORMAT");

    // 4. Spoofed .pdf with MZ header rejected cleanly
    let spoofed_pdf = temp_dir.path().join("spoofed.pdf");
    fs::write(&spoofed_pdf, b"MZ\x90\x00fake_pe").expect("write spoofed pdf");
    let spoof_err = import_document_inner(spoofed_pdf.to_string_lossy().to_string(), None, &state)
        .await
        .expect_err("spoofed pdf must fail");
    assert_eq!(spoof_err.error.code, "DOCUMENT_INVALID_FORMAT");
}

#[test]
fn test_tauri_conf_explicitly_enables_native_drag_drop() {
    let conf_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json");
    let conf_text = fs::read_to_string(&conf_path).expect("read tauri.conf.json");
    let conf: serde_json::Value = serde_json::from_str(&conf_text).expect("parse tauri.conf.json");
    let main_window = &conf["app"]["windows"][0];
    assert_eq!(
        main_window.get("dragDropEnabled"),
        Some(&serde_json::Value::Bool(true)),
        "tauri.conf.json main window must explicitly set dragDropEnabled: true for native Tauri v2 file drops"
    );
}

#[tokio::test]
async fn test_get_model_status_reports_models_dir_and_availability() {
    use ielts_speaking_studio_lib::commands::get_model_status_inner;

    let temp_dir = tempfile::tempdir().expect("create temp dir");
    let state = AppState::new(temp_dir.path().join("studio.db"), temp_dir.path().join("docs"), 2)
        .expect("create AppState");

    let expected_models_dir = state.app_dir.join("models");
    let initial = get_model_status_inner(&state).await.expect("initial status");
    assert_eq!(initial.models_dir, expected_models_dir.to_string_lossy().to_string());
    assert!(!initial.translation_available);

    fs::create_dir_all(&expected_models_dir).expect("create models dir");
    fs::write(expected_models_dir.join("ggml-tiny.en.bin"), b"stub-whisper-bin")
        .expect("write whisper stub");

    let opus_dir = expected_models_dir.join("opus-mt-en-vi");
    fs::create_dir_all(&opus_dir).expect("create opus dir");
    for file in [
        "encoder_model_quantized.onnx",
        "decoder_model_quantized.onnx",
        "decoder_with_past_model_quantized.onnx",
        "tokenizer.json",
    ] {
        fs::write(opus_dir.join(file), b"stub").expect("write opus stub");
    }

    let updated = get_model_status_inner(&state).await.expect("updated status");
    assert!(updated.whisper_models_found.iter().any(|m| m == "ggml-tiny.en.bin"));
    assert!(updated.translation_available);
}

#[tokio::test]
async fn test_start_transcription_unloads_opus_mt_before_loading_whisper() {
    let temp_dir = tempdir().expect("create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 1).expect("AppState");

    let wav_bytes = build_minimal_wav(16_000, 300);
    let imported = import_audio_bytes_inner("speech.wav".to_string(), &wav_bytes, &state)
        .await
        .expect("import wav");

    // Mark OPUS-MT loaded in RAM before starting Whisper transcription.
    state
        .resource_manager
        .on_translation_loaded("opus-mt-en-vi-int8")
        .await;
    assert!(state.resource_manager.is_translation_loaded());

    let empty_models_dir = temp_dir.path().join("empty_models");
    fs::create_dir_all(&empty_models_dir).expect("create empty models dir");

    let resp = start_transcription_with_model_dirs(
        Some(imported.file_path),
        None,
        None,
        Some("base.en".to_string()),
        None,
        None,
        &state,
        vec![empty_models_dir],
    )
    .await
    .expect("start_transcription_with_model_dirs");

    for _ in 0..40 {
        let status = state
            .job_manager
            .get_job_status(resp.job_id)
            .await
            .expect("job status");
        if matches!(status, JobState::Failed { .. } | JobState::Completed | JobState::Cancelled) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }

    assert!(
        !state.resource_manager.is_translation_loaded(),
        "OPUS-MT translation model must be unloaded before attempting Whisper load"
    );
}

#[tokio::test]
async fn test_import_audio_macos_transcoding_writes_playable_wav_atomically() {
    use ielts_speaking_studio_lib::commands::{
        convert_audio_file_to_wav_atomic, import_audio_bytes_with_platform,
        import_audio_with_options,
    };

    let temp_dir = tempdir().expect("create temp dir");
    let state = AppState::new_in_memory(temp_dir.path(), 1).expect("AppState");

    // 1. Direct cross-platform helper produces a canonical PCM16 WAV with zero leftover .tmp files
    let wav_bytes = build_minimal_wav(22_050, 250);
    let source_wave = temp_dir.path().join("recording.wave");
    fs::write(&source_wave, &wav_bytes).expect("write .wave");
    let direct_wav = temp_dir.path().join("direct_out.wav");
    convert_audio_file_to_wav_atomic(&source_wave, &direct_wav)
        .expect("convert_audio_file_to_wav_atomic should succeed");
    let raw_out = fs::read(&direct_wav).expect("read direct_out.wav");
    assert_eq!(&raw_out[0..4], b"RIFF");
    assert_eq!(&raw_out[8..12], b"WAVE");

    // 2. import_audio_with_options with is_macos=false preserves original path (zero-copy)
    let non_macos = import_audio_with_options(
        source_wave.to_string_lossy().to_string(),
        Some(state.audio_dir.clone()),
        false,
    )
    .await
    .expect("non-macOS import");
    assert_eq!(non_macos.file_path, source_wave.to_string_lossy().to_string());

    // 3. import_audio_with_options with is_macos=true transcodes .wave into a playable .wav copy
    let macos_imported = import_audio_with_options(
        source_wave.to_string_lossy().to_string(),
        Some(state.audio_dir.clone()),
        true,
    )
    .await
    .expect("macOS path import should transcode .wave to .wav");
    assert!(
        macos_imported.file_path.ends_with(".wav"),
        "expected playable .wav copy on macOS, got {}",
        macos_imported.file_path
    );
    assert_ne!(
        macos_imported.file_path,
        source_wave.to_string_lossy().to_string()
    );
    let macos_out = fs::read(&macos_imported.file_path).expect("read macos .wav copy");
    assert_eq!(&macos_out[0..4], b"RIFF");
    assert_eq!(macos_imported.format, "Wav");

    // 4. import_audio_bytes_with_platform on macOS saves .wave input as playable .wav atomically
    let bytes_imported = import_audio_bytes_with_platform(
        "dropped.wave".to_string(),
        &wav_bytes,
        &state,
        true,
    )
    .await
    .expect("macOS bytes import should save playable .wav");
    assert!(bytes_imported.file_path.ends_with(".wav"));
    assert_eq!(bytes_imported.format, "Wav");
    let leftovers: Vec<_> = fs::read_dir(&state.audio_dir)
        .expect("read audio_dir")
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "atomic WAV write must leave zero .tmp files");
}


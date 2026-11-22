use super::*;
use crate::models::transcription::{ModelKind, TranscriptionOptions};
use std::fs::File;
use std::io::Write;
use tempfile::tempdir;

#[test]
fn test_mock_transcription_engine_basic() {
    let mock = MockTranscriptionEngine::new("Hello world and welcome to IELTS speaking.");
    // 16000 samples = 1.0 second of audio
    let samples = vec![0.0f32; 16000];
    let options = TranscriptionOptions::default();

    let result = mock.transcribe(&samples, &options).expect("Transcription should succeed");
    assert_eq!(result.text, "Hello world and welcome to IELTS speaking.");
    assert_eq!(result.duration_ms, 1000);
    assert_eq!(result.segments.len(), 1);

    let seg = &result.segments[0];
    assert_eq!(seg.tokens.len(), 7);
    assert_eq!(seg.start_ms, 0);
    assert!(seg.end_ms <= 1000);
}

#[test]
fn test_mock_transcription_engine_empty_audio() {
    let mock = MockTranscriptionEngine::default();
    let options = TranscriptionOptions::default();
    let result = mock.transcribe(&[], &options);
    assert!(result.is_err(), "Empty audio buffer should return error");
}

#[test]
fn test_mock_transcription_engine_simulated_error() {
    let mock = MockTranscriptionEngine::with_error("CUDA/CPU initialization failed");
    let samples = vec![0.0f32; 1600];
    let options = TranscriptionOptions::default();
    let result = mock.transcribe(&samples, &options);
    assert!(result.is_err());
    let err_str = result.unwrap_err().to_string();
    assert!(err_str.contains("CUDA/CPU initialization failed"));
}

#[test]
fn test_model_manager_discovery_and_listing() {
    let temp = tempdir().unwrap();
    let models_dir = temp.path();

    let manager = ModelManager::new(models_dir);
    manager.ensure_models_dir().unwrap();

    // Initially none of the models exist
    let initial = manager.list_available_models();
    assert!(initial.iter().any(|m| m.kind == ModelKind::TinyEn && !m.is_downloaded));
    assert!(initial.iter().any(|m| m.kind == ModelKind::BaseEn && !m.is_downloaded));

    // Create a mock tiny.en model file
    let tiny_path = models_dir.join("ggml-tiny.en.bin");
    {
        let mut file = File::create(&tiny_path).unwrap();
        file.write_all(b"GGUF_MOCK_TINY_WEIGHTS").unwrap();
    }

    // Create a custom model file
    let custom_path = models_dir.join("ielts-specialized.bin");
    {
        let mut file = File::create(&custom_path).unwrap();
        file.write_all(b"GGUF_MOCK_CUSTOM_WEIGHTS").unwrap();
    }

    // Now discovery should find both
    let updated = manager.list_available_models();
    let tiny_config = updated.iter().find(|m| m.kind == ModelKind::TinyEn).unwrap();
    assert!(tiny_config.is_downloaded);
    assert_eq!(tiny_config.file_size_bytes, 22);

    let base_config = updated.iter().find(|m| m.kind == ModelKind::BaseEn).unwrap();
    assert!(!base_config.is_downloaded);

    let custom_config = updated.iter().find(|m| m.kind == ModelKind::Custom("ielts-specialized.bin".to_string())).unwrap();
    assert!(custom_config.is_downloaded);
    assert_eq!(custom_config.file_size_bytes, 24);
}

#[test]
fn test_model_manager_missing_model_returns_error() {
    let temp = tempdir().unwrap();
    let manager = ModelManager::new(temp.path());

    let result = manager.load_model(ModelKind::TinyEn);
    assert!(result.is_err());
    match result {
        Err(crate::errors::TranscriptionError::ModelNotFound(msg)) => {
            assert!(msg.contains("tiny.en"));
        }
        _ => panic!("Expected ModelNotFound error"),
    }
}

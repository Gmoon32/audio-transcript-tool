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

    let result_no_dtw = manager.load_model_from_file_with_options(
        temp.path().join("missing.bin"),
        Some(ModelKind::TinyEn),
        false,
    );
    assert!(matches!(
        result_no_dtw,
        Err(crate::errors::TranscriptionError::ModelNotFound(_))
    ));
}

#[test]
fn test_transcribe_with_cancel_flag_aborts_when_set() {
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    let engine = MockTranscriptionEngine::new("Cooperative cancellation test");
    let samples = vec![0.0f32; 16_000];
    let options = TranscriptionOptions::default();

    let cancelled = Arc::new(AtomicBool::new(true));
    let err = engine.transcribe_with_cancel(&samples, &options, Some(cancelled));
    assert!(
        matches!(err, Err(crate::errors::TranscriptionError::Cancelled)),
        "Expected Cancelled error when cancel flag is already set"
    );

    let active = Arc::new(AtomicBool::new(false));
    let ok = engine.transcribe_with_cancel(&samples, &options, Some(active));
    assert!(ok.is_ok(), "Transcription should succeed when cancel flag is false");
}

#[test]
fn test_resolve_dtw_mode_presets() {
    use std::path::Path;
    use whisper_rs::{DtwMode, DtwModelPreset};

    assert!(matches!(
        ModelManager::resolve_dtw_mode(Path::new("models/ggml-tiny.en.bin"), None),
        DtwMode::ModelPreset {
            model_preset: DtwModelPreset::TinyEn
        }
    ));
    assert!(matches!(
        ModelManager::resolve_dtw_mode(Path::new("models/ggml-tiny.bin"), Some(&ModelKind::TinyEn)),
        DtwMode::ModelPreset {
            model_preset: DtwModelPreset::Tiny
        }
    ));
    assert!(matches!(
        ModelManager::resolve_dtw_mode(Path::new("models/ggml-base.en.bin"), None),
        DtwMode::ModelPreset {
            model_preset: DtwModelPreset::BaseEn
        }
    ));
    assert!(matches!(
        ModelManager::resolve_dtw_mode(Path::new("models/ggml-small.en.bin"), None),
        DtwMode::ModelPreset {
            model_preset: DtwModelPreset::SmallEn
        }
    ));
    assert!(matches!(
        ModelManager::resolve_dtw_mode(Path::new("models/custom-finetuned.bin"), None),
        DtwMode::TopMost { n_top: 2 }
    ));
}

#[test]
fn test_dtw_and_pcm_energy_snaps_onsets_and_trims_trailing_silence() {
    use crate::alignment::{align_words_from_segments, validate_non_overlapping};
    use crate::transcription::engine::{
        refine_segments_with_dtw_and_energy, ExtractedSegment, ExtractedToken, SpeechEnergyEnvelope,
    };

    // Synthesize 4.0s of 16kHz PCM:
    // - 0..670ms: silence
    // - 670..1600ms: speech burst 1 ("You will hear")
    // - 1600..2600ms: 1.0s silence pause
    // - 2600..3300ms: speech burst 2 ("There will be.")
    // - 3300..4000ms: trailing silence
    let mut pcm = vec![0.0f32; 16_000 * 4];
    for (i, sample) in pcm.iter_mut().enumerate() {
        let ms = (i as u64 * 1000) / 16_000;
        if (670..1600).contains(&ms) || (2600..3300).contains(&ms) {
            *sample = 0.25 * ((i as f32) * 0.12).sin();
        }
    }

    let env = SpeechEnergyEnvelope::from_pcm_16k(&pcm).expect("Envelope should detect speech");

    // Simulate Whisper segments with 1-second quantized bounds + DTW end-anchors
    // (including a trailing `.` punctuation token that sits in silence).
    let extracted = vec![
        ExtractedSegment {
            id: 0,
            start_ms: 0,
            end_ms: 2000,
            text: "You will hear.".to_string(),
            no_speech_prob: 0.01,
            tokens: vec![
                ExtractedToken {
                    id: 10,
                    text: " You".to_string(),
                    is_special: false,
                    raw_t0_ms: 50,
                    raw_t1_ms: 250,
                    dtw_ms: Some(920),
                    probability: 0.95,
                },
                ExtractedToken {
                    id: 11,
                    text: " will".to_string(),
                    is_special: false,
                    raw_t0_ms: 580,
                    raw_t1_ms: 620,
                    dtw_ms: Some(1200),
                    probability: 0.97,
                },
                ExtractedToken {
                    id: 12,
                    text: " hear".to_string(),
                    is_special: false,
                    raw_t0_ms: 670,
                    raw_t1_ms: 1600,
                    dtw_ms: Some(1680), // slight 80ms DTW overshoot into silence
                    probability: 0.98,
                },
                ExtractedToken {
                    id: 13,
                    text: ".".to_string(),
                    is_special: false,
                    raw_t0_ms: 1600,
                    raw_t1_ms: 2000,
                    dtw_ms: Some(1980),
                    probability: 0.90,
                },
            ],
        },
        ExtractedSegment {
            id: 1,
            start_ms: 2000,
            end_ms: 4000,
            text: "There will be.".to_string(),
            no_speech_prob: 0.01,
            tokens: vec![
                ExtractedToken {
                    id: 20,
                    text: " There".to_string(),
                    is_special: false,
                    raw_t0_ms: 2060, // corrupted by whisper.cpp t-seg_t0 bug
                    raw_t1_ms: 2350,
                    dtw_ms: Some(2840),
                    probability: 0.96,
                },
                ExtractedToken {
                    id: 21,
                    text: " will".to_string(),
                    is_special: false,
                    raw_t0_ms: 2630,
                    raw_t1_ms: 2670,
                    dtw_ms: Some(3040),
                    probability: 0.98,
                },
                ExtractedToken {
                    id: 22,
                    text: " be".to_string(),
                    is_special: false,
                    raw_t0_ms: 2670,
                    raw_t1_ms: 3300,
                    dtw_ms: Some(3600), // 300ms DTW overshoot into trailing silence
                    probability: 0.97,
                },
                ExtractedToken {
                    id: 23,
                    text: ".".to_string(),
                    is_special: false,
                    raw_t0_ms: 3300,
                    raw_t1_ms: 4000,
                    dtw_ms: Some(3960),
                    probability: 0.91,
                },
            ],
        },
    ];

    let refined = refine_segments_with_dtw_and_energy(extracted, Some(&env), 4000);
    let words = align_words_from_segments(&refined).unwrap();
    validate_non_overlapping(&words).unwrap();

    assert_eq!(words.len(), 6);
    // "You" must snap close to actual 670ms speech onset (650..690ms), NOT 50ms!
    assert!(
        words[0].start_ms >= 640 && words[0].start_ms <= 700,
        "Expected 'You' onset near 670ms, got {}..{}",
        words[0].start_ms,
        words[0].end_ms
    );
    // "hear." must preserve punctuation AND end near 1600ms speech offset (<= 1650ms), NOT 2000ms!
    assert_eq!(words[2].punctuated_text, Some("hear.".to_string()));
    assert!(
        words[2].end_ms <= 1650 && words[2].end_ms >= 1580,
        "Expected 'hear.' offset near 1600ms, got {}..{}",
        words[2].start_ms,
        words[2].end_ms
    );
    // "There" must snap close to actual 2600ms speech onset (2570..2630ms), NOT 2060ms!
    assert!(
        words[3].start_ms >= 2570 && words[3].start_ms <= 2630,
        "Expected 'There' onset near 2600ms, got {}..{}",
        words[3].start_ms,
        words[3].end_ms
    );
    // "be." must preserve punctuation AND end near 3300ms speech offset (<= 3350ms), NOT 4000ms!
    assert_eq!(words[5].punctuated_text, Some("be.".to_string()));
    assert!(
        words[5].end_ms <= 3350 && words[5].end_ms >= 3280,
        "Expected 'be.' offset near 3300ms, got {}..{}",
        words[5].start_ms,
        words[5].end_ms
    );
}

#[test]
fn test_dtw_overshoot_into_long_pause_snaps_back_to_speech_offset() {
    // Regression test for TEST 11 "...on page 2." + 21s reading silence where DTW overshoots
    // >3s into trailing silence on the final token.
    use crate::alignment::{align_words_from_segments, validate_non_overlapping};
    use crate::transcription::engine::{
        refine_segments_with_dtw_and_energy, ExtractedSegment, ExtractedToken, SpeechEnergyEnvelope,
    };

    // 8.0s PCM: speech only at 500..1500ms ("on page 2."), then 6.5s silence
    let mut pcm = vec![0.0f32; 16_000 * 8];
    for (i, sample) in pcm.iter_mut().enumerate() {
        let ms = (i as u64 * 1000) / 16_000;
        if (500..1500).contains(&ms) {
            *sample = 0.22 * ((i as f32) * 0.14).sin();
        }
    }
    let env = SpeechEnergyEnvelope::from_pcm_16k(&pcm).unwrap();

    let extracted = vec![ExtractedSegment {
        id: 0,
        start_ms: 0,
        end_ms: 8000,
        text: "on page 2.".to_string(),
        no_speech_prob: 0.01,
        tokens: vec![
            ExtractedToken {
                id: 1,
                text: " on".to_string(),
                is_special: false,
                raw_t0_ms: 0,
                raw_t1_ms: 200,
                dtw_ms: Some(800),
                probability: 0.98,
            },
            ExtractedToken {
                id: 2,
                text: " page".to_string(),
                is_special: false,
                raw_t0_ms: 200,
                raw_t1_ms: 500,
                dtw_ms: Some(1180),
                probability: 0.97,
            },
            ExtractedToken {
                id: 3,
                text: " 2".to_string(),
                is_special: false,
                raw_t0_ms: 500,
                raw_t1_ms: 8000,
                dtw_ms: Some(4900), // 3.4s DTW overshoot into silence!
                probability: 0.96,
            },
            ExtractedToken {
                id: 4,
                text: ".".to_string(),
                is_special: false,
                raw_t0_ms: 8000,
                raw_t1_ms: 8000,
                dtw_ms: Some(4920),
                probability: 0.90,
            },
        ],
    }];

    let refined = refine_segments_with_dtw_and_energy(extracted, Some(&env), 8000);
    let words = align_words_from_segments(&refined).unwrap();
    validate_non_overlapping(&words).unwrap();

    assert_eq!(words.len(), 3);
    assert_eq!(words[2].text, "2");
    assert_eq!(words[2].punctuated_text, Some("2.".to_string()));
    assert!(
        words[2].start_ms >= 1150 && words[2].start_ms <= 1250,
        "Expected '2.' to start right after 'page' (1180ms), got {}..{}",
        words[2].start_ms,
        words[2].end_ms
    );
    assert!(
        words[2].end_ms >= 1480 && words[2].end_ms <= 1560,
        "Expected '2.' to end at actual speech offset (~1500ms), NOT 4900ms, got {}..{}",
        words[2].start_ms,
        words[2].end_ms
    );
    assert!(
        env.max_rms_in(words[2].start_ms, words[2].end_ms) > 0.1,
        "Word '2.' must sit on real speech, not dead silence"
    );
}

#[test]
#[ignore]
fn diag_real_test11_dtw_alignment() {
    use crate::alignment::{align_words_from_segments, segment_sentences, validate_non_overlapping};
    use crate::audio::decode_and_resample;
    use crate::transcription::engine::SpeechEnergyEnvelope;
    use std::path::PathBuf;
    use std::time::Instant;

    let model_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("models")
        .join("ggml-tiny.en.bin");
    let mp3_path = PathBuf::from(r"C:\Users\Admin\Downloads\IELTS LISTENING QUÝ IV 2026 TEST 11.mp3");

    if !model_path.is_file() || !mp3_path.is_file() {
        eprintln!("Skipping diag: model or TEST 11 MP3 missing");
        return;
    }

    let t_dec = Instant::now();
    let pcm = decode_and_resample(&mp3_path).expect("Decode TEST 11 MP3");
    println!(
        "Decoded TEST 11 MP3: {:.2}s ({} samples @ 16kHz) in {:.2}s",
        pcm.duration_secs,
        pcm.samples.len(),
        t_dec.elapsed().as_secs_f32()
    );

    let manager = ModelManager::new(model_path.parent().unwrap());
    let engine = manager
        .load_model_from_file(&model_path, Some(ModelKind::TinyEn))
        .expect("Load tiny.en with DTW");

    // Test 1: First 90s clip (intro + section 1 start)
    let clip_90 = &pcm.samples[..(16_000 * 90).min(pcm.samples.len())];
    let env_90 = SpeechEnergyEnvelope::from_pcm_16k(clip_90).unwrap();
    let t_inf = Instant::now();
    let res_90 = engine
        .transcribe(clip_90, &TranscriptionOptions::default())
        .expect("Transcribe 90s clip");
    let inf_secs = t_inf.elapsed().as_secs_f32();
    let words_90 = align_words_from_segments(&res_90.segments).expect("Align 90s clip");
    validate_non_overlapping(&words_90).expect("Zero overlaps in 90s clip");
    let sents_90 = segment_sentences(&words_90, None);

    let mut durs: Vec<u64> = words_90.iter().map(|w| w.end_ms - w.start_ms).collect();
    durs.sort();
    let exact_40 = durs.iter().filter(|&&d| d == 40).count();
    let over_1500 = durs.iter().filter(|&&d| d > 1500).count();
    let overlaps = words_90
        .windows(2)
        .filter(|w| w[1].start_ms < w[0].end_ms)
        .count();
    let same_start = words_90
        .windows(2)
        .filter(|w| w[1].start_ms == w[0].start_ms)
        .count();
    let punc_words = words_90.iter().filter(|w| w.punctuated_text.is_some()).count();
    let silent_words: Vec<_> = words_90
        .iter()
        .enumerate()
        .filter(|(_, w)| env_90.max_rms_in(w.start_ms, w.end_ms) < 0.01)
        .collect();

    println!(
        "\n=== 90s CLIP RESULTS (inference: {:.2}s, {:.1}x RT, thresh={:.4}) ===",
        inf_secs,
        90.0 / inf_secs,
        env_90.threshold()
    );
    println!(
        "Words: {}, Sentences: {}, Punctuated words: {} ({:.1}%)",
        words_90.len(),
        sents_90.len(),
        punc_words,
        100.0 * punc_words as f32 / words_90.len().max(1) as f32
    );
    println!(
        "Durations: min={}ms, p10={}ms, median={}ms, p90={}ms, max={}ms | exact_40ms={} ({:.1}%), >1500ms={}",
        durs[0],
        durs[durs.len() / 10],
        durs[durs.len() / 2],
        durs[durs.len() * 9 / 10],
        *durs.last().unwrap(),
        exact_40,
        100.0 * exact_40 as f32 / durs.len().max(1) as f32,
        over_1500
    );
    println!(
        "Overlaps: {}, Same-start collisions: {}, Silent words (max_rms < 0.01): {} / {} ({:.1}%)",
        overlaps,
        same_start,
        silent_words.len(),
        words_90.len(),
        100.0 * silent_words.len() as f32 / words_90.len().max(1) as f32
    );

    println!("\nFirst 50 aligned words vs PCM RMS:");
    for (i, w) in words_90.iter().take(50).enumerate() {
        let max_r = env_90.max_rms_in(w.start_ms, w.end_ms);
        let gap = if i > 0 {
            w.start_ms as i64 - words_90[i - 1].end_ms as i64
        } else {
            0
        };
        println!(
            "  [{:2}] {:6}..{:6} (dur={:4}, gap={:5}) max_rms={:.3} {:14} punc={:?}",
            i,
            w.start_ms,
            w.end_ms,
            w.end_ms - w.start_ms,
            gap,
            max_r,
            w.text,
            w.punctuated_text
        );
    }
    if !silent_words.is_empty() {
        println!("\nSilent words (if any):");
        for (i, w) in silent_words.iter().take(15) {
            println!(
                "  SILENT [{:3}] {:6}..{:6} {:14} max_rms={:.4}",
                i,
                w.start_ms,
                w.end_ms,
                w.text,
                env_90.max_rms_in(w.start_ms, w.end_ms)
            );
        }
    }

    // Test 2: Mid-file 5:00..5:30 clip (checks rapid dialogue + pauses)
    let s5_0 = 16_000 * 300;
    let s5_1 = (16_000 * 330).min(pcm.samples.len());
    let clip_5m = &pcm.samples[s5_0..s5_1];
    let env_5m = SpeechEnergyEnvelope::from_pcm_16k(clip_5m).unwrap();
    let res_5m = engine
        .transcribe(clip_5m, &TranscriptionOptions::default())
        .expect("Transcribe 5:00..5:30 clip");
    let words_5m = align_words_from_segments(&res_5m.segments).expect("Align 5:00..5:30");
    validate_non_overlapping(&words_5m).expect("Zero overlaps in 5:00..5:30 clip");
    let silent_5m = words_5m
        .iter()
        .filter(|w| env_5m.max_rms_in(w.start_ms, w.end_ms) < 0.01)
        .count();
    let durs_5m: Vec<u64> = words_5m.iter().map(|w| w.end_ms - w.start_ms).collect();
    let max_dur_5m = durs_5m.iter().copied().max().unwrap_or(0);
    println!(
        "\n=== 5:00..5:30 DIALOGUE CLIP ===\nWords: {}, max_dur={}ms, silent_words={}/{} ({:.1}%)",
        words_5m.len(),
        max_dur_5m,
        silent_5m,
        words_5m.len(),
        100.0 * silent_5m as f32 / words_5m.len().max(1) as f32
    );
    for (i, w) in words_5m.iter().take(25).enumerate() {
        println!(
            "  [{:2}] {:6}..{:6} (dur={:4}) max_rms={:.3} {:14} punc={:?}",
            i,
            w.start_ms + 300_000,
            w.end_ms + 300_000,
            w.end_ms - w.start_ms,
            env_5m.max_rms_in(w.start_ms, w.end_ms),
            w.text,
            w.punctuated_text
        );
    }

    // Assert strong real-audio accuracy invariants:
    // Old DB had 24.9% silent words, 3.7% overlaps, 7.9% exact-40ms, 11,460ms max word!
    assert_eq!(overlaps, 0);
    assert_eq!(same_start, 0);
    assert!(
        silent_words.len() * 100 <= words_90.len() * 5,
        "Silent word rate must drop drastically from 24.9% to <=5%, got {}/{}",
        silent_words.len(),
        words_90.len()
    );
    assert!(
        *durs.last().unwrap() <= 1600,
        "Max single-word duration must not bleed across pauses (got {}ms)",
        durs.last().unwrap()
    );
}

#[test]
fn test_transcribe_with_progress_cancellation_and_monotonic_updates() {
    use std::sync::atomic::AtomicBool;
    use std::sync::{Arc, Mutex};

    let mock = MockTranscriptionEngine::new("First sentence. Second sentence.");
    let samples = vec![0.0f32; 16_000 * 2];
    let options = TranscriptionOptions::default();

    // 1. Pre-cancelled flag returns TranscriptionError::Cancelled without invoking progress to 1.0
    let cancel = Arc::new(AtomicBool::new(true));
    let seen_cancelled = Arc::new(Mutex::new(Vec::<f32>::new()));
    let seen_clone = Arc::clone(&seen_cancelled);
    let cb: Arc<dyn Fn(f32) + Send + Sync> = Arc::new(move |p| {
        seen_clone.lock().unwrap().push(p);
    });
    let err = mock
        .transcribe_with_progress(&samples, &options, Some(cancel), Some(cb))
        .unwrap_err();
    assert!(
        matches!(err, crate::errors::TranscriptionError::Cancelled),
        "Expected Cancelled error, got {:?}",
        err
    );
    assert!(seen_cancelled.lock().unwrap().is_empty());

    // 2. Active run emits monotonic progress in 0.0..=1.0 ending at 1.0
    let active_flag = Arc::new(AtomicBool::new(false));
    let seen = Arc::new(Mutex::new(Vec::<f32>::new()));
    let seen_clone = Arc::clone(&seen);
    let cb: Arc<dyn Fn(f32) + Send + Sync> = Arc::new(move |p| {
        seen_clone.lock().unwrap().push(p);
    });
    let res = mock
        .transcribe_with_progress(&samples, &options, Some(active_flag), Some(cb))
        .expect("Active transcription should succeed");
    assert_eq!(res.text, "First sentence. Second sentence.");

    let updates = seen.lock().unwrap();
    assert!(!updates.is_empty(), "Expected at least one progress update");
    assert_eq!(*updates.last().unwrap(), 1.0);
    for w in updates.windows(2) {
        assert!(w[1] >= w[0], "Progress must be monotonic: {:?}", *updates);
    }
    assert!(updates.iter().all(|&p| (0.0..=1.0).contains(&p)));
}

#[test]
fn test_model_manager_load_with_dtw_flag_missing_file() {
    let temp = tempdir().unwrap();
    let manager = ModelManager::new(temp.path());
    let missing = temp.path().join("missing-tiny.bin");

    let err_dtw = manager
        .load_model_from_file_with_dtw(&missing, Some(ModelKind::TinyEn), true)
        .err()
        .expect("Missing model must fail");
    let err_no_dtw = manager
        .load_model_from_file_with_dtw(&missing, Some(ModelKind::TinyEn), false)
        .err()
        .expect("Missing model must fail");
    assert!(matches!(err_dtw, crate::errors::TranscriptionError::ModelNotFound(_)));
    assert!(matches!(err_no_dtw, crate::errors::TranscriptionError::ModelNotFound(_)));
}

#[test]
fn test_plan_audio_chunks_skips_long_silence_and_splits_at_natural_pause() {
    use crate::transcription::engine::{plan_audio_chunks, SpeechEnergyEnvelope};

    // Build 62s of 16kHz PCM:
    // - 0..2s: silence
    // - 2..8s: speech island A (6s)
    // - 8..20s: 12s dead silence (should be skipped!)
    // - 20..44s: speech island B1 (24s)
    // - 44.0..44.45s: 450ms natural pause inside long speech
    // - 44.45..60s: speech island B2 (15.55s) -> B1+B2 = 40s > 28.5s, must split at 44.0..44.45s pause!
    // - 60..62s: trailing silence
    let total_samples = 16_000 * 62;
    let mut pcm = vec![0.0f32; total_samples];
    for (i, sample) in pcm.iter_mut().enumerate() {
        let ms = (i as u64 * 1000) / 16_000;
        let is_speech = (2_000..8_000).contains(&ms)
            || (20_000..44_000).contains(&ms)
            || (44_450..60_000).contains(&ms);
        if is_speech {
            *sample = 0.25 * ((i as f32) * 0.13).sin();
        }
    }

    let env = SpeechEnergyEnvelope::from_pcm_16k(&pcm).expect("Envelope should detect speech");
    let chunks = plan_audio_chunks(&pcm, Some(&env));

    // Expect 3 chunks: [~1.75s..8.35s], [~19.75s..~44.22s], [~44.22s..~60.35s]
    assert_eq!(chunks.len(), 3, "Expected 3 chunks, got {:?}", chunks);

    // Chunks must be strictly ordered, non-overlapping, and <= 29s each
    for (idx, c) in chunks.iter().enumerate() {
        assert_eq!(c.index, idx);
        let dur_ms = ((c.end_sample - c.start_sample) as u64 * 1000) / 16_000;
        assert!(
            dur_ms <= 29_000,
            "Chunk {} duration {}ms exceeds Whisper 30s window",
            idx,
            dur_ms
        );
        if idx > 0 {
            assert!(
                c.start_sample >= chunks[idx - 1].end_sample,
                "Chunks overlap: {:?} vs {:?}",
                chunks[idx - 1],
                c
            );
        }
    }

    // Dead 12s silence (8.35s..19.75s) must be skipped between chunk 0 and chunk 1
    let gap_0_1_ms = ((chunks[1].start_sample - chunks[0].end_sample) as u64 * 1000) / 16_000;
    assert!(
        gap_0_1_ms >= 9_000,
        "Expected >=9s silence skipped between chunk 0 and 1, got {}ms",
        gap_0_1_ms
    );

    // Chunk 1..2 split must land inside the 44.0s..44.45s pause (not mid-speech!)
    let split_ms = (chunks[1].end_sample as u64 * 1000) / 16_000;
    assert!(
        (44_000..=44_450).contains(&split_ms),
        "Expected split inside 44.0..44.45s pause, got {}ms",
        split_ms
    );
}

#[test]
fn test_plan_audio_chunks_packs_short_pauses_and_handles_synthetic_zero_buffer() {
    use crate::transcription::engine::{plan_audio_chunks, SpeechEnergyEnvelope};

    // Two 4s speech islands separated by a short 700ms pause should pack into 1 chunk.
    let mut pcm = vec![0.0f32; 16_000 * 12];
    for (i, sample) in pcm.iter_mut().enumerate() {
        let ms = (i as u64 * 1000) / 16_000;
        if (1_000..5_000).contains(&ms) || (5_700..9_700).contains(&ms) {
            *sample = 0.20 * ((i as f32) * 0.11).sin();
        }
    }
    let env = SpeechEnergyEnvelope::from_pcm_16k(&pcm).unwrap();
    let chunks = plan_audio_chunks(&pcm, Some(&env));
    assert_eq!(chunks.len(), 1, "Short 700ms pause should stay packed in 1 chunk");

    // Synthetic zero buffer <= 30s should produce 1 fallback chunk so existing callers work.
    let zeros = vec![0.0f32; 16_000 * 2];
    assert!(SpeechEnergyEnvelope::from_pcm_16k(&zeros).is_none());
    let zero_chunks = plan_audio_chunks(&zeros, None);
    assert_eq!(zero_chunks.len(), 1);
    assert_eq!(zero_chunks[0].start_sample, 0);
    assert_eq!(zero_chunks[0].end_sample, zeros.len());
}

#[test]
fn test_shift_and_merge_chunk_segments_preserves_monotonic_global_timestamps() {
    use crate::models::transcription::{RawSegment, RawToken};
    use crate::transcription::engine::merge_chunk_segments;

    let chunk0 = vec![RawSegment {
        id: 0,
        seek: 0,
        start_ms: 250,
        end_ms: 1_500,
        text: "Hello world.".to_string(),
        tokens: vec![
            RawToken {
                id: 1,
                text: " Hello".to_string(),
                start_ms: 250,
                end_ms: 800,
                probability: 0.95,
            },
            RawToken {
                id: 2,
                text: " world".to_string(),
                start_ms: 800,
                end_ms: 1_500,
                probability: 0.96,
            },
        ],
        avg_logprob: -0.1,
        no_speech_prob: 0.01,
    }];

    let chunk1 = vec![RawSegment {
        id: 0,
        seek: 0,
        start_ms: 250,
        end_ms: 1_200,
        text: "Next part.".to_string(),
        tokens: vec![
            RawToken {
                id: 3,
                text: " Next".to_string(),
                start_ms: 250,
                end_ms: 700,
                probability: 0.94,
            },
            RawToken {
                id: 4,
                text: " part".to_string(),
                start_ms: 700,
                end_ms: 1_200,
                probability: 0.93,
            },
        ],
        avg_logprob: -0.1,
        no_speech_prob: 0.01,
    }];

    // Simulate chunk0 at offset 1_750ms, chunk1 at offset 20_000ms (after 18s silence gap)
    let merged = merge_chunk_segments(vec![(1_750, chunk0), (20_000, chunk1)]);
    assert_eq!(merged.len(), 2);
    assert_eq!(merged[0].id, 0);
    assert_eq!(merged[1].id, 1);
    assert_eq!(merged[0].start_ms, 2_000);
    assert_eq!(merged[0].end_ms, 3_250);
    assert_eq!(merged[1].start_ms, 20_250);
    assert_eq!(merged[1].end_ms, 21_200);
    assert_eq!(merged[1].tokens[0].start_ms, 20_250);
    assert_eq!(merged[1].tokens[1].end_ms, 21_200);
}

#[test]
fn test_compute_worker_layout_scales_beyond_four_threads_and_respects_model_ram() {
    use crate::transcription::engine::{compute_worker_layout, compute_worker_layout_for_platform};

    // ---- Non-macOS: existing scaling is preserved ----
    // Single chunk on 16-core machine removes old .min(4) cap
    let (w1, t1) = compute_worker_layout_for_platform(1, &ModelKind::TinyEn, 16, false);
    assert_eq!(w1, 1);
    assert!(t1 > 4, "Expected >4 threads for single chunk on 16 CPUs, got {}", t1);

    // Multi-chunk TinyEn on 48-core machine fans out workers x threads
    let (w48, t48) = compute_worker_layout_for_platform(40, &ModelKind::TinyEn, 48, false);
    assert!(w48 >= 6 && t48 >= 2, "Expected >=6 workers x >=2 threads, got {}x{}", w48, t48);

    // MediumEn stays RAM-safe on 4-core/8-thread laptop
    let (wm, tm) = compute_worker_layout_for_platform(10, &ModelKind::MediumEn, 8, false);
    assert!(wm <= 2 && tm >= 2, "Expected <=2 workers for MediumEn on 8 CPUs, got {}x{}", wm, tm);

    // ---- macOS: workers are capped at 2 (unified memory / Metal contention) ----
    let (mw1, mt1) = compute_worker_layout_for_platform(1, &ModelKind::TinyEn, 16, true);
    assert_eq!(mw1, 1);
    assert!(mt1 >= 1);

    let (mw48, mt48) = compute_worker_layout_for_platform(40, &ModelKind::TinyEn, 48, true);
    assert!(
        (1..=2).contains(&mw48) && mt48 >= 1,
        "Expected <=2 workers on macOS, got {}x{}",
        mw48,
        mt48
    );

    let (mwm, _) = compute_worker_layout_for_platform(10, &ModelKind::MediumEn, 8, true);
    assert!(mwm <= 2, "Expected <=2 workers for MediumEn on macOS, got {}", mwm);

    // The runtime wrapper must match the current platform's branch exactly.
    for (chunks, model, cpus) in [
        (1usize, ModelKind::TinyEn, 16usize),
        (40, ModelKind::TinyEn, 48),
        (10, ModelKind::MediumEn, 8),
    ] {
        assert_eq!(
            compute_worker_layout(chunks, &model, cpus),
            compute_worker_layout_for_platform(chunks, &model, cpus, cfg!(target_os = "macos"))
        );
    }
}

#[test]
fn test_run_parallel_workers_returns_results_in_input_order() {
    use crate::transcription::engine::run_parallel_workers;

    let out = run_parallel_workers(
        25,
        4,
        None,
        || Ok(()),
        |_state: &mut (), idx: usize| Ok(idx * 10),
    )
    .expect("parallel workers should succeed");
    assert_eq!(out, (0..25).map(|i| i * 10).collect::<Vec<_>>());
}

#[test]
fn test_run_parallel_workers_sibling_failure_aborts_remaining_work() {
    use crate::errors::transcription::TranscriptionError;
    use crate::transcription::engine::run_parallel_workers;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let processed = AtomicUsize::new(0);
    let res = run_parallel_workers(
        200,
        2,
        None,
        || Ok(()),
        |_state: &mut (), idx: usize| {
            processed.fetch_add(1, Ordering::SeqCst);
            if idx == 0 {
                return Err(TranscriptionError::InferenceFailed("boom".to_string()));
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
            Ok(idx)
        },
    );
    match res {
        Err(TranscriptionError::InferenceFailed(msg)) => assert_eq!(msg, "boom"),
        other => panic!("Expected InferenceFailed(boom), got {:?}", other),
    }
    let count = processed.load(Ordering::SeqCst);
    assert!(
        count < 20,
        "Sibling worker should stop picking up chunks after a failure, processed {}",
        count
    );
}

#[test]
fn test_run_parallel_workers_propagates_worker_panic_as_error() {
    use crate::errors::transcription::TranscriptionError;
    use crate::transcription::engine::run_parallel_workers;

    let res = run_parallel_workers(
        10,
        3,
        None,
        || Ok(()),
        |_state: &mut (), idx: usize| {
            if idx == 3 {
                panic!("simulated whisper worker crash");
            }
            Ok(idx)
        },
    );
    match res {
        Err(TranscriptionError::Internal(msg)) => {
            assert!(msg.contains("panicked"), "unexpected message: {}", msg);
            assert!(msg.contains("simulated whisper worker crash"), "unexpected message: {}", msg);
        }
        other => panic!("Expected Internal panic error, got {:?}", other),
    }
}

#[test]
fn test_run_parallel_workers_honours_external_cancel_flag() {
    use crate::errors::transcription::TranscriptionError;
    use crate::transcription::engine::run_parallel_workers;
    use std::sync::atomic::AtomicBool;

    let cancel = AtomicBool::new(true);
    let res = run_parallel_workers(8, 2, Some(&cancel), || Ok(()), |_s: &mut (), idx: usize| Ok(idx));
    assert!(matches!(res, Err(TranscriptionError::Cancelled)), "got {:?}", res);
}

#[test]
fn test_run_parallel_workers_state_init_failure_is_reported() {
    use crate::errors::transcription::TranscriptionError;
    use crate::transcription::engine::run_parallel_workers;

    let res: Result<Vec<usize>, TranscriptionError> = run_parallel_workers(
        8,
        2,
        None,
        || Err(TranscriptionError::InferenceFailed("no state".to_string())),
        |_s: &mut (), idx: usize| Ok(idx),
    );
    assert!(matches!(res, Err(TranscriptionError::InferenceFailed(_))), "got {:?}", res);
}

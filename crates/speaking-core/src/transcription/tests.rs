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

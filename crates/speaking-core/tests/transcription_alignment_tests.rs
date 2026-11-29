use speaking_core::alignment::{
    align_words_from_segments, align_words_with_options, reconstruct_words_from_tokens,
    segment_sentences, validate_monotonic, AlignmentOptions, SpokenEnglishMode,
    DEFAULT_MAX_PAUSE_MS,
};
use speaking_core::models::transcription::{
    ModelKind, RawSegment, RawToken, TranscriptionOptions, TranscriptionTask,
};
use speaking_core::transcription::{MockTranscriptionEngine, ModelManager, TranscriptionEngine};
use std::fs::File;
use std::io::Write;
use tempfile::tempdir;

#[test]
fn test_spelled_name_renders_the_entire_spelling_with_its_original_time_span() {
    let transcript = "And your surname? RIDIARD. That's RIDIARD. Y-A-R-D. And now your address.";
    let result = MockTranscriptionEngine::new(transcript)
        .transcribe(&[0.0; 16_000], &TranscriptionOptions::default())
        .unwrap();

    let original = reconstruct_words_from_tokens(&result.segments[0].tokens).unwrap();
    let words = align_words_from_segments(&result.segments).unwrap();
    assert_eq!(words[3].punctuated_text.as_deref(), Some("RIDYARD."));
    assert_eq!(words[5].punctuated_text.as_deref(), Some("R-I-D-Y-A-R-D."));
    assert_eq!(words[5].start_ms, original[5].start_ms);
    assert_eq!(words[5].end_ms, original[6].end_ms);
    assert_eq!(words[6].text, "And");
    validate_monotonic(&words).unwrap();
}

#[test]
fn test_spelled_name_can_recover_a_letter_missing_from_compact_spelling() {
    let result = MockTranscriptionEngine::new("And your surname? Rydyard, that's RIDY-R-D.")
        .transcribe(&[0.0; 16_000], &TranscriptionOptions::default())
        .unwrap();

    let words = align_words_from_segments(&result.segments).unwrap();
    assert_eq!(words[3].punctuated_text.as_deref(), Some("Ridyard,"));
    assert_eq!(words[5].punctuated_text.as_deref(), Some("R-I-D-Y-A-R-D."));
}

#[test]
fn test_spelled_name_requires_relevant_letter_evidence() {
    let result = MockTranscriptionEngine::new(
        "The yard. That's yard. Y-A-R-D. And your surname? Smith. That's Smith. A-B-C-D. +         Your first name? Hendrick. It's spelled H-E-N-D.",
    )
    .transcribe(&[0.0; 16_000], &TranscriptionOptions::default())
    .unwrap();

    let words = align_words_from_segments(&result.segments).unwrap();
    assert_eq!(words.iter().filter(|word| word.text == "Smith").count(), 2);
    assert_eq!(words.iter().filter(|word| word.text == "yard").count(), 2);
    assert!(words.iter().any(|word| word.text == "Hendrick"));
}

#[test]
fn test_spelled_names_accept_different_confirmation_styles() {
    for (line, expected, spelling) in [
        ("Can I have your name? Macdonald. I spell it M A C D O N A L L.", "Macdonall.", "M-A-C-D-O-N-A-L-L."),
        ("Your family name? McDonald. It's spelled M-A-C D-O-N-A-L-D.", "MacDonald.", "M-A-C-D-O-N-A-L-D."),
        ("My surname is Hale. That's spelled h-a-y-l-e.", "Hayle.", "H-A-Y-L-E."),
        ("Your last name? Miller. That's M, I, double L, A, R.", "Millar.", "M-I-L-L-A-R."),
        ("Your surname? Lee. It's spelled L-I.", "Li.", "L-I."),
        ("Your last name? O'Neil. That's spelled O-N-E-A-L.", "O'Neal.", "O-N-E-A-L."),
        ("Your surname? Marksen. That's spelled M. A. R. K. S. O. N.", "Markson.", "M-A-R-K-S-O-N."),
        ("Your first name? Catherine. It's spelled K-A-T-H-R-Y-N.", "Kathryn.", "K-A-T-H-R-Y-N."),
    ] {
        let result = MockTranscriptionEngine::new(line)
            .transcribe(&[0.0; 16_000], &TranscriptionOptions::default())
            .unwrap();
        let words = align_words_from_segments(&result.segments).unwrap();
        assert!(
            words.iter().any(|word| word.punctuated_text.as_deref() == Some(expected)),
            "expected {expected} in {line}: {:?}",
            words.iter().map(|word| &word.punctuated_text).collect::<Vec<_>>(),
        );
        assert!(words.iter().any(|word| word.punctuated_text.as_deref() == Some(spelling)));
        validate_monotonic(&words).unwrap();
    }
}

#[test]
fn test_integration_full_transcription_and_alignment_pipeline() {
    // 1. Setup mock engine with natural IELTS spoken test phrase
    let speech_text = "Well, I really wanna study abroad because I'm gonna pursue a master's degree.";
    let engine = MockTranscriptionEngine::new(speech_text);

    // 2. Synthesize 2.5 seconds of 16kHz audio (40,000 samples)
    let samples = vec![0.0f32; 40000];
    let options = TranscriptionOptions {
        language: Some("en".to_string()),
        task: TranscriptionTask::Transcribe,
        temperature: Some(0.0),
        initial_prompt: None,
        word_timestamps: true,
        speed_up: false,
    };

    let result = engine.transcribe(&samples, &options).expect("Transcription must succeed");
    assert_eq!(result.text, speech_text);
    assert!(!result.segments.is_empty());

    // 3. Align words from segments
    let words = align_words_from_segments(&result.segments).expect("Alignment must succeed");
    assert!(!words.is_empty());

    // 4. Validate monotonicity
    validate_monotonic(&words).expect("Aligned words must be strictly monotonic");

    // 5. Test spoken English preserves "wanna" and "gonna" by default
    assert!(words.iter().any(|w| w.text == "wanna"));
    assert!(words.iter().any(|w| w.text == "gonna"));

    // 6. Test sentence segmentation
    let sentences = segment_sentences(&words, Some(DEFAULT_MAX_PAUSE_MS));
    assert!(!sentences.is_empty());
}

#[test]
fn test_integration_spoken_english_canonical_expansion() {
    let raw_tokens = vec![
        RawToken {
            id: 101,
            text: " I".to_string(),
            start_ms: 0,
            end_ms: 200,
            probability: 0.99,
        },
        RawToken {
            id: 102,
            text: " wanna".to_string(),
            start_ms: 200,
            end_ms: 600,
            probability: 0.98,
        },
        RawToken {
            id: 103,
            text: " speak".to_string(),
            start_ms: 600,
            end_ms: 900,
            probability: 0.95,
        },
        RawToken {
            id: 104,
            text: " English".to_string(),
            start_ms: 900,
            end_ms: 1300,
            probability: 0.97,
        },
        RawToken {
            id: 105,
            text: ".".to_string(),
            start_ms: 1300,
            end_ms: 1350,
            probability: 0.99,
        },
    ];

    let segment = RawSegment {
        id: 0,
        seek: 0,
        start_ms: 0,
        end_ms: 1350,
        text: "I wanna speak English.".to_string(),
        tokens: raw_tokens,
        avg_logprob: -0.05,
        no_speech_prob: 0.01,
    };

    // Align with ExpandCanonical mode
    let options = AlignmentOptions {
        spoken_english_mode: SpokenEnglishMode::ExpandCanonical,
        ..Default::default()
    };

    let words = align_words_with_options(&[segment], &options).expect("Alignment must succeed");

    // "wanna" should expand into "want" and "to"
    assert_eq!(words.len(), 5);
    assert_eq!(words[0].text, "I");
    assert_eq!(words[1].text, "want");
    assert_eq!(words[2].text, "to");
    assert_eq!(words[3].text, "speak");
    assert_eq!(words[4].text, "English");
    assert_eq!(words[4].punctuated_text, Some("English.".to_string()));

    // Monotonic bounds
    assert_eq!(words[1].start_ms, 200);
    assert_eq!(words[2].end_ms, 600);
    validate_monotonic(&words).expect("Expanded words must be strictly monotonic");
}

#[test]
fn test_integration_fallback_alignment_low_confidence() {
    let segment = RawSegment {
        id: 0,
        seek: 0,
        start_ms: 1000,
        end_ms: 3000,
        text: "The quick brown fox jumps over the lazy dog.".to_string(),
        // Extremely low probability tokens triggering fallback
        tokens: vec![
            RawToken {
                id: 1,
                text: " The".to_string(),
                start_ms: 1000,
                end_ms: 1100,
                probability: 0.01,
            },
            RawToken {
                id: 2,
                text: " quick".to_string(),
                start_ms: 1100,
                end_ms: 1200,
                probability: 0.01,
            },
        ],
        avg_logprob: -2.5,
        no_speech_prob: 0.1,
    };

    let options = AlignmentOptions {
        low_confidence_threshold: 0.20,
        ..Default::default()
    };

    let words = align_words_with_options(&[segment], &options).expect("Fallback alignment should succeed");

    assert_eq!(words.len(), 9);
    assert_eq!(words[0].text, "The");
    assert_eq!(words[0].start_ms, 1000);
    assert_eq!(words.last().unwrap().text, "dog");
    assert_eq!(words.last().unwrap().end_ms, 3000);
    validate_monotonic(&words).expect("Fallback words must be strictly monotonic");
}

#[test]
fn test_integration_model_manager_discovery_and_paths() {
    let temp = tempdir().unwrap();
    let manager = ModelManager::new(temp.path());
    manager.ensure_models_dir().expect("Ensure models dir must succeed");

    // Initially no models downloaded
    assert!(!manager.is_model_available(&ModelKind::TinyEn));
    assert!(!manager.is_model_available(&ModelKind::BaseEn));

    // Create fake binary weight files
    let tiny_file = temp.path().join("ggml-tiny.en.bin");
    {
        let mut f = File::create(&tiny_file).unwrap();
        f.write_all(b"GGML_TEST_TINY_WEIGHTS_1234567890").unwrap();
    }

    assert!(manager.is_model_available(&ModelKind::TinyEn));
    let available = manager.list_available_models();
    let tiny_entry = available.iter().find(|m| m.kind == ModelKind::TinyEn).unwrap();
    assert!(tiny_entry.is_downloaded);
    assert!(tiny_entry.file_size_bytes > 0);
}

#[test]
fn test_integration_subword_merging_complex_ielts_vocabulary() {
    // Whisper token stream with subword fragments: "in", "compre", "hen", "sible"
    let tokens = vec![
        RawToken {
            id: 10,
            text: " in".to_string(),
            start_ms: 100,
            end_ms: 250,
            probability: 0.95,
        },
        RawToken {
            id: 11,
            text: "compre".to_string(),
            start_ms: 250,
            end_ms: 450,
            probability: 0.93,
        },
        RawToken {
            id: 12,
            text: "hen".to_string(),
            start_ms: 450,
            end_ms: 600,
            probability: 0.92,
        },
        RawToken {
            id: 13,
            text: "sible".to_string(),
            start_ms: 600,
            end_ms: 850,
            probability: 0.96,
        },
    ];

    let words = reconstruct_words_from_tokens(&tokens).expect("Reconstruction must succeed");
    assert_eq!(words.len(), 1);
    assert_eq!(words[0].text, "incomprehensible");
    assert_eq!(words[0].start_ms, 100);
    assert_eq!(words[0].end_ms, 850);
}

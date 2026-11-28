use super::*;
use crate::models::transcription::{RawSegment, RawToken};

#[test]
fn test_reconstruct_words_from_tokens_simple() {
    let tokens = vec![
        RawToken {
            id: 1,
            text: " Hello".to_string(),
            start_ms: 100,
            end_ms: 350,
            probability: 0.98,
        },
        RawToken {
            id: 2,
            text: " world".to_string(),
            start_ms: 360,
            end_ms: 700,
            probability: 0.95,
        },
    ];

    let words = reconstruct_words_from_tokens(&tokens).unwrap();
    assert_eq!(words.len(), 2);
    assert_eq!(words[0].text, "Hello");
    assert_eq!(words[0].start_ms, 100);
    assert_eq!(words[0].end_ms, 350);
    assert_eq!(words[1].text, "world");
    assert_eq!(words[1].start_ms, 360);
    assert_eq!(words[1].end_ms, 700);
}

#[test]
fn test_subword_token_merging() {
    let tokens = vec![
        RawToken {
            id: 1,
            text: " trans".to_string(),
            start_ms: 200,
            end_ms: 400,
            probability: 0.90,
        },
        RawToken {
            id: 2,
            text: "cribe".to_string(),
            start_ms: 400,
            end_ms: 650,
            probability: 0.94,
        },
    ];

    let words = reconstruct_words_from_tokens(&tokens).unwrap();
    assert_eq!(words.len(), 1);
    assert_eq!(words[0].text, "transcribe");
    assert_eq!(words[0].start_ms, 200);
    assert_eq!(words[0].end_ms, 650);
    assert!((words[0].confidence - 0.92).abs() < 0.01);
}

#[test]
fn test_punctuation_handling() {
    let tokens = vec![
        RawToken {
            id: 1,
            text: " fluency".to_string(),
            start_ms: 100,
            end_ms: 400,
            probability: 0.99,
        },
        RawToken {
            id: 2,
            text: ",".to_string(),
            start_ms: 400,
            end_ms: 450,
            probability: 0.99,
        },
    ];

    let words = reconstruct_words_from_tokens(&tokens).unwrap();
    assert_eq!(words.len(), 1);
    assert_eq!(words[0].text, "fluency");
    assert_eq!(words[0].punctuated_text, Some("fluency,".to_string()));
}

#[test]
fn test_special_tokens_filtered() {
    let tokens = vec![
        RawToken {
            id: 50258,
            text: "<|startoftranscript|>".to_string(),
            start_ms: 0,
            end_ms: 0,
            probability: 1.0,
        },
        RawToken {
            id: 50259,
            text: "<|en|>".to_string(),
            start_ms: 0,
            end_ms: 0,
            probability: 1.0,
        },
        RawToken {
            id: 1,
            text: " Speaking".to_string(),
            start_ms: 100,
            end_ms: 500,
            probability: 0.97,
        },
        RawToken {
            id: 50257,
            text: "<|endoftext|>".to_string(),
            start_ms: 500,
            end_ms: 500,
            probability: 1.0,
        },
    ];

    let words = reconstruct_words_from_tokens(&tokens).unwrap();
    assert_eq!(words.len(), 1);
    assert_eq!(words[0].text, "Speaking");
}

#[test]
fn test_monotonic_validation_pass_and_fail() {
    let mut word1 = Word::new("First", 100, 300, 0.9);
    let mut word2 = Word::new("Second", 310, 500, 0.9);
    assert!(validate_monotonic(&[word1.clone(), word2.clone()]).is_ok());

    // Inverted start/end
    word1.end_ms = 50;
    assert!(validate_monotonic(&[word1.clone(), word2.clone()]).is_err());

    // Non-monotonic start times
    word1.end_ms = 300;
    word2.start_ms = 50;
    assert!(validate_monotonic(&[word1, word2]).is_err());
}

#[test]
fn test_enforce_monotonic_alignment() {
    let mut words = vec![
        Word::new("one", 200, 150, 0.9),  // inverted end < start
        Word::new("two", 100, 250, 0.9),  // backwards start
        Word::new("three", 250, 250, 0.9), // zero duration
    ];

    enforce_monotonic_alignment(&mut words).expect("Enforce monotonic should succeed");
    assert!(validate_monotonic(&words).is_ok());
    assert!(words[0].start_ms <= words[0].end_ms);
    assert!(words[0].end_ms - words[0].start_ms >= MIN_WORD_DURATION_MS);
    assert!(words[1].start_ms >= words[0].start_ms);
    assert!(words[2].start_ms >= words[1].start_ms);
}

#[test]
fn test_fallback_alignment_proportional() {
    let segment = RawSegment {
        id: 0,
        seek: 0,
        start_ms: 1000,
        end_ms: 2000,
        text: "I am ready".to_string(),
        tokens: Vec::new(), // empty tokens trigger fallback
        avg_logprob: 0.0,
        no_speech_prob: 0.05,
    };

    let words = fallback_align_segment(&segment, 0.9);
    assert_eq!(words.len(), 3);
    assert_eq!(words[0].text, "I");
    assert_eq!(words[1].text, "am");
    assert_eq!(words[2].text, "ready");
    assert_eq!(words[0].start_ms, 1000);
    assert_eq!(words[2].end_ms, 2000);
    assert!(validate_monotonic(&words).is_ok());
}

#[test]
fn test_natural_spoken_english_recognition() {
    assert!(is_spoken_reduction("wanna"));
    assert!(is_spoken_reduction("gonna"));
    assert!(is_spoken_reduction("kinda"));
    assert!(is_spoken_reduction("dunno"));
    assert!(!is_spoken_reduction("standard"));

    assert!(is_filler_word("um"));
    assert!(is_filler_word("uh"));
    assert!(is_filler_word("like"));
    assert!(!is_filler_word("important"));
}

#[test]
fn test_natural_spoken_english_expansion() {
    let words = vec![
        Word::new("I", 1000, 1200, 0.95),
        Word::new("gonna", 1200, 1600, 0.95),
        Word::new("pass", 1600, 2000, 0.95),
    ];

    let expanded = process_spoken_english(words, SpokenEnglishMode::ExpandCanonical);
    assert_eq!(expanded.len(), 4);
    assert_eq!(expanded[0].text, "I");
    assert_eq!(expanded[1].text, "going");
    assert_eq!(expanded[2].text, "to");
    assert_eq!(expanded[3].text, "pass");

    assert_eq!(expanded[1].start_ms, 1200);
    assert_eq!(expanded[2].end_ms, 1600);
    assert!(validate_monotonic(&expanded).is_ok());
}

#[test]
fn test_sentence_segmentation_punctuation_and_pauses() {
    let words = vec![
        Word {
            id: uuid::Uuid::new_v4(),
            text: "Hello".to_string(),
            start_ms: 100,
            end_ms: 300,
            confidence: 0.95,
            is_user_edited: false,
            punctuated_text: None,
        },
        Word {
            id: uuid::Uuid::new_v4(),
            text: "there".to_string(),
            start_ms: 310,
            end_ms: 500,
            confidence: 0.95,
            is_user_edited: false,
            punctuated_text: Some("there.".to_string()),
        },
        // Pause of 1000ms before next word
        Word {
            id: uuid::Uuid::new_v4(),
            text: "How".to_string(),
            start_ms: 1500,
            end_ms: 1700,
            confidence: 0.95,
            is_user_edited: false,
            punctuated_text: None,
        },
        Word {
            id: uuid::Uuid::new_v4(),
            text: "are".to_string(),
            start_ms: 1710,
            end_ms: 1900,
            confidence: 0.95,
            is_user_edited: false,
            punctuated_text: None,
        },
        Word {
            id: uuid::Uuid::new_v4(),
            text: "you".to_string(),
            start_ms: 1910,
            end_ms: 2100,
            confidence: 0.95,
            is_user_edited: false,
            punctuated_text: Some("you?".to_string()),
        },
    ];

    let sentences = segment_sentences(&words, Some(750));
    assert_eq!(sentences.len(), 2);
    assert_eq!(sentences[0].text, "Hello there.");
    assert_eq!(sentences[0].start_ms, 100);
    assert_eq!(sentences[0].end_ms, 500);

    assert_eq!(sentences[1].text, "How are you?");
    assert_eq!(sentences[1].start_ms, 1500);
    assert_eq!(sentences[1].end_ms, 2100);
}

#[test]
fn test_contractions_token_reconstruction() {
    let tokens = vec![
        RawToken { id: 1, text: " I".to_string(), start_ms: 100, end_ms: 250, probability: 0.99 },
        RawToken { id: 2, text: "'m".to_string(), start_ms: 250, end_ms: 400, probability: 0.98 },
        RawToken { id: 3, text: " don".to_string(), start_ms: 450, end_ms: 600, probability: 0.95 },
        RawToken { id: 4, text: "'t".to_string(), start_ms: 600, end_ms: 750, probability: 0.96 },
        RawToken { id: 5, text: " it".to_string(), start_ms: 800, end_ms: 950, probability: 0.99 },
        RawToken { id: 6, text: "'s".to_string(), start_ms: 950, end_ms: 1100, probability: 0.97 },
        RawToken { id: 7, text: " they".to_string(), start_ms: 1150, end_ms: 1300, probability: 0.95 },
        RawToken { id: 8, text: "'ll".to_string(), start_ms: 1300, end_ms: 1450, probability: 0.94 },
    ];

    let words = reconstruct_words_from_tokens(&tokens).unwrap();
    assert_eq!(words.len(), 4);
    assert_eq!(words[0].text, "I'm");
    assert_eq!(words[0].start_ms, 100);
    assert_eq!(words[0].end_ms, 400);

    assert_eq!(words[1].text, "don't");
    assert_eq!(words[1].start_ms, 450);
    assert_eq!(words[1].end_ms, 750);

    assert_eq!(words[2].text, "it's");
    assert_eq!(words[2].start_ms, 800);
    assert_eq!(words[2].end_ms, 1100);

    assert_eq!(words[3].text, "they'll");
    assert_eq!(words[3].start_ms, 1150);
    assert_eq!(words[3].end_ms, 1450);

    validate_monotonic(&words).expect("Contraction tokens must reconstruct monotonically");
}

#[test]
fn test_all_spoken_reductions_expansion_monotonicity() {
    let test_reductions = [
        "wanna", "gonna", "gotta", "kinda", "sorta", "lemme", "gimme",
        "outta", "hafta", "hasta", "dunno", "shoulda", "coulda", "woulda",
        "musta", "cuz", "cause", "ya", "ain't", "whatcha", "betcha",
    ];

    let mut start_time = 1000u64;
    let mut words = Vec::new();

    for reduction in &test_reductions {
        let duration = 300u64;
        let end_time = start_time + duration;
        words.push(Word::new(*reduction, start_time, end_time, 0.92));
        start_time = end_time + 50;
    }

    let expanded = process_spoken_english(words, SpokenEnglishMode::ExpandCanonical);
    assert!(expanded.len() > test_reductions.len());
    validate_monotonic(&expanded).expect("All expanded reductions must satisfy strict monotonicity");

    for w in &expanded {
        assert!(w.end_ms >= w.start_ms, "Expanded word must have non-negative duration");
        assert!(!w.text.is_empty(), "Expanded word must not be empty");
    }
}

#[test]
fn test_jitter_flooring_and_acoustic_inversions() {
    let mut words = vec![
        Word::new("zero_duration", 500, 500, 0.9),       // zero duration -> floored to MIN_WORD_DURATION_MS
        Word::new("micro_duration", 600, 610, 0.9),     // 10ms < 40ms -> floored
        Word::new("inverted_bounds", 900, 700, 0.9),    // inverted start/end
        Word::new("backwards_jump", 650, 850, 0.9),     // start backwards from 700
    ];

    enforce_monotonic_alignment(&mut words).expect("Enforcing monotonic alignment should succeed");
    validate_monotonic(&words).expect("Alignment must be valid monotonic after enforcement");

    for w in &words {
        assert!(w.end_ms - w.start_ms >= MIN_WORD_DURATION_MS);
    }
    validate_non_overlapping(&words).expect("Enforced words must be strictly non-overlapping");
}

#[test]
fn test_punctuation_token_does_not_stretch_word_duration_into_silence() {
    // Regression test for TEST 11 silence bleed: Whisper often assigns trailing silence
    // (1s–11s) to the standalone terminal punctuation token `.` or `,`.
    let tokens = vec![
        RawToken {
            id: 1,
            text: " booklet".to_string(),
            start_ms: 40_500,
            end_ms: 41_030,
            probability: 0.96,
        },
        RawToken {
            id: 2,
            text: ".".to_string(),
            start_ms: 41_030,
            end_ms: 46_000, // 5s trailing silence
            probability: 0.40,
        },
    ];

    let words = reconstruct_words_from_tokens(&tokens).unwrap();
    assert_eq!(words.len(), 1);
    assert_eq!(words[0].text, "booklet");
    assert_eq!(words[0].punctuated_text, Some("booklet.".to_string()));
    assert_eq!(words[0].start_ms, 40_500);
    assert_eq!(words[0].end_ms, 41_030, "Punctuation token must not extend word end_ms into trailing silence");
    assert!((words[0].confidence - 0.96).abs() < 0.01);
}

#[test]
fn test_reconstruct_resets_word_end_ms_and_handles_utf8_punctuation() {
    // Previously `word_end_ms` was never reset between words, leaking an earlier higher end_ms.
    let tokens = vec![
        RawToken {
            id: 1,
            text: " “Hello”".to_string(),
            start_ms: 500,
            end_ms: 900,
            probability: 0.95,
        },
        RawToken {
            id: 2,
            text: " next".to_string(),
            start_ms: 840,
            end_ms: 880,
            probability: 0.91,
        },
    ];

    let words = reconstruct_words_from_tokens(&tokens).unwrap();
    assert_eq!(words.len(), 2);
    assert_eq!(words[0].text, "Hello");
    assert_eq!(words[0].punctuated_text, Some("“Hello”".to_string()));
    assert_eq!(words[1].text, "next");
    // Must not inherit 900ms from previous word!
    assert_eq!(words[1].start_ms, 840);
    assert_eq!(words[1].end_ms, 880);
    assert_eq!(clean_word_text("“hello—”"), "hello");
    assert_eq!(clean_word_text("–test…"), "test");
}

#[test]
fn test_collapsed_cluster_redistributes_without_overlap_or_cumulative_drift() {
    // Real TEST 11 failure mode: 4 words jammed on identical 1233000ms timestamp before anchored word.
    let mut words = vec![
        Word::new("Now", 1_233_000, 1_233_000, 0.9),
        Word::new("listen", 1_233_000, 1_233_000, 0.9),
        Word::new("carefully", 1_233_000, 1_233_000, 0.9),
        Word::new("and", 1_233_000, 1_233_000, 0.9),
        Word::new("answer", 1_233_900, 1_234_300, 0.95),
        Word::new("questions", 1_234_320, 1_234_900, 0.97),
    ];

    enforce_monotonic_alignment(&mut words).unwrap();
    validate_non_overlapping(&words).expect("No overlaps or identical timestamps allowed");

    // Every collapsed word gets a distinct non-overlapping interval >= MIN_WORD_DURATION_MS
    for i in 0..4 {
        assert!(words[i].end_ms - words[i].start_ms >= MIN_WORD_DURATION_MS);
        if i > 0 {
            assert!(words[i].start_ms >= words[i - 1].end_ms);
            assert!(words[i].start_ms > words[i - 1].start_ms);
        }
    }
    // Downstream anchored words must NOT drift!
    assert_eq!(words[4].start_ms, 1_233_900);
    assert_eq!(words[4].end_ms, 1_234_300);
    assert_eq!(words[5].start_ms, 1_234_320);
    assert_eq!(words[5].end_ms, 1_234_900);
}

#[test]
fn test_micro_overlap_absorbs_slack_without_downstream_drift() {
    // Real TEST 11 failure mode: 'will' (48650..48690) overlapping 'hear' (48670..49020)
    let mut words = vec![
        Word::new("will", 48_650, 48_690, 0.95),
        Word::new("hear", 48_670, 49_020, 0.98),
        Word::new("two", 49_020, 49_240, 0.97),
    ];

    enforce_monotonic_alignment(&mut words).unwrap();
    validate_non_overlapping(&words).expect("Must resolve overlap cleanly");

    assert_eq!(words[0].start_ms, 48_650);
    assert_eq!(words[0].end_ms, 48_690);
    assert_eq!(words[1].start_ms, 48_690);
    assert_eq!(words[1].end_ms, 49_020, "Slack absorbed inside 'hear' without shifting end_ms");
    assert_eq!(words[2].start_ms, 49_020, "Zero downstream drift");
    assert_eq!(words[2].end_ms, 49_240);
}

#[test]
fn test_fallback_alignment_no_overshoot_with_many_short_words() {
    // Previously `proportional.max(40)` could overshoot `segment.end_ms` on short words.
    let segment = RawSegment {
        id: 0,
        seek: 0,
        start_ms: 1000,
        end_ms: 1400, // 400ms for 7 words (min 280ms, surplus 120ms)
        text: "I a to in on of incomprehensible.".to_string(),
        tokens: Vec::new(),
        avg_logprob: 0.0,
        no_speech_prob: 0.05,
    };

    let words = fallback_align_segment(&segment, 0.85);
    assert_eq!(words.len(), 7);
    assert_eq!(words[0].start_ms, 1000);
    assert_eq!(words.last().unwrap().end_ms, 1400, "Must fit exact segment bounds with zero overshoot");
    assert_eq!(words.last().unwrap().punctuated_text, Some("incomprehensible.".to_string()));
    validate_non_overlapping(&words).unwrap();
    for w in &words {
        assert!(w.end_ms - w.start_ms >= MIN_WORD_DURATION_MS);
    }
}

#[test]
fn test_align_words_detects_collapsed_segment_and_falls_back() {
    let segment = RawSegment {
        id: 0,
        seek: 0,
        start_ms: 5000,
        end_ms: 6500,
        text: "Come on in, please.".to_string(),
        tokens: vec![
            RawToken { id: 1, text: " Come".to_string(), start_ms: 5000, end_ms: 5000, probability: 0.9 },
            RawToken { id: 2, text: " on".to_string(), start_ms: 5000, end_ms: 5000, probability: 0.9 },
            RawToken { id: 3, text: " in".to_string(), start_ms: 5000, end_ms: 5000, probability: 0.9 },
            RawToken { id: 4, text: ",".to_string(), start_ms: 5000, end_ms: 5000, probability: 0.9 },
            RawToken { id: 5, text: " please".to_string(), start_ms: 5000, end_ms: 5000, probability: 0.9 },
            RawToken { id: 6, text: ".".to_string(), start_ms: 5000, end_ms: 5000, probability: 0.9 },
        ],
        avg_logprob: -0.1,
        no_speech_prob: 0.02,
    };

    let words = align_words_from_segments(&[segment]).unwrap();
    assert_eq!(words.len(), 4);
    assert_eq!(words[0].start_ms, 5000);
    assert_eq!(words[3].end_ms, 6500);
    assert_eq!(words[2].punctuated_text, Some("in,".to_string()));
    assert_eq!(words[3].punctuated_text, Some("please.".to_string()));
    validate_non_overlapping(&words).unwrap();
}

#[test]
fn test_sentence_segmentation_handles_abbreviations_and_quotes() {
    let words = vec![
        Word {
            id: uuid::Uuid::new_v4(),
            text: "Dr".to_string(),
            start_ms: 100,
            end_ms: 300,
            confidence: 0.95,
            is_user_edited: false,
            punctuated_text: Some("Dr.".to_string()),
        },
        Word::new("Smith", 310, 600, 0.95),
        Word::new("said", 610, 800, 0.95),
        Word {
            id: uuid::Uuid::new_v4(),
            text: "Great".to_string(),
            start_ms: 820,
            end_ms: 1100,
            confidence: 0.95,
            is_user_edited: false,
            punctuated_text: Some("\"Great!\"".to_string()),
        },
        Word::new("Next", 1150, 1400, 0.95),
    ];

    let sentences = segment_sentences(&words, Some(750));
    assert_eq!(sentences.len(), 2, "Must not split on Dr., must split on \"Great!\"");
    assert_eq!(sentences[0].text, "Dr. Smith said \"Great!\"");
    assert_eq!(sentences[1].text, "Next");
}

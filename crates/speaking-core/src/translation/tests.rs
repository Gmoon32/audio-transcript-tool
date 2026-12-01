use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::models::translation::TranslationOptions;
use crate::storage::Database;
use crate::translation::engine::{
    detect_repeating_cycle, is_literal_or_acronym, is_stale_or_corrupted_cache,
    space_inline_quotes, split_translation_segments, strip_carrier_prefix, tidy_decoded_quotes,
    unwrap_outer_quotes, MockTranslationEngine, OpusMtEngine, TranslationEngine,
};
use crate::translation::normalizer::TranslationNormalizer;
use crate::translation::resource::ModelResourceManager;

fn resolve_opus_models_dir() -> Option<PathBuf> {
    let candidates = [
        Path::new("models/opus-mt-en-vi"),
        Path::new("../../models/opus-mt-en-vi"),
    ];
    candidates
        .into_iter()
        .find(|dir| {
            dir.join("encoder_model_quantized.onnx").exists()
                && dir.join("decoder_model_quantized.onnx").exists()
                && dir.join("decoder_with_past_model_quantized.onnx").exists()
                && dir.join("tokenizer.json").exists()
        })
        .map(Path::to_path_buf)
}

fn assert_no_repetition_loop(text: &str, context: &str) {
    assert!(
        !text.trim().is_empty(),
        "Translation should not be empty for {}",
        context
    );
    assert!(
        !text.contains('#') && !text.contains('♪') && !text.contains('♫'),
        "Translation should not contain garbage symbol spam for {}: {:?}",
        context,
        text
    );

    let tokens: Vec<String> = text
        .split_whitespace()
        .map(|w| w.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase())
        .filter(|w| !w.is_empty())
        .collect();

    // Ensure no word repeats 3+ times consecutively
    for win in tokens.windows(3) {
        assert!(
            !(win[0] == win[1] && win[1] == win[2]),
            "Consecutive word repetition detected in {} -> {:?}",
            context,
            text
        );
    }

    // Ensure no 2-word phrase repeats consecutively (e.g. "có y có y")
    for idx in 0..tokens.len().saturating_sub(3) {
        assert!(
            !(tokens[idx] == tokens[idx + 2] && tokens[idx + 1] == tokens[idx + 3]),
            "Consecutive bigram loop detected in {} -> {:?}",
            context,
            text
        );
    }

    // Ensure no single content word dominates the output
    if tokens.len() >= 6 {
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for tok in &tokens {
            *counts.entry(tok.as_str()).or_insert(0) += 1;
        }
        let max_count = counts.values().copied().max().unwrap_or(0);
        assert!(
            max_count <= (tokens.len() / 2).max(3),
            "Excessive token repetition ({}/{}) in {} -> {:?}",
            max_count,
            tokens.len(),
            context,
            text
        );
    }
}

#[test]
fn test_spoken_reduction_normalization() {
    let normalizer = TranslationNormalizer::new();

    assert_eq!(
        normalizer.normalize_spoken("I wanna tell you something."),
        "I want to tell you something."
    );
    assert_eq!(
        normalizer.normalize_spoken("Wanna grab lunch?"),
        "Want to grab lunch?"
    );
    assert_eq!(
        normalizer.normalize_spoken("She is gonna leave soon."),
        "She is going to leave soon."
    );
    assert_eq!(
        normalizer.normalize_spoken("Gonna be alright."),
        "Going to be alright."
    );
    assert_eq!(
        normalizer.normalize_spoken("I gotta go now."),
        "I got to go now."
    );
    assert_eq!(
        normalizer.normalize_spoken("Lemme see that."),
        "Let me see that."
    );
    assert_eq!(
        normalizer.normalize_spoken("Gimme a break."),
        "Give me a break."
    );
    assert_eq!(
        normalizer.normalize_spoken("I dunno what happened cuz I was asleep."),
        "I don't know what happened because I was asleep."
    );
    assert_eq!(
        normalizer.normalize_spoken("It kinda sorta looks like rain."),
        "It kind of sort of looks like rain."
    );
    assert_eq!(
        normalizer.normalize_spoken("He ain't coming."),
        "He is not coming."
    );
    assert_eq!(
        normalizer.normalize_spoken("Whatcha doing tonight?"),
        "What are you doing tonight?"
    );
}

#[test]
fn test_ielts_idiom_detection() {
    let normalizer = TranslationNormalizer::new();

    let text1 = "The speaking test was a piece of cake!";
    let idioms1 = normalizer.detect_idioms(text1);
    assert_eq!(idioms1.len(), 1);
    assert_eq!(idioms1[0].phrase, "a piece of cake");
    assert!(idioms1[0].vietnamese_meaning.contains("dễ dàng"));

    let text2 = "Break a leg on your IELTS exam tomorrow!";
    let idioms2 = normalizer.detect_idioms(text2);
    assert_eq!(idioms2.len(), 1);
    assert_eq!(idioms2[0].phrase, "break a leg");

    let text3 = "I visit my grandparents once in a blue moon.";
    let idioms3 = normalizer.detect_idioms(text3);
    assert_eq!(idioms3.len(), 1);
    assert_eq!(idioms3[0].phrase, "once in a blue moon");

    let text4 = "At the end of the day, consistent practice matters most.";
    let idioms4 = normalizer.detect_idioms(text4);
    assert_eq!(idioms4.len(), 1);
    assert_eq!(idioms4[0].phrase, "at the end of the day");

    let text5 = "Buying a sports car would cost an arm and a leg.";
    let idioms5 = normalizer.detect_idioms(text5);
    assert_eq!(idioms5.len(), 1);
    assert_eq!(idioms5[0].phrase, "cost an arm and a leg");

    let text6 = "I feel slightly under the weather today.";
    let idioms6 = normalizer.detect_idioms(text6);
    assert_eq!(idioms6.len(), 1);
    assert_eq!(idioms6[0].phrase, "under the weather");
}

#[test]
fn test_idiom_contextual_adaptation() {
    let normalizer = TranslationNormalizer::new();

    let adapted = normalizer.adapt_for_translation("I wanna say that the test was a piece of cake.");
    assert_eq!(adapted, "I want to say that the test was very easy.");
}

#[test]
fn test_quote_acronym_and_decoder_guards() {
    assert_eq!(unwrap_outer_quotes("\"talking\""), (Some(('"', '"')), "talking"));
    assert_eq!(unwrap_outer_quotes("'talking'"), (Some(('\'', '\'')), "talking"));
    assert_eq!(
        unwrap_outer_quotes("\u{201C}Hello world!\u{201D}"),
        (Some(('\u{201C}', '\u{201D}')), "Hello world!")
    );
    assert_eq!(unwrap_outer_quotes("He said \"hi\" and \"bye\"."), (None, "He said \"hi\" and \"bye\"."));

    assert_eq!(space_inline_quotes("The word \"talking\"."), "The word \" talking \" .");
    assert_eq!(tidy_decoded_quotes("Anh ấy nói \" Chào. \""), "Anh ấy nói \"Chào.\"");

    assert!(is_literal_or_acronym("IELTS"));
    assert!(is_literal_or_acronym("UK"));
    assert!(is_literal_or_acronym("1967"));
    assert!(!is_literal_or_acronym("talking"));
    assert!(!is_literal_or_acronym("HELLO"));

    assert_eq!(
        strip_carrier_prefix("Ví dụ như là nói chuyện.", &["ví dụ như là"]),
        Some("nói chuyện".to_string())
    );
    assert_eq!(
        strip_carrier_prefix("Ví dụ như là.", &["ví dụ như là", "ví dụ như"]),
        None
    );
    assert_eq!(
        strip_carrier_prefix("Ví dụ như.", &["ví dụ như"]),
        None
    );

    assert_eq!(detect_repeating_cycle(&[18, 1138, 18, 1138, 18, 1138]), Some(2));
    assert_eq!(detect_repeating_cycle(&[477, 266, 467, 115, 58]), None);
}

#[tokio::test]
async fn test_model_resource_manager_mutual_exclusion() {
    let manager = ModelResourceManager::new();

    assert!(!manager.is_whisper_loaded());
    assert!(!manager.is_translation_loaded());

    // 1. Load Whisper
    manager.on_whisper_loaded("tiny.en").await;
    assert!(manager.is_whisper_loaded());
    assert!(!manager.is_translation_loaded());

    let status1 = manager.get_memory_status().await;
    assert!(status1.whisper_loaded);
    assert_eq!(status1.whisper_model.as_deref(), Some("tiny.en"));
    assert!(!status1.translation_loaded);

    // 2. Unload Whisper before loading Translation
    manager.on_whisper_unloaded().await;
    assert!(!manager.is_whisper_loaded());

    // 3. Load Translation
    manager.on_translation_loaded("opus-mt-en-vi-int8").await;
    assert!(!manager.is_whisper_loaded());
    assert!(manager.is_translation_loaded());

    let status2 = manager.get_memory_status().await;
    assert!(!status2.whisper_loaded);
    assert!(status2.translation_loaded);
    assert_eq!(status2.translation_model.as_deref(), Some("opus-mt-en-vi-int8"));

    // 4. Unload Translation
    manager.on_translation_unloaded().await;
    assert!(!manager.is_translation_loaded());
}

#[test]
fn test_sqlite_translation_cache() {
    let db = Database::open_in_memory().expect("Failed to open in-memory db");

    let hash = "abc123hash";
    let entry = crate::models::translation::CachedTranslation {
        source_hash: hash.to_string(),
        source_text: "Hello world!".to_string(),
        translated_text: "Chào thế giới!".to_string(),
        model_name: "opus-mt-en-vi-int8".to_string(),
        metadata: None,
        created_at: chrono::Utc::now().to_rfc3339(),
    };

    // Save
    db.save_translation(&entry).expect("Failed to save translation");

    // Retrieve
    let cached = db.get_cached_translation(hash).expect("Query failed");
    assert!(cached.is_some());
    let cached = cached.unwrap();
    assert_eq!(cached.translated_text, "Chào thế giới!");
    assert_eq!(cached.model_name, "opus-mt-en-vi-int8");

    // Clear
    let cleared = db.clear_translation_cache().expect("Failed to clear cache");
    assert_eq!(cleared, 1);
    let after_clear = db.get_cached_translation(hash).expect("Query failed");
    assert!(after_clear.is_none());
}

#[test]
fn test_transcript_sentence_translations_storage() {
    let db = Database::open_in_memory().expect("Failed to open in-memory db");
    let session_id = "test-session-123";

    let sentences = vec![
        (0, "Good morning.".to_string(), "Chào buổi sáng.".to_string()),
        (1, "Can you tell me your name?".to_string(), "Bạn có thể cho tôi biết tên của bạn không?".to_string()),
    ];

    db.save_transcript_translations(session_id, &sentences).expect("Failed to save transcript translations");

    let retrieved = db.get_transcript_translations(session_id).expect("Failed to retrieve translations");
    assert_eq!(retrieved.len(), 2);
    assert_eq!(retrieved[0].0, 0);
    assert_eq!(retrieved[0].1, "Good morning.");
    assert_eq!(retrieved[0].2, "Chào buổi sáng.");
    assert_eq!(retrieved[1].0, 1);
    assert_eq!(retrieved[1].2, "Bạn có thể cho tôi biết tên của bạn không?");
}

#[test]
fn test_mock_translation_engine() {
    let engine = MockTranslationEngine::new();
    let options = TranslationOptions::default();

    let res = engine.translate("Hello world!", &options).expect("Translation failed");
    assert_eq!(res.translated_text, "Chào thế giới!");
    assert_eq!(res.cached, false);

    let res_spoken = engine.translate("I wanna tell you about my hometown.", &options).expect("Failed");
    assert_eq!(res_spoken.normalized_text, "I want to tell you about my hometown.");
    assert_eq!(res_spoken.translated_text, "Tôi muốn kể cho bạn về quê hương tôi.");
}

#[test]
fn test_live_opus_mt_engine_if_models_present() {
    let Some(models_dir) = resolve_opus_models_dir() else {
        println!("Skipping live OPUS-MT test: model files not present");
        return;
    };

    let engine = OpusMtEngine::new(&models_dir).with_threads(1);
    assert!(!engine.is_loaded());

    // Preload, translate, unload, and verify reload works cleanly in the same process
    engine.preload().expect("Initial preload failed");
    assert!(engine.is_loaded());

    let options = TranslationOptions::default();
    let result = engine.translate("Hello world!", &options).expect("Translation failed");
    assert!(engine.is_loaded());
    assert_no_repetition_loop(&result.translated_text, "Hello world!");
    println!(
        "Live OPUS-MT Translation: \"{}\" -> \"{}\" ({} ms)",
        result.original_text, result.translated_text, result.latency_ms
    );

    // Unload and reload must not hit ORT "only one environment is allowed per process"
    engine.unload();
    assert!(!engine.is_loaded());
    engine.preload().expect("Reload after unload failed");
    assert!(engine.is_loaded());

    engine.unload();
    assert!(!engine.is_loaded());
}

#[test]
fn test_live_opus_mt_single_words_quality_and_latency() {
    let Some(models_dir) = resolve_opus_models_dir() else {
        println!("Skipping live single-word OPUS-MT test: model files not present");
        return;
    };

    let engine = OpusMtEngine::new(&models_dir).with_threads(1);
    engine.preload().expect("Preload failed");
    let options = TranslationOptions::default();

    let cases: &[(&str, &[&str])] = &[
        ("talking", &["nói"]),
        ("Talking", &["nói"]),
        ("walking", &["đi"]),
        ("walk", &["đi"]),
        ("study", &["học"]),
        ("book", &["sách"]),
        ("computer", &["máy tính"]),
        ("technology", &["công nghệ"]),
        ("happy", &["hạnh phúc", "vui"]),
        ("speaking", &["nói"]),
        ("because", &["bởi vì", "vì"]),
        ("IELTS", &["IELTS"]),
    ];

    for &(word, expected_substrings) in cases {
        let res = engine.translate(word, &options).expect("Word translation failed");
        println!(
            "[SingleWord] {:?} -> {:?} ({} ms)",
            word, res.translated_text, res.latency_ms
        );
        assert_no_repetition_loop(&res.translated_text, word);
        assert!(
            res.translated_text.chars().count() <= 48,
            "Single word translation unexpectedly long for {:?}: {:?}",
            word,
            res.translated_text
        );
        assert!(
            res.latency_ms < 2000,
            "Single word {:?} took too long: {} ms",
            word,
            res.latency_ms
        );
        let lower = res.translated_text.to_lowercase();
        assert!(
            expected_substrings
                .iter()
                .any(|sub| lower.contains(&sub.to_lowercase())),
            "Unexpected translation for {:?}: {:?} (expected one of {:?})",
            word,
            res.translated_text,
            expected_substrings
        );
    }
}

#[test]
fn test_live_opus_mt_quoted_words_and_phrases() {
    let Some(models_dir) = resolve_opus_models_dir() else {
        println!("Skipping live quoted/phrase OPUS-MT test: model files not present");
        return;
    };

    let engine = OpusMtEngine::new(&models_dir).with_threads(1);
    engine.preload().expect("Preload failed");
    let options = TranslationOptions::default();

    let cases: &[(&str, &[&str])] = &[
        ("\"talking\"", &["nói"]),
        ("'talking'", &["nói"]),
        ("\"Hello world!\"", &["thế giới", "chào"]),
        ("The word \"talking\".", &["nói", "từ"]),
        ("to talk", &["nói"]),
        ("keep talking", &["nói"]),
        ("talking about", &["nói"]),
        ("public transportation", &["giao thông"]),
        ("I'm talking", &["nói"]),
        ("Good morning", &["buổi sáng", "chào"]),
    ];

    for &(phrase, expected_substrings) in cases {
        let res = engine.translate(phrase, &options).expect("Phrase translation failed");
        println!(
            "[Phrase] {:?} -> {:?} ({} ms)",
            phrase, res.translated_text, res.latency_ms
        );
        assert_no_repetition_loop(&res.translated_text, phrase);
        assert!(
            res.latency_ms < 2500,
            "Phrase {:?} took too long: {} ms",
            phrase,
            res.latency_ms
        );
        let lower = res.translated_text.to_lowercase();
        assert!(
            expected_substrings
                .iter()
                .any(|sub| lower.contains(&sub.to_lowercase())),
            "Unexpected translation for {:?}: {:?} (expected one of {:?})",
            phrase,
            res.translated_text,
            expected_substrings
        );
    }
}

#[test]
fn test_live_opus_mt_ielts_sentences_quality_and_latency() {
    let Some(models_dir) = resolve_opus_models_dir() else {
        println!("Skipping live IELTS sentence OPUS-MT test: model files not present");
        return;
    };

    let engine = OpusMtEngine::new(&models_dir).with_threads(1);
    engine.preload().expect("Preload failed");
    let options = TranslationOptions::default();

    let sentences: &[(&str, &[&str])] = &[
        ("The student is talking about technology.", &["học sinh", "nói", "công nghệ"]),
        ("I wanna tell you about my hometown.", &["muốn", "quê hương"]),
        (
            "To be honest, learning complex academic vocabulary is not a piece of cake.",
            &["dễ", "từ vựng"],
        ),
        (
            "Studying abroad in the UK costs an arm and a leg, and it happens once in a blue moon.",
            &["đắt", "hiếm"],
        ),
        (
            "The rapid advancement of artificial intelligence significantly impacts modern education.",
            &["trí tuệ nhân tạo", "giáo dục"],
        ),
        (
            "Governments should allocate substantial funds toward developing sustainable public transportation.",
            &["giao thông công cộng"],
        ),
    ];

    for &(sentence, expected_substrings) in sentences {
        let res = engine.translate(sentence, &options).expect("Sentence translation failed");
        println!(
            "[IELTS] {:?} -> {:?} ({} ms)",
            sentence, res.translated_text, res.latency_ms
        );
        assert_no_repetition_loop(&res.translated_text, sentence);
        assert!(
            res.latency_ms < 3500,
            "Sentence {:?} took too long: {} ms",
            sentence,
            res.latency_ms
        );
        let lower = res.translated_text.to_lowercase();
        assert!(
            expected_substrings
                .iter()
                .any(|sub| lower.contains(&sub.to_lowercase())),
            "Unexpected translation for {:?}: {:?} (expected one of {:?})",
            sentence,
            res.translated_text,
            expected_substrings
        );
    }
}

#[test]
fn test_stale_corrupted_cache_invalidation_and_upgrade() {
    use std::sync::Arc;

    let legacy_corrupt = crate::models::translation::CachedTranslation {
        source_hash: OpusMtEngine::compute_cache_hash("talking", "opus-mt-en-vi-int8"),
        source_text: "talking".to_string(),
        translated_text: "có y y y có y có y đi đi đi".to_string(),
        model_name: "opus-mt-en-vi-int8".to_string(),
        metadata: None,
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    assert!(is_stale_or_corrupted_cache("talking", &legacy_corrupt));

    let legacy_short_unversioned = crate::models::translation::CachedTranslation {
        source_hash: OpusMtEngine::compute_cache_hash("walk", "opus-mt-en-vi-int8"),
        source_text: "walk".to_string(),
        translated_text: "trang".to_string(),
        model_name: "opus-mt-en-vi-int8".to_string(),
        metadata: None,
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    assert!(is_stale_or_corrupted_cache("walk", &legacy_short_unversioned));

    let legacy_valid_sentence = crate::models::translation::CachedTranslation {
        source_hash: OpusMtEngine::compute_cache_hash(
            "I want to tell you about my hometown.",
            "opus-mt-en-vi-int8",
        ),
        source_text: "I want to tell you about my hometown.".to_string(),
        translated_text: "Tôi muốn kể cho bạn về quê hương tôi.".to_string(),
        model_name: "opus-mt-en-vi-int8".to_string(),
        metadata: None,
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    assert!(!is_stale_or_corrupted_cache(
        "I want to tell you about my hometown.",
        &legacy_valid_sentence
    ));

    let Some(models_dir) = resolve_opus_models_dir() else {
        println!("Skipping live cache-upgrade check: model files not present");
        return;
    };

    let db = Arc::new(Database::open_in_memory().expect("Failed to open in-memory db"));
    db.save_translation(&legacy_corrupt)
        .expect("Failed to seed legacy corrupt row");
    db.save_translation(&legacy_valid_sentence)
        .expect("Failed to seed legacy valid sentence row");

    let engine = OpusMtEngine::new(&models_dir)
        .with_threads(1)
        .with_database(db.clone());
    let options = TranslationOptions::default();

    // Valid legacy sentence cache continues to hit SQLite directly
    let sentence_res = engine
        .translate("I wanna tell you about my hometown.", &options)
        .expect("Cached sentence translate failed");
    assert!(sentence_res.cached);
    assert_eq!(sentence_res.translated_text, "Tôi muốn kể cho bạn về quê hương tôi.");

    // Stale v2 cache row (e.g., pre-v3 "hibernation" -> "\"NB\"") and corrupted legacy
    // "talking" row are invalidated so re-translation recomputes cleanly and upgrades to v3.
    let stale_v2_row = crate::models::translation::CachedTranslation {
        source_hash: OpusMtEngine::compute_cache_hash("talking", "opus-mt-en-vi-int8"),
        source_text: "talking".to_string(),
        translated_text: "\"NB\"".to_string(),
        model_name: "opus-mt-en-vi-int8".to_string(),
        metadata: Some("v2".to_string()),
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    assert!(is_stale_or_corrupted_cache("talking", &stale_v2_row));

    let first = engine
        .translate("talking", &options)
        .expect("Live recompute failed");
    assert!(!first.cached);
    assert!(first.translated_text.to_lowercase().contains("nói"));
    assert_no_repetition_loop(&first.translated_text, "talking cache recovery");

    let second = engine
        .translate("talking", &options)
        .expect("Upgraded cache hit failed");
    assert!(second.cached);
    assert_eq!(second.translated_text, first.translated_text);

    let stored = db
        .get_cached_translation(&OpusMtEngine::compute_cache_hash("talking", "opus-mt-en-vi-int8"))
        .expect("DB lookup failed")
        .expect("Upgraded row should exist");
    assert_eq!(stored.metadata.as_deref(), Some("v3"));
}

#[test]
fn test_split_translation_segments_punctuation_and_runons() {
    // 1. Real multi-sentence input: preserves abbreviations/decimals while splitting clauses
    let multi = "Great. I just need to find out a few things before I make up my mind.";
    let multi_segs = split_translation_segments(multi);
    assert_eq!(
        multi_segs,
        vec![
            "Great.",
            "I just need to find out a few things before I make up my mind."
        ]
    );

    let abbr = "Dr. Smith checked page 2.5 today. Then he left.";
    let abbr_segs = split_translation_segments(abbr);
    assert_eq!(
        abbr_segs,
        vec![
            "Dr. Smith checked page 2.5 today.",
            "Then he left."
        ]
    );

    // 2. Unpunctuated ASR run-on dialogue from IELTS TEST 11
    let runon = "We talked on the phone didn't we Come on in Great I just need to find out a few things before I make up my mind";
    let runon_segs = split_translation_segments(runon);
    assert_eq!(
        runon_segs,
        vec![
            "We talked on the phone didn't we?",
            "Come on in.",
            "Great.",
            "I just need to find out a few things before I make up my mind"
        ]
    );
}

#[test]
fn test_live_opus_mt_test11_quality_and_latency() {
    let Some(models_dir) = resolve_opus_models_dir() else {
        println!("Skipping live TEST 11 quality & latency test: model files not present");
        return;
    };

    let engine = OpusMtEngine::new(&models_dir).with_threads(2);
    engine.preload().expect("Preload failed");
    let options = TranslationOptions {
        intra_threads: Some(2),
        ..TranslationOptions::default()
    };

    // TEST 11 real sentences, multi-sentence dialogues, unpunctuated ASR run-ons, and greetings
    let sentence_cases: &[(&str, &[&str])] = &[
        ("Hi, I'm Peter.", &["chào", "peter"]),
        ("We talked on the phone, didn't we?", &["điện thoại", "phải không"]),
        (
            "Great. I just need to find out a few things before I make up my mind.",
            &["tuyệt", "quyết định"],
        ),
        (
            "We talked on the phone didn't we Come on in Great I just need to find out a few things before I make up my mind",
            &["vào đi", "tuyệt", "quyết định"],
        ),
        (
            "The only thing is it's not very good for public transport, and the nearest bus stop is quite a walk.",
            &["xe buýt", "công cộng"],
        ),
        ("Hello world!", &["chào thế giới"]),
    ];

    let mut total_sent_ms = 0u64;
    for &(text, required_substrings) in sentence_cases {
        let res = engine.translate(text, &options).expect("TEST 11 translate failed");
        total_sent_ms += res.latency_ms;
        println!(
            "[TEST11_SENT] ({:4} ms) {:?} => {:?}",
            res.latency_ms, text, res.translated_text
        );
        assert_no_repetition_loop(&res.translated_text, text);
        assert!(
            res.latency_ms < 4500,
            "TEST 11 sentence {:?} took too long: {} ms",
            text,
            res.latency_ms
        );
        let lower = res.translated_text.to_lowercase();
        for &req in required_substrings {
            assert!(
                lower.contains(&req.to_lowercase()),
                "Missing expected semantic part {:?} for {:?}: {:?}",
                req,
                text,
                res.translated_text
            );
        }
    }
    println!(
        "[TEST11_SENT_SUMMARY] count={} total_ms={} avg_ms={}",
        sentence_cases.len(),
        total_sent_ms,
        total_sent_ms / sentence_cases.len() as u64
    );

    // Real TEST 11 words & short phrases verifying clean carrier extraction, no "\"NB\"" / "hãy", and fast latency
    let frag_cases: &[(&str, &[&str])] = &[
        ("talking", &["nói"]),
        ("question", &["câu hỏi"]),
        ("room", &["phòng"]),
        ("study", &["học"]),
        ("book", &["sách"]),
        ("vocabulary", &["từ ngữ", "từ vựng"]),
        ("starvation", &["đói"]),
        ("make up my mind", &["quyết định"]),
        ("fair enough", &["đủ"]),
        ("me neither", &["tôi cũng"]),
        ("great", &["tuyệt"]),
    ];

    let mut total_frag_ms = 0u64;
    for &(frag, expected_any) in frag_cases {
        let res = engine.translate(frag, &options).expect("TEST 11 fragment translate failed");
        total_frag_ms += res.latency_ms;
        println!(
            "[TEST11_FRAG] ({:4} ms) {:18} => {:?}",
            res.latency_ms, frag, res.translated_text
        );
        assert_no_repetition_loop(&res.translated_text, frag);
        assert!(
            !res.translated_text.contains("\"NB\"") && !res.translated_text.to_lowercase().starts_with("hãy "),
            "Artifact found in {:?} => {:?}",
            frag,
            res.translated_text
        );
        assert!(
            res.latency_ms < 2000,
            "Fragment {:?} took too long: {} ms",
            frag,
            res.latency_ms
        );
        let lower = res.translated_text.to_lowercase();
        assert!(
            expected_any.iter().any(|sub| lower.contains(sub)),
            "Unexpected fragment translation {:?} => {:?} (expected one of {:?})",
            frag,
            res.translated_text,
            expected_any
        );
    }
    println!(
        "[TEST11_FRAG_SUMMARY] count={} total_ms={} avg_ms={}",
        frag_cases.len(),
        total_frag_ms,
        total_frag_ms / frag_cases.len() as u64
    );

    let (greedy_hw, _) = engine
        .decode_raw_with_beams("Hello world!", 1, None)
        .expect("Greedy decode failed");
    let (beam_hw, _) = engine
        .decode_raw_with_beams("Hello world!", 3, None)
        .expect("Beam decode failed");
    println!("[BEAM_CHECK] \"Hello world!\": b=1 => {:?}, b=3 => {:?}", greedy_hw, beam_hw);
    assert!(beam_hw.to_lowercase().contains("chào"));

    // Non-regression & latency guard on remaining TEST 11 terms (including model OOV domain terms)
    for term in [
        "within",
        "hibernation",
        "dormancy",
        "dormant",
        "cloakroom",
        "canteen",
        "registration",
        "forensic linguistics",
        "assembly hall",
    ] {
        let res = engine.translate(term, &options).expect("TEST 11 term translate failed");
        println!(
            "[TEST11_EXTRA] ({:4} ms) {:22} => {:?}",
            res.latency_ms, term, res.translated_text
        );
        assert_no_repetition_loop(&res.translated_text, term);
        assert!(
            !res.translated_text.contains("\"NB\""),
            "Spurious quote/acronym artifact in {:?}: {:?}",
            term,
            res.translated_text
        );
        assert!(
            res.latency_ms < 2500,
            "Extra term {:?} took too long: {} ms",
            term,
            res.latency_ms
        );
    }
}

#[test]
fn test_trv05_corporate_crime_no_repetition_and_hits_cache_in_isolated_db() {
    use std::sync::Arc;

    let appdata_models = std::env::var_os("APPDATA").map(|dir| {
        PathBuf::from(dir)
            .join("com.ieltslisteningstudio.client")
            .join("models")
            .join("opus-mt-en-vi")
    });
    let models_dir = resolve_opus_models_dir().or_else(|| {
        appdata_models.filter(|dir| {
            dir.join("encoder_model_quantized.onnx").exists()
                && dir.join("decoder_model_quantized.onnx").exists()
                && dir.join("decoder_with_past_model_quantized.onnx").exists()
                && dir.join("tokenizer.json").exists()
        })
    });
    let Some(models_dir) = models_dir else {
        println!("Skipping TRV-05 live model test: opus-mt-en-vi model files not present");
        return;
    };

    let temp_dir = tempfile::tempdir().expect("isolated temp dir");
    let db_path = temp_dir.path().join("isolated_translation.db");
    let db = Arc::new(Database::open(&db_path).expect("open isolated sqlite db"));

    let engine = OpusMtEngine::new(&models_dir)
        .with_threads(2)
        .with_database(db.clone());
    let options = TranslationOptions::default();
    let input = "corporate crime is connected with companies";

    let first = engine
        .translate(input, &options)
        .expect("first translation should succeed");
    println!(
        "[TRV-05 first] cached={} ({} ms) => {:?}",
        first.cached, first.latency_ms, first.translated_text
    );
    assert!(!first.cached, "first call on fresh DB should run inference");
    assert_no_repetition_loop(&first.translated_text, input);

    let second = engine
        .translate(input, &options)
        .expect("second translation should hit cache");
    println!(
        "[TRV-05 second] cached={} ({} ms) => {:?}",
        second.cached, second.latency_ms, second.translated_text
    );
    assert!(
        second.cached,
        "second call must hit SQLite cache instead of infinite re-inference loop"
    );
    assert_eq!(second.translated_text, first.translated_text);
}

#[tokio::test]
async fn test_resource_manager_whisper_refcount_tracks_concurrent_loads_and_saturates_at_zero() {
    use crate::translation::resource::ModelResourceManager;

    let manager = ModelResourceManager::new();
    assert!(!manager.is_whisper_loaded());
    assert!(!manager.get_memory_status().await.whisper_loaded);

    manager.on_whisper_loaded("ggml-tiny.en.bin").await;
    assert!(manager.is_whisper_loaded());

    // Second concurrent Whisper load increments the refcount.
    manager.on_whisper_loaded("ggml-base.en.bin").await;
    assert!(manager.is_whisper_loaded());

    // First unload decrements from 2 -> 1, so Whisper stays active and keeps its model name.
    manager.on_whisper_unloaded().await;
    assert!(
        manager.is_whisper_loaded(),
        "Whisper should remain marked loaded until the last active transcription finishes"
    );
    let mid_status = manager.get_memory_status().await;
    assert!(mid_status.whisper_loaded);
    assert!(mid_status.whisper_model.is_some());

    // Second unload drops refcount to 0 and clears active state + model name.
    manager.on_whisper_unloaded().await;
    assert!(!manager.is_whisper_loaded());
    let done_status = manager.get_memory_status().await;
    assert!(!done_status.whisper_loaded);
    assert_eq!(done_status.whisper_model, None);

    // Extra unload must saturate at 0 rather than underflowing AtomicUsize.
    manager.on_whisper_unloaded().await;
    assert!(!manager.is_whisper_loaded());
    manager.on_whisper_loaded("ggml-tiny.en.bin").await;
    assert!(manager.is_whisper_loaded());
}

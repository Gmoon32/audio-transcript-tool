use std::path::Path;

use crate::models::translation::TranslationOptions;
use crate::storage::Database;
use crate::translation::engine::{MockTranslationEngine, OpusMtEngine, TranslationEngine};
use crate::translation::normalizer::TranslationNormalizer;
use crate::translation::resource::ModelResourceManager;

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
    let models_dir = Path::new("models/opus-mt-en-vi");
    if !models_dir.join("encoder_model_quantized.onnx").exists()
        || !models_dir.join("decoder_model_quantized.onnx").exists()
        || !models_dir.join("decoder_with_past_model_quantized.onnx").exists()
        || !models_dir.join("tokenizer.json").exists()
    {
        println!("Skipping live OPUS-MT test: model files not present at {:?}", models_dir);
        return;
    }

    let engine = OpusMtEngine::new(models_dir).with_threads(1);
    assert!(!engine.is_loaded());

    let options = TranslationOptions::default();
    let result = engine.translate("Hello world!", &options).expect("Translation failed");
    assert!(engine.is_loaded());
    assert!(!result.translated_text.is_empty());
    println!("Live OPUS-MT Translation: \"{}\" -> \"{}\"", result.original_text, result.translated_text);

    // Unload test
    engine.unload();
    assert!(!engine.is_loaded());
}

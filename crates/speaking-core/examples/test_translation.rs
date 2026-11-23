use std::path::Path;
use std::sync::Arc;
use speaking_core::{
    models::translation::TranslationOptions,
    storage::Database,
    translation::{OpusMtEngine, TranslationEngine},
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("============================================================");
    println!("  IELTS Speaking Studio — Offline OPUS-MT EN-VI Benchmark  ");
    println!("============================================================");

    let model_dir = Path::new("models/opus-mt-en-vi");
    if !model_dir.exists() {
        eprintln!("Model directory not found at: {:?}", model_dir);
        return Ok(());
    }

    // Initialize in-memory SQLite database for caching
    let db = Database::open_in_memory()?;
    let engine = OpusMtEngine::new(model_dir.to_path_buf())
        .with_threads(2)
        .with_database(Arc::new(db));

    let test_cases = [
        // 1. Spoken reductions in IELTS Speaking Part 1
        (
            "I wanna talk about my hometown because it's kinda noisy and crowded.",
            "Candidate introducing hometown with spoken reductions ('wanna', 'kinda')",
        ),
        (
            "Lemme tell you, I dunno what career I'm gonna pursue after graduation.",
            "Candidate talking about future plans ('lemme', 'dunno', 'gonna')",
        ),
        // 2. IELTS Idiomatic expressions
        (
            "At the end of the day, passing the IELTS exam is a piece of cake if you practice every day.",
            "Idioms: 'at the end of the day' + 'a piece of cake'",
        ),
        (
            "Studying abroad in the UK costs an arm and a leg, but it happens once in a blue moon.",
            "Idioms: 'cost an arm and a leg' + 'once in a blue moon'",
        ),
        (
            "I was feeling under the weather yesterday, so I couldn't hit the books.",
            "Idioms: 'under the weather' + 'hit the books'",
        ),
        // 3. Phrasal verbs in conversational English
        (
            "I came across an interesting article while looking up some information online.",
            "Phrasal verbs: 'came across', 'looking up'",
        ),
        (
            "We had to call off the meeting because we ran out of time.",
            "Phrasal verbs: 'call off', 'ran out of'",
        ),
        // 4. Academic IELTS Speaking Part 3 sentences
        (
            "Governments should allocate substantial funds toward developing sustainable public transportation.",
            "Academic vocabulary: 'allocate', 'substantial', 'sustainable public transportation'",
        ),
        (
            "The rapid advancement of artificial intelligence significantly impacts modern education.",
            "Academic topic: 'artificial intelligence', 'significantly impacts'",
        ),
        // 5. Pop culture / Rick Astley lyric from previous test
        (
            "Never gonna give you up, never gonna let you down, gotta make you understand.",
            "Rick Astley lyrics with spoken reductions ('gonna', 'gotta')",
        ),
    ];

    let opts = TranslationOptions {
        use_cache: Some(true),
        normalize_spoken_reductions: Some(true),
        adapt_ielts_idioms: Some(true),
        max_tokens: Some(128),
        ..Default::default()
    };

    println!("\n[1] Cold Run (Inference from ONNX INT8 CPU, 2 threads):");
    println!("------------------------------------------------------------");

    for (idx, (sentence, category)) in test_cases.iter().enumerate() {
        let start = std::time::Instant::now();
        let result = engine.translate(sentence, &opts)?;
        let elapsed = start.elapsed();

        println!("\nTest #{}: [{}]", idx + 1, category);
        println!("  EN (Original)   : \"{}\"", result.original_text);
        if result.normalized_text != result.original_text {
            println!("  EN (Normalized) : \"{}\"", result.normalized_text);
        }
        if !result.idioms_detected.is_empty() {
            for idiom in &result.idioms_detected {
                println!(
                    "  [Idiom Detected]: \"{}\" -> Meaning: \"{}\" | VN: \"{}\"",
                    idiom.phrase, idiom.ielts_meaning, idiom.vietnamese_meaning
                );
            }
        }
        println!("  VI (Translated) : \"{}\"", result.translated_text);
        println!("  Latency         : {:.2?} (Reported: {}ms | Cached: {})", elapsed, result.latency_ms, result.cached);
    }

    println!("\n[2] Warm Run (SQLite Cache Hit Verification):");
    println!("------------------------------------------------------------");
    for (idx, (sentence, _)) in test_cases.iter().take(3).enumerate() {
        let start = std::time::Instant::now();
        let result = engine.translate(sentence, &opts)?;
        let elapsed = start.elapsed();
        println!(
            "Test #{}: Latency: {:.2?} | Cached: {} | Text: \"{}\"",
            idx + 1, elapsed, result.cached, result.translated_text
        );
        assert!(result.cached, "Warm run should hit SQLite cache");
    }

    // Verify memory unloading
    println!("\n[3] Model Unload Verification:");
    println!("------------------------------------------------------------");
    println!("Model is loaded: {}", engine.is_loaded());
    engine.unload();
    println!("After engine.unload() -> Model is loaded: {}", engine.is_loaded());

    println!("\nBenchmark completed successfully!");
    Ok(())
}

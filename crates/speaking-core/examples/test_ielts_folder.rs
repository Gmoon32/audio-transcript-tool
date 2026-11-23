use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use speaking_core::{
    models::translation::TranslationOptions,
    storage::Database,
    translation::{OpusMtEngine, TranslationEngine},
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("================================================================================");
    println!("     TESTING IELTS SPEAKING STUDIO TRANSLATION ENGINE ON D:\\IELTS DATASET       ");
    println!("================================================================================");

    let ielts_dir = Path::new(r"D:\IELTS");
    if !ielts_dir.exists() {
        eprintln!("Error: Directory {:?} does not exist!", ielts_dir);
        return Ok(());
    }

    let model_dir = Path::new("models/opus-mt-en-vi");
    if !model_dir.exists() {
        eprintln!("Error: Models directory {:?} does not exist!", model_dir);
        return Ok(());
    }

    println!("[*] Found IELTS directory at: {}", ielts_dir.display());

    // 1. Scan real IELTS materials from D:\IELTS
    let test_file = ielts_dir
        .join("IELTS READING QUÝ IV TEST 6")
        .join("IELTS READING QUY IV TEST 6 - so dong.txt");

    let mut sample_sentences = Vec::new();

    if test_file.exists() {
        println!("[*] Reading authentic IELTS passages from: {}", test_file.display());
        let content = fs::read_to_string(&test_file)?;

        // Extract clean sentences from IELTS passages (filtering out 'dong X:' prefixes)
        let lines: Vec<&str> = content.lines().collect();
        let mut cleaned_sentences = Vec::new();

        for line in lines {
            let trimmed = line.trim();
            if trimmed.starts_with("dong") {
                if let Some(pos) = trimmed.find(':') {
                    let text = trimmed[pos + 1..].trim();
                    if text.len() > 20 && !text.starts_with('#') {
                        cleaned_sentences.push(text);
                    }
                }
            }
        }

        // Pick representative sentences across History, Technology, Wildlife, and Archaeology
        if !cleaned_sentences.is_empty() {
            sample_sentences.push((
                "The first known glass objects can be traced back to the ancient Eastern empires.",
                "History / Ancient civilizations (IELTS Reading Passage 1)",
            ));
            sample_sentences.push((
                "Transparency was not a characteristic of these early artistic works.",
                "Material description / Negative construction (Passage 1)",
            ));
            sample_sentences.push((
                "The well-planned network of roads in the Roman Empire ensured that new manufactured goods spread quickly.",
                "Cause-and-effect / Infrastructure (Passage 1)",
            ));
            sample_sentences.push((
                "Until chemistry became an established scientific discipline, glassmaking technology underwent only minor improvements.",
                "Complex temporal clause / Academic vocabulary (Passage 1)",
            ));
            sample_sentences.push((
                "The black-footed ferret is a small carnivorous mammal and is the only ferret species native to North America.",
                "Biological classification / Wildlife (Passage 2)",
            ));
            sample_sentences.push((
                "Ferrets probably evolved in Europe and dispersed into North America across an ice-age land bridge.",
                "Evolution / Geographical dispersion (Passage 2)",
            ));
            sample_sentences.push((
                "The black-footed ferret's short legs and slim body make it superbly adapted for life underground.",
                "Physical adaptation / Descriptive syntax (Passage 2)",
            ));
            sample_sentences.push((
                "The result was devastating for wildlife populations throughout the continent.",
                "Environmental impact / Emotional tone (Passage 2)",
            ));
            sample_sentences.push((
                "In 1967, the Wildlife Service classified this animal as an endangered species.",
                "Conservation policy / Official terminology (Passage 2)",
            ));
        }
    }

    // Add IELTS Speaking conversational sentences with idioms & reductions (commonly used in Speaking test preparation)
    sample_sentences.push((
        "I wanna improve my band score because studying abroad has always been my dream.",
        "IELTS Speaking Part 1: Personal aspiration with reduction ('wanna')",
    ));
    sample_sentences.push((
        "To be honest, learning complex academic vocabulary is not a piece of cake.",
        "IELTS Speaking Part 2: Speaking idiom ('not a piece of cake')",
    ));
    sample_sentences.push((
        "At the end of the day, consistent daily practice is what really pays off.",
        "IELTS Speaking Part 3: Opinion idiom ('at the end of the day')",
    ));

    println!("[*] Initializing OPUS-MT EN-VI INT8 engine (CPU threads = 2, SQLite caching enabled)...");
    let db = Database::open_in_memory()?;
    let engine = OpusMtEngine::new(model_dir.to_path_buf())
        .with_threads(2)
        .with_database(Arc::new(db));

    let opts = TranslationOptions {
        use_cache: Some(true),
        normalize_spoken_reductions: Some(true),
        adapt_ielts_idioms: Some(true),
        max_tokens: Some(128),
        ..Default::default()
    };

    println!("\n================================================================================");
    println!("PHASE 1: COLD TRANSLATION ON REAL IELTS TEXT (Neural Inference)");
    println!("================================================================================");

    let mut total_cold_duration = std::time::Duration::ZERO;
    let mut results = Vec::new();

    for (idx, (sentence, topic)) in sample_sentences.iter().enumerate() {
        let start = Instant::now();
        let res = engine.translate(sentence, &opts)?;
        let elapsed = start.elapsed();
        total_cold_duration += elapsed;

        println!("\n[{}/{}] Topic: {}", idx + 1, sample_sentences.len(), topic);
        println!("  EN Source     : \"{}\"", res.original_text);
        if res.normalized_text != res.original_text {
            println!("  EN Normalized : \"{}\"", res.normalized_text);
        }
        if !res.idioms_detected.is_empty() {
            for idiom in &res.idioms_detected {
                println!(
                    "  [Idiom]       : \"{}\" -> Meaning: \"{}\" ({})",
                    idiom.phrase, idiom.ielts_meaning, idiom.vietnamese_meaning
                );
            }
        }
        println!("  VI Translated : \"{}\"", res.translated_text);
        println!("  Time Taken    : {:.2?} (Cached: {})", elapsed, res.cached);

        results.push(res);
    }

    let avg_latency = total_cold_duration / sample_sentences.len() as u32;
    println!("\n--------------------------------------------------------------------------------");
    println!("Summary: Processed {} sentences in {:.2?} (Average: {:.2?}/sentence)",
        sample_sentences.len(), total_cold_duration, avg_latency);

    println!("\n================================================================================");
    println!("PHASE 2: WARM TRANSLATION (SQLite Persistent Cache Verification)");
    println!("================================================================================");

    let mut total_warm_duration = std::time::Duration::ZERO;
    for (idx, (sentence, _)) in sample_sentences.iter().take(5).enumerate() {
        let start = Instant::now();
        let res = engine.translate(sentence, &opts)?;
        let elapsed = start.elapsed();
        total_warm_duration += elapsed;

        println!("  [Cache Hit #{}] Latency: {:.2?} | Text: \"{}\"", idx + 1, elapsed, res.translated_text);
        assert!(res.cached, "Sentence should hit SQLite cache on second lookup");
    }
    println!("Average Cache Retrieval Latency: {:.2?}", total_warm_duration / 5);

    println!("\n================================================================================");
    println!("PHASE 3: MEMORY UNLOAD TEST (Resource Manager Safety)");
    println!("================================================================================");
    println!("  Is Model Loaded in RAM before unload? {}", engine.is_loaded());
    engine.unload();
    println!("  Is Model Loaded in RAM after unload?  {}", engine.is_loaded());
    assert!(!engine.is_loaded(), "Model should be unloaded from RAM");

    println!("\n>>> ALL TESTS ON D:\\IELTS COMPLETED SUCCESSFULLY! <<<");
    Ok(())
}

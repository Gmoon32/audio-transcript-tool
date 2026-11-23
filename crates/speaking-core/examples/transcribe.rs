use speaking_core::audio::{decode_and_resample, read_audio_metadata};
use speaking_core::models::transcription::{ModelKind, TranscriptionOptions};
use speaking_core::transcription::manager::ModelManager;
use speaking_core::alignment::{align_words_with_options, AlignmentOptions, SpokenEnglishMode};
use speaking_core::transcript::export::export_to_srt;
use speaking_core::transcript::timeline::generate_timeline;
use speaking_core::models::transcript::Transcript;
use speaking_core::storage::cache::compute_file_sha256;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let audio_file = if args.len() > 1 { &args[1] } else { "never_gonna_give_you_up.mp3" };
    let models_dir = if args.len() > 2 { &args[2] } else { "models" };

    println!("============================================================");
    println!("IELTS Speaking Studio — Core Engine Live Transcription Tool");
    println!("============================================================");
    println!("Audio file: {}", audio_file);
    println!("Models dir: {}", models_dir);

    // 1. Read Audio Metadata
    let meta = read_audio_metadata(audio_file)?;
    println!("\n[1/5] Audio Metadata:");
    println!("  - Format:      {}", meta.format);
    println!("  - Codec:       {}", meta.codec);
    println!("  - Duration:    {:.2}s", meta.duration_secs);
    println!("  - Channels:    {}", meta.channels);
    println!("  - Sample rate: {} Hz", meta.sample_rate);
    println!("  - File size:   {} bytes", meta.file_size_bytes);

    // 2. Decode and Resample to 16kHz mono f32 PCM
    println!("\n[2/5] Decoding and Resampling to 16kHz mono PCM via Symphonia & Rubato...");
    let pcm = decode_and_resample(audio_file)?;
    println!("  -> Decoded {} PCM f32 samples ({:.2}s duration)", pcm.samples.len(), pcm.duration_secs);

    // 3. Load Whisper Engine
    println!("\n[3/5] Loading Whisper speech recognition model...");
    let manager = ModelManager::new(models_dir);
    let engine = manager.load_model(ModelKind::TinyEn)?;
    println!("  -> Whisper Engine successfully loaded!");

    // 4. Run Speech Recognition (Inference)
    println!("\n[4/5] Running offline CPU Whisper speech recognition (ASR)...");
    let start_time = std::time::Instant::now();
    let mut options = TranscriptionOptions::default();
    options.language = Some("en".to_string());
    options.temperature = Some(0.0);
    let result = engine.transcribe(&pcm.samples, &options)?;
    let elapsed = start_time.elapsed();
    println!("  -> ASR Completed in {:.2}s (RTF: {:.2})", elapsed.as_secs_f64(), elapsed.as_secs_f64() / meta.duration_secs.max(0.1));
    println!("  -> Raw segments detected: {}", result.segments.len());

    // 5. Alignment, Natural Spoken English, and Dual Projections
    println!("\n[5/5] Aligning tokens, processing natural spoken English ('wanna', 'gonna'), and generating projections...");
    let align_opts = AlignmentOptions {
        spoken_english_mode: SpokenEnglishMode::PreserveSpoken,
        ..Default::default()
    };
    let words = align_words_with_options(&result.segments, &align_opts)?;
    println!("  -> Aligned words: {}", words.len());

    let file_hash = compute_file_sha256(audio_file).unwrap_or_else(|_| "unknown_hash".to_string());
    let transcript = Transcript::from_words(words, file_hash, "en", None);

    let full_script = transcript.full_script();
    let timeline = generate_timeline(&transcript);

    println!("\n============================================================");
    println!("MODE 1: FULL SCRIPT (Continuous Readable Transcript)");
    println!("============================================================");
    println!("{}\n", full_script.text);

    println!("============================================================");
    println!("MODE 2: TIMELINE SCRIPT ([mm:ss - mm:ss] Speech Blocks)");
    println!("============================================================");
    let mut timeline_str = String::new();
    for seg in &timeline.segments {
        if !seg.is_silence && !seg.text.trim().is_empty() {
            let start_min = seg.start_ms / 60_000;
            let start_sec = (seg.start_ms / 1_000) % 60;
            let end_min = seg.end_ms / 60_000;
            let end_sec = (seg.end_ms / 1_000) % 60;
            let line = format!("[{:02}:{:02} - {:02}:{:02}] {}", start_min, start_sec, end_min, end_sec, seg.text);
            println!("{}", line);
            timeline_str.push_str(&line);
            timeline_str.push('\n');
        }
    }

    println!("\n============================================================");
    println!("SRT SUBTITLE EXPORT");
    println!("============================================================");
    let srt = export_to_srt(&transcript)?;
    println!("{}\n", srt);

    // Export complete formatted script into test.txt alongside the audio file
    let mut test_txt = String::new();
    test_txt.push_str("============================================================\n");
    test_txt.push_str("IELTS Speaking Studio — Transcribed Script: Never Gonna Give You Up\n");
    test_txt.push_str("============================================================\n\n");
    test_txt.push_str("--- [MODE 1: FULL SCRIPT] ---\n\n");
    test_txt.push_str(&full_script.text);
    test_txt.push_str("\n\n--- [MODE 2: TIMELINE SCRIPT] ---\n\n");
    test_txt.push_str(&timeline_str);
    test_txt.push_str("\n--- [SRT SUBTITLES] ---\n\n");
    test_txt.push_str(&srt);

    std::fs::write("test.txt", test_txt)?;
    println!("[File Export] Transcript successfully saved to test.txt");

    Ok(())
}

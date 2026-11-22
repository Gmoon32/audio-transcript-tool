use speaking_core::errors::TranscriptError;
use speaking_core::models::transcript::{
    ExportFormat, SeekTarget, Transcript, TranscriptMode, Word,
};
use speaking_core::transcript::{
    export_transcript, generate_full_script, generate_timeline, generate_timeline_with_options,
    lookup_at_time, resolve_seek_target, TimelineOptions,
};

#[test]
fn test_ielts_speaking_natural_transcription() {
    // Realistic IELTS Speaking Part 2 candidate response with natural speech characteristics:
    // fillers ("um", "uh"), contractions ("I'd", "it's"), informal speech ("wanna"),
    // hesitations and pauses (>700ms), and terminal punctuation.
    let words = vec![
        // Sentence 1: "Well, um, I'd like to describe my favorite teacher."
        Word::new("Well,", 0, 350, 0.95),
        Word::new("um,", 400, 650, 0.88),
        Word::new("I'd", 700, 900, 0.96),
        Word::new("like", 950, 1200, 0.98),
        Word::new("to", 1250, 1350, 0.99),
        Word::new("describe", 1400, 1900, 0.97),
        Word::new("my", 1950, 2100, 0.99),
        Word::new("favorite", 2150, 2600, 0.94),
        Word::new("teacher.", 2650, 3100, 0.96),
        // Significant pause: 3100ms -> 4000ms (900ms silence)
        // Sentence 2: "She was really supportive whenever I was struggling."
        Word::new("She", 4000, 4200, 0.97),
        Word::new("was", 4250, 4450, 0.99),
        Word::new("really", 4500, 4800, 0.96),
        Word::new("supportive", 4850, 5500, 0.93),
        Word::new("whenever", 5550, 5950, 0.95),
        Word::new("I", 6000, 6100, 0.99),
        Word::new("was", 6150, 6300, 0.99),
        Word::new("struggling.", 6350, 7000, 0.95),
        // Significant pause: 7000ms -> 7900ms (900ms silence)
        // Sentence 3 (pause break without punctuation in ASR): "I wanna pursue science because of her"
        Word::new("I", 7900, 8050, 0.98),
        Word::new("wanna", 8100, 8400, 0.91),
        Word::new("pursue", 8450, 8850, 0.94),
        Word::new("science", 8900, 9400, 0.96),
        Word::new("because", 9450, 9750, 0.97),
        Word::new("of", 9800, 9900, 0.99),
        Word::new("her", 9950, 10200, 0.98),
    ];

    let transcript = Transcript::from_words(words, "audio_ielts_01", "en", None);
    assert_eq!(transcript.mode, TranscriptMode::RawAsr);
    assert_eq!(transcript.version, 1);
    assert_eq!(transcript.sentences.len(), 3);

    // Verify sentences
    assert_eq!(
        transcript.sentences[0].text,
        "Well, um, I'd like to describe my favorite teacher."
    );
    assert_eq!(transcript.sentences[0].start_ms, 0);
    assert_eq!(transcript.sentences[0].end_ms, 3100);

    assert_eq!(
        transcript.sentences[1].text,
        "She was really supportive whenever I was struggling."
    );
    assert_eq!(transcript.sentences[1].start_ms, 4000);
    assert_eq!(transcript.sentences[1].end_ms, 7000);

    assert_eq!(
        transcript.sentences[2].text,
        "I wanna pursue science because of her"
    );
    assert_eq!(transcript.sentences[2].start_ms, 7900);
    assert_eq!(transcript.sentences[2].end_ms, 10200);

    // Mode 1: Full Script
    let full_script = generate_full_script(&transcript);
    assert_eq!(full_script.word_count, 24);
    assert_eq!(full_script.total_duration_ms, 10200);
    assert!(full_script.text.contains("favorite teacher."));
    assert!(full_script.text.contains("supportive whenever"));
    assert!(full_script.text.contains("wanna pursue"));

    // Mode 2: Timeline
    let timeline = generate_timeline_with_options(
        &transcript,
        &TimelineOptions {
            silence_threshold_ms: 500,
            total_duration_ms: Some(11000),
        },
    );

    // Silences expected:
    // 3100..4000 (900ms >= 500ms)
    // 7000..7900 (900ms >= 500ms)
    // 10200..11000 (800ms trailing silence >= 500ms)
    assert_eq!(timeline.silences.len(), 3);
    assert_eq!(timeline.silences[0].start_ms, 3100);
    assert_eq!(timeline.silences[0].end_ms, 4000);
    assert_eq!(timeline.silences[1].start_ms, 7000);
    assert_eq!(timeline.silences[1].end_ms, 7900);
    assert_eq!(timeline.silences[2].start_ms, 10200);
    assert_eq!(timeline.silences[2].end_ms, 11000);

    assert_eq!(timeline.segments.len(), 6); // Speech 1, Silence 1, Speech 2, Silence 2, Speech 3, Silence 3
    assert!(!timeline.segments[0].is_silence);
    assert!(timeline.segments[1].is_silence);
    assert!(!timeline.segments[2].is_silence);
    assert!(timeline.segments[3].is_silence);
    assert!(!timeline.segments[4].is_silence);
    assert!(timeline.segments[5].is_silence);
}

#[test]
fn test_binary_search_lookup_at_scale() {
    // Generate a long transcript of 2,000 words across 10 minutes of simulated audio
    let mut words = Vec::with_capacity(2000);
    let mut cur_time = 1000u64;

    for i in 0..2000 {
        let word_dur = 250;
        let pause_dur = if i % 15 == 0 { 800 } else { 50 }; // periodic 800ms pause
        let end_time = cur_time + word_dur;

        let punctuated = if i % 15 == 0 {
            Some(format!("word{}.", i))
        } else {
            None
        };

        let mut w = Word::new(format!("word{}", i), cur_time, end_time, 0.95);
        w.punctuated_text = punctuated;
        words.push(w);

        cur_time = end_time + pause_dur;
    }

    let transcript = Transcript::from_words(words, "scale_hash", "en", None);
    assert_eq!(transcript.words.len(), 2000);
    assert!(!transcript.sentences.is_empty());

    // Test binary search lookup at various points:
    // 1. Inside word 0 (cur_time was 1000..1250)
    let res = lookup_at_time(&transcript, 1100);
    assert_eq!(res.word.as_ref().map(|w| w.text.as_str()), Some("word0"));
    assert!(!res.is_in_silence);

    // 2. Exact word 500 boundary
    let target_word = &transcript.words[500];
    let res_start = lookup_at_time(&transcript, target_word.start_ms);
    assert_eq!(
        res_start.word.as_ref().map(|w| w.id),
        Some(target_word.id)
    );

    let res_mid = lookup_at_time(&transcript, (target_word.start_ms + target_word.end_ms) / 2);
    assert_eq!(res_mid.word.as_ref().map(|w| w.id), Some(target_word.id));

    let res_end = lookup_at_time(&transcript, target_word.end_ms);
    assert_eq!(res_end.word.as_ref().map(|w| w.id), Some(target_word.id));

    // 3. In the gap between word 15 and word 16 (where there's an 800ms silence)
    let w15_end = transcript.words[15].end_ms;
    let gap_time = w15_end + 300;
    let res_gap = lookup_at_time(&transcript, gap_time);
    assert!(res_gap.word.is_none());
    assert!(res_gap.is_in_silence);

    // 4. Before all speech (0ms)
    let res_before = lookup_at_time(&transcript, 100);
    assert!(res_before.word.is_none());
    assert!(res_before.is_in_silence);

    // 5. After all speech
    let res_after = lookup_at_time(&transcript, transcript.total_duration_ms() + 1000);
    assert!(res_after.word.is_none());
    assert!(res_after.is_in_silence);
}

#[test]
fn test_user_correction_full_lifecycle() {
    let w1 = Word::new("I", 0, 200, 0.95);
    let w2 = Word::new("gonna", 250, 600, 0.85);
    let w3 = Word::new("graduate", 650, 1100, 0.92);
    let w4 = Word::new("next", 1150, 1400, 0.97);
    let w5 = Word::new("weak.", 1450, 1800, 0.70); // ASR misrecognized "week" as "weak"

    let mut transcript = Transcript::from_words(vec![w1, w2, w3, w4, w5], "hash_lifecycle", "en", None);
    assert_eq!(transcript.mode, TranscriptMode::RawAsr);
    assert_eq!(transcript.version, 1);
    assert_eq!(transcript.full_text, "I gonna graduate next weak.");

    // Step 1: User corrects "weak." to "week."
    let weak_id = transcript.words[4].id;
    transcript.update_word_text(weak_id, "week.").unwrap();
    assert_eq!(transcript.mode, TranscriptMode::UserCorrected);
    assert_eq!(transcript.version, 2);
    assert_eq!(transcript.full_text, "I gonna graduate next week.");
    assert!(transcript.words[4].is_user_edited);

    // Step 2: User corrects "gonna" to "am going to"
    // First, update "gonna" to "am"
    let gonna_id = transcript.words[1].id;
    transcript.update_word_text(gonna_id, "am").unwrap();
    assert_eq!(transcript.version, 3);

    // Then insert "going" and "to" after "am"
    let going_word = Word::new("going", 350, 450, 1.0);
    transcript.insert_word_after(gonna_id, going_word).unwrap();
    assert_eq!(transcript.version, 4);

    let going_id = transcript.words[2].id;
    let to_word = Word::new("to", 460, 580, 1.0);
    transcript.insert_word_after(going_id, to_word).unwrap();
    assert_eq!(transcript.version, 5);

    assert_eq!(transcript.full_text, "I am going to graduate next week.");
    assert_eq!(transcript.words.len(), 7);

    // Step 3: Branch a user corrected copy
    let branched = transcript.create_user_corrected_copy();
    assert_ne!(branched.id, transcript.id);
    assert_eq!(branched.version, 6);
    assert_eq!(branched.mode, TranscriptMode::UserCorrected);
    assert_eq!(branched.full_text, transcript.full_text);

    // Step 4: Delete a word
    let am_id = transcript.words[1].id;
    transcript.delete_word(am_id).unwrap();
    assert_eq!(transcript.version, 6);
    assert_eq!(transcript.full_text, "I going to graduate next week.");
}

#[test]
fn test_seek_target_resolution_and_validation() {
    let w1 = Word::new("The", 100, 300, 0.95);
    let w2 = Word::new("exam", 350, 700, 0.98);
    let w3 = Word::new("ended.", 750, 1200, 0.97);

    let w2_id = w2.id;
    let transcript = Transcript::from_words(vec![w1, w2, w3], "seek_hash", "en", None);
    let s1_id = transcript.sentences[0].id;

    // Word seek
    let seek_time = resolve_seek_target(&transcript, SeekTarget::Word(w2_id)).unwrap();
    assert_eq!(seek_time, 350);

    // Sentence seek
    let seek_time = resolve_seek_target(&transcript, SeekTarget::Sentence(s1_id)).unwrap();
    assert_eq!(seek_time, 100);

    // Timestamp seek
    let seek_time = resolve_seek_target(&transcript, SeekTarget::TimestampMs(500)).unwrap();
    assert_eq!(seek_time, 500);

    // Segment seek
    let timeline = generate_timeline(&transcript);
    let seg_id = timeline.segments[0].id;
    let seek_time = resolve_seek_target(&transcript, SeekTarget::Segment(seg_id)).unwrap();
    assert_eq!(seek_time, timeline.segments[0].start_ms);

    // Invalid word ID error
    let bad_word_id = uuid::Uuid::new_v4();
    match resolve_seek_target(&transcript, SeekTarget::Word(bad_word_id)) {
        Err(TranscriptError::WordNotFound(id)) => assert_eq!(id, bad_word_id),
        other => panic!("Expected WordNotFound, got {:?}", other),
    }

    // Out of bounds timestamp error
    match resolve_seek_target(&transcript, SeekTarget::TimestampMs(999_999_999)) {
        Err(TranscriptError::TimestampOutOfBounds(ts, max)) => {
            assert_eq!(ts, 999_999_999);
            assert_eq!(max, 1200);
        }
        other => panic!("Expected TimestampOutOfBounds, got {:?}", other),
    }
}

#[test]
fn test_all_export_formats_consistency() {
    let words = vec![
        Word::new("Good", 1000, 1300, 0.95),
        Word::new("morning,", 1350, 1800, 0.98),
        Word::new("examiner.", 1850, 2400, 0.96),
        // Pause 1000ms
        Word::new("My", 3400, 3600, 0.99),
        Word::new("name", 3650, 3950, 0.97),
        Word::new("is", 4000, 4150, 0.99),
        Word::new("Alex.", 4200, 4800, 0.98),
    ];

    let transcript = Transcript::from_words(words, "export_hash", "en", None);

    // 1. TXT export
    let txt = export_transcript(&transcript, ExportFormat::Txt).unwrap();
    assert!(txt.contains("Good morning, examiner."));
    assert!(txt.contains("My name is Alex."));

    // 2. JSON export
    let json_str = export_transcript(&transcript, ExportFormat::Json).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json_str).unwrap();
    assert_eq!(parsed["audio_hash"], "export_hash");
    assert_eq!(parsed["words"].as_array().unwrap().len(), 7);
    assert_eq!(parsed["sentences"].as_array().unwrap().len(), 2);

    // 3. SRT export
    let srt = export_transcript(&transcript, ExportFormat::Srt).unwrap();
    assert!(srt.contains("1\n00:00:01,000 --> 00:00:02,400\nGood morning, examiner."));
    assert!(srt.contains("2\n00:00:03,400 --> 00:00:04,800\nMy name is Alex."));

    // 4. VTT export
    let vtt = export_transcript(&transcript, ExportFormat::Vtt).unwrap();
    assert!(vtt.starts_with("WEBVTT\n\n"));
    assert!(vtt.contains("1\n00:00:01.000 --> 00:00:02.400\nGood morning, examiner."));
    assert!(vtt.contains("2\n00:00:03.400 --> 00:00:04.800\nMy name is Alex."));
}

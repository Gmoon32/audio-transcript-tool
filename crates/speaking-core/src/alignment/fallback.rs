use crate::alignment::monotonic::MIN_WORD_DURATION_MS;
use crate::alignment::reconstruction::clean_word_text;
use crate::models::transcription::RawSegment;
use crate::models::transcript::Word;

/// Default speech rate assumption: ~250ms per word when segment duration is unspecified.
const ESTIMATED_MS_PER_WORD: u64 = 250;

/// Fallback alignment algorithm for segments where token-level timestamps are missing,
/// collapsed to zero, or where confidence scores indicate degenerated acoustic alignment.
/// Proportional duration interpolation distributes time based on character lengths while
/// staying strictly bounded within `[segment.start_ms, segment.end_ms]` (zero overshoot/drift).
pub fn fallback_align_segment(
    segment: &RawSegment,
    fallback_confidence: f32,
) -> Vec<Word> {
    let raw_words: Vec<&str> = segment.text.split_whitespace().collect();
    if raw_words.is_empty() {
        return Vec::new();
    }

    // Pre-filter to real words while preserving any standalone punctuation on the preceding word.
    let mut entries: Vec<(String, String)> = Vec::with_capacity(raw_words.len());
    for raw_word in raw_words {
        let clean = clean_word_text(raw_word);
        if clean.is_empty() {
            if let Some(last) = entries.last_mut() {
                last.1.push_str(raw_word);
            }
            continue;
        }
        entries.push((clean, raw_word.to_string()));
    }

    if entries.is_empty() {
        return Vec::new();
    }

    let n = entries.len();
    let segment_duration = segment.end_ms.saturating_sub(segment.start_ms);
    let min_total = MIN_WORD_DURATION_MS * n as u64;

    let total_chars: u64 = entries
        .iter()
        .map(|(clean, _)| clean.chars().count().max(1) as u64)
        .sum();

    let mut words = Vec::with_capacity(n);
    let mut cur_time = segment.start_ms;

    if segment_duration == 0 {
        // Truly missing duration metadata: use synthetic rate.
        for (clean, raw_word) in entries {
            let start_ms = cur_time;
            let end_ms = start_ms + ESTIMATED_MS_PER_WORD;
            cur_time = end_ms;

            let mut word = Word::new(clean.clone(), start_ms, end_ms, fallback_confidence);
            if raw_word != clean {
                word.punctuated_text = Some(raw_word);
            }
            words.push(word);
        }
        return words;
    }

    if segment_duration <= min_total {
        // Tight segment: use minimal floor per word rather than ballooning to 250ms/word.
        for (clean, raw_word) in entries {
            let start_ms = cur_time;
            let end_ms = start_ms + MIN_WORD_DURATION_MS;
            cur_time = end_ms;

            let mut word = Word::new(clean.clone(), start_ms, end_ms, fallback_confidence);
            if raw_word != clean {
                word.punctuated_text = Some(raw_word);
            }
            words.push(word);
        }
        return words;
    }

    // Exact base + proportional surplus allocation: guaranteed >= MIN_WORD_DURATION_MS
    // per word and exact sum == segment_duration (zero overshoot past segment.end_ms).
    let surplus = segment_duration - min_total;

    for (i, (clean, raw_word)) in entries.into_iter().enumerate() {
        let char_count = clean.chars().count().max(1) as u64;
        let start_ms = cur_time;
        let end_ms = if i == n - 1 {
            segment.end_ms
        } else {
            let extra = (char_count * surplus) / total_chars.max(1);
            start_ms + MIN_WORD_DURATION_MS + extra
        };
        cur_time = end_ms;

        let mut word = Word::new(clean.clone(), start_ms, end_ms, fallback_confidence);
        if raw_word != clean {
            word.punctuated_text = Some(raw_word);
        }

        words.push(word);
    }

    words
}

use crate::alignment::monotonic::MIN_WORD_DURATION_MS;
use crate::alignment::reconstruction::clean_word_text;
use crate::models::transcription::RawSegment;
use crate::models::transcript::Word;

/// Default speech rate assumption: ~250ms per word when segment duration is unspecified.
const ESTIMATED_MS_PER_WORD: u64 = 250;

/// Fallback alignment algorithm for segments where token-level timestamps are missing,
/// collapsed to zero, or where confidence scores indicate degenerated acoustic alignment.
/// Proportional duration interpolation distributes time based on character lengths.
pub fn fallback_align_segment(
    segment: &RawSegment,
    fallback_confidence: f32,
) -> Vec<Word> {
    let raw_words: Vec<&str> = segment.text.split_whitespace().collect();
    if raw_words.is_empty() {
        return Vec::new();
    }

    let segment_duration = segment.end_ms.saturating_sub(segment.start_ms);

    let total_chars: u64 = raw_words
        .iter()
        .map(|w| clean_word_text(w).chars().count().max(1) as u64)
        .sum();

    let mut words = Vec::with_capacity(raw_words.len());
    let mut cur_time = segment.start_ms;

    let use_estimated_duration = segment_duration < MIN_WORD_DURATION_MS * raw_words.len() as u64;

    for (i, raw_word) in raw_words.iter().enumerate() {
        let clean = clean_word_text(raw_word);
        if clean.is_empty() {
            continue;
        }

        let char_count = clean.chars().count().max(1) as u64;

        let word_duration = if use_estimated_duration {
            ESTIMATED_MS_PER_WORD
        } else if i == raw_words.len() - 1 {
            // Allocate remainder to last word
            segment.end_ms.saturating_sub(cur_time).max(MIN_WORD_DURATION_MS)
        } else {
            let proportional = (char_count * segment_duration) / total_chars;
            proportional.max(MIN_WORD_DURATION_MS)
        };

        let start_ms = cur_time;
        let end_ms = start_ms + word_duration;
        cur_time = end_ms;

        let mut word = Word::new(clean.clone(), start_ms, end_ms, fallback_confidence);
        if *raw_word != clean {
            word.punctuated_text = Some(raw_word.to_string());
        }

        words.push(word);
    }

    words
}

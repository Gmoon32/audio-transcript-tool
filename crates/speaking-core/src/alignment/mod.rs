//! Monotonic timestamp alignment, token-to-word reconstruction, and natural spoken English handling.
//! Owned by `@transcribe-dev`.

pub mod fallback;
pub mod monotonic;
pub mod reconstruction;
pub mod sentence;
pub mod spoken_english;
mod spelled_names;

#[cfg(test)]
mod tests;

pub use fallback::fallback_align_segment;
pub use monotonic::{
    enforce_monotonic_alignment, validate_monotonic, validate_non_overlapping, MIN_WORD_DURATION_MS,
};
pub use reconstruction::{clean_word_text, is_special_token, reconstruct_words_from_tokens};
pub use sentence::{segment_sentences, DEFAULT_MAX_PAUSE_MS};
pub use spoken_english::{
    expand_spoken_reduction, is_filler_word, is_spoken_reduction, process_spoken_english,
    SpokenEnglishMode,
};

use crate::errors::AlignmentError;
use crate::models::transcription::RawSegment;
use crate::models::transcript::Word;

/// Configuration options for speech timing alignment.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AlignmentOptions {
    /// Confidence threshold below which fallback alignment is triggered (default: 0.15).
    pub low_confidence_threshold: f32,

    /// How natural spoken reductions ("wanna", "gonna") are handled (default: `PreserveSpoken`).
    pub spoken_english_mode: SpokenEnglishMode,

    /// Maximum pause interval (ms) before inferring a sentence boundary (default: 750ms).
    pub pause_sentence_split_threshold_ms: u64,
}

impl Default for AlignmentOptions {
    fn default() -> Self {
        Self {
            low_confidence_threshold: 0.15,
            spoken_english_mode: SpokenEnglishMode::PreserveSpoken,
            pause_sentence_split_threshold_ms: DEFAULT_MAX_PAUSE_MS,
        }
    }
}

/// Reconstructs words from raw Whisper segments, enforces strictly monotonic timestamps,
/// applies low-confidence fallback interpolation, and processes natural spoken English.
pub fn align_words_from_segments(segments: &[RawSegment]) -> Result<Vec<Word>, AlignmentError> {
    align_words_with_options(segments, &AlignmentOptions::default())
}

/// Full alignment pipeline with configurable options.
pub fn align_words_with_options(
    segments: &[RawSegment],
    options: &AlignmentOptions,
) -> Result<Vec<Word>, AlignmentError> {
    if segments.is_empty() {
        return Ok(Vec::new());
    }

    let mut all_words = Vec::new();

    for segment in segments {
        let is_empty_tokens = segment.tokens.is_empty();
        let text_tokens: Vec<_> = segment
            .tokens
            .iter()
            .filter(|t| !is_special_token(&t.text) && !clean_word_text(&t.text).is_empty())
            .collect();

        let all_zero_timestamps = !text_tokens.is_empty()
            && text_tokens
                .iter()
                .all(|t| t.start_ms == 0 && t.end_ms == 0);

        // Calculate average confidence over real spoken text tokens (ignoring special/timestamp tokens)
        let avg_conf: f32 = if !text_tokens.is_empty() {
            text_tokens.iter().map(|t| t.probability).sum::<f32>() / text_tokens.len() as f32
        } else {
            0.0
        };

        let use_fallback = is_empty_tokens
            || text_tokens.is_empty()
            || all_zero_timestamps
            || (avg_conf < options.low_confidence_threshold && avg_conf > 0.0);

        let fallback_conf = (1.0 - segment.no_speech_prob).clamp(0.2, 0.9);
        let segment_words = if use_fallback {
            fallback_align_segment(segment, fallback_conf)
        } else {
            let reconstructed = reconstruct_words_from_tokens(&segment.tokens)?;
            if reconstructed.is_empty() {
                fallback_align_segment(segment, 0.85)
            } else {
                // Detect degenerate collapsed-segment alignment where all words share one timestamp
                // despite the segment itself having a real duration.
                let min_start = reconstructed.iter().map(|w| w.start_ms).min().unwrap_or(0);
                let max_end = reconstructed.iter().map(|w| w.end_ms).max().unwrap_or(0);
                let seg_span = segment.end_ms.saturating_sub(segment.start_ms);
                let collapsed_multi_word = reconstructed.len() > 1
                    && max_end.saturating_sub(min_start) < MIN_WORD_DURATION_MS
                    && seg_span >= reconstructed.len() as u64 * MIN_WORD_DURATION_MS;

                if collapsed_multi_word {
                    fallback_align_segment(segment, avg_conf.clamp(0.2, 0.95))
                } else {
                    reconstructed
                }
            }
        };

        all_words.extend(segment_words);
    }

    // Enforce strictly monotonic timestamp ordering
    enforce_monotonic_alignment(&mut all_words)?;

    spelled_names::correct_spelled_names(&mut all_words);

    // Handle natural spoken English (e.g. wanna, gonna)
    let processed_words = process_spoken_english(all_words, options.spoken_english_mode);

    // Final monotonicity validation
    validate_monotonic(&processed_words)?;

    Ok(processed_words)
}

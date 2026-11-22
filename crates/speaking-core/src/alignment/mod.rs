//! Monotonic timestamp alignment, token-to-word reconstruction, and natural spoken English handling.
//! Owned by `@transcribe-dev`.

pub mod fallback;
pub mod monotonic;
pub mod reconstruction;
pub mod sentence;
pub mod spoken_english;

#[cfg(test)]
mod tests;

pub use fallback::fallback_align_segment;
pub use monotonic::{enforce_monotonic_alignment, validate_monotonic, MIN_WORD_DURATION_MS};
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
        let all_zero_timestamps = !segment.tokens.is_empty()
            && segment
                .tokens
                .iter()
                .all(|t| t.start_ms == 0 && t.end_ms == 0);

        // Calculate average token confidence
        let avg_conf: f32 = if !segment.tokens.is_empty() {
            segment.tokens.iter().map(|t| t.probability).sum::<f32>() / segment.tokens.len() as f32
        } else {
            0.0
        };

        let use_fallback = is_empty_tokens
            || all_zero_timestamps
            || (avg_conf < options.low_confidence_threshold && avg_conf > 0.0);

        let segment_words = if use_fallback {
            fallback_align_segment(segment, (1.0 - segment.no_speech_prob).clamp(0.2, 0.9))
        } else {
            let reconstructed = reconstruct_words_from_tokens(&segment.tokens)?;
            if reconstructed.is_empty() {
                fallback_align_segment(segment, 0.85)
            } else {
                reconstructed
            }
        };

        all_words.extend(segment_words);
    }

    // Enforce strictly monotonic timestamp ordering
    enforce_monotonic_alignment(&mut all_words)?;

    // Handle natural spoken English (e.g. wanna, gonna)
    let processed_words = process_spoken_english(all_words, options.spoken_english_mode);

    // Final monotonicity validation
    validate_monotonic(&processed_words)?;

    Ok(processed_words)
}

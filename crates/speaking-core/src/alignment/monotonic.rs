use crate::errors::AlignmentError;
use crate::models::transcript::Word;

/// Minimum allowable duration for a reconstructed word in milliseconds.
pub const MIN_WORD_DURATION_MS: u64 = 40;

/// Validates that a sequence of words is strictly ordered and non-negative.
/// Each word must satisfy `start_ms <= end_ms`.
/// For adjacent words `w[i]` and `w[i+1]`, timestamps must satisfy `w[i].start_ms <= w[i+1].start_ms`.
pub fn validate_monotonic(words: &[Word]) -> Result<(), AlignmentError> {
    for (idx, word) in words.iter().enumerate() {
        if word.start_ms > word.end_ms {
            return Err(AlignmentError::NonMonotonic {
                index: idx,
                start_ms: word.start_ms,
                end_ms: word.end_ms,
            });
        }

        if idx > 0 {
            let prev = &words[idx - 1];
            if word.start_ms < prev.start_ms {
                return Err(AlignmentError::NonMonotonic {
                    index: idx,
                    start_ms: word.start_ms,
                    end_ms: word.end_ms,
                });
            }
        }
    }

    Ok(())
}

/// Enforces strictly monotonic timing alignment across words, resolving acoustic jitter,
/// inverted boundaries, zero-duration tokens, and backwards timestamp jumps.
pub fn enforce_monotonic_alignment(words: &mut [Word]) -> Result<(), AlignmentError> {
    if words.is_empty() {
        return Ok(());
    }

    let mut current_time: u64 = 0;

    for word in words.iter_mut() {
        // Fix inverted start > end
        if word.end_ms < word.start_ms {
            let temp = word.start_ms;
            word.start_ms = word.end_ms;
            word.end_ms = temp;
        }

        // Enforce non-decreasing start times
        if word.start_ms < current_time {
            word.start_ms = current_time;
        }

        // Guarantee minimum word duration
        if word.end_ms < word.start_ms + MIN_WORD_DURATION_MS {
            word.end_ms = word.start_ms + MIN_WORD_DURATION_MS;
        }

        // Advance cursor to preserve monotonic ordering for following word
        current_time = word.start_ms;
    }

    // Final verification pass
    validate_monotonic(words)
}

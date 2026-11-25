use crate::errors::AlignmentError;
use crate::models::transcript::Word;

/// Minimum allowable duration for a reconstructed word in milliseconds.
pub const MIN_WORD_DURATION_MS: u64 = 40;

/// Maximum per-word span when expanding a collapsed zero-duration cluster into following silence.
const MAX_COLLAPSED_CLUSTER_MS_PER_WORD: u64 = 260;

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

/// Validates the stronger non-overlapping invariant: every word satisfies `start_ms < end_ms`
/// (or `start_ms <= end_ms` when empty) and `w[i].end_ms <= w[i+1].start_ms`.
pub fn validate_non_overlapping(words: &[Word]) -> Result<(), AlignmentError> {
    validate_monotonic(words)?;
    for idx in 1..words.len() {
        let prev = &words[idx - 1];
        let curr = &words[idx];
        if curr.start_ms < prev.end_ms {
            return Err(AlignmentError::NonMonotonic {
                index: idx,
                start_ms: curr.start_ms,
                end_ms: curr.end_ms,
            });
        }
    }
    Ok(())
}

/// Proportionally distributes a slice of words across `[window_start, window_end]`
/// by character weight while guaranteeing `>= MIN_WORD_DURATION_MS` per word and
/// ending at `window_end` without overshoot when `window_end - window_start >= n * MIN_WORD_DURATION_MS`.
fn distribute_words_in_window(words: &mut [Word], window_start: u64, window_end: u64) {
    let n = words.len();
    if n == 0 {
        return;
    }

    let min_total = n as u64 * MIN_WORD_DURATION_MS;
    let span = window_end.saturating_sub(window_start);

    if span <= min_total {
        let mut cur = window_start;
        for word in words.iter_mut() {
            word.start_ms = cur;
            word.end_ms = cur + MIN_WORD_DURATION_MS;
            cur = word.end_ms;
        }
        return;
    }

    let surplus = span - min_total;
    let total_chars: u64 = words
        .iter()
        .map(|w| w.text.chars().count().max(1) as u64)
        .sum();

    let mut cur = window_start;
    for (i, word) in words.iter_mut().enumerate() {
        word.start_ms = cur;
        if i == n - 1 {
            word.end_ms = window_end;
        } else {
            let weight = word.text.chars().count().max(1) as u64;
            let extra = (weight * surplus) / total_chars.max(1);
            word.end_ms = cur + MIN_WORD_DURATION_MS + extra;
        }
        cur = word.end_ms;
    }
}

/// Enforces strictly monotonic, non-overlapping timing alignment across words without
/// accumulating cumulative forward drift from `MIN_WORD_DURATION_MS` flooring.
///
/// Resolves acoustic jitter, inverted boundaries, zero-duration collapsed clusters,
/// backwards timestamp jumps, and inter-word overlaps so every word occupies a clean
/// `[start_ms, end_ms)` window for O(log N) karaoke lookup.
pub fn enforce_monotonic_alignment(words: &mut [Word]) -> Result<(), AlignmentError> {
    if words.is_empty() {
        return Ok(());
    }

    // Pass 1: Repair inverted bounds (end < start).
    for word in words.iter_mut() {
        if word.end_ms < word.start_ms {
            std::mem::swap(&mut word.start_ms, &mut word.end_ms);
        }
    }

    // Pass 2: Detect collapsed clusters (consecutive words jammed on the same start_ms
    // or with zero/micro span) and redistribute them cleanly within the available local window
    // without drifting past the next anchored word.
    let n = words.len();
    let mut i = 0;
    while i < n {
        let mut j = i;
        while j + 1 < n && words[j + 1].start_ms <= words[i].start_ms {
            j += 1;
        }

        if j > i {
            let count = (j - i + 1) as u64;
            let needed_min = count * MIN_WORD_DURATION_MS;
            let cluster_start = words[i].start_ms;
            let cluster_raw_end = words[i..=j]
                .iter()
                .map(|w| w.end_ms)
                .max()
                .unwrap_or(cluster_start);

            let mut win_start = cluster_start;
            let next_start = if j + 1 < n {
                Some(words[j + 1].start_ms)
            } else {
                None
            };

            let max_natural_end = cluster_start + count * MAX_COLLAPSED_CLUSTER_MS_PER_WORD;
            let mut win_end = match next_start {
                Some(ns) if ns > cluster_start => ns.min(cluster_raw_end.max(max_natural_end)),
                _ => cluster_raw_end.max(cluster_start + needed_min),
            };

            // If a collapsed cluster sits tightly before an anchored word (e.g. at a segment tail),
            // borrow slack from the preceding word's excess duration rather than shifting forward.
            if win_end.saturating_sub(win_start) < needed_min && i > 0 {
                let prev = &mut words[i - 1];
                let prev_floor_end = prev.start_ms + MIN_WORD_DURATION_MS;
                let deficit = needed_min - win_end.saturating_sub(win_start);
                let avail_prev = prev.end_ms.saturating_sub(prev_floor_end);
                let borrow = deficit.min(avail_prev / 2);
                if borrow > 0 {
                    prev.end_ms -= borrow;
                    win_start = win_start.saturating_sub(borrow);
                }
            }

            if win_end < win_start + needed_min {
                win_end = win_start + needed_min;
            }

            distribute_words_in_window(&mut words[i..=j], win_start, win_end);
            i = j + 1;
        } else {
            i += 1;
        }
    }

    // Pass 3: Strictly non-overlapping monotonic sweep with slack absorption.
    // Small overlaps trim the preceding word's tail or steal from the next word's leading slack
    // so downstream word end_ms stays anchored (zero cumulative drift).
    for idx in 0..n {
        if idx > 0 {
            let prev_start = words[idx - 1].start_ms;
            let prev_end = words[idx - 1].end_ms;
            let curr_start = words[idx].start_ms;

            if curr_start < prev_end {
                if curr_start >= prev_start + MIN_WORD_DURATION_MS {
                    // Trim previous word's trailing overlap cleanly without shifting current onset.
                    words[idx - 1].end_ms = curr_start;
                } else {
                    // Current start is too close to or behind prev_start: keep prev at its valid
                    // boundary (trimming only if curr had a genuinely later onset than prev_start)
                    // and shift curr_start forward WITHOUT shifting curr_end if curr has slack.
                    let adjusted_prev_end = if curr_start > prev_start {
                        prev_end.min(prev_start + MIN_WORD_DURATION_MS)
                    } else {
                        prev_end
                    };
                    words[idx - 1].end_ms = adjusted_prev_end.max(prev_start + MIN_WORD_DURATION_MS);
                    words[idx].start_ms = words[idx - 1].end_ms;
                }
            }
        }

        if words[idx].end_ms < words[idx].start_ms + MIN_WORD_DURATION_MS {
            words[idx].end_ms = words[idx].start_ms + MIN_WORD_DURATION_MS;
        }
    }

    // Final verification pass
    validate_non_overlapping(words)
}

//! Timestamp and duration calculation utilities for preserving timing accuracy.

/// Converts sample count to duration in seconds.
pub fn samples_to_duration(samples: usize, sample_rate: u32) -> f64 {
    if sample_rate == 0 {
        return 0.0;
    }
    samples as f64 / sample_rate as f64
}

/// Converts duration in seconds to expected sample count.
pub fn duration_to_samples(duration_secs: f64, sample_rate: u32) -> usize {
    if duration_secs <= 0.0 || sample_rate == 0 {
        0
    } else {
        (duration_secs * sample_rate as f64).round() as usize
    }
}

/// Converts sample index to integer millisecond timestamp (used by Word/Sentence models).
pub fn sample_index_to_timestamp_ms(sample_idx: usize, sample_rate: u32) -> u64 {
    if sample_rate == 0 {
        return 0;
    }
    ((sample_idx as f64 * 1000.0) / sample_rate as f64).round() as u64
}

/// Converts integer millisecond timestamp to closest sample index.
pub fn timestamp_ms_to_sample_index(timestamp_ms: u64, sample_rate: u32) -> usize {
    ((timestamp_ms as f64 * sample_rate as f64) / 1000.0).round() as usize
}

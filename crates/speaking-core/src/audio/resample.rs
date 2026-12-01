use crate::errors::AudioError;
use rubato::interpolation::get_nearest_time;
use rubato::sinc_interpolator::{make_interpolator, SincInterpolator};
use rubato::WindowFunction;
use std::borrow::Cow;

/// Target sample rate required for Whisper speech recognition (16 kHz).
pub const TARGET_SAMPLE_RATE: u32 = 16_000;

/// Windowed-sinc filter tap count (multiple of 8 for AVX2/SSE/NEON SIMD dot products).
const SINC_LEN: usize = 64;
/// Oversampling factor for precomputed sinc phase table (64 * 128 floats = 32 KiB, fits in L1 cache).
const OVERSAMPLING_FACTOR: usize = 128;
/// Minimum output length before fanning resampling out across worker threads.
const PARALLEL_RESAMPLE_MIN_OUT_SAMPLES: usize = 128_000;
/// Maximum worker threads used for parallel resampling.
const MAX_RESAMPLE_WORKERS: usize = 8;

/// Resamples a contiguous output slice `[out_start .. out_start + out_slice.len()]` from `samples`.
fn resample_chunk_sinc(
    samples: &[f32],
    resample_ratio: f64,
    out_start: usize,
    out_slice: &mut [f32],
) {
    let interpolator = make_interpolator::<f32>(
        SINC_LEN,
        resample_ratio,
        None,
        OVERSAMPLING_FACTOR,
        WindowFunction::BlackmanHarris2,
    );
    let nbr_points = interpolator.nbr_points();
    let nbr_sincs = interpolator.nbr_sincs();
    let sincs = interpolator.get_sincs();
    let center_offset = (nbr_points / 2) as f64 - 1.0 + 1.0 / nbr_sincs as f64;
    let inv_ratio = 1.0 / resample_ratio;
    let n_in = samples.len();

    for (local_idx, dst) in out_slice.iter_mut().enumerate() {
        let out_idx = out_start + local_idx;
        let pos = out_idx as f64 * inv_ratio;
        let t = pos - center_offset;
        let (idx, sub_raw) = get_nearest_time(t, nbr_sincs as isize);
        let sub = (sub_raw.clamp(0, nbr_sincs as isize - 1)) as usize;

        let val = if idx >= 0 && (idx as usize + nbr_points) < n_in {
            interpolator.get_sinc_dot_product(samples, idx as usize, &sincs[sub])
        } else {
            let mut sum = 0.0f32;
            let sinc = &sincs[sub];
            for (k, &coeff) in sinc.iter().enumerate() {
                let src_i = idx + k as isize;
                if src_i >= 0 && (src_i as usize) < n_in {
                    sum += samples[src_i as usize] * coeff;
                }
            }
            sum
        };

        *dst = if val.is_finite() {
            val.clamp(-1.0, 1.0)
        } else {
            0.0
        };
    }
}

/// Resamples mono f32 PCM audio from `source_rate` to 16 kHz.
///
/// If `source_rate` is already 16 kHz, returns a clone of `samples` without resampling distortion,
/// sanitizing any non-finite samples to `0.0`.
pub fn resample_to_16k(samples: &[f32], source_rate: u32) -> Result<Vec<f32>, AudioError> {
    if samples.is_empty() {
        return Ok(Vec::new());
    }

    if source_rate == 0 {
        return Err(AudioError::ResampleError("Invalid source sample rate: 0 Hz".to_string()));
    }

    if source_rate == TARGET_SAMPLE_RATE {
        return Ok(samples
            .iter()
            .map(|&s| if s.is_finite() { s } else { 0.0 })
            .collect());
    }

    let clean_samples: Cow<'_, [f32]> = if samples.iter().any(|s| !s.is_finite()) {
        Cow::Owned(
            samples
                .iter()
                .map(|&s| if s.is_finite() { s } else { 0.0 })
                .collect(),
        )
    } else {
        Cow::Borrowed(samples)
    };
    let clean_slice = clean_samples.as_ref();

    let resample_ratio = TARGET_SAMPLE_RATE as f64 / source_rate as f64;
    let out_len = (clean_slice.len() as f64 * resample_ratio).ceil() as usize;
    if out_len == 0 {
        return Ok(Vec::new());
    }

    let mut result = vec![0.0f32; out_len];

    let workers = if out_len >= PARALLEL_RESAMPLE_MIN_OUT_SAMPLES {
        std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .clamp(1, MAX_RESAMPLE_WORKERS)
    } else {
        1
    };

    if workers <= 1 {
        resample_chunk_sinc(clean_slice, resample_ratio, 0, &mut result);
    } else {
        let chunk_len = out_len.div_ceil(workers);
        std::thread::scope(|scope| {
            for (chunk_idx, out_chunk) in result.chunks_mut(chunk_len).enumerate() {
                let out_start = chunk_idx * chunk_len;
                scope.spawn(move || {
                    resample_chunk_sinc(clean_slice, resample_ratio, out_start, out_chunk);
                });
            }
        });
    }

    Ok(result)
}

/// Resamples owned mono f32 PCM audio from `source_rate` to 16 kHz,
/// returning the input `Vec` directly without cloning when `source_rate == 16_000`.
pub fn resample_to_16k_owned(mut samples: Vec<f32>, source_rate: u32) -> Result<Vec<f32>, AudioError> {
    if samples.is_empty() {
        return Ok(Vec::new());
    }

    if source_rate == 0 {
        return Err(AudioError::ResampleError(
            "Invalid source sample rate: 0 Hz".to_string(),
        ));
    }

    if source_rate == TARGET_SAMPLE_RATE {
        for s in &mut samples {
            if !s.is_finite() {
                *s = 0.0;
            }
        }
        return Ok(samples);
    }

    resample_to_16k(&samples, source_rate)
}

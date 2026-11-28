use crate::errors::AudioError;
use rubato::audioadapter::Adapter;
use rubato::audioadapter_buffers::direct::InterleavedSlice;
use rubato::{Fft, FixedSync, Resampler};

/// Target sample rate required for Whisper speech recognition (16 kHz).
pub const TARGET_SAMPLE_RATE: u32 = 16_000;

/// Resamples mono f32 PCM audio from `source_rate` to 16 kHz.
///
/// If `source_rate` is already 16 kHz, returns a clone of `samples` without resampling distortion.
pub fn resample_to_16k(samples: &[f32], source_rate: u32) -> Result<Vec<f32>, AudioError> {
    if samples.is_empty() {
        return Ok(Vec::new());
    }

    if source_rate == 0 {
        return Err(AudioError::ResampleError("Invalid source sample rate: 0 Hz".to_string()));
    }

    if source_rate == TARGET_SAMPLE_RATE {
        return Ok(samples.to_vec());
    }

    // FFT resampler with chunk size 1024 frames for low latency and high fidelity
    let mut resampler = Fft::<f32>::new(
        source_rate as usize,
        TARGET_SAMPLE_RATE as usize,
        1024,
        1,
        FixedSync::Both,
    )
    .map_err(|e| AudioError::ResampleError(format!("Failed to initialize Rubato resampler: {e}")))?;

    let input_len = samples.len();
    let adapter = InterleavedSlice::new(samples, 1, input_len)
        .map_err(|e| AudioError::ResampleError(format!("Failed to create audio adapter: {e}")))?;

    let output = resampler
        .process_all(&adapter, input_len, None)
        .map_err(|e| AudioError::ResampleError(format!("Rubato resampling failed: {e}")))?;

    let frames = output.frames();
    let mut result = Vec::with_capacity(frames);

    for i in 0..frames {
        let sample = output.read_sample(0, i).unwrap_or(0.0).clamp(-1.0, 1.0);
        result.push(sample);
    }

    Ok(result)
}

/// Resamples owned mono f32 PCM audio from `source_rate` to 16 kHz,
/// returning the input `Vec` directly without cloning when `source_rate == 16_000`.
pub fn resample_to_16k_owned(samples: Vec<f32>, source_rate: u32) -> Result<Vec<f32>, AudioError> {
    if samples.is_empty() {
        return Ok(Vec::new());
    }

    if source_rate == 0 {
        return Err(AudioError::ResampleError(
            "Invalid source sample rate: 0 Hz".to_string(),
        ));
    }

    if source_rate == TARGET_SAMPLE_RATE {
        return Ok(samples);
    }

    resample_to_16k(&samples, source_rate)
}

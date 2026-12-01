//! Audio decoding, format detection, multichannel downmixing, and resampling to 16kHz f32 PCM.
//! Owned by `@audio-dev`.

pub mod decode;
pub mod detect;
pub mod metadata;
pub mod resample;
pub mod timing;

pub use decode::{decode_and_resample, decode_audio, MAX_AUDIO_FRAMES};
pub use detect::{detect_audio_format, detect_audio_format_from_bytes, detect_audio_format_from_extension};
pub use metadata::read_audio_metadata;
pub use resample::{resample_to_16k, resample_to_16k_owned, TARGET_SAMPLE_RATE};
pub use timing::{duration_to_samples, sample_index_to_timestamp_ms, samples_to_duration, timestamp_ms_to_sample_index};

#[cfg(test)]
mod tests;

use crate::errors::AudioError;
use crate::storage::atomic_replace_file;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;
use uuid::Uuid;

/// Atomically writes mono 16-bit PCM WAV data to `dest_path`, sanitizing non-finite samples to `0.0`
/// and clamping values to `[-1.0, 1.0]`. Writes to a sibling `.tmp` file first and renames via
/// `atomic_replace_file`, leaving zero partial files on failure.
pub fn write_wav_pcm16_atomic(
    dest_path: &Path,
    samples: &[f32],
    sample_rate: u32,
) -> Result<(), AudioError> {
    if sample_rate == 0 {
        return Err(AudioError::ResampleError(
            "Invalid WAV sample rate: 0 Hz".to_string(),
        ));
    }

    let data_bytes_usize = samples
        .len()
        .checked_mul(2)
        .ok_or_else(|| AudioError::Internal("WAV audio buffer size overflow".to_string()))?;
    let data_bytes = u32::try_from(data_bytes_usize).map_err(|_| {
        AudioError::Internal("WAV audio exceeds 4 GiB RIFF size limit".to_string())
    })?;
    let riff_chunk_size = 36u32.checked_add(data_bytes).ok_or_else(|| {
        AudioError::Internal("WAV RIFF chunk size exceeds 4 GiB limit".to_string())
    })?;
    let byte_rate = sample_rate.checked_mul(2).ok_or_else(|| {
        AudioError::ResampleError(format!("WAV sample rate {} overflows byte rate", sample_rate))
    })?;

    let parent_dir = dest_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent_dir)?;

    let stem = dest_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("audio.wav");
    let temp_path = parent_dir.join(format!(".{}.{}.tmp", stem, Uuid::new_v4()));

    let write_res = (|| -> std::io::Result<()> {
        let file = File::create(&temp_path)?;
        let mut writer = BufWriter::with_capacity(64 * 1024, file);

        writer.write_all(b"RIFF")?;
        writer.write_all(&riff_chunk_size.to_le_bytes())?;
        writer.write_all(b"WAVE")?;
        writer.write_all(b"fmt ")?;
        writer.write_all(&16u32.to_le_bytes())?; // PCM fmt chunk size
        writer.write_all(&1u16.to_le_bytes())?; // PCM format = 1
        writer.write_all(&1u16.to_le_bytes())?; // Mono
        writer.write_all(&sample_rate.to_le_bytes())?;
        writer.write_all(&byte_rate.to_le_bytes())?;
        writer.write_all(&2u16.to_le_bytes())?; // Block align (1 ch * 2 bytes)
        writer.write_all(&16u16.to_le_bytes())?; // Bits per sample
        writer.write_all(b"data")?;
        writer.write_all(&data_bytes.to_le_bytes())?;

        for &s in samples {
            let clamped = if s.is_finite() {
                s.clamp(-1.0, 1.0)
            } else {
                0.0
            };
            let pcm_i16 = (clamped * 32767.0).round() as i16;
            writer.write_all(&pcm_i16.to_le_bytes())?;
        }
        writer.flush()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&temp_path);
        return Err(AudioError::IoError(err));
    }

    atomic_replace_file(&temp_path, dest_path).map_err(AudioError::IoError)
}

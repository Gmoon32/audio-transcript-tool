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

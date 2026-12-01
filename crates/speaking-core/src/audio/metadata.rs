use crate::audio::detect::{detect_audio_format_from_bytes, detect_audio_format_from_extension};
use crate::errors::AudioError;
use crate::models::audio::{AudioFormat, AudioMetadata};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use symphonia::core::codecs::audio::{AudioDecoderOptions, CODEC_ID_NULL_AUDIO};
use symphonia::core::codecs::CodecParameters;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;

/// Estimates uncompressed WAV duration in seconds from file size and actual `bits_per_sample`.
pub fn compute_wav_fallback_duration_secs(
    file_size_bytes: u64,
    sample_rate: u32,
    channels: u16,
    bits_per_sample: Option<u32>,
) -> f64 {
    if sample_rate == 0 || channels == 0 || file_size_bytes <= 44 {
        return 0.0;
    }
    let data_bytes = file_size_bytes.saturating_sub(44);
    let bits = bits_per_sample.filter(|&b| b > 0).unwrap_or(16);
    let bytes_per_sample = (bits as f64) / 8.0;
    data_bytes as f64 / (sample_rate as f64 * channels as f64 * bytes_per_sample)
}

/// Reads metadata (duration, sample rate, channels, codec, file size) from an audio file
/// using a single file handle.
pub fn read_audio_metadata<P: AsRef<Path>>(path: P) -> Result<AudioMetadata, AudioError> {
    let path_ref = path.as_ref();
    if let Ok(meta) = std::fs::metadata(path_ref) {
        if meta.is_dir() || !meta.is_file() {
            return Err(AudioError::UnsupportedFormat(format!(
                "Path '{}' is a directory, not an audio file.",
                path_ref.display()
            )));
        }
    }

    let mut file = File::open(path_ref).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            AudioError::FileNotFound(path_ref.display().to_string())
        } else {
            AudioError::IoError(e)
        }
    })?;

    let file_metadata = file.metadata().map_err(AudioError::IoError)?;
    if file_metadata.is_dir() || !file_metadata.is_file() {
        return Err(AudioError::UnsupportedFormat(format!(
            "Path '{}' is a directory, not an audio file.",
            path_ref.display()
        )));
    }
    let file_size_bytes = file_metadata.len();

    let mut probe_buf = [0u8; 128];
    let bytes_read = file.read(&mut probe_buf).map_err(AudioError::IoError)?;
    let detected = detect_audio_format_from_bytes(&probe_buf[..bytes_read]);
    let format = if detected != AudioFormat::Unknown {
        detected
    } else {
        detect_audio_format_from_extension(path_ref)
    };

    file.seek(SeekFrom::Start(0)).map_err(AudioError::IoError)?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = path_ref.extension().and_then(|s| s.to_str()) {
        hint.with_extension(ext);
    }

    let reader = symphonia::default::get_probe()
        .probe(&hint, mss, FormatOptions::default(), MetadataOptions::default())
        .map_err(|e| AudioError::UnsupportedFormat(format!("Failed to probe audio container: {e}")))?;

    // Find the primary audio track
    let track = reader
        .tracks()
        .iter()
        .find(|t| match &t.codec_params {
            Some(CodecParameters::Audio(params)) => params.codec != CODEC_ID_NULL_AUDIO,
            _ => false,
        })
        .ok_or(AudioError::EmptyAudio)?;

    let audio_params = match &track.codec_params {
        Some(CodecParameters::Audio(p)) => p,
        _ => unreachable!(),
    };

    let sample_rate = audio_params.sample_rate.unwrap_or(0);
    let channels = audio_params
        .channels
        .as_ref()
        .map(|c| c.count() as u16)
        .unwrap_or(0);

    let codec_desc = if let Ok(decoder) = symphonia::default::get_codecs()
        .make_audio_decoder(audio_params, &AudioDecoderOptions::default())
    {
        decoder.codec_info().long_name.to_string()
    } else {
        format!("{:?}", audio_params.codec)
    };

    // Duration calculation
    let mut duration_secs = 0.0;
    if let (Some(num_frames), Some(tb)) = (track.num_frames, track.time_base) {
        if let Some(time) = tb.calc_duration(num_frames.into()) {
            duration_secs = time.as_secs_f64();
        }
    } else if let Some(num_frames) = track.num_frames {
        if sample_rate > 0 {
            duration_secs = num_frames as f64 / sample_rate as f64;
        }
    }

    // Fallback: estimate for uncompressed PCM if size is known
    if duration_secs <= 0.0 && sample_rate > 0 && channels > 0 {
        if format == AudioFormat::Wav && file_size_bytes > 44 {
            let bits = audio_params
                .bits_per_coded_sample
                .or(audio_params.bits_per_sample)
                .filter(|&b| b > 0);
            duration_secs =
                compute_wav_fallback_duration_secs(file_size_bytes, sample_rate, channels, bits);
        }
    }

    Ok(AudioMetadata {
        duration_secs,
        sample_rate,
        channels,
        codec: codec_desc,
        format,
        file_size_bytes,
    })
}

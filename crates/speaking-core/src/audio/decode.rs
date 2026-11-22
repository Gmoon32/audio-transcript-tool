use crate::audio::resample::{resample_to_16k, TARGET_SAMPLE_RATE};
use crate::audio::timing::samples_to_duration;
use crate::errors::AudioError;
use crate::models::audio::PcmAudio;
use std::fs::File;
use std::path::Path;
use symphonia::core::audio::conv::IntoSample;
use symphonia::core::audio::{Audio, GenericAudioBufferRef};
use symphonia::core::codecs::audio::{AudioDecoderOptions, CODEC_ID_NULL_AUDIO};
use symphonia::core::codecs::CodecParameters;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;

/// Maximum allowable decoded audio frames (12 hours at 48kHz).
/// Prevents memory exhaustion attacks from corrupt or infinite audio streams.
pub const MAX_AUDIO_FRAMES: usize = 48_000 * 3600 * 12;

/// Decodes an audio buffer into mono f32 samples using Symphonia.
fn downmix_buffer_to_mono(buf_ref: GenericAudioBufferRef<'_>, dest: &mut Vec<f32>) -> Result<(), AudioError> {
    macro_rules! process_buffer {
        ($buf:expr) => {{
            let frames = $buf.frames();
            let channels = $buf.spec().channels().count();
            if channels == 0 || frames == 0 {
                return Ok(());
            }

            if dest.len() + frames > MAX_AUDIO_FRAMES {
                return Err(AudioError::DecodeError(format!(
                    "Audio exceeds maximum allowable limit of {} frames",
                    MAX_AUDIO_FRAMES
                )));
            }

            if channels == 1 {
                if let Some(plane) = $buf.plane(0) {
                    for &s in plane.iter().take(frames) {
                        let sample: f32 = s.into_sample();
                        dest.push(sample.clamp(-1.0, 1.0));
                    }
                }
            } else {
                let div = channels as f32;
                let planes: Vec<&[_]> = (0..channels).filter_map(|ch| $buf.plane(ch)).collect();
                if planes.len() == channels {
                    for f in 0..frames {
                        let mut sum = 0.0f32;
                        for plane in &planes {
                            let s: f32 = plane[f].into_sample();
                            sum += s;
                        }
                        dest.push((sum / div).clamp(-1.0, 1.0));
                    }
                }
            }
        }};
    }

    match buf_ref {
        GenericAudioBufferRef::U8(b) => process_buffer!(b),
        GenericAudioBufferRef::U16(b) => process_buffer!(b),
        GenericAudioBufferRef::U24(b) => process_buffer!(b),
        GenericAudioBufferRef::U32(b) => process_buffer!(b),
        GenericAudioBufferRef::S8(b) => process_buffer!(b),
        GenericAudioBufferRef::S16(b) => process_buffer!(b),
        GenericAudioBufferRef::S24(b) => process_buffer!(b),
        GenericAudioBufferRef::S32(b) => process_buffer!(b),
        GenericAudioBufferRef::F32(b) => process_buffer!(b),
        GenericAudioBufferRef::F64(b) => process_buffer!(b),
    }

    Ok(())
}

/// Decodes an audio file into mono f32 samples and native sample rate.
pub fn decode_audio<P: AsRef<Path>>(path: P) -> Result<(Vec<f32>, u32), AudioError> {
    let path_ref = path.as_ref();
    if !path_ref.exists() {
        return Err(AudioError::FileNotFound(path_ref.display().to_string()));
    }

    let file = File::open(path_ref).map_err(AudioError::IoError)?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = path_ref.extension().and_then(|s| s.to_str()) {
        hint.with_extension(ext);
    }

    let mut reader = symphonia::default::get_probe()
        .probe(&hint, mss, FormatOptions::default(), MetadataOptions::default())
        .map_err(|e| AudioError::UnsupportedFormat(format!("Failed to probe audio format: {e}")))?;

    // Find first valid audio track
    let (track_id, params) = reader
        .tracks()
        .iter()
        .find_map(|t| match &t.codec_params {
            Some(CodecParameters::Audio(params)) if params.codec != CODEC_ID_NULL_AUDIO => {
                Some((t.id, params.clone()))
            }
            _ => None,
        })
        .ok_or(AudioError::EmptyAudio)?;

    let sample_rate = params
        .sample_rate
        .ok_or_else(|| AudioError::DecodeError("Audio track missing sample rate".to_string()))?;

    let mut decoder = symphonia::default::get_codecs()
        .make_audio_decoder(&params, &AudioDecoderOptions::default())
        .map_err(|e| AudioError::DecodeError(format!("Failed to create codec decoder: {e}")))?;

    let mut mono_samples: Vec<f32> = Vec::new();

    loop {
        let packet = match reader.next_packet() {
            Ok(Some(packet)) => packet,
            Ok(None) => break,
            Err(SymphoniaError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                break;
            }
            Err(SymphoniaError::IoError(e)) => {
                if mono_samples.is_empty() {
                    return Err(AudioError::IoError(e));
                }
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(e) => {
                if mono_samples.is_empty() {
                    return Err(AudioError::DecodeError(format!("Failed to read packet: {e}")));
                }
                break;
            }
        };

        if packet.track_id != track_id {
            continue;
        }

        match decoder.decode(&packet) {
            Ok(decoded) => {
                downmix_buffer_to_mono(decoded, &mut mono_samples)?;
            }
            Err(SymphoniaError::DecodeError(e)) => {
                // Recoverable frame decode error: log/skip frame to maintain robustness
                eprintln!("[audio::decode] Skipping corrupt frame: {e}");
                continue;
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(e) => {
                if mono_samples.is_empty() {
                    return Err(AudioError::DecodeError(format!("Fatal decode error: {e}")));
                }
                break;
            }
        }
    }

    if mono_samples.is_empty() {
        return Err(AudioError::EmptyAudio);
    }

    Ok((mono_samples, sample_rate))
}

/// Decodes an audio file, downmixes to mono, and resamples to 16kHz f32 PCM.
pub fn decode_and_resample<P: AsRef<Path>>(path: P) -> Result<PcmAudio, AudioError> {
    let (mono_samples, source_rate) = decode_audio(path)?;
    let resampled = resample_to_16k(&mono_samples, source_rate)?;
    let duration_secs = samples_to_duration(resampled.len(), TARGET_SAMPLE_RATE);

    Ok(PcmAudio {
        samples: resampled,
        sample_rate: TARGET_SAMPLE_RATE,
        channels: 1,
        duration_secs,
    })
}

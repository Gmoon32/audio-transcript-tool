use crate::audio::resample::{resample_to_16k_owned, TARGET_SAMPLE_RATE};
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

/// Maximum initial frame capacity to pre-allocate from container metadata (~512 MiB of f32),
/// guarding against corrupt headers claiming huge frame counts on low-RAM devices.
const MAX_INITIAL_PREALLOC_FRAMES: usize = 128 * 1024 * 1024;

/// Clamps valid f32 PCM samples to `[-1.0, 1.0]` and sanitizes non-finite values to `0.0`.
#[inline]
fn sanitize_pcm_sample(sample: f32) -> f32 {
    if sample.is_finite() {
        sample.clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

/// Decodes an audio buffer into mono f32 samples using Symphonia.
fn downmix_buffer_to_mono(buf_ref: GenericAudioBufferRef<'_>, dest: &mut Vec<f32>) -> Result<(), AudioError> {
    macro_rules! process_buffer {
        ($buf:expr) => {{
            let frames = $buf.frames();
            let channels = $buf.spec().channels().count();
            if channels == 0 || frames == 0 {
                return Ok(());
            }

            if dest.len().checked_add(frames).map_or(true, |total| total > MAX_AUDIO_FRAMES) {
                return Err(AudioError::DecodeError(format!(
                    "Audio exceeds maximum allowable limit of {} frames",
                    MAX_AUDIO_FRAMES
                )));
            }

            if channels == 1 {
                if let Some(plane) = $buf.plane(0) {
                    let count = frames.min(plane.len());
                    dest.reserve(count);
                    dest.extend(plane[..count].iter().map(|&s| {
                        let sample: f32 = s.into_sample();
                        sanitize_pcm_sample(sample)
                    }));
                }
            } else if channels == 2 {
                if let (Some(left), Some(right)) = ($buf.plane(0), $buf.plane(1)) {
                    let count = frames.min(left.len()).min(right.len());
                    dest.reserve(count);
                    dest.extend(left[..count].iter().zip(&right[..count]).map(|(&l, &r)| {
                        let lf_raw: f32 = l.into_sample();
                        let rf_raw: f32 = r.into_sample();
                        let lf = if lf_raw.is_finite() { lf_raw } else { 0.0 };
                        let rf = if rf_raw.is_finite() { rf_raw } else { 0.0 };
                        sanitize_pcm_sample((lf + rf) * 0.5)
                    }));
                }
            } else {
                let all_valid = (0..channels).all(|ch| $buf.plane(ch).is_some_and(|p| p.len() >= frames));
                if all_valid {
                    let start = dest.len();
                    dest.resize(start + frames, 0.0);
                    let out = &mut dest[start..start + frames];
                    for ch in 0..channels {
                        if let Some(plane) = $buf.plane(ch) {
                            for (dst, &s) in out.iter_mut().zip(&plane[..frames]) {
                                let sample: f32 = s.into_sample();
                                if sample.is_finite() {
                                    *dst += sample;
                                }
                            }
                        }
                    }
                    let inv_channels = 1.0f32 / channels as f32;
                    for dst in out.iter_mut() {
                        *dst = sanitize_pcm_sample(*dst * inv_channels);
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

    let file = File::open(path_ref).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            AudioError::FileNotFound(path_ref.display().to_string())
        } else {
            AudioError::IoError(e)
        }
    })?;
    let file_size_bytes = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = path_ref.extension().and_then(|s| s.to_str()) {
        hint.with_extension(ext);
    }

    let mut reader = symphonia::default::get_probe()
        .probe(&hint, mss, FormatOptions::default(), MetadataOptions::default())
        .map_err(|e| AudioError::UnsupportedFormat(format!("Failed to probe audio format: {e}")))?;

    // Find first valid audio track
    let (track_id, params, num_frames_hint) = reader
        .tracks()
        .iter()
        .find_map(|t| match &t.codec_params {
            Some(CodecParameters::Audio(params)) if params.codec != CODEC_ID_NULL_AUDIO => {
                Some((t.id, params.clone(), t.num_frames))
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

    // Limit allocations from container metadata by both file size and an absolute cap.
    let max_plausible_frames = file_size_bytes
        .saturating_mul(64)
        .min(MAX_AUDIO_FRAMES as u64)
        .min(MAX_INITIAL_PREALLOC_FRAMES as u64);
    let initial_cap = num_frames_hint
        .map(|n| n.min(max_plausible_frames) as usize)
        .unwrap_or(0);
    let mut mono_samples: Vec<f32> = Vec::with_capacity(initial_cap);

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
    let resampled = resample_to_16k_owned(mono_samples, source_rate)?;
    let duration_secs = samples_to_duration(resampled.len(), TARGET_SAMPLE_RATE);

    Ok(PcmAudio {
        samples: resampled,
        sample_rate: TARGET_SAMPLE_RATE,
        channels: 1,
        duration_secs,
    })
}

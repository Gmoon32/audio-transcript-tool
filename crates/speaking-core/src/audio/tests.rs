use super::*;
use crate::errors::AudioError;
use crate::models::audio::AudioFormat;
use std::f32::consts::PI;
use std::io::Write;
use tempfile::NamedTempFile;

/// Helper to synthesize a valid PCM 16-bit WAV file.
fn create_test_wav(sample_rate: u32, channels: u16, duration_secs: f32, freq_hz: f32) -> NamedTempFile {
    let num_samples = (sample_rate as f32 * duration_secs) as usize;
    let bits_per_sample = 16u16;
    let block_align = channels * (bits_per_sample / 8);
    let byte_rate = sample_rate * block_align as u32;
    let data_len = (num_samples * block_align as usize) as u32;
    let total_len = 36 + data_len;

    let mut temp = NamedTempFile::new().unwrap();
    let mut header = Vec::with_capacity(44);

    // RIFF header
    header.extend_from_slice(b"RIFF");
    header.extend_from_slice(&total_len.to_le_bytes());
    header.extend_from_slice(b"WAVE");

    // fmt chunk
    header.extend_from_slice(b"fmt ");
    header.extend_from_slice(&16u32.to_le_bytes()); // subchunk size
    header.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    header.extend_from_slice(&channels.to_le_bytes());
    header.extend_from_slice(&sample_rate.to_le_bytes());
    header.extend_from_slice(&byte_rate.to_le_bytes());
    header.extend_from_slice(&block_align.to_le_bytes());
    header.extend_from_slice(&bits_per_sample.to_le_bytes());

    // data chunk
    header.extend_from_slice(b"data");
    header.extend_from_slice(&data_len.to_le_bytes());

    temp.write_all(&header).unwrap();

    // Generate sinusoidal PCM 16-bit audio samples
    let mut audio_bytes = Vec::with_capacity(data_len as usize);
    for i in 0..num_samples {
        let t = i as f32 / sample_rate as f32;
        let val = (2.0 * PI * freq_hz * t).sin() * 0.7; // 70% full scale to prevent clipping
        let sample_i16 = (val * 32767.0).round() as i16;

        for ch in 0..channels {
            // Apply slight phase shift per channel for stereo/surround tests
            let ch_factor = if ch % 2 == 1 { -1.0 } else { 1.0 };
            let ch_sample = (sample_i16 as f32 * ch_factor) as i16;
            audio_bytes.extend_from_slice(&ch_sample.to_le_bytes());
        }
    }

    temp.write_all(&audio_bytes).unwrap();
    temp.flush().unwrap();
    temp
}

#[test]
fn test_detect_magic_bytes() {
    assert_eq!(detect_audio_format_from_bytes(b"RIFF\x24\x00\x00\x00WAVEfmt "), AudioFormat::Wav);
    assert_eq!(detect_audio_format_from_bytes(b"RF64\x24\x00\x00\x00WAVEfmt "), AudioFormat::Wav);
    assert_eq!(detect_audio_format_from_bytes(b"fLaC\x00\x00\x00\x22"), AudioFormat::Flac);
    assert_eq!(detect_audio_format_from_bytes(b"ID3\x04\x00\x00\x00\x00"), AudioFormat::Mp3);
    assert_eq!(detect_audio_format_from_bytes(b"\xFF\xFB\x90\x64\x00\x00"), AudioFormat::Mp3); // MPEG1 Layer3
    assert_eq!(detect_audio_format_from_bytes(b"\x00\x00\x00\x20ftypM4A \x00\x00"), AudioFormat::M4a);
    assert_eq!(detect_audio_format_from_bytes(b"\x00\x00\x00\x20ftypmp42\x00\x00"), AudioFormat::M4a);
    assert_eq!(detect_audio_format_from_bytes(b"NOT_AUDIO_DATA_AT_ALL"), AudioFormat::Unknown);
    assert_eq!(detect_audio_format_from_bytes(&[]), AudioFormat::Unknown);
}

#[test]
fn test_detect_extension_fallback() {
    assert_eq!(detect_audio_format_from_extension("recording.wav"), AudioFormat::Wav);
    assert_eq!(detect_audio_format_from_extension("track.mp3"), AudioFormat::Mp3);
    assert_eq!(detect_audio_format_from_extension("voice.m4a"), AudioFormat::M4a);
    assert_eq!(detect_audio_format_from_extension("stream.aac"), AudioFormat::Aac);
    assert_eq!(detect_audio_format_from_extension("music.flac"), AudioFormat::Flac);
    assert_eq!(detect_audio_format_from_extension("doc.pdf"), AudioFormat::Unknown);
}

#[test]
fn test_timing_utilities() {
    // 16kHz: 16000 samples = 1.0 second = 1000 ms
    assert_eq!(samples_to_duration(16000, 16000), 1.0);
    assert_eq!(duration_to_samples(1.0, 16000), 16000);
    assert_eq!(sample_index_to_timestamp_ms(16000, 16000), 1000);
    assert_eq!(timestamp_ms_to_sample_index(1000, 16000), 16000);

    // Half second (500 ms) at 44.1kHz
    let samples_44k = duration_to_samples(0.5, 44100);
    assert_eq!(samples_44k, 22050);
    assert_eq!(sample_index_to_timestamp_ms(22050, 44100), 500);
    assert_eq!(timestamp_ms_to_sample_index(500, 44100), 22050);

    // Zero edge cases
    assert_eq!(samples_to_duration(100, 0), 0.0);
    assert_eq!(duration_to_samples(0.0, 16000), 0);
    assert_eq!(sample_index_to_timestamp_ms(100, 0), 0);
}

#[test]
fn test_resample_pass_through_16k() {
    let input: Vec<f32> = (0..1600).map(|i| (i as f32 / 1600.0).sin()).collect();
    let resampled = resample_to_16k(&input, 16000).unwrap();
    assert_eq!(resampled.len(), input.len());
    assert_eq!(resampled, input);
}

#[test]
fn test_resample_44k_to_16k() {
    // 1 second of 44.1kHz sine wave (440Hz standard concert A)
    let rate_in = 44100;
    let duration = 1.0;
    let num_samples = (rate_in as f32 * duration) as usize;
    let input: Vec<f32> = (0..num_samples)
        .map(|i| (2.0 * PI * 440.0 * (i as f32 / rate_in as f32)).sin() * 0.8)
        .collect();

    let resampled = resample_to_16k(&input, rate_in).unwrap();

    // Expected length at 16kHz for 1 second is ~16000 samples
    let expected_len = 16000;
    let diff = (resampled.len() as isize - expected_len as isize).abs();
    assert!(diff <= 50, "Resampled length {} deviated too much from expected {}", resampled.len(), expected_len);

    // Verify all samples are within valid normalized f32 bounds [-1.0, 1.0]
    for &s in &resampled {
        assert!(s >= -1.0 && s <= 1.0, "Sample out of bounds: {s}");
    }
}

#[test]
fn test_resample_48k_to_16k() {
    // 48kHz to 16kHz (exact 3:1 integer downsampling ratio)
    let rate_in = 48000;
    let input: Vec<f32> = (0..4800)
        .map(|i| (2.0 * PI * 1000.0 * (i as f32 / rate_in as f32)).sin() * 0.5)
        .collect();

    let resampled = resample_to_16k(&input, rate_in).unwrap();
    let expected_len = 1600;
    let diff = (resampled.len() as isize - expected_len as isize).abs();
    assert!(diff <= 10, "Resampled length {} deviated from expected {}", resampled.len(), expected_len);
}

#[test]
fn test_resample_empty_and_invalid_rate() {
    let empty: Vec<f32> = Vec::new();
    let res = resample_to_16k(&empty, 44100).unwrap();
    assert!(res.is_empty());

    let invalid = resample_to_16k(&[0.1, 0.2], 0);
    assert!(invalid.is_err());
}

#[test]
fn test_read_audio_metadata_wav() {
    let temp_file = create_test_wav(44100, 2, 0.5, 440.0);
    let path = temp_file.path();

    let meta = read_audio_metadata(path).expect("Failed to read metadata");
    assert_eq!(meta.sample_rate, 44100);
    assert_eq!(meta.channels, 2);
    assert_eq!(meta.format, AudioFormat::Wav);
    assert!((meta.duration_secs - 0.5).abs() < 0.05, "Duration mismatch: {}", meta.duration_secs);
    assert!(meta.file_size_bytes > 44);
}

#[test]
fn test_decode_and_resample_wav_stereo() {
    let duration = 0.8;
    let temp_file = create_test_wav(44100, 2, duration, 440.0);
    let path = temp_file.path();

    let pcm = decode_and_resample(path).expect("Failed to decode and resample");
    assert_eq!(pcm.sample_rate, 16000);
    assert_eq!(pcm.channels, 1);
    assert!((pcm.duration_secs - duration as f64).abs() < 0.05, "PCM duration mismatch: {}", pcm.duration_secs);
    assert!(!pcm.samples.is_empty());

    // Verify all samples are in [-1.0, 1.0]
    for &sample in &pcm.samples {
        assert!(sample >= -1.0 && sample <= 1.0);
    }
}

#[test]
fn test_decode_and_resample_wav_mono() {
    let duration = 0.5;
    let temp_file = create_test_wav(16000, 1, duration, 220.0);
    let path = temp_file.path();

    let pcm = decode_and_resample(path).expect("Failed to decode and resample mono 16k");
    assert_eq!(pcm.sample_rate, 16000);
    assert_eq!(pcm.channels, 1);
    assert!((pcm.duration_secs - duration as f64).abs() < 0.05);
    assert_eq!(pcm.samples.len(), (16000.0 * duration) as usize);
}

#[test]
fn test_decode_surround_downmix() {
    // 6 channels (5.1 surround sound)
    let temp_file = create_test_wav(48000, 6, 0.2, 500.0);
    let path = temp_file.path();

    let (mono, native_rate) = decode_audio(path).expect("Failed to decode surround audio");
    assert_eq!(native_rate, 48000);
    assert_eq!(mono.len(), (48000.0 * 0.2) as usize);

    for &s in &mono {
        assert!(s >= -1.0 && s <= 1.0);
    }
}

#[test]
fn test_error_non_existent_file() {
    let res = decode_and_resample("non_existent_file_path_12345.wav");
    assert!(matches!(res, Err(AudioError::FileNotFound(_))));

    let meta_res = read_audio_metadata("non_existent_file_path_12345.wav");
    assert!(matches!(meta_res, Err(AudioError::FileNotFound(_))));
}

#[test]
fn test_error_corrupt_file() {
    let mut temp = NamedTempFile::new().unwrap();
    temp.write_all(b"RIFF\x20\x00\x00\x00WAVEcorrupt_data_here_not_valid_pcm").unwrap();
    temp.flush().unwrap();

    let res = decode_and_resample(temp.path());
    assert!(res.is_err());
}

#[test]
fn test_bounded_buffer_allocation_and_max_frames_constant() {
    use crate::audio::decode::MAX_AUDIO_FRAMES;
    // Verify 12 hours at 48kHz
    assert_eq!(MAX_AUDIO_FRAMES, 48_000 * 3600 * 12);
    assert_eq!(MAX_AUDIO_FRAMES, 2_073_600_000);
}

#[test]
fn test_detect_m4a_aac_and_flac_formats() {
    let m4a_bytes = b"\x00\x00\x00\x20ftypM4A \x00\x00\x00\x00M4A mp42isom\x00\x00";
    assert_eq!(detect_audio_format_from_bytes(m4a_bytes), AudioFormat::M4a);

    let adts_aac_bytes = [0xFF, 0xF1, 0x50, 0x80];
    assert_eq!(detect_audio_format_from_bytes(&adts_aac_bytes), AudioFormat::Aac);

    let flac_bytes = b"fLaC\x00\x00\x00\x22\x10\x00\x10\x00";
    assert_eq!(detect_audio_format_from_bytes(flac_bytes), AudioFormat::Flac);

    let ogg_bytes = b"OggS\x00\x02\x00\x00\x00\x00\x00\x00";
    assert_eq!(detect_audio_format_from_bytes(ogg_bytes), AudioFormat::Ogg);
    assert_eq!(detect_audio_format_from_extension("sample.ogg"), AudioFormat::Ogg);
    assert_eq!(detect_audio_format_from_extension("SAMPLE.OGA"), AudioFormat::Ogg);
}

#[test]
fn test_read_audio_metadata_rejects_directory_path() {
    let dir = tempfile::tempdir().expect("tempdir");
    let err = read_audio_metadata(dir.path()).expect_err("directory must be rejected as audio");
    assert!(
        matches!(err, AudioError::UnsupportedFormat(_)),
        "expected AudioError::UnsupportedFormat for directory, got: {:?}",
        err
    );
}

#[test]
fn test_detect_rejects_non_audio_iso_bmff_ftyp_brands() {
    assert_eq!(
        detect_audio_format_from_bytes(b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00"),
        AudioFormat::Unknown
    );
    assert_eq!(
        detect_audio_format_from_bytes(b"\x00\x00\x00\x18ftypavif\x00\x00\x00\x00"),
        AudioFormat::Unknown
    );
    assert_eq!(
        detect_audio_format_from_bytes(b"\x00\x00\x00\x18ftypqt  \x00\x00\x00\x00"),
        AudioFormat::Unknown
    );
}

#[test]
fn test_detect_ogg_magic_bytes_and_extension() {
    assert_eq!(
        detect_audio_format_from_bytes(b"OggS\x00\x02\x00\x00\x00\x00\x00\x00"),
        AudioFormat::Ogg
    );
    assert_eq!(detect_audio_format_from_extension("clip.ogg"), AudioFormat::Ogg);
    assert_eq!(detect_audio_format_from_extension("clip.OGG"), AudioFormat::Ogg);
    assert_eq!(AudioFormat::Ogg.to_string(), "ogg");
}

#[test]
fn test_resample_to_16k_owned_zero_clone_passthrough() {
    let input: Vec<f32> = (0..1600).map(|i| (i as f32 / 1600.0).sin()).collect();
    let ptr_before = input.as_ptr();
    let output = resample_to_16k_owned(input, 16_000).expect("16k passthrough");
    assert_eq!(output.as_ptr(), ptr_before, "16kHz owned path should move without cloning");
    assert_eq!(output.len(), 1600);
}

#[test]
fn test_decode_audio_downmix_exact_channel_paths() {
    fn write_wav_from_frames(sample_rate: u32, channels: u16, frames: &[Vec<i16>]) -> NamedTempFile {
        let bits_per_sample = 16u16;
        let block_align = channels * (bits_per_sample / 8);
        let byte_rate = sample_rate * block_align as u32;
        let data_len = (frames.len() * block_align as usize) as u32;
        let total_len = 36 + data_len;

        let mut temp = NamedTempFile::new().unwrap();
        let mut header = Vec::with_capacity(44);
        header.extend_from_slice(b"RIFF");
        header.extend_from_slice(&total_len.to_le_bytes());
        header.extend_from_slice(b"WAVE");
        header.extend_from_slice(b"fmt ");
        header.extend_from_slice(&16u32.to_le_bytes());
        header.extend_from_slice(&1u16.to_le_bytes());
        header.extend_from_slice(&channels.to_le_bytes());
        header.extend_from_slice(&sample_rate.to_le_bytes());
        header.extend_from_slice(&byte_rate.to_le_bytes());
        header.extend_from_slice(&block_align.to_le_bytes());
        header.extend_from_slice(&bits_per_sample.to_le_bytes());
        header.extend_from_slice(b"data");
        header.extend_from_slice(&data_len.to_le_bytes());
        temp.write_all(&header).unwrap();

        let mut data = Vec::with_capacity(data_len as usize);
        for frame in frames {
            assert_eq!(frame.len(), channels as usize);
            for &sample in frame {
                data.extend_from_slice(&sample.to_le_bytes());
            }
        }
        temp.write_all(&data).unwrap();
        temp.flush().unwrap();
        temp
    }

    // 1. Mono fast path
    let mono_wav = write_wav_from_frames(16_000, 1, &[vec![16_384], vec![-16_384]]);
    let (mono, sr) = decode_audio(mono_wav.path()).unwrap();
    assert_eq!(sr, 16_000);
    assert_eq!(mono.len(), 2);
    assert!((mono[0] - 0.5).abs() < 1e-3, "mono[0]={}", mono[0]);
    assert!((mono[1] + 0.5).abs() < 1e-3, "mono[1]={}", mono[1]);

    // 2. Stereo fast path (zero-alloc downmix)
    let stereo_wav = write_wav_from_frames(16_000, 2, &[vec![16_384, -8_192], vec![8_192, 8_192]]);
    let (stereo, _) = decode_audio(stereo_wav.path()).unwrap();
    assert_eq!(stereo.len(), 2);
    assert!((stereo[0] - 0.125).abs() < 1e-3, "stereo[0]={}", stereo[0]);
    assert!((stereo[1] - 0.25).abs() < 1e-3, "stereo[1]={}", stereo[1]);

    // 3. Multichannel (4ch) path
    let quad_wav = write_wav_from_frames(16_000, 4, &[vec![16_384, 16_384, 0, -8_192]]);
    let (quad, _) = decode_audio(quad_wav.path()).unwrap();
    assert_eq!(quad.len(), 1);
    assert!((quad[0] - 0.1875).abs() < 1e-3, "quad[0]={}", quad[0]);
}

#[test]
fn test_resample_16k_passband_antialias_and_short_clip() {
    // 1. Short clip (< resampler chunk size 4096) at 44.1 kHz
    let short_in: Vec<f32> = (0..1000)
        .map(|i| (2.0 * PI * 440.0 * (i as f32 / 44_100.0)).sin() * 0.5)
        .collect();
    let short_out = resample_to_16k(&short_in, 44_100).unwrap();
    let expected_short = ((1000.0 * 16_000.0) / 44_100.0f64).round() as isize;
    assert!((short_out.len() as isize - expected_short).abs() <= 5);

    // 2. Passband (1 kHz) preserved and stopband (10 kHz > 8 kHz Nyquist) attenuated
    let rate_in = 22_050usize;
    let n = 44_100usize; // 2 seconds
    let input: Vec<f32> = (0..n)
        .map(|i| {
            let t = i as f32 / rate_in as f32;
            (2.0 * PI * 1000.0 * t).sin() * 0.5 + (2.0 * PI * 10_000.0 * t).sin() * 0.5
        })
        .collect();
    let out = resample_to_16k(&input, rate_in as u32).unwrap();

    let goertzel_amp = |slice: &[f32], freq_hz: f64| -> f64 {
        let mut re = 0.0f64;
        let mut im = 0.0f64;
        for (i, &x) in slice.iter().enumerate() {
            let angle = 2.0 * std::f64::consts::PI * freq_hz * (i as f64 / 16_000.0);
            re += x as f64 * angle.cos();
            im += x as f64 * angle.sin();
        }
        2.0 * (re * re + im * im).sqrt() / slice.len() as f64
    };

    let steady = &out[2000..18000];
    let amp_1k = goertzel_amp(steady, 1000.0);
    let amp_alias = goertzel_amp(steady, 6000.0);
    assert!((amp_1k - 0.5).abs() < 0.02, "1kHz passband amplitude drifted: {amp_1k}");
    assert!(amp_alias < 0.005, "10kHz aliased to 6kHz excessively: {amp_alias}");

    // 3. Parallel path (> 128k output samples) preserves smooth waveform continuity across chunk splits
    let long_n = 551_250usize; // 25s @ 22.05kHz -> 400k output samples
    let long_in: Vec<f32> = (0..long_n)
        .map(|i| (2.0 * PI * 440.0 * (i as f32 / 22_050.0)).sin() * 0.6)
        .collect();
    let long_out = resample_to_16k(&long_in, 22_050).unwrap();
    assert_eq!(long_out.len(), 400_000);
    // Max sample-to-sample step for 440 Hz @ 16 kHz is 0.6 * 2*pi*440/16000 = ~0.104 (no boundary clicks)
    let max_diff = long_out[100..long_out.len() - 100]
        .windows(2)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0.0f32, f32::max);
    assert!(max_diff < 0.13, "Unexpected waveform discontinuity across parallel chunks: {max_diff}");
}

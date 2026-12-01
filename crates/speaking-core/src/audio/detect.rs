use crate::errors::AudioError;
use crate::models::audio::AudioFormat;
use std::fs::File;
use std::io::Read;
use std::path::Path;

/// Buffer size used for magic bytes inspection.
const PROBE_BUFFER_SIZE: usize = 128;

/// Detects audio container format from a byte slice.
pub fn detect_audio_format_from_bytes(bytes: &[u8]) -> AudioFormat {
    if bytes.len() >= 4 {
        // FLAC: "fLaC"
        if bytes.starts_with(b"fLaC") {
            return AudioFormat::Flac;
        }

        // OGG container (Vorbis / Opus): "OggS"
        if bytes.starts_with(b"OggS") {
            return AudioFormat::Ogg;
        }

        // WAV / RF64: "RIFF....WAVE" or "RF64....WAVE"
        if (bytes.starts_with(b"RIFF") || bytes.starts_with(b"RF64")) && bytes.len() >= 12 {
            if &bytes[8..12] == b"WAVE" {
                return AudioFormat::Wav;
            }
        }

        // MP3 with ID3v2 tag: "ID3"
        if bytes.starts_with(b"ID3") {
            return AudioFormat::Mp3;
        }

        // MP4 / M4A: ISO base media file with "ftyp" box at offset 4 (audio/MP4 brands only)
        if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
            let brand = &bytes[8..12];
            if matches!(
                brand,
                b"M4A " | b"M4B " | b"M4P " | b"mp41" | b"mp42" | b"isom" | b"iso2" | b"dash" | b"3gp4" | b"3gp5"
            ) {
                return AudioFormat::M4a;
            }
            return AudioFormat::Unknown;
        }

        // Raw MP3 frame header (MPEG-1/2/2.5 Audio Layer III sync word)
        // Sync word: 11 bits set (0xFF, upper 3 bits 0xE0)
        if bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0 {
            let layer = (bytes[1] >> 1) & 0x03;
            // layer 01 is Layer III (MP3)
            if layer == 0x01 {
                return AudioFormat::Mp3;
            }
            // ADTS AAC: 12 bits sync 0xFFF, layer 00
            if (bytes[1] & 0xF6) == 0xF0 {
                return AudioFormat::Aac;
            }
        }
    }

    AudioFormat::Unknown
}

/// Detects format from file extension as fallback.
pub fn detect_audio_format_from_extension<P: AsRef<Path>>(path: P) -> AudioFormat {
    match path.as_ref().extension().and_then(|ext| ext.to_str()).map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("wav") | Some("wave") => AudioFormat::Wav,
        Some("mp3") => AudioFormat::Mp3,
        Some("m4a") => AudioFormat::M4a,
        Some("aac") => AudioFormat::Aac,
        Some("flac") => AudioFormat::Flac,
        Some("ogg") | Some("oga") => AudioFormat::Ogg,
        _ => AudioFormat::Unknown,
    }
}

/// Detects audio container format from file magic bytes, falling back to extension.
pub fn detect_audio_format<P: AsRef<Path>>(path: P) -> Result<AudioFormat, AudioError> {
    let path_ref = path.as_ref();

    let mut file = File::open(path_ref).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            AudioError::FileNotFound(path_ref.display().to_string())
        } else {
            AudioError::IoError(e)
        }
    })?;
    let mut buffer = [0u8; PROBE_BUFFER_SIZE];
    let bytes_read = file.read(&mut buffer).map_err(AudioError::IoError)?;

    let detected = detect_audio_format_from_bytes(&buffer[..bytes_read]);
    if detected != AudioFormat::Unknown {
        return Ok(detected);
    }

    let ext_detected = detect_audio_format_from_extension(path_ref);
    if ext_detected != AudioFormat::Unknown {
        return Ok(ext_detected);
    }

    Ok(AudioFormat::Unknown)
}

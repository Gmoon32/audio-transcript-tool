use crate::errors::TranscriptError;
use crate::models::transcript::{ExportFormat, Transcript};

/// Exports a transcript to the specified format (TXT, JSON, SRT, VTT).
pub fn export_transcript(
    transcript: &Transcript,
    format: ExportFormat,
) -> Result<String, TranscriptError> {
    match format {
        ExportFormat::Txt => Ok(export_to_txt(transcript)),
        ExportFormat::Json => export_to_json(transcript),
        ExportFormat::Srt => export_to_srt(transcript),
        ExportFormat::Vtt => export_to_vtt(transcript),
    }
}

/// Exports transcript as plain text.
pub fn export_to_txt(transcript: &Transcript) -> String {
    if !transcript.sentences.is_empty() {
        transcript
            .sentences
            .iter()
            .map(|s| s.text.trim())
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n")
    } else {
        transcript.full_text.clone()
    }
}

/// Exports transcript as JSON.
pub fn export_to_json(transcript: &Transcript) -> Result<String, TranscriptError> {
    serde_json::to_string_pretty(transcript).map_err(TranscriptError::from)
}

/// Exports transcript as standard SubRip (.srt) subtitles.
pub fn export_to_srt(transcript: &Transcript) -> Result<String, TranscriptError> {
    let mut srt = String::new();
    let mut seq = 1;

    for sentence in &transcript.sentences {
        if sentence.words.is_empty() {
            continue;
        }

        // Subtitle line splitting: max 12 words per line for readability
        let chunks = sentence.words.chunks(12);
        for chunk in chunks {
            let start_ms = chunk.first().map(|w| w.start_ms).unwrap_or(sentence.start_ms);
            let end_ms = chunk.last().map(|w| w.end_ms).unwrap_or(sentence.end_ms);

            let text: Vec<&str> = chunk
                .iter()
                .map(|w| w.punctuated_text.as_deref().unwrap_or(&w.text).trim())
                .filter(|t| !t.is_empty())
                .collect();

            if text.is_empty() {
                continue;
            }

            srt.push_str(&format!("{}\n", seq));
            srt.push_str(&format!(
                "{} --> {}\n",
                format_srt_timestamp(start_ms),
                format_srt_timestamp(end_ms)
            ));
            srt.push_str(&text.join(" "));
            srt.push_str("\n\n");

            seq += 1;
        }
    }

    Ok(srt)
}

/// Exports transcript as WebVTT (.vtt) subtitles.
pub fn export_to_vtt(transcript: &Transcript) -> Result<String, TranscriptError> {
    let mut vtt = String::from("WEBVTT\n\n");
    let mut seq = 1;

    for sentence in &transcript.sentences {
        if sentence.words.is_empty() {
            continue;
        }

        let chunks = sentence.words.chunks(12);
        for chunk in chunks {
            let start_ms = chunk.first().map(|w| w.start_ms).unwrap_or(sentence.start_ms);
            let end_ms = chunk.last().map(|w| w.end_ms).unwrap_or(sentence.end_ms);

            let text: Vec<&str> = chunk
                .iter()
                .map(|w| w.punctuated_text.as_deref().unwrap_or(&w.text).trim())
                .filter(|t| !t.is_empty())
                .collect();

            if text.is_empty() {
                continue;
            }

            vtt.push_str(&format!("{}\n", seq));
            vtt.push_str(&format!(
                "{} --> {}\n",
                format_vtt_timestamp(start_ms),
                format_vtt_timestamp(end_ms)
            ));
            vtt.push_str(&text.join(" "));
            vtt.push_str("\n\n");

            seq += 1;
        }
    }

    Ok(vtt)
}

/// Formats a millisecond timestamp as SRT time `HH:MM:SS,mmm`.
pub fn format_srt_timestamp(ms: u64) -> String {
    let (hours, mins, secs, millis) = ms_to_hmsm(ms);
    format!("{:02}:{:02}:{:02},{:03}", hours, mins, secs, millis)
}

/// Formats a millisecond timestamp as WebVTT time `HH:MM:SS.mmm`.
pub fn format_vtt_timestamp(ms: u64) -> String {
    let (hours, mins, secs, millis) = ms_to_hmsm(ms);
    format!("{:02}:{:02}:{:02}.{:03}", hours, mins, secs, millis)
}

fn ms_to_hmsm(ms: u64) -> (u64, u64, u64, u64) {
    let hours = ms / 3_600_000;
    let mins = (ms % 3_600_000) / 60_000;
    let secs = (ms % 60_000) / 1_000;
    let millis = ms % 1_000;
    (hours, mins, secs, millis)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::transcript::Word;

    #[test]
    fn test_timestamp_formatting() {
        assert_eq!(format_srt_timestamp(0), "00:00:00,000");
        assert_eq!(format_srt_timestamp(1542), "00:00:01,542");
        assert_eq!(format_srt_timestamp(65432), "00:01:05,432");
        assert_eq!(format_srt_timestamp(3661005), "01:01:01,005");

        assert_eq!(format_vtt_timestamp(1542), "00:00:01.542");
    }

    #[test]
    fn test_export_formats() {
        let words = vec![
            Word::new("Welcome", 1000, 1500, 0.95),
            Word::new("to", 1550, 1700, 0.98),
            Word::new("the", 1750, 1900, 0.99),
            Word::new("test.", 1950, 2500, 0.97),
        ];

        let transcript = Transcript::from_words(words, "hash1", "en", None);

        // TXT
        let txt = export_transcript(&transcript, ExportFormat::Txt).unwrap();
        assert!(txt.contains("Welcome to the test."));

        // JSON
        let json_str = export_transcript(&transcript, ExportFormat::Json).unwrap();
        assert!(json_str.contains("\"audio_hash\": \"hash1\""));
        let roundtrip: Transcript = serde_json::from_str(&json_str).unwrap();
        assert_eq!(roundtrip.words.len(), 4);

        // SRT
        let srt = export_transcript(&transcript, ExportFormat::Srt).unwrap();
        assert!(srt.contains("1\n00:00:01,000 --> 00:00:02,500\nWelcome to the test."));

        // VTT
        let vtt = export_transcript(&transcript, ExportFormat::Vtt).unwrap();
        assert!(vtt.starts_with("WEBVTT\n\n"));
        assert!(vtt.contains("00:00:01.000 --> 00:00:02.500"));
    }
}

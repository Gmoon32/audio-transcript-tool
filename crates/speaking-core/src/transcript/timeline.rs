use uuid::Uuid;
use sha2::{Digest, Sha256};
use crate::models::transcript::{SilenceInterval, Timeline, TimelineSegment, Transcript, Word};

fn deterministic_segment_id(transcript_id: &Uuid, start_ms: u64, end_ms: u64, is_silence: bool) -> Uuid {
    let mut hasher = Sha256::new();
    hasher.update(transcript_id.as_bytes());
    hasher.update(&start_ms.to_le_bytes());
    hasher.update(&end_ms.to_le_bytes());
    hasher.update(&[if is_silence { 1 } else { 0 }]);
    let hash = hasher.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&hash[0..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // Version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // Variant RFC4122
    Uuid::from_bytes(bytes)
}

/// Configuration options for Mode 2 Timeline generation.
#[derive(Debug, Clone, PartialEq)]
pub struct TimelineOptions {
    /// Silence duration threshold in milliseconds (default 500ms).
    /// Pauses between words exceeding this are extracted as explicit silence segments and intervals.
    pub silence_threshold_ms: u64,
    /// Optional total audio duration in milliseconds. If provided, leading and trailing silences are accounted for.
    pub total_duration_ms: Option<u64>,
}

impl Default for TimelineOptions {
    fn default() -> Self {
        Self {
            silence_threshold_ms: 500,
            total_duration_ms: None,
        }
    }
}

/// Generates Timeline view (Mode 2) with silence interval detection.
pub fn generate_timeline(transcript: &Transcript) -> Timeline {
    generate_timeline_with_options(transcript, &TimelineOptions::default())
}

/// Generates Timeline view (Mode 2) with custom silence threshold and audio duration options.
pub fn generate_timeline_with_options(
    transcript: &Transcript,
    options: &TimelineOptions,
) -> Timeline {
    let words = &transcript.words;
    if words.is_empty() {
        let total = options.total_duration_ms.unwrap_or(0);
        let mut segments = Vec::new();
        let mut silences = Vec::new();
        if total > 0 {
            silences.push(SilenceInterval::new(0, total));
            segments.push(TimelineSegment {
                id: deterministic_segment_id(&transcript.id, 0, total, true),
                start_ms: 0,
                end_ms: total,
                text: format!("[Silence {:.1}s]", total as f64 / 1000.0),
                words: Vec::new(),
                is_silence: true,
            });
        }
        return Timeline {
            segments,
            silences,
            total_duration_ms: total,
        };
    }

    let mut segments = Vec::new();
    let mut silences = Vec::new();

    // Check leading silence (from 0 to first word start)
    let first_start = words[0].start_ms;
    if first_start >= options.silence_threshold_ms {
        let silence = SilenceInterval::new(0, first_start);
        segments.push(TimelineSegment {
            id: deterministic_segment_id(&transcript.id, 0, first_start, true),
            start_ms: 0,
            end_ms: first_start,
            text: format!("[Silence {:.1}s]", first_start as f64 / 1000.0),
            words: Vec::new(),
            is_silence: true,
        });
        silences.push(silence);
    }

    // Group words into speech segments separated by detected silences
    let mut current_segment_words: Vec<Word> = Vec::new();

    for i in 0..words.len() {
        let word = &words[i];
        current_segment_words.push(word.clone());

        let is_last_word = i == words.len() - 1;
        if is_last_word {
            break;
        }

        let next_word = &words[i + 1];
        let pause_ms = next_word.start_ms.saturating_sub(word.end_ms);

        if pause_ms >= options.silence_threshold_ms {
            // Flush current speech segment
            if !current_segment_words.is_empty() {
                segments.push(build_speech_segment(&transcript.id, &current_segment_words));
                current_segment_words.clear();
            }

            // Record silence interval & silence segment
            let silence = SilenceInterval::new(word.end_ms, next_word.start_ms);
            segments.push(TimelineSegment {
                id: deterministic_segment_id(&transcript.id, word.end_ms, next_word.start_ms, true),
                start_ms: word.end_ms,
                end_ms: next_word.start_ms,
                text: format!("[Silence {:.1}s]", pause_ms as f64 / 1000.0),
                words: Vec::new(),
                is_silence: true,
            });
            silences.push(silence);
        }
    }

    if !current_segment_words.is_empty() {
        segments.push(build_speech_segment(&transcript.id, &current_segment_words));
    }

    // Check trailing silence (from last word end to total audio duration if specified)
    let last_end = words.last().map(|w| w.end_ms).unwrap_or(0);
    let mut total_duration = last_end;
    if let Some(audio_dur) = options.total_duration_ms {
        if audio_dur > last_end {
            total_duration = audio_dur;
            let trailing_pause = audio_dur.saturating_sub(last_end);
            if trailing_pause >= options.silence_threshold_ms {
                let silence = SilenceInterval::new(last_end, audio_dur);
                segments.push(TimelineSegment {
                    id: deterministic_segment_id(&transcript.id, last_end, audio_dur, true),
                    start_ms: last_end,
                    end_ms: audio_dur,
                    text: format!("[Silence {:.1}s]", trailing_pause as f64 / 1000.0),
                    words: Vec::new(),
                    is_silence: true,
                });
                silences.push(silence);
            }
        }
    }

    Timeline {
        segments,
        silences,
        total_duration_ms: total_duration,
    }
}

fn build_speech_segment(transcript_id: &Uuid, words: &[Word]) -> TimelineSegment {
    let start_ms = words.first().map(|w| w.start_ms).unwrap_or(0);
    let end_ms = words.last().map(|w| w.end_ms).unwrap_or(start_ms);

    let parts: Vec<&str> = words
        .iter()
        .map(|w| w.punctuated_text.as_deref().unwrap_or(&w.text).trim())
        .filter(|t| !t.is_empty())
        .collect();

    TimelineSegment {
        id: deterministic_segment_id(transcript_id, start_ms, end_ms, false),
        start_ms,
        end_ms,
        text: parts.join(" "),
        words: words.to_vec(),
        is_silence: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_timeline_with_silences() {
        let words = vec![
            Word::new("Well", 1000, 1400, 0.9),
            Word::new("I", 1450, 1600, 0.9),
            Word::new("think", 1650, 2000, 0.9),
            // Silence of 1500ms between 2000ms and 3500ms
            Word::new("technology", 3500, 4200, 0.9),
            Word::new("helps.", 4250, 4800, 0.9),
        ];

        let mut transcript = Transcript::new("hash123", "en", None);
        transcript.words = words;
        transcript.recompute_derived_fields();

        let timeline = generate_timeline_with_options(
            &transcript,
            &TimelineOptions {
                silence_threshold_ms: 500,
                total_duration_ms: Some(6000),
            },
        );

        // Leading silence: 0..1000 (1000ms >= 500)
        // Speech 1: 1000..2000 ("Well I think")
        // Silence: 2000..3500 (1500ms >= 500)
        // Speech 2: 3500..4800 ("technology helps.")
        // Trailing silence: 4800..6000 (1200ms >= 500)
        assert_eq!(timeline.segments.len(), 5);
        assert!(timeline.segments[0].is_silence);
        assert_eq!(timeline.segments[0].start_ms, 0);
        assert_eq!(timeline.segments[0].end_ms, 1000);

        assert!(!timeline.segments[1].is_silence);
        assert_eq!(timeline.segments[1].text, "Well I think");

        assert!(timeline.segments[2].is_silence);
        assert_eq!(timeline.segments[2].start_ms, 2000);
        assert_eq!(timeline.segments[2].end_ms, 3500);

        assert!(!timeline.segments[3].is_silence);
        assert_eq!(timeline.segments[3].text, "technology helps.");

        assert!(timeline.segments[4].is_silence);
        assert_eq!(timeline.segments[4].start_ms, 4800);
        assert_eq!(timeline.segments[4].end_ms, 6000);

        assert_eq!(timeline.silences.len(), 3);
        assert_eq!(timeline.total_duration_ms, 6000);
    }
}

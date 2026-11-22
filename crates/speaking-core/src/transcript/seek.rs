use crate::errors::TranscriptError;
use crate::models::transcript::{SeekTarget, Transcript};

/// Resolves a seek target (word, sentence, segment, or timestamp) to a concrete
/// millisecond timestamp for playback positioning.
pub fn resolve_seek_target(
    transcript: &Transcript,
    target: SeekTarget,
) -> Result<u64, TranscriptError> {
    match target {
        SeekTarget::Word(word_id) => transcript
            .words
            .iter()
            .find(|w| w.id == word_id)
            .map(|w| w.start_ms)
            .ok_or(TranscriptError::WordNotFound(word_id)),

        SeekTarget::Sentence(sentence_id) => transcript
            .sentences
            .iter()
            .find(|s| s.id == sentence_id)
            .map(|s| s.start_ms)
            .ok_or(TranscriptError::SentenceNotFound(sentence_id)),

        SeekTarget::Segment(segment_id) => {
            // Check if segment is among sentences
            if let Some(s) = transcript.sentences.iter().find(|s| s.id == segment_id) {
                return Ok(s.start_ms);
            }

            // Also check timeline segments
            let timeline = crate::transcript::generate_timeline(transcript);
            timeline
                .segments
                .iter()
                .find(|seg| seg.id == segment_id)
                .map(|seg| seg.start_ms)
                .ok_or(TranscriptError::SegmentNotFound(segment_id))
        }

        SeekTarget::TimestampMs(time_ms) => {
            let max_ms = transcript.words.last().map(|w| w.end_ms).unwrap_or(0);
            if !transcript.words.is_empty() && time_ms > max_ms + 120_000 {
                return Err(TranscriptError::TimestampOutOfBounds(time_ms, max_ms));
            }
            Ok(time_ms)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::transcript::Word;

    #[test]
    fn test_resolve_seek_target() {
        let w1 = Word::new("First", 500, 1000, 0.9);
        let w2 = Word::new("second.", 1100, 1600, 0.9);
        let w1_id = w1.id;
        let transcript = Transcript::from_words(vec![w1, w2], "hash", "en", None);

        // Seek to word
        let target = SeekTarget::Word(w1_id);
        let seek_ms = resolve_seek_target(&transcript, target).unwrap();
        assert_eq!(seek_ms, 500);

        // Seek to sentence
        let sentence_id = transcript.sentences[0].id;
        let target = SeekTarget::Sentence(sentence_id);
        let seek_ms = resolve_seek_target(&transcript, target).unwrap();
        assert_eq!(seek_ms, 500);

        // Seek to timestamp within range
        let target = SeekTarget::TimestampMs(1200);
        let seek_ms = resolve_seek_target(&transcript, target).unwrap();
        assert_eq!(seek_ms, 1200);

        // Seek to non-existent word
        let bad_target = SeekTarget::Word(uuid::Uuid::new_v4());
        assert!(resolve_seek_target(&transcript, bad_target).is_err());
    }
}

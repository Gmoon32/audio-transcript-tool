use crate::models::transcript::{Transcript, WordLookupResult};

/// Efficient O(log N) binary search lookup of word/sentence/silence at playback time `time_ms`.
///
/// Uses `partition_point` on monotonic timestamp sequences to achieve guaranteed O(log N)
/// search complexity across words and sentences.
pub fn lookup_at_time(transcript: &Transcript, time_ms: u64) -> WordLookupResult {
    let words = &transcript.words;
    if words.is_empty() {
        return WordLookupResult {
            word: None,
            word_index: None,
            at_time_ms: time_ms,
            sentence: None,
            sentence_index: None,
            is_in_silence: true,
        };
    }

    // Binary search for word:
    // partition_point returns the index of the first element where start_ms > time_ms
    let word_idx = words.partition_point(|w| w.start_ms <= time_ms);
    let (found_word, found_word_index) = if word_idx > 0 {
        let idx = word_idx - 1;
        let candidate = &words[idx];
        if time_ms >= candidate.start_ms && time_ms <= candidate.end_ms {
            (Some(candidate.clone()), Some(idx))
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };

    // Binary search for sentence:
    let sentences = &transcript.sentences;
    let sent_idx = sentences.partition_point(|s| s.start_ms <= time_ms);
    let (found_sentence, found_sentence_index) = if sent_idx > 0 {
        let idx = sent_idx - 1;
        let candidate = &sentences[idx];
        if time_ms >= candidate.start_ms && time_ms <= candidate.end_ms {
            (Some(candidate.clone()), Some(idx))
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };

    let is_in_silence = found_word.is_none();

    WordLookupResult {
        word: found_word,
        word_index: found_word_index,
        at_time_ms: time_ms,
        sentence: found_sentence,
        sentence_index: found_sentence_index,
        is_in_silence,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::transcript::Word;

    #[test]
    fn test_lookup_at_time_binary_search() {
        let words = vec![
            Word::new("In", 1000, 1200, 0.95),
            Word::new("my", 1250, 1400, 0.96),
            Word::new("opinion,", 1450, 1900, 0.92),
            // Gap / silence: 1900ms .. 3000ms
            Word::new("education", 3000, 3600, 0.97),
            Word::new("matters.", 3650, 4200, 0.98),
        ];

        let transcript = Transcript::from_words(words, "testhash", "en", None);

        // Exact hit on first word
        let res = lookup_at_time(&transcript, 1100);
        assert_eq!(res.word.as_ref().map(|w| w.text.as_str()), Some("In"));
        assert_eq!(res.word_index, Some(0));
        assert!(!res.is_in_silence);
        assert!(res.sentence.is_some());
        assert_eq!(res.sentence_index, Some(0));

        // Boundary edge case: exactly start_ms
        let res = lookup_at_time(&transcript, 1000);
        assert_eq!(res.word.as_ref().map(|w| w.text.as_str()), Some("In"));
        assert_eq!(res.word_index, Some(0));
        assert!(!res.is_in_silence);

        // Boundary edge case: exactly end_ms
        let res = lookup_at_time(&transcript, 1200);
        assert_eq!(res.word.as_ref().map(|w| w.text.as_str()), Some("In"));
        assert_eq!(res.word_index, Some(0));
        assert!(!res.is_in_silence);

        // Gap between words 1 and 2 (1201ms..1249ms) - inside sentence 0
        let res = lookup_at_time(&transcript, 1220);
        assert!(res.word.is_none());
        assert_eq!(res.word_index, None);
        assert_eq!(res.sentence_index, Some(0));
        assert!(res.is_in_silence);

        // Silence interval (2500ms) - between sentences
        let res = lookup_at_time(&transcript, 2500);
        assert!(res.word.is_none());
        assert_eq!(res.word_index, None);
        assert_eq!(res.sentence_index, None);
        assert!(res.is_in_silence);

        // Hit second sentence word
        let res = lookup_at_time(&transcript, 3200);
        assert_eq!(res.word.as_ref().map(|w| w.text.as_str()), Some("education"));
        assert_eq!(res.word_index, Some(3));
        assert_eq!(res.sentence_index, Some(1));
        assert!(!res.is_in_silence);

        // Before first word
        let res = lookup_at_time(&transcript, 500);
        assert!(res.word.is_none());
        assert_eq!(res.word_index, None);
        assert_eq!(res.sentence_index, None);
        assert!(res.is_in_silence);

        // After last word
        let res = lookup_at_time(&transcript, 5000);
        assert!(res.word.is_none());
        assert_eq!(res.word_index, None);
        assert_eq!(res.sentence_index, None);
        assert!(res.is_in_silence);
    }
}

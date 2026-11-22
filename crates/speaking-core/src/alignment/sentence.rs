use uuid::Uuid;

use crate::models::transcript::{Sentence, Word};

/// Default maximum inter-word pause (in milliseconds) before a new sentence boundary is inferred.
pub const DEFAULT_MAX_PAUSE_MS: u64 = 750;

/// Default maximum words allowed in a single sentence before forcing a boundary.
pub const MAX_WORDS_PER_SENTENCE: usize = 35;

/// Checks if a word ends with sentence-terminating punctuation (. ? !).
fn is_sentence_terminator(word: &Word) -> bool {
    let check_str = word.punctuated_text.as_deref().unwrap_or(&word.text);
    let trimmed = check_str.trim_end();
    trimmed.ends_with('.') || trimmed.ends_with('?') || trimmed.ends_with('!')
}

/// Segments an ordered sequence of words into sentences using terminal punctuation (. ? !),
/// speech pause intervals (silences > `max_pause_ms`), and natural length bounds.
pub fn segment_sentences(words: &[Word], max_pause_ms: Option<u64>) -> Vec<Sentence> {
    if words.is_empty() {
        return Vec::new();
    }

    let pause_threshold = max_pause_ms.unwrap_or(DEFAULT_MAX_PAUSE_MS);
    let mut sentences = Vec::new();
    let mut current_words: Vec<Word> = Vec::new();

    let flush_sentence = |sentences: &mut Vec<Sentence>, current_words: &mut Vec<Word>| {
        if current_words.is_empty() {
            return;
        }

        let start_ms = current_words.first().map(|w| w.start_ms).unwrap_or(0);
        let end_ms = current_words.last().map(|w| w.end_ms).unwrap_or(start_ms);

        let sentence_text = current_words
            .iter()
            .map(|w| w.punctuated_text.as_deref().unwrap_or(&w.text))
            .collect::<Vec<_>>()
            .join(" ");

        sentences.push(Sentence {
            id: Uuid::new_v4(),
            text: sentence_text,
            start_ms,
            end_ms,
            words: current_words.clone(),
        });

        current_words.clear();
    };

    for (idx, word) in words.iter().enumerate() {
        current_words.push(word.clone());

        let has_terminator = is_sentence_terminator(word);

        let is_last_word = idx == words.len() - 1;
        let mut pause_split = false;

        if !is_last_word {
            let next_word = &words[idx + 1];
            if next_word.start_ms.saturating_sub(word.end_ms) >= pause_threshold {
                pause_split = true;
            }
        }

        let max_len_reached = current_words.len() >= MAX_WORDS_PER_SENTENCE;

        if has_terminator || pause_split || max_len_reached || is_last_word {
            flush_sentence(&mut sentences, &mut current_words);
        }
    }

    sentences
}

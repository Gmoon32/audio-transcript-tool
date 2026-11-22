use crate::models::transcript::{Sentence, Word};

/// Configuration options for natural spoken English sentence segmentation.
#[derive(Debug, Clone, PartialEq)]
pub struct SegmentationOptions {
    /// Silence duration between consecutive words (in milliseconds) that triggers a sentence boundary.
    /// In natural spoken English (such as IELTS speaking responses), a pause of >= 700ms usually signifies a sentence break.
    pub pause_threshold_ms: u64,
    /// Soft pause threshold (in milliseconds) applied when sentence length approaches `max_words_per_sentence`.
    pub soft_pause_threshold_ms: u64,
    /// Recommended maximum number of words in a sentence before looking for a soft pause or clause break.
    pub max_words_per_sentence: usize,
    /// Absolute hard cap on words per sentence to prevent unbounded run-ons in rapid continuous speech.
    pub hard_max_words_per_sentence: usize,
    /// Whether terminal punctuation (., ?, !) triggers an immediate sentence boundary.
    pub split_on_punctuation: bool,
}

impl Default for SegmentationOptions {
    fn default() -> Self {
        Self {
            pause_threshold_ms: 700,
            soft_pause_threshold_ms: 350,
            max_words_per_sentence: 25,
            hard_max_words_per_sentence: 40,
            split_on_punctuation: true,
        }
    }
}

/// Known abbreviations ending in '.' that should not be treated as sentence boundaries
/// unless followed by an extended acoustic pause.
const COMMON_ABBREVIATIONS: &[&str] = &[
    "mr.", "mrs.", "ms.", "dr.", "prof.", "sr.", "jr.", "st.", "vs.", "etc.",
    "e.g.", "i.e.", "approx.", "dept.", "inc.", "ltd.", "co.", "corp.",
    "jan.", "feb.", "mar.", "apr.", "jun.", "jul.", "aug.", "sep.", "sept.", "oct.", "nov.", "dec.",
    "a.m.", "p.m.", "u.s.", "u.k.", "no.", "vol.", "gen.", "col.", "sgt.", "rev."
];

/// Checks if a word token ends with a common abbreviation.
pub fn is_abbreviation(word_text: &str) -> bool {
    let lower = word_text.trim().to_lowercase();
    COMMON_ABBREVIATIONS.iter().any(|&abbr| lower == abbr)
}

/// Checks if a word ends with terminal punctuation (., ?, !).
pub fn ends_with_terminal_punct(word_text: &str) -> bool {
    let trimmed = word_text.trim_end();
    if trimmed.ends_with('?') || trimmed.ends_with('!') {
        return true;
    }
    if trimmed.ends_with('.') && !is_abbreviation(trimmed) {
        // If it's ellipsis "...", check if it has multiple dots
        if trimmed.ends_with("...") {
            return true;
        }
        return true;
    }
    false
}

/// Segments a monotonic sequence of words into coherent sentences using
/// acoustic pauses, terminal punctuation, and sentence length heuristics.
pub fn segment_sentences(words: &[Word], options: &SegmentationOptions) -> Vec<Sentence> {
    if words.is_empty() {
        return Vec::new();
    }

    let mut sentences = Vec::new();
    let mut current_words: Vec<Word> = Vec::new();

    for i in 0..words.len() {
        let current_word = &words[i];
        current_words.push(current_word.clone());

        let is_last_word = i == words.len() - 1;
        if is_last_word {
            sentences.push(build_sentence(&current_words));
            current_words.clear();
            break;
        }

        let next_word = &words[i + 1];
        let pause_after_ms = next_word.start_ms.saturating_sub(current_word.end_ms);
        let word_text = current_word
            .punctuated_text
            .as_deref()
            .unwrap_or(&current_word.text);

        let mut should_split = false;

        // Rule 1: Terminal punctuation
        if options.split_on_punctuation && ends_with_terminal_punct(word_text) {
            should_split = true;
        }

        // Rule 2: Acoustic pause exceeds pause_threshold_ms (significant hesitation or sentence break)
        if pause_after_ms >= options.pause_threshold_ms {
            should_split = true;
        }

        // Rule 3: Max words soft threshold with minor pause or comma
        if current_words.len() >= options.max_words_per_sentence {
            if pause_after_ms >= options.soft_pause_threshold_ms {
                should_split = true;
            } else if word_text.ends_with(',') || word_text.ends_with(';') || word_text.ends_with(':') {
                should_split = true;
            }
        }

        // Rule 4: Hard max words threshold
        if current_words.len() >= options.hard_max_words_per_sentence {
            should_split = true;
        }

        if should_split && !current_words.is_empty() {
            sentences.push(build_sentence(&current_words));
            current_words.clear();
        }
    }

    if !current_words.is_empty() {
        sentences.push(build_sentence(&current_words));
    }

    sentences
}

/// Helper to build a `Sentence` struct from a non-empty slice of words.
fn build_sentence(words: &[Word]) -> Sentence {
    let start_ms = words.first().map(|w| w.start_ms).unwrap_or(0);
    let end_ms = words.last().map(|w| w.end_ms).unwrap_or(start_ms);

    let mut parts = Vec::with_capacity(words.len());
    for w in words {
        let text = w.punctuated_text.as_deref().unwrap_or(&w.text).trim();
        if !text.is_empty() {
            parts.push(text);
        }
    }

    let raw_text = parts.join(" ");
    let text = capitalize_sentence(&raw_text);

    Sentence::new(text, start_ms, end_ms, words.to_vec())
}

/// Capitalizes the first alphabetic character of a sentence string.
fn capitalize_sentence(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        None => String::new(),
        Some(first) => {
            let mut capitalized = first.to_uppercase().collect::<String>();
            capitalized.push_str(chars.as_str());
            capitalized
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_empty_words() {
        let sentences = segment_sentences(&[], &SegmentationOptions::default());
        assert!(sentences.is_empty());
    }

    #[test]
    fn test_punctuation_split() {
        let words = vec![
            Word::new("Hello", 0, 400, 0.95),
            Word::new("world.", 450, 900, 0.98),
            Word::new("This", 1000, 1300, 0.90),
            Word::new("is", 1350, 1500, 0.99),
            Word::new("great!", 1550, 2000, 0.97),
        ];

        let sentences = segment_sentences(&words, &SegmentationOptions::default());
        assert_eq!(sentences.len(), 2);
        assert_eq!(sentences[0].text, "Hello world.");
        assert_eq!(sentences[0].start_ms, 0);
        assert_eq!(sentences[0].end_ms, 900);
        assert_eq!(sentences[0].words.len(), 2);

        assert_eq!(sentences[1].text, "This is great!");
        assert_eq!(sentences[1].start_ms, 1000);
        assert_eq!(sentences[1].end_ms, 2000);
        assert_eq!(sentences[1].words.len(), 3);
    }

    #[test]
    fn test_pause_split() {
        let words = vec![
            Word::new("I", 0, 200, 0.9),
            Word::new("like", 250, 500, 0.9),
            Word::new("reading", 550, 900, 0.9),
            // Pause of 1100ms
            Word::new("it", 2000, 2200, 0.9),
            Word::new("broadens", 2250, 2600, 0.9),
            Word::new("my", 2650, 2800, 0.9),
            Word::new("mind", 2850, 3100, 0.9),
        ];

        let opts = SegmentationOptions {
            pause_threshold_ms: 700,
            ..Default::default()
        };
        let sentences = segment_sentences(&words, &opts);
        assert_eq!(sentences.len(), 2);
        assert_eq!(sentences[0].text, "I like reading");
        assert_eq!(sentences[1].text, "It broadens my mind");
    }

    #[test]
    fn test_abbreviation_not_split() {
        let words = vec![
            Word::new("Dr.", 0, 300, 0.9),
            Word::new("Smith", 350, 800, 0.9),
            Word::new("arrived.", 850, 1200, 0.9),
        ];

        let sentences = segment_sentences(&words, &SegmentationOptions::default());
        assert_eq!(sentences.len(), 1);
        assert_eq!(sentences[0].text, "Dr. Smith arrived.");
    }
}

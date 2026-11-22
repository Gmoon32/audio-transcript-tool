use crate::models::transcript::Word;
use uuid::Uuid;

/// Natural spoken English reduction mappings (spoken form -> canonical expansion).
/// Essential for IELTS Speaking Studio to support both natural spoken evaluation and canonical grammar checking.
const SPOKEN_REDUCTIONS: &[(&str, &[&str])] = &[
    ("wanna", &["want", "to"]),
    ("gonna", &["going", "to"]),
    ("gotta", &["got", "to"]),
    ("kinda", &["kind", "of"]),
    ("sorta", &["sort", "of"]),
    ("lemme", &["let", "me"]),
    ("gimme", &["give", "me"]),
    ("outta", &["out", "of"]),
    ("hafta", &["have", "to"]),
    ("hasta", &["has", "to"]),
    ("dunno", &["don't", "know"]),
    ("shoulda", &["should", "have"]),
    ("coulda", &["could", "have"]),
    ("woulda", &["would", "have"]),
    ("musta", &["must", "have"]),
    ("cuz", &["because"]),
    ("cause", &["because"]),
    ("ya", &["you"]),
    ("ain't", &["is", "not"]),
    ("whatcha", &["what", "are", "you"]),
    ("betcha", &["bet", "you"]),
];

/// Common IELTS spoken English filler words and hesitations.
const FILLER_WORDS: &[&str] = &[
    "um", "uh", "er", "ah", "like", "hmm", "well", "mhm",
];

/// Check if a word is a natural spoken reduction (e.g. "wanna", "gonna").
pub fn is_spoken_reduction(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    SPOKEN_REDUCTIONS.iter().any(|(spoken, _)| *spoken == lower)
}

/// Retrieves the canonical expansion for a spoken reduction.
pub fn expand_spoken_reduction(word: &str) -> Option<&'static [&'static str]> {
    let lower = word.to_ascii_lowercase();
    SPOKEN_REDUCTIONS
        .iter()
        .find(|(spoken, _)| *spoken == lower)
        .map(|(_, expanded)| *expanded)
}

/// Check if a word is an IELTS spoken filler word or hesitation.
pub fn is_filler_word(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    FILLER_WORDS.iter().any(|filler| *filler == lower)
}

/// Mode governing how natural spoken English reductions are processed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SpokenEnglishMode {
    /// Preserves natural spoken words ("wanna", "gonna") exactly as uttered.
    /// Recommended for pronunciation, fluency scoring, and exact audio playback alignment.
    #[default]
    PreserveSpoken,

    /// Expands reductions into standard English grammatical tokens ("want to", "going to"),
    /// proportionally dividing word timestamps. Recommended for grammar analysis and readability.
    ExpandCanonical,
}

/// Processes a list of aligned words according to the specified `SpokenEnglishMode`.
pub fn process_spoken_english(words: Vec<Word>, mode: SpokenEnglishMode) -> Vec<Word> {
    match mode {
        SpokenEnglishMode::PreserveSpoken => words,
        SpokenEnglishMode::ExpandCanonical => {
            let mut processed = Vec::with_capacity(words.len() * 2);

            for word in words {
                if let Some(expansions) = expand_spoken_reduction(&word.text) {
                    let total_parts = expansions.len() as u64;
                    let total_duration = word.end_ms.saturating_sub(word.start_ms);
                    let part_duration = total_duration / total_parts;

                    let mut cur_time = word.start_ms;

                    for (i, part) in expansions.iter().enumerate() {
                        let end_time = if i == expansions.len() - 1 {
                            word.end_ms
                        } else {
                            cur_time + part_duration
                        };

                        let mut expanded_word = Word {
                            id: Uuid::new_v4(),
                            text: part.to_string(),
                            start_ms: cur_time,
                            end_ms: end_time,
                            confidence: word.confidence,
                            is_user_edited: false,
                            punctuated_text: None,
                        };

                        if i == expansions.len() - 1 && word.punctuated_text.is_some() {
                            expanded_word.punctuated_text = word.punctuated_text.clone();
                        }

                        cur_time = end_time;
                        processed.push(expanded_word);
                    }
                } else {
                    processed.push(word);
                }
            }

            processed
        }
    }
}

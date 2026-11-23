use crate::errors::AlignmentError;
use crate::models::transcription::RawToken;
use crate::models::transcript::Word;

/// Checks if a Whisper token is a special control token (e.g. `<|startoftranscript|>`, `<|en|>`).
pub fn is_special_token(text: &str) -> bool {
    let trimmed = text.trim();
    (trimmed.starts_with("<|") && trimmed.ends_with("|>"))
        || (trimmed.starts_with("[_") && trimmed.ends_with("_]"))
        || (trimmed.starts_with('[') && trimmed.ends_with(']'))
        || trimmed == "[BLANK_AUDIO]"
        || trimmed == "<|endoftext|>"
}

/// Normalizes and cleans a word string, stripping surrounding punctuation while preserving
/// internal apostrophes and hyphens (e.g. "don't", "well-known").
pub fn clean_word_text(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let mut start = 0;
    let mut end = trimmed.len();

    let bytes = trimmed.as_bytes();

    while start < end && is_boundary_punctuation(bytes[start] as char) {
        start += 1;
    }

    while end > start && is_boundary_punctuation(bytes[end - 1] as char) {
        end -= 1;
    }

    if start >= end {
        String::new()
    } else {
        trimmed[start..end].to_string()
    }
}

/// Helper to determine boundary punctuation characters.
fn is_boundary_punctuation(c: char) -> bool {
    matches!(
        c,
        '.' | ',' | '!' | '?' | ';' | ':' | '"' | '(' | ')' | '[' | ']' | '{' | '}' | '—' | '–' | '`' | '~'
    )
}

/// Reconstructs words from a sequence of raw Whisper subword tokens.
/// Groups consecutive BPE tokens into whole words, tracks monotonic timestamps,
/// and aggregates confidence scores.
pub fn reconstruct_words_from_tokens(tokens: &[RawToken]) -> Result<Vec<Word>, AlignmentError> {
    if tokens.is_empty() {
        return Ok(Vec::new());
    }

    let mut words: Vec<Word> = Vec::new();

    // Accumulators for the current word being assembled
    let mut current_clean = String::new();
    let mut current_punctuated = String::new();
    let mut word_start_ms: u64 = 0;
    let mut word_end_ms: u64 = 0;
    let mut prob_sum: f32 = 0.0;
    let mut token_count: usize = 0;

    let finalize_word = |words: &mut Vec<Word>,
                         clean: &mut String,
                         punctuated: &mut String,
                         start_ms: u64,
                         end_ms: u64,
                         prob_sum: f32,
                         token_count: usize| {
        let final_clean = clean_word_text(clean);
        if !final_clean.is_empty() {
            let avg_conf = if token_count > 0 {
                (prob_sum / token_count as f32).clamp(0.0, 1.0)
            } else {
                0.85
            };

            let mut word = Word::new(final_clean.clone(), start_ms, end_ms.max(start_ms + 40), avg_conf);
            let punc = punctuated.trim();
            if !punc.is_empty() && punc != final_clean {
                word.punctuated_text = Some(punc.to_string());
            }

            words.push(word);
        }
        clean.clear();
        punctuated.clear();
    };

    for token in tokens {
        if is_special_token(&token.text) {
            continue;
        }

        let raw_text = &token.text;
        if raw_text.trim().is_empty() {
            continue;
        }

        // Whisper token starts with a space -> indicates a new word boundary
        let is_new_word_boundary = raw_text.starts_with(' ')
            || raw_text.starts_with('\u{0120}')
            || raw_text.starts_with('\t')
            || raw_text.starts_with('\n');

        if is_new_word_boundary && !current_clean.is_empty() {
            finalize_word(
                &mut words,
                &mut current_clean,
                &mut current_punctuated,
                word_start_ms,
                word_end_ms,
                prob_sum,
                token_count,
            );
            prob_sum = 0.0;
            token_count = 0;
        }

        // If this is the start of a word, record start time
        if current_clean.is_empty() {
            word_start_ms = token.start_ms;
        }

        // Update end time and probability
        word_end_ms = word_end_ms.max(token.end_ms);
        prob_sum += token.probability;
        token_count += 1;

        // Clean text (without leading space)
        let token_trimmed = raw_text.trim_start();
        current_punctuated.push_str(token_trimmed);

        let clean_part = clean_word_text(token_trimmed);
        if !clean_part.is_empty() {
            current_clean.push_str(&clean_part);
        }
    }

    // Finalize trailing word
    finalize_word(
        &mut words,
        &mut current_clean,
        &mut current_punctuated,
        word_start_ms,
        word_end_ms,
        prob_sum,
        token_count,
    );

    Ok(words)
}

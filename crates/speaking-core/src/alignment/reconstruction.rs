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

    trimmed.trim_matches(is_boundary_punctuation).to_string()
}

/// Helper to determine boundary punctuation characters.
fn is_boundary_punctuation(c: char) -> bool {
    matches!(
        c,
        '.' | ','
            | '!'
            | '?'
            | ';'
            | ':'
            | '"'
            | '('
            | ')'
            | '['
            | ']'
            | '{'
            | '}'
            | '—'
            | '–'
            | '`'
            | '~'
            | '“'
            | '”'
            | '‘'
            | '’'
            | '…'
            | '«'
            | '»'
    )
}

/// Returns true if a non-empty punctuation-only token should attach as a prefix to the next word.
fn is_opening_punctuation(s: &str) -> bool {
    let trimmed = s.trim();
    !trimmed.is_empty()
        && trimmed
            .chars()
            .all(|c| matches!(c, '(' | '[' | '{' | '"' | '“' | '‘' | '`' | '«'))
}

/// Returns true if a non-empty punctuation-only token is trailing/closing punctuation.
fn is_closing_punctuation(s: &str) -> bool {
    let trimmed = s.trim();
    !trimmed.is_empty()
        && trimmed.chars().all(|c| {
            matches!(
                c,
                '.' | ',' | '!' | '?' | ';' | ':' | ')' | ']' | '}' | '"' | '”' | '’' | '…' | '»'
            )
        })
}

/// Reconstructs words from a sequence of raw Whisper subword tokens.
/// Groups consecutive BPE tokens into whole words, tracks monotonic timestamps,
/// preserves natural punctuation without letting silent punctuation tokens stretch
/// word durations, and aggregates confidence scores.
pub fn reconstruct_words_from_tokens(tokens: &[RawToken]) -> Result<Vec<Word>, AlignmentError> {
    if tokens.is_empty() {
        return Ok(Vec::new());
    }

    let mut words: Vec<Word> = Vec::new();

    // Accumulators for the current word being assembled
    let mut current_clean = String::new();
    let mut current_punctuated = String::new();
    let mut pending_leading_punct = String::new();
    let mut word_start_ms: u64 = 0;
    let mut word_end_ms: u64 = 0;
    let mut has_word_timing = false;
    let mut prob_sum: f32 = 0.0;
    let mut token_count: usize = 0;

    let finalize_word = |words: &mut Vec<Word>,
                         clean: &mut String,
                         punctuated: &mut String,
                         word_start_ms: &mut u64,
                         word_end_ms: &mut u64,
                         has_word_timing: &mut bool,
                         prob_sum: &mut f32,
                         token_count: &mut usize| {
        let final_clean = clean_word_text(clean);
        if !final_clean.is_empty() {
            let avg_conf = if *token_count > 0 {
                (*prob_sum / *token_count as f32).clamp(0.0, 1.0)
            } else {
                0.85
            };

            let start_ms = *word_start_ms;
            let end_ms = (*word_end_ms).max(start_ms);
            let mut word = Word::new(final_clean.clone(), start_ms, end_ms, avg_conf);
            let punc = punctuated.trim();
            if !punc.is_empty() && punc != final_clean {
                word.punctuated_text = Some(punc.to_string());
            }

            words.push(word);
        }
        clean.clear();
        punctuated.clear();
        *word_start_ms = 0;
        *word_end_ms = 0;
        *has_word_timing = false;
        *prob_sum = 0.0;
        *token_count = 0;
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

        let token_trimmed = raw_text.trim_start();
        let clean_part = clean_word_text(token_trimmed);
        let is_punct_only = clean_part.is_empty();

        // Pure punctuation tokens carry no spoken audio: attach them without extending timestamps.
        if is_punct_only {
            if is_new_word_boundary && is_opening_punctuation(token_trimmed) {
                if !current_clean.is_empty() {
                    finalize_word(
                        &mut words,
                        &mut current_clean,
                        &mut current_punctuated,
                        &mut word_start_ms,
                        &mut word_end_ms,
                        &mut has_word_timing,
                        &mut prob_sum,
                        &mut token_count,
                    );
                }
                pending_leading_punct.push_str(token_trimmed);
            } else if !current_clean.is_empty() {
                // Attach trailing punctuation (e.g., ".", ",", "?", "!") to current word
                // WITHOUT updating word_end_ms so trailing silence never inflates word duration.
                current_punctuated.push_str(token_trimmed);
            } else if is_closing_punctuation(token_trimmed) {
                // Space-prefixed closing punctuation attaches to the immediately preceding word.
                if let Some(prev) = words.last_mut() {
                    let mut updated = prev
                        .punctuated_text
                        .clone()
                        .unwrap_or_else(|| prev.text.clone());
                    updated.push_str(token_trimmed);
                    prev.punctuated_text = Some(updated);
                }
            } else if is_opening_punctuation(token_trimmed) {
                pending_leading_punct.push_str(token_trimmed);
            }
            continue;
        }

        if is_new_word_boundary && !current_clean.is_empty() {
            finalize_word(
                &mut words,
                &mut current_clean,
                &mut current_punctuated,
                &mut word_start_ms,
                &mut word_end_ms,
                &mut has_word_timing,
                &mut prob_sum,
                &mut token_count,
            );
        }

        // Start timing for a new word or extend timing across subword BPE pieces
        if !has_word_timing {
            word_start_ms = token.start_ms;
            word_end_ms = token.end_ms.max(token.start_ms);
            has_word_timing = true;
            if !pending_leading_punct.is_empty() {
                current_punctuated.push_str(&pending_leading_punct);
                pending_leading_punct.clear();
            }
        } else {
            word_end_ms = word_end_ms.max(token.end_ms);
        }

        prob_sum += token.probability;
        token_count += 1;

        current_punctuated.push_str(token_trimmed);
        current_clean.push_str(&clean_part);
    }

    // Finalize trailing word
    finalize_word(
        &mut words,
        &mut current_clean,
        &mut current_punctuated,
        &mut word_start_ms,
        &mut word_end_ms,
        &mut has_word_timing,
        &mut prob_sum,
        &mut token_count,
    );

    Ok(words)
}

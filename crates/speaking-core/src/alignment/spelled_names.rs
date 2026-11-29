use crate::models::transcript::Word;

const MAX_NAME_LETTERS: usize = 48;
const MAX_CONFIRMATION_GAP_MS: u64 = 8_000;
const MAX_LETTER_GAP_MS: u64 = 1_800;

/// Cross-check a name against the adjacent spelled confirmation in a name exchange.
pub(super) fn correct_spelled_names(words: &mut Vec<Word>) {
    // Work backwards so combining a spelling leaves earlier word indexes valid.
    for cue in (0..words.len()).rev() {
        if !is_name_cue(words, cue) {
            continue;
        }
        let mut name_index = cue + 1;
        for _ in 0..2 {
            if words.get(name_index).is_some_and(|word| {
                ["is", "please"]
                    .iter()
                    .any(|text| word.text.eq_ignore_ascii_case(text))
            }) {
                name_index += 1;
            }
        }
        let Some(name) = words.get(name_index) else {
            continue;
        };
        let Some(name_letters) = name_letters(&name.text) else {
            continue;
        };

        let (after_intro, explicit_intro) = skip_spelling_intro(words, name_index + 1);
        let repeated = words
            .get(after_intro)
            .is_some_and(|word| word.text.eq_ignore_ascii_case(&name.text));
        let (spelling_start, explicit_after_repeat) =
            skip_spelling_intro(words, after_intro + usize::from(repeated));
        let explicit = explicit_intro || explicit_after_repeat;
        let Some(first) = words.get(spelling_start) else {
            continue;
        };
        if first.start_ms.saturating_sub(name.end_ms) > MAX_CONFIRMATION_GAP_MS {
            continue;
        }

        let Some(spelling) = read_spelling(&words[spelling_start..], explicit) else {
            continue;
        };
        let Some((corrected, partial)) = reconcile_spelling(&name_letters, &spelling, explicit)
        else {
            continue;
        };
        let Some(corrected_text) = format_name(&name.text, &name_letters, &corrected) else {
            continue;
        };
        replace_text(&mut words[name_index], corrected_text);
        if partial && !repeated {
            continue;
        }

        // A repeated name immediately followed by its spelled suffix can be Whisper's
        // decoding of the first few spoken letters. Present the recovered spelling once.
        let combine_repeat = partial
            && repeated
            && after_intro > name_index + 1
            && spelling_start == after_intro + 1;
        if repeated && !combine_repeat {
            let corrected_text = words[name_index].text.clone();
            replace_text(&mut words[after_intro], corrected_text);
        }
        let start = if combine_repeat {
            after_intro
        } else {
            spelling_start
        };
        let output_letters = if partial && !combine_repeat {
            &spelling.letters
        } else {
            &corrected
        };
        combine_spelling(
            words,
            start,
            spelling_start + spelling.word_count,
            output_letters,
        );
    }
}

fn is_name_cue(words: &[Word], index: usize) -> bool {
    let text = &words[index].text;
    text.eq_ignore_ascii_case("surname")
        || (text.eq_ignore_ascii_case("name")
            && index > 0
            && ["first", "last", "family", "given", "full", "your", "my"]
                .iter()
                .any(|kind| words[index - 1].text.eq_ignore_ascii_case(kind)))
}

fn name_letters(text: &str) -> Option<Vec<u8>> {
    let mut letters = Vec::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphabetic() {
            letters.push(byte.to_ascii_uppercase());
        } else if !matches!(byte, b'\'' | b'-') {
            return None;
        }
    }
    (2..=MAX_NAME_LETTERS)
        .contains(&letters.len())
        .then_some(letters)
}

fn skip_spelling_intro(words: &[Word], start: usize) -> (usize, bool) {
    let Some(tail) = words.get(start..) else {
        return (start, false);
    };
    for (prefix, explicit) in [
        (&["let", "me", "spell", "it"][..], true),
        (&["i", "spell", "it"][..], true),
        (&["it's", "spelled"][..], true),
        (&["it's", "spelt"][..], true),
        (&["that's", "spelled"][..], true),
        (&["that's", "spelt"][..], true),
        (&["is", "spelled"][..], true),
        (&["spelled"][..], true),
        (&["spelt"][..], true),
        (&["that's"][..], false),
        (&["it's"][..], false),
    ] {
        if tail.len() >= prefix.len()
            && tail
                .iter()
                .zip(prefix)
                .all(|(word, expected)| word.text.replace('’', "'").eq_ignore_ascii_case(expected))
        {
            return (start + prefix.len(), explicit);
        }
    }
    (start, false)
}

struct Spelling {
    letters: Vec<u8>,
    word_count: usize,
    compact: bool,
}

fn read_spelling(words: &[Word], explicit: bool) -> Option<Spelling> {
    let mut spelling = Spelling {
        letters: Vec::new(),
        word_count: 0,
        compact: false,
    };
    while let Some(word) = words.get(spelling.word_count) {
        if spelling.word_count > 0 {
            let previous = &words[spelling.word_count - 1];
            let punctuation = previous.punctuated_text.as_deref().unwrap_or("");
            let dotted_initial = explicit
                && previous.text.len() == 1
                && word.text.len() == 1
                && punctuation.ends_with('.')
                && word
                    .punctuated_text
                    .as_deref()
                    .is_some_and(|text| text.ends_with('.'));
            if word.start_ms.saturating_sub(previous.end_ms) > MAX_LETTER_GAP_MS
                || (!dotted_initial && punctuation.ends_with(['.', '?', '!']))
            {
                break;
            }
        }

        let repeat = match word.text.to_ascii_lowercase().as_str() {
            "double" => 2,
            "triple" => 3,
            _ => 1,
        };
        let letter_index = spelling.word_count + usize::from(repeat > 1);
        let Some(letter_word) = words.get(letter_index) else {
            break;
        };
        if repeat > 1 && letter_word.start_ms.saturating_sub(word.end_ms) > MAX_LETTER_GAP_MS {
            break;
        }
        let parts: Vec<_> = letter_word.text.split(['-', '–', '—', '.']).collect();
        let compact = parts[0].len() > 1;
        if parts[0].is_empty()
            || !parts[0].bytes().all(|byte| {
                byte.is_ascii_uppercase() || (explicit && byte.is_ascii_lowercase() && !compact)
            })
            || (compact && (parts.len() < 3 || spelling.word_count != 0 || repeat > 1))
            || (repeat > 1 && parts.len() != 1)
            || !parts[1..]
                .iter()
                .all(|part| part.len() == 1 && part.as_bytes()[0].is_ascii_alphabetic())
        {
            break;
        }

        let letters = parts.concat().to_ascii_uppercase();
        if spelling.letters.len() + letters.len() * repeat > MAX_NAME_LETTERS {
            return None;
        }
        for _ in 0..repeat {
            spelling.letters.extend(letters.bytes());
        }
        spelling.word_count = letter_index + 1;
        if compact {
            spelling.compact = true;
            break;
        }
    }

    (spelling.letters.len() >= if explicit { 2 } else { 3 }).then_some(spelling)
}

/// Return the corrected name and whether the observed letters cover only its suffix.
fn reconcile_spelling(name: &[u8], spelling: &Spelling, explicit: bool) -> Option<(Vec<u8>, bool)> {
    let letters = &spelling.letters;
    let name_length = name.len().max(letters.len());
    if spelling.compact
        && name.len() == letters.len() + 1
        && name.len() >= 5
        && name.ends_with(&letters[letters.len() - 2..])
    {
        // Recover a missing letter from a fused spelling only with one supported position.
        let mut candidates = (0..name.len()).filter(|&missing| {
            let remaining = name[..missing].iter().chain(&name[missing + 1..]);
            remaining
                .zip(letters)
                .filter(|(a, b)| a != b)
                .take(2)
                .count()
                <= 1
        });
        let missing = candidates.next()?;
        if candidates.next().is_some() {
            return None;
        }
        let mut corrected = letters.clone();
        corrected.insert(missing, name[missing]);
        return Some((corrected, false));
    }

    if !spelling.compact && letters.len() >= 3 && letters.len() < name.len() {
        let start = name.len() - letters.len();
        let matching = name[start..]
            .iter()
            .zip(letters)
            .filter(|(a, b)| a == b)
            .count();
        if matching >= 2
            && letters.len() - matching <= (letters.len() / 4).max(1)
            && (matching == letters.len() || !explicit || name.len() - letters.len() > 1)
        {
            return Some(([&name[..start], letters].concat(), true));
        }
    }

    // Independent letters after an explicit spelling cue carry more weight than a
    // phonetic guess or a partly fused spelling.
    let threshold = if explicit && letters.len() == 2 && name.len() == 3 {
        2
    } else if explicit && !spelling.compact {
        (name_length / 2).clamp(1, 4)
    } else {
        (name_length / 4).clamp(1, 3)
    };
    if (spelling.compact && name.len() != letters.len())
        || name.len().abs_diff(letters.len()) > if explicit { 2 } else { 1 }
        || (name.len() > letters.len() && name.starts_with(letters))
        || edit_distance(name, letters) > threshold
    {
        return None;
    }
    Some((letters.clone(), false))
}

fn edit_distance(left: &[u8], right: &[u8]) -> usize {
    let mut row: Vec<_> = (0..=right.len()).collect();
    for (i, a) in left.iter().enumerate() {
        let mut diagonal = row[0];
        row[0] = i + 1;
        for (j, b) in right.iter().enumerate() {
            let above = row[j + 1];
            row[j + 1] = (above + 1)
                .min(row[j] + 1)
                .min(diagonal + usize::from(a != b));
            diagonal = above;
        }
    }
    row[right.len()]
}

fn format_name(original: &str, name: &[u8], corrected: &[u8]) -> Option<String> {
    if name.len() == corrected.len() {
        let mut letters = corrected.iter().copied();
        return Some(
            original
                .bytes()
                .map(|byte| {
                    if byte.is_ascii_alphabetic() {
                        let corrected = letters.next().expect("matching letter counts");
                        if byte.is_ascii_lowercase() {
                            corrected.to_ascii_lowercase()
                        } else {
                            corrected
                        }
                    } else {
                        byte
                    }
                })
                .map(char::from)
                .collect(),
        );
    }
    if !original.bytes().all(|byte| byte.is_ascii_alphabetic()) {
        return None;
    }
    if original.bytes().all(|byte| byte.is_ascii_uppercase()) {
        return Some(corrected.iter().copied().map(char::from).collect());
    }
    let common_tail = name
        .iter()
        .rev()
        .zip(corrected.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let mut formatted: String = corrected[..corrected.len() - common_tail]
        .iter()
        .map(|byte| char::from(byte.to_ascii_lowercase()))
        .collect();
    formatted.push_str(&original[original.len() - common_tail..]);
    if original.as_bytes()[0].is_ascii_uppercase() {
        formatted[..1].make_ascii_uppercase();
    }
    Some(formatted)
}

fn combine_spelling(words: &mut Vec<Word>, start: usize, end: usize, letters: &[u8]) {
    let last = &words[end - 1];
    let end_ms = last.end_ms;
    let leading = words[start]
        .punctuated_text
        .as_deref()
        .and_then(|text| text.split_once(&words[start].text))
        .map_or("", |(leading, _)| leading);
    let trailing = last
        .punctuated_text
        .as_deref()
        .and_then(|text| text.rsplit_once(&last.text))
        .map_or("", |(_, trailing)| trailing);
    let spelled = letters
        .iter()
        .map(|&letter| char::from(letter).to_string())
        .collect::<Vec<_>>()
        .join("-");
    let display = format!("{leading}{spelled}{trailing}");
    let confidence = words[start..end]
        .iter()
        .map(|word| word.confidence)
        .fold(1.0, f32::min);
    let first = &mut words[start];
    first.punctuated_text = (display != spelled).then_some(display);
    first.text = spelled;
    first.end_ms = end_ms;
    first.confidence = confidence;
    words.drain(start + 1..end);
}

fn replace_text(word: &mut Word, text: String) {
    if let Some(display) = word.punctuated_text.as_mut() {
        *display = display.replacen(&word.text, &text, 1);
    }
    word.text = text;
}

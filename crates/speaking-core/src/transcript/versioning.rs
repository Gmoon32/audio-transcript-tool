use chrono::Utc;
use uuid::Uuid;

use crate::errors::TranscriptError;
use crate::models::transcript::{FullScript, Sentence, Transcript, TranscriptMode, Word};
use crate::transcript::segmentation::{segment_sentences, SegmentationOptions};

impl Transcript {
    /// Creates a new empty transcript in RawAsr mode with version 1.
    pub fn new(
        audio_hash: impl Into<String>,
        language: impl Into<String>,
        session_id: Option<Uuid>,
    ) -> Self {
        let now = Utc::now();
        Self {
            id: Uuid::new_v4(),
            session_id,
            audio_hash: audio_hash.into(),
            mode: TranscriptMode::RawAsr,
            language: language.into(),
            full_text: String::new(),
            words: Vec::new(),
            sentences: Vec::new(),
            version: 1,
            created_at: now,
            updated_at: now,
        }
    }

    /// Constructs a versioned transcript from an aligned list of words, automatically
    /// performing sentence segmentation and full text generation.
    pub fn from_words(
        words: Vec<Word>,
        audio_hash: impl Into<String>,
        language: impl Into<String>,
        session_id: Option<Uuid>,
    ) -> Self {
        let mut t = Self::new(audio_hash, language, session_id);
        t.words = words;
        t.recompute_derived_fields();
        t
    }

    /// Constructs a transcript directly from explicit words and sentences.
    pub fn from_words_and_sentences(
        words: Vec<Word>,
        sentences: Vec<Sentence>,
        audio_hash: impl Into<String>,
        language: impl Into<String>,
        session_id: Option<Uuid>,
    ) -> Self {
        let mut t = Self::new(audio_hash, language, session_id);
        t.words = words;
        t.full_text = sentences
            .iter()
            .map(|s| s.text.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        t.sentences = sentences;
        t
    }

    /// Recomputes sentence segmentation and full script text from current words.
    pub fn recompute_derived_fields(&mut self) {
        self.words.sort_by_key(|w| w.start_ms);

        let sentences = segment_sentences(&self.words, &SegmentationOptions::default());
        self.full_text = sentences
            .iter()
            .map(|s| s.text.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        self.sentences = sentences;
    }

    /// Generates the Full Script view (Mode 1).
    pub fn full_script(&self) -> FullScript {
        let total_duration_ms = self.words.last().map(|w| w.end_ms).unwrap_or(0);
        FullScript {
            text: self.full_text.clone(),
            sentences: self.sentences.clone(),
            word_count: self.words.len(),
            total_duration_ms,
        }
    }

    /// Updates the text of a single word by ID.
    /// Marks the word as user-edited, upgrades mode to `UserCorrected`, increments version,
    /// updates timestamp, and recomputes derived sentence/text projections.
    pub fn update_word_text(
        &mut self,
        word_id: Uuid,
        new_text: impl Into<String>,
    ) -> Result<(), TranscriptError> {
        let word = self
            .words
            .iter_mut()
            .find(|w| w.id == word_id)
            .ok_or(TranscriptError::WordNotFound(word_id))?;

        let text = new_text.into();
        word.text = text.clone();
        word.punctuated_text = Some(text);
        word.is_user_edited = true;

        self.on_user_edit();
        Ok(())
    }

    /// Updates the timing of a word by ID.
    pub fn update_word_timing(
        &mut self,
        word_id: Uuid,
        start_ms: u64,
        end_ms: u64,
    ) -> Result<(), TranscriptError> {
        if start_ms > end_ms {
            return Err(TranscriptError::InvalidOperation(format!(
                "Invalid word timing: start_ms ({}) > end_ms ({})",
                start_ms, end_ms
            )));
        }

        let word = self
            .words
            .iter_mut()
            .find(|w| w.id == word_id)
            .ok_or(TranscriptError::WordNotFound(word_id))?;

        word.start_ms = start_ms;
        word.end_ms = end_ms;
        word.is_user_edited = true;

        self.on_user_edit();
        Ok(())
    }

    /// Deletes a word by ID.
    pub fn delete_word(&mut self, word_id: Uuid) -> Result<Word, TranscriptError> {
        let idx = self
            .words
            .iter()
            .position(|w| w.id == word_id)
            .ok_or(TranscriptError::WordNotFound(word_id))?;

        let removed = self.words.remove(idx);
        self.on_user_edit();
        Ok(removed)
    }

    /// Inserts a word after an existing word ID.
    pub fn insert_word_after(
        &mut self,
        after_word_id: Uuid,
        mut new_word: Word,
    ) -> Result<(), TranscriptError> {
        let idx = self
            .words
            .iter()
            .position(|w| w.id == after_word_id)
            .ok_or(TranscriptError::WordNotFound(after_word_id))?;

        new_word.is_user_edited = true;
        self.words.insert(idx + 1, new_word);
        self.on_user_edit();
        Ok(())
    }

    /// Creates an explicit user-corrected copy/branch of this transcript with a new ID and incremented version.
    pub fn create_user_corrected_copy(&self) -> Self {
        let mut copy = self.clone();
        copy.id = Uuid::new_v4();
        copy.mode = TranscriptMode::UserCorrected;
        copy.version = self.version + 1;
        copy.updated_at = Utc::now();
        copy
    }

    /// Returns the total duration of speech in milliseconds (up to the end of the last word).
    pub fn total_duration_ms(&self) -> u64 {
        self.words.last().map(|w| w.end_ms).unwrap_or(0)
    }

    /// Returns the word count.
    pub fn word_count(&self) -> usize {
        self.words.len()
    }

    fn on_user_edit(&mut self) {
        self.mode = TranscriptMode::UserCorrected;
        self.version += 1;
        self.updated_at = Utc::now();
        self.recompute_derived_fields();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_versioning_and_user_corrections() {
        let w1 = Word::new("I", 0, 200, 0.95);
        let w2 = Word::new("like", 250, 500, 0.95);
        let w3 = Word::new("apples.", 550, 900, 0.95);
        let w3_id = w3.id;

        let mut transcript = Transcript::from_words(vec![w1, w2, w3], "hash", "en", None);
        assert_eq!(transcript.mode, TranscriptMode::RawAsr);
        assert_eq!(transcript.version, 1);
        assert_eq!(transcript.full_text, "I like apples.");

        // User edit word 3: "apples." -> "oranges."
        transcript.update_word_text(w3_id, "oranges.").unwrap();
        assert_eq!(transcript.mode, TranscriptMode::UserCorrected);
        assert_eq!(transcript.version, 2);
        assert_eq!(transcript.full_text, "I like oranges.");
        assert!(transcript.words[2].is_user_edited);

        // Insert word after word 2
        let w2_id = transcript.words[1].id;
        let new_w = Word::new("sweet", 510, 540, 0.99);
        transcript.insert_word_after(w2_id, new_w).unwrap();
        assert_eq!(transcript.version, 3);
        assert_eq!(transcript.words.len(), 4);
        assert_eq!(transcript.full_text, "I like sweet oranges.");

        // Delete word
        let sweet_id = transcript.words[2].id;
        transcript.delete_word(sweet_id).unwrap();
        assert_eq!(transcript.version, 4);
        assert_eq!(transcript.words.len(), 3);
        assert_eq!(transcript.full_text, "I like oranges.");
    }
}

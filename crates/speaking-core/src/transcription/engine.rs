use std::sync::Arc;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperError};

use crate::errors::TranscriptionError;
use crate::models::transcription::{
    ModelKind, RawSegment, RawToken, TranscriptionOptions, TranscriptionResult, TranscriptionTask,
};

/// Core trait representing an audio speech-to-text engine.
/// Implementations must be thread-safe (`Send + Sync`).
pub trait TranscriptionEngine: Send + Sync {
    /// Transcribes 16kHz mono f32 PCM samples into structured text, segments, and token timestamps.
    fn transcribe(
        &self,
        audio_samples: &[f32],
        options: &TranscriptionOptions,
    ) -> Result<TranscriptionResult, TranscriptionError>;
}

/// Production speech recognition engine backed by local Whisper C++ GGML models via `whisper-rs`.
pub struct WhisperEngine {
    context: Arc<WhisperContext>,
    model_kind: ModelKind,
}

impl WhisperEngine {
    /// Creates a new `WhisperEngine` with the given context and model kind.
    pub fn new(context: WhisperContext, model_kind: ModelKind) -> Self {
        Self {
            context: Arc::new(context),
            model_kind,
        }
    }

    /// Creates a new `WhisperEngine` with an existing shared `Arc<WhisperContext>`.
    pub fn new_with_arc(context: Arc<WhisperContext>, model_kind: ModelKind) -> Self {
        Self {
            context,
            model_kind,
        }
    }

    /// Returns the kind of model loaded in this engine.
    pub fn model_kind(&self) -> &ModelKind {
        &self.model_kind
    }

    /// Internal helper to extract segments and token-level timestamps from `WhisperState`.
    fn extract_segments(
        state: &whisper_rs::WhisperState,
    ) -> Result<Vec<RawSegment>, TranscriptionError> {
        let n_segments = state.full_n_segments();
        let mut segments = Vec::with_capacity(n_segments as usize);

        for i in 0..n_segments {
            let segment = state.get_segment(i).ok_or_else(|| {
                TranscriptionError::Internal(format!("Failed to retrieve segment index {}", i))
            })?;

            // whisper.cpp timestamps are in centiseconds (10 ms units).
            // Multiply by 10 to obtain integer milliseconds.
            let start_ms = (segment.start_timestamp() * 10).max(0) as u64;
            let end_ms = (segment.end_timestamp() * 10).max(start_ms as i64) as u64;
            let text = segment
                .to_str_lossy()
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let no_speech_prob = segment.no_speech_probability();

            let n_tokens = segment.n_tokens();
            let mut tokens = Vec::with_capacity(n_tokens as usize);

            for t in 0..n_tokens {
                if let Some(token) = segment.get_token(t) {
                    let data = token.token_data();
                    let t_start_ms = (data.t0 * 10).max(0) as u64;
                    let t_end_ms = (data.t1 * 10).max(t_start_ms as i64) as u64;
                    let tok_text = token.to_str_lossy().map(|s| s.to_string()).unwrap_or_default();
                    let prob = token.token_probability();

                    tokens.push(RawToken {
                        id: token.token_id() as u32,
                        text: tok_text,
                        start_ms: t_start_ms,
                        end_ms: t_end_ms,
                        probability: prob,
                    });
                }
            }

            segments.push(RawSegment {
                id: i as u32,
                seek: 0,
                start_ms,
                end_ms,
                text,
                tokens,
                avg_logprob: 0.0,
                no_speech_prob,
            });
        }

        Ok(segments)
    }
}

impl TranscriptionEngine for WhisperEngine {
    fn transcribe(
        &self,
        audio_samples: &[f32],
        options: &TranscriptionOptions,
    ) -> Result<TranscriptionResult, TranscriptionError> {
        if audio_samples.is_empty() {
            return Err(TranscriptionError::InvalidAudio(
                "Audio sample buffer is empty".to_string(),
            ));
        }

        // Validate audio sample float values
        if audio_samples.iter().any(|s| !s.is_finite()) {
            return Err(TranscriptionError::InvalidAudio(
                "Audio buffer contains NaN or infinite values".to_string(),
            ));
        }

        // Create independent WhisperState for this inference execution
        let mut state = self
            .context
            .create_state()
            .map_err(|e: WhisperError| TranscriptionError::InferenceFailed(e.to_string()))?;

        // Configure FullParams for CPU inference
        let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });

        // Auto-detect optimal thread concurrency capped at 4 for responsive desktop CPU usage
        let n_threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .min(4) as i32;
        params.set_n_threads(n_threads);

        // Word-level timestamp generation
        params.set_token_timestamps(options.word_timestamps);
        params.set_split_on_word(true);

        // Language & translation
        let lang = options.language.as_deref().unwrap_or("en");
        params.set_language(Some(lang));

        if options.task == TranscriptionTask::Translate {
            params.set_translate(true);
        }

        // Temperature & initial prompt
        if let Some(temp) = options.temperature {
            params.set_temperature(temp);
        }

        if let Some(ref prompt) = options.initial_prompt {
            params.set_initial_prompt(prompt);
        }

        // Suppress stdout/stderr noise from C++ runtime
        params.set_print_special(false);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);

        // Execute inference
        state
            .full(params, audio_samples)
            .map_err(|e: WhisperError| TranscriptionError::InferenceFailed(e.to_string()))?;

        // Extract segments & tokens
        let segments = Self::extract_segments(&state)?;

        let full_text = segments
            .iter()
            .map(|s| s.text.as_str())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");

        let duration_ms = segments.last().map(|s| s.end_ms).unwrap_or(0);

        Ok(TranscriptionResult {
            text: full_text,
            segments,
            language: options.language.clone(),
            duration_ms,
        })
    }
}

/// Deterministic mock transcription engine for rapid unit tests, integration testing,
/// and environments without pre-downloaded GGML model weights.
#[derive(Debug, Clone)]
pub struct MockTranscriptionEngine {
    mock_text: String,
    custom_segments: Option<Vec<RawSegment>>,
    simulated_error: Option<String>,
}

impl MockTranscriptionEngine {
    /// Creates a mock engine that generates synthetic segments for the given text.
    pub fn new(text: impl Into<String>) -> Self {
        Self {
            mock_text: text.into(),
            custom_segments: None,
            simulated_error: None,
        }
    }

    /// Creates a mock engine with explicit predefined segments.
    pub fn with_segments(segments: Vec<RawSegment>) -> Self {
        let full_text = segments
            .iter()
            .map(|s| s.text.as_str())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        Self {
            mock_text: full_text,
            custom_segments: Some(segments),
            simulated_error: None,
        }
    }

    /// Creates a mock engine configured to return an inference error.
    pub fn with_error(error_msg: impl Into<String>) -> Self {
        Self {
            mock_text: String::new(),
            custom_segments: None,
            simulated_error: Some(error_msg.into()),
        }
    }
}

impl Default for MockTranscriptionEngine {
    fn default() -> Self {
        Self::new("I really wanna improve my English fluency because I'm gonna take the IELTS speaking test next month.")
    }
}

impl TranscriptionEngine for MockTranscriptionEngine {
    fn transcribe(
        &self,
        audio_samples: &[f32],
        options: &TranscriptionOptions,
    ) -> Result<TranscriptionResult, TranscriptionError> {
        if let Some(ref err) = self.simulated_error {
            return Err(TranscriptionError::InferenceFailed(err.clone()));
        }

        if audio_samples.is_empty() {
            return Err(TranscriptionError::InvalidAudio(
                "Audio sample buffer is empty".to_string(),
            ));
        }

        if let Some(ref segments) = self.custom_segments {
            let full_text = segments
                .iter()
                .map(|s| s.text.as_str())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            let duration_ms = segments.last().map(|s| s.end_ms).unwrap_or(0);
            return Ok(TranscriptionResult {
                text: full_text,
                segments: segments.clone(),
                language: options.language.clone(),
                duration_ms,
            });
        }

        // Calculate synthetic duration from sample count at 16kHz
        let duration_ms = ((audio_samples.len() as f64 / 16000.0) * 1000.0) as u64;
        let words: Vec<&str> = self.mock_text.split_whitespace().collect();

        if words.is_empty() {
            return Ok(TranscriptionResult {
                text: String::new(),
                segments: Vec::new(),
                language: options.language.clone(),
                duration_ms,
            });
        }

        let time_per_word = if duration_ms > 0 {
            (duration_ms / words.len() as u64).max(50)
        } else {
            300
        };

        let mut tokens = Vec::new();
        let mut cur_time = 0u64;

        for (idx, word) in words.iter().enumerate() {
            let start = cur_time;
            let end = if idx == words.len() - 1 && duration_ms > start {
                duration_ms
            } else {
                start + time_per_word
            };
            cur_time = end;

            tokens.push(RawToken {
                id: (1000 + idx) as u32,
                text: format!(" {}", word),
                start_ms: start,
                end_ms: end,
                probability: 0.95,
            });
        }

        let seg_end = tokens.last().map(|t| t.end_ms).unwrap_or(duration_ms);
        let segment = RawSegment {
            id: 0,
            seek: 0,
            start_ms: 0,
            end_ms: seg_end,
            text: self.mock_text.clone(),
            tokens,
            avg_logprob: -0.15,
            no_speech_prob: 0.01,
        };

        Ok(TranscriptionResult {
            text: self.mock_text.clone(),
            segments: vec![segment],
            language: options.language.clone(),
            duration_ms: seg_end,
        })
    }
}

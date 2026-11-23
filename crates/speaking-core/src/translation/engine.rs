use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use ort::{
    session::Session,
    value::{Shape, TensorRef},
};
use sha2::{Digest, Sha256};
use tokenizers::Tokenizer;

use crate::errors::TranslationError;
use crate::models::translation::{CachedTranslation, TranslationOptions, TranslationResult};
use crate::storage::Database;
use crate::translation::normalizer::TranslationNormalizer;

/// Abstract translation engine trait.
/// Implementations must be thread-safe (`Send + Sync`).
pub trait TranslationEngine: Send + Sync {
    /// Translates English text to Vietnamese.
    fn translate(
        &self,
        text: &str,
        options: &TranslationOptions,
    ) -> Result<TranslationResult, TranslationError>;

    /// Translates a batch of English sentences.
    fn translate_batch(
        &self,
        texts: &[String],
        options: &TranslationOptions,
    ) -> Result<Vec<TranslationResult>, TranslationError> {
        texts
            .iter()
            .map(|t| self.translate(t, options))
            .collect()
    }

    /// Preloads and warms up model sessions into RAM ahead of time,
    /// avoiding cold-start latency when user invokes translation.
    fn preload(&self) -> Result<(), TranslationError> {
        Ok(())
    }
}

/// Internal struct holding the ONNX Runtime sessions for OPUS-MT.
struct OpusSessions {
    encoder: Session,
    decoder_step0: Session,
    decoder_past: Session,
    tokenizer: Tokenizer,
}

/// Production English → Vietnamese machine translation engine powered by
/// quantized OPUS-MT INT8 weights via ONNX Runtime (`ort`).
pub struct OpusMtEngine {
    models_dir: PathBuf,
    sessions: Arc<Mutex<Option<OpusSessions>>>,
    normalizer: TranslationNormalizer,
    database: Option<Arc<Database>>,
    intra_threads: usize,
}

impl OpusMtEngine {
    const DEFAULT_MODEL_NAME: &'static str = "opus-mt-en-vi-int8";
    const DECODER_START_TOKEN: i64 = 53684; // <pad>
    const EOS_TOKEN: i64 = 0;               // </s>
    const NUM_LAYERS: usize = 6;
    const VOCAB_SIZE: usize = 53685;

    /// Creates an uninitialized (lazy-loading) OPUS-MT translation engine.
    pub fn new<P: AsRef<Path>>(models_dir: P) -> Self {
        Self {
            models_dir: models_dir.as_ref().to_path_buf(),
            sessions: Arc::new(Mutex::new(None)),
            normalizer: TranslationNormalizer::new(),
            database: None,
            intra_threads: 1,
        }
    }

    /// Sets the intra-operator thread limit (recommended: 1 or 2 for low-end CPUs).
    pub fn with_threads(mut self, threads: usize) -> Self {
        self.intra_threads = threads.clamp(1, 4);
        self
    }

    /// Attaches a persistent SQLite database for automatic translation caching.
    pub fn with_database(mut self, db: Arc<Database>) -> Self {
        self.database = Some(db);
        self
    }

    /// Returns whether the ONNX sessions are currently loaded in RAM.
    pub fn is_loaded(&self) -> bool {
        if let Ok(guard) = self.sessions.lock() {
            guard.is_some()
        } else {
            false
        }
    }

    /// Explicitly unloads all ONNX sessions and tokenizer from RAM to free memory.
    pub fn unload(&self) {
        if let Ok(mut guard) = self.sessions.lock() {
            *guard = None;
        }
    }

    /// Eagerly preloads and warms up the ONNX sessions and tokenizer into RAM,
    /// eliminating the 2-3s cold-start delay when the user triggers the first translation.
    pub fn preload(&self) -> Result<(), TranslationError> {
        self.ensure_loaded(self.intra_threads)
    }

    /// Alias for preload: warms up the engine so it is instantly ready.
    pub fn warmup(&self) -> Result<(), TranslationError> {
        self.preload()
    }

    /// Lazily loads the ONNX sessions and tokenizer if not already loaded.
    fn ensure_loaded(&self, intra_threads: usize) -> Result<(), TranslationError> {
        let mut guard = self.sessions.lock().map_err(|e| {
            TranslationError::Internal(format!("Failed to acquire sessions lock: {}", e))
        })?;

        if guard.is_some() {
            return Ok(());
        }

        let encoder_path = self.models_dir.join("encoder_model_quantized.onnx");
        let decoder_step0_path = self.models_dir.join("decoder_model_quantized.onnx");
        let decoder_past_path = self.models_dir.join("decoder_with_past_model_quantized.onnx");
        let tokenizer_path = self.models_dir.join("tokenizer.json");

        if !encoder_path.exists() {
            return Err(TranslationError::ModelNotFound(format!(
                "Encoder model not found at {}",
                encoder_path.display()
            )));
        }
        if !decoder_step0_path.exists() {
            return Err(TranslationError::ModelNotFound(format!(
                "Decoder step 0 model not found at {}",
                decoder_step0_path.display()
            )));
        }
        if !decoder_past_path.exists() {
            return Err(TranslationError::ModelNotFound(format!(
                "Decoder with past model not found at {}",
                decoder_past_path.display()
            )));
        }
        if !tokenizer_path.exists() {
            return Err(TranslationError::ModelNotFound(format!(
                "Tokenizer not found at {}",
                tokenizer_path.display()
            )));
        }

        let tokenizer = Tokenizer::from_file(&tokenizer_path)
            .map_err(|e| TranslationError::Tokenizer(format!("Failed to load tokenizer: {}", e)))?;

        let env = ort::init()
            .build()
            .map_err(|e| TranslationError::Ort(format!("Failed to init ORT environment: {}", e)))?;

        let encoder = Session::builder(&env)
            .map_err(|e| TranslationError::Ort(format!("Session builder error: {}", e)))?
            .with_intra_threads(intra_threads)
            .map_err(|e| TranslationError::Ort(format!("Thread configuration error: {}", e)))?
            .commit_from_file(&encoder_path)
            .map_err(|e| TranslationError::Ort(format!("Failed to load encoder ONNX: {}", e)))?;

        let decoder_step0 = Session::builder(&env)
            .map_err(|e| TranslationError::Ort(format!("Session builder error: {}", e)))?
            .with_intra_threads(intra_threads)
            .map_err(|e| TranslationError::Ort(format!("Thread configuration error: {}", e)))?
            .commit_from_file(&decoder_step0_path)
            .map_err(|e| TranslationError::Ort(format!("Failed to load decoder step 0 ONNX: {}", e)))?;

        let decoder_past = Session::builder(&env)
            .map_err(|e| TranslationError::Ort(format!("Session builder error: {}", e)))?
            .with_intra_threads(intra_threads)
            .map_err(|e| TranslationError::Ort(format!("Thread configuration error: {}", e)))?
            .commit_from_file(&decoder_past_path)
            .map_err(|e| TranslationError::Ort(format!("Failed to load decoder with past ONNX: {}", e)))?;

        *guard = Some(OpusSessions {
            encoder,
            decoder_step0,
            decoder_past,
            tokenizer,
        });

        Ok(())
    }

    /// Computes a deterministic SHA256 cache key for source text and model name.
    pub fn compute_cache_hash(text: &str, model_name: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(model_name.as_bytes());
        hasher.update(b":");
        hasher.update(text.trim().as_bytes());
        format!("{:x}", hasher.finalize())
    }
}

impl TranslationEngine for OpusMtEngine {
    fn translate(
        &self,
        text: &str,
        options: &TranslationOptions,
    ) -> Result<TranslationResult, TranslationError> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Ok(TranslationResult {
                original_text: text.to_string(),
                normalized_text: String::new(),
                translated_text: String::new(),
                model_name: Self::DEFAULT_MODEL_NAME.to_string(),
                latency_ms: 0,
                cached: false,
                idioms_detected: Vec::new(),
            });
        }

        let start_time = Instant::now();
        let model_name = options
            .model
            .as_deref()
            .unwrap_or(Self::DEFAULT_MODEL_NAME);

        // 1. Spoken reduction & idiom handling
        let should_normalize = options.normalize_spoken_reductions.unwrap_or(true);
        let should_adapt_idioms = options.adapt_ielts_idioms.unwrap_or(true);

        let idioms_detected = self.normalizer.detect_idioms(trimmed);

        let normalized_text = if should_adapt_idioms {
            self.normalizer.adapt_for_translation(trimmed)
        } else if should_normalize {
            self.normalizer.normalize_spoken(trimmed)
        } else {
            trimmed.to_string()
        };

        let use_cache = options.use_cache.unwrap_or(true);
        let cache_hash = Self::compute_cache_hash(&normalized_text, model_name);

        // 2. Check SQLite persistent cache
        if use_cache {
            if let Some(ref db) = self.database {
                if let Ok(Some(cached)) = db.get_cached_translation(&cache_hash) {
                    return Ok(TranslationResult {
                        original_text: text.to_string(),
                        normalized_text,
                        translated_text: cached.translated_text,
                        model_name: model_name.to_string(),
                        latency_ms: start_time.elapsed().as_millis() as u64,
                        cached: true,
                        idioms_detected,
                    });
                }
            }
        }

        // 3. Ensure ONNX sessions loaded
        let threads = options.intra_threads.unwrap_or(self.intra_threads);
        self.ensure_loaded(threads)?;

        let mut guard = self.sessions.lock().map_err(|e| {
            TranslationError::Internal(format!("Failed to acquire sessions lock: {}", e))
        })?;
        let sessions = guard.as_mut().ok_or_else(|| {
            TranslationError::Internal("Sessions not initialized after ensure_loaded".to_string())
        })?;

        // 4. Tokenize input text
        let encoding = sessions
            .tokenizer
            .encode(normalized_text.as_str(), true)
            .map_err(|e| TranslationError::Tokenizer(format!("Tokenizer encode error: {}", e)))?;

        let input_ids_vec: Vec<i64> = encoding.get_ids().iter().map(|&id| id as i64).collect();
        let seq_len = input_ids_vec.len();
        let attention_mask_vec: Vec<i64> = vec![1i64; seq_len];

        // 5. Encoder forward pass
        let encoder_inputs = ort::inputs![
            "input_ids" => TensorRef::from_array_view(([1, seq_len], input_ids_vec.as_slice()))
                .map_err(|e| TranslationError::Ort(format!("Encoder input tensor error: {}", e)))?,
            "attention_mask" => TensorRef::from_array_view(([1, seq_len], attention_mask_vec.as_slice()))
                .map_err(|e| TranslationError::Ort(format!("Encoder mask tensor error: {}", e)))?,
        ];
        let encoder_outputs = sessions
            .encoder
            .run(encoder_inputs)
            .map_err(|e| TranslationError::Ort(format!("Encoder inference error: {}", e)))?;

        let (hidden_shape, hidden_data) = encoder_outputs["last_hidden_state"]
            .try_extract_tensor::<f32>()
            .map_err(|e| TranslationError::Ort(format!("Failed to extract hidden states: {}", e)))?;
        let enc_hidden_shape = hidden_shape.clone();
        let enc_hidden_vec = hidden_data.to_vec();

        // 6. Decoder Step 0 (Prefill)
        let dec_step0_input_ids = [Self::DECODER_START_TOKEN];
        let step0_inputs = ort::inputs![
            "encoder_attention_mask" => TensorRef::from_array_view(([1, seq_len], attention_mask_vec.as_slice()))
                .map_err(|e| TranslationError::Ort(format!("Step 0 mask error: {}", e)))?,
            "input_ids" => TensorRef::from_array_view(([1, 1], dec_step0_input_ids.as_slice()))
                .map_err(|e| TranslationError::Ort(format!("Step 0 input error: {}", e)))?,
            "encoder_hidden_states" => TensorRef::from_array_view((&enc_hidden_shape[..], enc_hidden_vec.as_slice()))
                .map_err(|e| TranslationError::Ort(format!("Step 0 hidden tensor error: {}", e)))?,
        ];
        let step0_outputs = sessions
            .decoder_step0
            .run(step0_inputs)
            .map_err(|e| TranslationError::Ort(format!("Decoder step 0 inference error: {}", e)))?;

        let (_logits_shape, logits_slice) = step0_outputs["logits"]
            .try_extract_tensor::<f32>()
            .map_err(|e| TranslationError::Ort(format!("Failed to extract step 0 logits: {}", e)))?;
        let last_token_logits = &logits_slice[logits_slice.len() - Self::VOCAB_SIZE..];

        let mut best_id = 0;
        let mut best_val = f32::NEG_INFINITY;
        for (id, &val) in last_token_logits.iter().enumerate() {
            if val > best_val {
                best_val = val;
                best_id = id;
            }
        }

        let mut generated_tokens = Vec::new();
        let next_token_id = best_id as i64;
        if next_token_id == Self::EOS_TOKEN {
            return Ok(TranslationResult {
                original_text: text.to_string(),
                normalized_text,
                translated_text: String::new(),
                model_name: model_name.to_string(),
                latency_ms: start_time.elapsed().as_millis() as u64,
                cached: false,
                idioms_detected,
            });
        }
        generated_tokens.push(best_id as u32);

        // Store past encoder keys/values
        let mut past_keys_encoder: Vec<(Shape, Vec<f32>)> = Vec::with_capacity(Self::NUM_LAYERS);
        let mut past_values_encoder: Vec<(Shape, Vec<f32>)> = Vec::with_capacity(Self::NUM_LAYERS);
        let mut past_keys_decoder: Vec<(Shape, Vec<f32>)> = Vec::with_capacity(Self::NUM_LAYERS);
        let mut past_values_decoder: Vec<(Shape, Vec<f32>)> = Vec::with_capacity(Self::NUM_LAYERS);

        for i in 0..Self::NUM_LAYERS {
            let (ek_shape, ek_data) = step0_outputs[format!("present.{}.encoder.key", i).as_str()]
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract ek error: {}", e)))?;
            let (ev_shape, ev_data) = step0_outputs[format!("present.{}.encoder.value", i).as_str()]
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract ev error: {}", e)))?;
            let (dk_shape, dk_data) = step0_outputs[format!("present.{}.decoder.key", i).as_str()]
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract dk error: {}", e)))?;
            let (dv_shape, dv_data) = step0_outputs[format!("present.{}.decoder.value", i).as_str()]
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract dv error: {}", e)))?;

            past_keys_encoder.push((ek_shape.clone(), ek_data.to_vec()));
            past_values_encoder.push((ev_shape.clone(), ev_data.to_vec()));
            past_keys_decoder.push((dk_shape.clone(), dk_data.to_vec()));
            past_values_decoder.push((dv_shape.clone(), dv_data.to_vec()));
        }

        let mut current_token_id = next_token_id;
        let max_tokens = options.max_tokens.unwrap_or(128);

        // 7. Autoregressive Loop with decoder_with_past (steps 1..max_tokens)
        for _step in 1..max_tokens {
            let dec_input_ids = [current_token_id];
            let mut past_inputs = ort::inputs![
                "encoder_attention_mask" => TensorRef::from_array_view(([1, seq_len], attention_mask_vec.as_slice()))
                    .map_err(|e| TranslationError::Ort(format!("Past mask tensor error: {}", e)))?,
                "input_ids" => TensorRef::from_array_view(([1, 1], dec_input_ids.as_slice()))
                    .map_err(|e| TranslationError::Ort(format!("Past input tensor error: {}", e)))?,
            ];

            for i in 0..Self::NUM_LAYERS {
                past_inputs.push((
                    format!("past_key_values.{}.decoder.key", i).into(),
                    TensorRef::from_array_view((&past_keys_decoder[i].0[..], past_keys_decoder[i].1.as_slice()))
                        .map_err(|e| TranslationError::Ort(format!("Past dk tensor error: {}", e)))?
                        .into(),
                ));
                past_inputs.push((
                    format!("past_key_values.{}.decoder.value", i).into(),
                    TensorRef::from_array_view((&past_values_decoder[i].0[..], past_values_decoder[i].1.as_slice()))
                        .map_err(|e| TranslationError::Ort(format!("Past dv tensor error: {}", e)))?
                        .into(),
                ));
                past_inputs.push((
                    format!("past_key_values.{}.encoder.key", i).into(),
                    TensorRef::from_array_view((&past_keys_encoder[i].0[..], past_keys_encoder[i].1.as_slice()))
                        .map_err(|e| TranslationError::Ort(format!("Past ek tensor error: {}", e)))?
                        .into(),
                ));
                past_inputs.push((
                    format!("past_key_values.{}.encoder.value", i).into(),
                    TensorRef::from_array_view((&past_values_encoder[i].0[..], past_values_encoder[i].1.as_slice()))
                        .map_err(|e| TranslationError::Ort(format!("Past ev tensor error: {}", e)))?
                        .into(),
                ));
            }

            let step_outputs = sessions
                .decoder_past
                .run(past_inputs)
                .map_err(|e| TranslationError::Ort(format!("Decoder with past step error: {}", e)))?;

            let (_logits_shape, logits_slice) = step_outputs["logits"]
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract step logits error: {}", e)))?;
            let last_token_logits = &logits_slice[logits_slice.len() - Self::VOCAB_SIZE..];

            let mut best_id = 0;
            let mut best_val = f32::NEG_INFINITY;
            for (id, &val) in last_token_logits.iter().enumerate() {
                if val > best_val {
                    best_val = val;
                    best_id = id;
                }
            }

            let next_token_id = best_id as i64;
            if next_token_id == Self::EOS_TOKEN {
                break;
            }

            generated_tokens.push(best_id as u32);
            current_token_id = next_token_id;

            // Update decoder KV cache
            for i in 0..Self::NUM_LAYERS {
                let (dk_shape, dk_data) = step_outputs[format!("present.{}.decoder.key", i).as_str()]
                    .try_extract_tensor::<f32>()
                    .map_err(|e| TranslationError::Ort(format!("Extract next dk error: {}", e)))?;
                let (dv_shape, dv_data) = step_outputs[format!("present.{}.decoder.value", i).as_str()]
                    .try_extract_tensor::<f32>()
                    .map_err(|e| TranslationError::Ort(format!("Extract next dv error: {}", e)))?;

                past_keys_decoder[i] = (dk_shape.clone(), dk_data.to_vec());
                past_values_decoder[i] = (dv_shape.clone(), dv_data.to_vec());
            }
        }

        let decoded = sessions
            .tokenizer
            .decode(&generated_tokens, true)
            .map_err(|e| TranslationError::Tokenizer(format!("Tokenizer decode error: {}", e)))?;

        let translated_text = decoded.trim().to_string();
        let latency_ms = start_time.elapsed().as_millis() as u64;

        // 8. Write to SQLite cache
        if use_cache {
            if let Some(ref db) = self.database {
                let cached_entry = CachedTranslation {
                    source_hash: cache_hash,
                    source_text: normalized_text.clone(),
                    translated_text: translated_text.clone(),
                    model_name: model_name.to_string(),
                    metadata: None,
                    created_at: chrono::Utc::now().to_rfc3339(),
                };
                let _ = db.save_translation(&cached_entry);
            }
        }

        Ok(TranslationResult {
            original_text: text.to_string(),
            normalized_text,
            translated_text,
            model_name: model_name.to_string(),
            latency_ms,
            cached: false,
            idioms_detected,
        })
    }

    fn preload(&self) -> Result<(), TranslationError> {
        self.preload()
    }
}

/// Lightweight mock translation engine for fast automated unit tests without requiring ONNX models.
#[derive(Debug, Default)]
pub struct MockTranslationEngine {
    normalizer: TranslationNormalizer,
}

impl MockTranslationEngine {
    pub fn new() -> Self {
        Self {
            normalizer: TranslationNormalizer::new(),
        }
    }
}

impl TranslationEngine for MockTranslationEngine {
    fn translate(
        &self,
        text: &str,
        options: &TranslationOptions,
    ) -> Result<TranslationResult, TranslationError> {
        let trimmed = text.trim();
        let idioms = self.normalizer.detect_idioms(trimmed);
        let normalized = if options.adapt_ielts_idioms.unwrap_or(true) {
            self.normalizer.adapt_for_translation(trimmed)
        } else if options.normalize_spoken_reductions.unwrap_or(true) {
            self.normalizer.normalize_spoken(trimmed)
        } else {
            trimmed.to_string()
        };

        // Deterministic mock translation based on rules
        let translated = match normalized.as_str() {
            "Hello world!" => "Chào thế giới!",
            "I want to go home." => "Tôi muốn về nhà.",
            "I want to tell you about my hometown." => "Tôi muốn kể cho bạn về quê hương tôi.",
            "It is very easy." => "Nó rất dễ dàng.",
            "Ultimately, hard work pays off." => "Suy cho cùng, làm việc chăm chỉ sẽ được đền đáp.",
            "Never going to give you up, never going to let you down." => {
                "Không bao giờ bỏ rơi bạn, không bao giờ làm bạn thất vọng."
            }
            s => &format!("[VI]: {}", s),
        };

        Ok(TranslationResult {
            original_text: text.to_string(),
            normalized_text: normalized,
            translated_text: translated.to_string(),
            model_name: options.model.clone().unwrap_or_else(|| "mock-en-vi".to_string()),
            latency_ms: 1,
            cached: false,
            idioms_detected: idioms,
        })
    }
}

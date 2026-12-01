use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use ort::{
    environment::Environment,
    session::{builder::GraphOptimizationLevel, Session},
    value::{Shape, TensorRef},
};
use sha2::{Digest, Sha256};
use tokenizers::Tokenizer;

use crate::errors::TranslationError;
use crate::models::translation::{CachedTranslation, TranslationOptions, TranslationResult};
use crate::storage::Database;
use crate::translation::normalizer::TranslationNormalizer;

/// Process-wide singleton ONNX Runtime environment.
/// `ort` v2 allows only one `Environment` per process; keeping it in a `OnceLock`
/// guarantees safe model `unload()` + reload and multi-engine instantiation.
/// Process-wide ORT environment. Stored as `Mutex<Option<_>>` (instead of a `OnceLock` holding
/// a `Result`) so a transient init failure (e.g. dylib not yet extracted, AV scanner lock)
/// is retried on the next call rather than cached forever.
static ORT_ENV: Mutex<Option<Environment>> = Mutex::new(None);

/// Maximum encoder input length. MarianMT/OPUS-MT has 512 positional embeddings; capping at
/// 510 keeps headroom so overly long inputs never index past the embedding table.
pub(crate) const MAX_ENCODER_TOKENS: usize = 510;

/// Returns the cached value in `slot`, or runs `init` and caches it only on success.
pub(crate) fn get_or_init_retryable<T: Clone, E>(
    slot: &Mutex<Option<T>>,
    init: impl FnOnce() -> Result<T, E>,
) -> Result<T, E> {
    let mut guard = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(value) = guard.as_ref() {
        return Ok(value.clone());
    }
    let value = init()?;
    *guard = Some(value.clone());
    Ok(value)
}

/// Truncates encoder input ids to `MAX_ENCODER_TOKENS`, keeping the trailing EOS token
/// when the original sequence was EOS-terminated.
pub(crate) fn cap_encoder_tokens(mut ids: Vec<i64>) -> Vec<i64> {
    if ids.len() <= MAX_ENCODER_TOKENS {
        return ids;
    }
    let ended_with_eos = ids.last() == Some(&OpusMtEngine::EOS_TOKEN);
    ids.truncate(MAX_ENCODER_TOKENS);
    if ended_with_eos {
        if let Some(last) = ids.last_mut() {
            *last = OpusMtEngine::EOS_TOKEN;
        }
    }
    ids
}

pub(crate) fn get_ort_environment() -> Result<Environment, TranslationError> {
    get_or_init_retryable(&ORT_ENV, || {
        ort::init()
            .build()
            .map_err(|e| TranslationError::Ort(format!("Failed to init ORT environment: {}", e)))
    })
}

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

/// Decoded sequence diagnostics returned by a single neural inference pass.
struct DecodedPass {
    text: String,
    stopped_by_eos: bool,
    hit_cycle_guard: bool,
}

/// Production English → Vietnamese machine translation engine powered by
/// quantized OPUS-MT INT8 weights via ONNX Runtime (`ort`).
pub struct OpusMtEngine {
    models_dir: PathBuf,
    sessions: Arc<Mutex<Option<OpusSessions>>>,
    normalizer: TranslationNormalizer,
    database: Option<Arc<Database>>,
    intra_threads: usize,
    num_beams: usize,
}

impl OpusMtEngine {
    const DEFAULT_MODEL_NAME: &'static str = "opus-mt-en-vi-int8";
    const CACHE_SCHEMA_VERSION: &'static str = "v3";
    const DEFAULT_NUM_BEAMS: usize = 3;
    const LENGTH_PENALTY: f32 = 0.8;
    const DECODER_START_TOKEN: i64 = 53684; // <pad>
    const PAD_TOKEN: usize = 53684;         // <pad> (bad_words_ids in config.json)
    const UNK_TOKEN: usize = 1;             // <unk>
    const EOS_TOKEN: i64 = 0;               // </s>
    const NUM_LAYERS: usize = 6;
    const VOCAB_SIZE: usize = 53685;
    const REPETITION_PENALTY: f32 = 1.18;
    const REPETITION_WINDOW: usize = 12;

    const PAST_DECODER_KEY_NAMES: [&'static str; Self::NUM_LAYERS] = [
        "past_key_values.0.decoder.key",
        "past_key_values.1.decoder.key",
        "past_key_values.2.decoder.key",
        "past_key_values.3.decoder.key",
        "past_key_values.4.decoder.key",
        "past_key_values.5.decoder.key",
    ];
    const PAST_DECODER_VALUE_NAMES: [&'static str; Self::NUM_LAYERS] = [
        "past_key_values.0.decoder.value",
        "past_key_values.1.decoder.value",
        "past_key_values.2.decoder.value",
        "past_key_values.3.decoder.value",
        "past_key_values.4.decoder.value",
        "past_key_values.5.decoder.value",
    ];
    const PAST_ENCODER_KEY_NAMES: [&'static str; Self::NUM_LAYERS] = [
        "past_key_values.0.encoder.key",
        "past_key_values.1.encoder.key",
        "past_key_values.2.encoder.key",
        "past_key_values.3.encoder.key",
        "past_key_values.4.encoder.key",
        "past_key_values.5.encoder.key",
    ];
    const PAST_ENCODER_VALUE_NAMES: [&'static str; Self::NUM_LAYERS] = [
        "past_key_values.0.encoder.value",
        "past_key_values.1.encoder.value",
        "past_key_values.2.encoder.value",
        "past_key_values.3.encoder.value",
        "past_key_values.4.encoder.value",
        "past_key_values.5.encoder.value",
    ];
    const PRESENT_DECODER_KEY_NAMES: [&'static str; Self::NUM_LAYERS] = [
        "present.0.decoder.key",
        "present.1.decoder.key",
        "present.2.decoder.key",
        "present.3.decoder.key",
        "present.4.decoder.key",
        "present.5.decoder.key",
    ];
    const PRESENT_DECODER_VALUE_NAMES: [&'static str; Self::NUM_LAYERS] = [
        "present.0.decoder.value",
        "present.1.decoder.value",
        "present.2.decoder.value",
        "present.3.decoder.value",
        "present.4.decoder.value",
        "present.5.decoder.value",
    ];
    const PRESENT_ENCODER_KEY_NAMES: [&'static str; Self::NUM_LAYERS] = [
        "present.0.encoder.key",
        "present.1.encoder.key",
        "present.2.encoder.key",
        "present.3.encoder.key",
        "present.4.encoder.key",
        "present.5.encoder.key",
    ];
    const PRESENT_ENCODER_VALUE_NAMES: [&'static str; Self::NUM_LAYERS] = [
        "present.0.encoder.value",
        "present.1.encoder.value",
        "present.2.encoder.value",
        "present.3.encoder.value",
        "present.4.encoder.value",
        "present.5.encoder.value",
    ];

    /// Creates an uninitialized (lazy-loading) OPUS-MT translation engine.
    pub fn new<P: AsRef<Path>>(models_dir: P) -> Self {
        Self {
            models_dir: models_dir.as_ref().to_path_buf(),
            sessions: Arc::new(Mutex::new(None)),
            normalizer: TranslationNormalizer::new(),
            database: None,
            intra_threads: 2,
            num_beams: Self::DEFAULT_NUM_BEAMS,
        }
    }

    /// Sets the intra-operator thread limit (recommended: 2 for best CPU quality/latency balance).
    pub fn with_threads(mut self, threads: usize) -> Self {
        self.intra_threads = threads.clamp(1, 4);
        self
    }

    /// Sets the beam width used for neural decoding (default: 4 per model config).
    pub fn with_beams(mut self, beams: usize) -> Self {
        self.num_beams = beams.clamp(1, 6);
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
        self.lock_and_ensure_loaded(intra_threads).map(|_| ())
    }

    /// Acquires the sessions lock and lazily loads the sessions while holding it, returning
    /// the held guard. Callers that run inference MUST use this guard instead of calling
    /// `ensure_loaded()` and re-locking, which would let a concurrent `unload()` slip in
    /// between the two lock acquisitions (TOCTOU).
    fn lock_and_ensure_loaded(
        &self,
        intra_threads: usize,
    ) -> Result<MutexGuard<'_, Option<OpusSessions>>, TranslationError> {
        let mut guard = self.sessions.lock().map_err(|e| {
            TranslationError::Internal(format!("Failed to acquire sessions lock: {}", e))
        })?;

        if guard.is_some() {
            return Ok(guard);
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

        let env = get_ort_environment()?;
        let threads = intra_threads.clamp(1, 4);

        let build_session = |path: &Path, label: &str| -> Result<Session, TranslationError> {
            Session::builder(&env)
                .map_err(|e| TranslationError::Ort(format!("Session builder error: {}", e)))?
                .with_optimization_level(GraphOptimizationLevel::Level3)
                .map_err(|e| TranslationError::Ort(format!("Optimization level error: {}", e)))?
                .with_intra_threads(threads)
                .map_err(|e| TranslationError::Ort(format!("Thread configuration error: {}", e)))?
                .commit_from_file(path)
                .map_err(|e| TranslationError::Ort(format!("Failed to load {} ONNX: {}", label, e)))
        };

        let encoder = build_session(&encoder_path, "encoder")?;
        let decoder_step0 = build_session(&decoder_step0_path, "decoder step 0")?;
        let decoder_past = build_session(&decoder_past_path, "decoder with past")?;

        *guard = Some(OpusSessions {
            encoder,
            decoder_step0,
            decoder_past,
            tokenizer,
        });

        Ok(guard)
    }

    /// Computes a deterministic SHA256 cache key for source text and model name.
    pub fn compute_cache_hash(text: &str, model_name: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(model_name.as_bytes());
        hasher.update(b":");
        hasher.update(text.trim().as_bytes());
        format!("{:x}", hasher.finalize())
    }

    /// Runs batched beam search (or greedy when `num_beams <= 1`) on raw `input_text`.
    #[cfg(test)]
    pub(crate) fn decode_raw_with_beams(
        &self,
        input_text: &str,
        num_beams: usize,
        max_tokens_opt: Option<usize>,
    ) -> Result<(String, usize), TranslationError> {
        let mut guard = self.lock_and_ensure_loaded(self.intra_threads)?;
        let sessions = guard.as_mut().ok_or_else(|| {
            TranslationError::Internal("Sessions not initialized".to_string())
        })?;
        if num_beams <= 1 {
            let pass = Self::decode_raw(sessions, input_text, max_tokens_opt)?;
            let wc = pass.text.split_whitespace().count();
            return Ok((pass.text, wc));
        }
        let pass = Self::decode_beam(sessions, input_text, num_beams, max_tokens_opt)?;
        let wc = pass.text.split_whitespace().count();
        Ok((pass.text, wc))
    }

    /// Batched beam-search decoder (`batch_size = active_beams` per ONNX Runtime step).
    fn decode_beam(
        sessions: &mut OpusSessions,
        input_text: &str,
        num_beams: usize,
        max_tokens_opt: Option<usize>,
    ) -> Result<DecodedPass, TranslationError> {
        let num_beams = num_beams.clamp(1, 6);
        let encoding = sessions
            .tokenizer
            .encode(input_text, true)
            .map_err(|e| TranslationError::Tokenizer(format!("Tokenizer encode error: {}", e)))?;

        let input_ids_vec: Vec<i64> =
            cap_encoder_tokens(encoding.get_ids().iter().map(|&id| id as i64).collect());
        let seq_len = input_ids_vec.len();
        if seq_len == 0 {
            return Ok(DecodedPass {
                text: String::new(),
                stopped_by_eos: true,
                hit_cycle_guard: false,
            });
        }
        let attention_mask_vec: Vec<i64> = vec![1i64; seq_len];

        // 1. Encoder forward pass (batch = 1)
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

        let (hidden_shape, hidden_data) = encoder_outputs
            .get("last_hidden_state")
            .ok_or_else(|| TranslationError::Ort("Missing encoder output 'last_hidden_state'".to_string()))?
            .try_extract_tensor::<f32>()
            .map_err(|e| TranslationError::Ort(format!("Failed to extract hidden states: {}", e)))?;
        let enc_hidden_shape = hidden_shape.clone();
        let enc_hidden_vec = hidden_data.to_vec();
        drop(encoder_outputs);

        // 2. Decoder Step 0 (Prefill, batch = 1)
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

        let (_logits_shape, logits_slice) = step0_outputs
            .get("logits")
            .ok_or_else(|| TranslationError::Ort("Missing decoder step 0 output 'logits'".to_string()))?
            .try_extract_tensor::<f32>()
            .map_err(|e| TranslationError::Ort(format!("Failed to extract step 0 logits: {}", e)))?;
        let last_logits = extract_last_logits(logits_slice, Self::VOCAB_SIZE, "beam step 0")?;
        let step0_top = top_k_log_probs(last_logits, &[], &sessions.tokenizer, false, num_beams);

        if step0_top.is_empty() {
            return Ok(DecodedPass {
                text: String::new(),
                stopped_by_eos: true,
                hit_cycle_guard: false,
            });
        }

        // Extract encoder KV (shape [1, 8, seq_len, 64]) and initial decoder KV (shape [1, 8, 1, 64])
        let mut base_ek: Vec<Vec<f32>> = Vec::with_capacity(Self::NUM_LAYERS);
        let mut base_ev: Vec<Vec<f32>> = Vec::with_capacity(Self::NUM_LAYERS);
        let mut base_dk: Vec<Vec<f32>> = Vec::with_capacity(Self::NUM_LAYERS);
        let mut base_dv: Vec<Vec<f32>> = Vec::with_capacity(Self::NUM_LAYERS);
        let mut enc_kv_dims = [0usize; 4];
        let mut dec_kv_dims = [0usize; 4];

        for i in 0..Self::NUM_LAYERS {
            let ek_name = Self::PRESENT_ENCODER_KEY_NAMES[i];
            let ev_name = Self::PRESENT_ENCODER_VALUE_NAMES[i];
            let dk_name = Self::PRESENT_DECODER_KEY_NAMES[i];
            let dv_name = Self::PRESENT_DECODER_VALUE_NAMES[i];

            let (ek_shape, ek_data) = step0_outputs
                .get(ek_name)
                .ok_or_else(|| TranslationError::Ort(format!("Missing ONNX output '{}'", ek_name)))?
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract ek error: {}", e)))?;
            let (_ev_shape, ev_data) = step0_outputs
                .get(ev_name)
                .ok_or_else(|| TranslationError::Ort(format!("Missing ONNX output '{}'", ev_name)))?
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract ev error: {}", e)))?;
            let (dk_shape, dk_data) = step0_outputs
                .get(dk_name)
                .ok_or_else(|| TranslationError::Ort(format!("Missing ONNX output '{}'", dk_name)))?
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract dk error: {}", e)))?;
            let (_dv_shape, dv_data) = step0_outputs
                .get(dv_name)
                .ok_or_else(|| TranslationError::Ort(format!("Missing ONNX output '{}'", dv_name)))?
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract dv error: {}", e)))?;

            if i == 0 {
                if ek_shape.len() < 4 || dk_shape.len() < 4 {
                    return Err(TranslationError::Ort(format!(
                        "Unexpected KV cache rank (ek={}, dk={})",
                        ek_shape.len(),
                        dk_shape.len()
                    )));
                }
                for d in 0..4 {
                    enc_kv_dims[d] = usize::try_from(ek_shape[d]).map_err(|_| {
                        TranslationError::Ort(format!("Negative encoder KV dim: {}", ek_shape[d]))
                    })?;
                    dec_kv_dims[d] = usize::try_from(dk_shape[d]).map_err(|_| {
                        TranslationError::Ort(format!("Negative decoder KV dim: {}", dk_shape[d]))
                    })?;
                }
            }
            base_ek.push(ek_data.to_vec());
            base_ev.push(ev_data.to_vec());
            base_dk.push(dk_data.to_vec());
            base_dv.push(dv_data.to_vec());
        }
        drop(step0_outputs);

        let b0 = step0_top.len();
        let mut active_tokens: Vec<Vec<u32>> = step0_top.iter().map(|&(id, _)| vec![id]).collect();
        let mut active_scores: Vec<f32> = step0_top.iter().map(|&(_, lp)| lp).collect();
        let mut finished: Vec<(Vec<u32>, f32)> = Vec::new();

        // Tile encoder KV and initial decoder KV across active beams [B, heads, len, head_dim]
        let mut batched_attn = Vec::with_capacity(b0 * seq_len);
        for _ in 0..b0 {
            batched_attn.extend_from_slice(&attention_mask_vec);
        }
        let mut batched_ek: Vec<Vec<f32>> = Vec::with_capacity(Self::NUM_LAYERS);
        let mut batched_ev: Vec<Vec<f32>> = Vec::with_capacity(Self::NUM_LAYERS);
        let mut batched_dk: Vec<Vec<f32>> = Vec::with_capacity(Self::NUM_LAYERS);
        let mut batched_dv: Vec<Vec<f32>> = Vec::with_capacity(Self::NUM_LAYERS);

        for i in 0..Self::NUM_LAYERS {
            let mut ek_buf = Vec::with_capacity(b0 * base_ek[i].len());
            let mut ev_buf = Vec::with_capacity(b0 * base_ev[i].len());
            let mut dk_buf = Vec::with_capacity(b0 * base_dk[i].len());
            let mut dv_buf = Vec::with_capacity(b0 * base_dv[i].len());
            for _ in 0..b0 {
                ek_buf.extend_from_slice(&base_ek[i]);
                ev_buf.extend_from_slice(&base_ev[i]);
                dk_buf.extend_from_slice(&base_dk[i]);
                dv_buf.extend_from_slice(&base_dv[i]);
            }
            batched_ek.push(ek_buf);
            batched_ev.push(ev_buf);
            batched_dk.push(dk_buf);
            batched_dv.push(dv_buf);
        }

        let requested_max = max_tokens_opt.unwrap_or(128).clamp(4, 256);
        let proportional_cap = (seq_len.saturating_mul(3) + 8).max(14);
        let max_steps = requested_max.min(proportional_cap);
        let enc_beam_stride = enc_kv_dims[1] * enc_kv_dims[2] * enc_kv_dims[3];
        let mut past_dec_len = dec_kv_dims[2];
        let mut hit_cycle_guard = false;
        let mut first_eos_step: Option<usize> = None;

        for step in 1..max_steps {
            let b = active_tokens.len();
            if b == 0 {
                break;
            }

            let dec_input_ids: Vec<i64> = active_tokens
                .iter()
                .map(|toks| {
                    toks.last()
                        .copied()
                        .map(|id| id as i64)
                        .ok_or_else(|| TranslationError::Internal("Active beam has no tokens".to_string()))
                })
                .collect::<Result<Vec<_>, _>>()?;

            let attn_slice = batched_attn.get(..b * seq_len).ok_or_else(|| {
                TranslationError::Ort(format!(
                    "Beam attention mask slice out of bounds (b={}, seq_len={}, buf={})",
                    b,
                    seq_len,
                    batched_attn.len()
                ))
            })?;

            let mut past_inputs = ort::inputs![
                "encoder_attention_mask" => TensorRef::from_array_view(([b, seq_len], attn_slice))
                    .map_err(|e| TranslationError::Ort(format!("Beam past mask error: {}", e)))?,
                "input_ids" => TensorRef::from_array_view(([b, 1], dec_input_ids.as_slice()))
                    .map_err(|e| TranslationError::Ort(format!("Beam past input error: {}", e)))?,
            ];

            let dk_shape = [b, dec_kv_dims[1], past_dec_len, dec_kv_dims[3]];
            let ek_shape = [b, enc_kv_dims[1], enc_kv_dims[2], enc_kv_dims[3]];
            let ek_slice_len = b.saturating_mul(enc_beam_stride);
            for i in 0..Self::NUM_LAYERS {
                let ek_slice = batched_ek[i].get(..ek_slice_len).ok_or_else(|| {
                    TranslationError::Ort(format!("Beam encoder key slice out of bounds for layer {}", i))
                })?;
                let ev_slice = batched_ev[i].get(..ek_slice_len).ok_or_else(|| {
                    TranslationError::Ort(format!("Beam encoder value slice out of bounds for layer {}", i))
                })?;
                past_inputs.push((
                    Self::PAST_DECODER_KEY_NAMES[i].into(),
                    TensorRef::from_array_view((dk_shape, batched_dk[i].as_slice()))
                        .map_err(|e| TranslationError::Ort(format!("Beam dk tensor error: {}", e)))?
                        .into(),
                ));
                past_inputs.push((
                    Self::PAST_DECODER_VALUE_NAMES[i].into(),
                    TensorRef::from_array_view((dk_shape, batched_dv[i].as_slice()))
                        .map_err(|e| TranslationError::Ort(format!("Beam dv tensor error: {}", e)))?
                        .into(),
                ));
                past_inputs.push((
                    Self::PAST_ENCODER_KEY_NAMES[i].into(),
                    TensorRef::from_array_view((ek_shape, ek_slice))
                        .map_err(|e| TranslationError::Ort(format!("Beam ek tensor error: {}", e)))?
                        .into(),
                ));
                past_inputs.push((
                    Self::PAST_ENCODER_VALUE_NAMES[i].into(),
                    TensorRef::from_array_view((ek_shape, ev_slice))
                        .map_err(|e| TranslationError::Ort(format!("Beam ev tensor error: {}", e)))?
                        .into(),
                ));
            }

            let step_outputs = sessions
                .decoder_past
                .run(past_inputs)
                .map_err(|e| TranslationError::Ort(format!("Beam decoder step error: {}", e)))?;

            let (_ls, logits_slice) = step_outputs
                .get("logits")
                .ok_or_else(|| TranslationError::Ort("Missing beam decoder output 'logits'".to_string()))?
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Beam extract logits error: {}", e)))?;

            // Gather top candidates per active beam
            let mut all_candidates: Vec<(f32, usize, u32)> = Vec::with_capacity(b * num_beams * 2);
            for beam_idx in 0..b {
                let row_start = beam_idx.checked_mul(Self::VOCAB_SIZE).ok_or_else(|| {
                    TranslationError::Ort("Beam logits offset overflow".to_string())
                })?;
                let row_logits =
                    extract_logits_row(logits_slice, row_start, Self::VOCAB_SIZE, "beam step")?;
                let local_top = top_k_log_probs(
                    row_logits,
                    &active_tokens[beam_idx],
                    &sessions.tokenizer,
                    true,
                    num_beams * 2,
                );
                for (tok_id, lp) in local_top {
                    all_candidates.push((active_scores[beam_idx] + lp, beam_idx, tok_id));
                }
            }

            all_candidates.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));

            let mut next_tokens: Vec<Vec<u32>> = Vec::with_capacity(num_beams);
            let mut next_scores: Vec<f32> = Vec::with_capacity(num_beams);
            let mut parent_indices: Vec<usize> = Vec::with_capacity(num_beams);

            for (rank, &(score, beam_idx, tok_id)) in all_candidates.iter().enumerate() {
                if tok_id == Self::EOS_TOKEN as u32 {
                    // Only treat EOS as a completed hypothesis if it ranked within top 2*num_beams
                    // (and actually among competitive beams: rank < num_beams * 2)
                    if rank < num_beams * 2 {
                        first_eos_step.get_or_insert(step);
                        finished.push((active_tokens[beam_idx].clone(), score));
                    }
                    continue;
                }
                if next_tokens.len() < num_beams {
                    let mut seq = active_tokens[beam_idx].clone();
                    seq.push(tok_id);
                    if let Some(trim_len) = detect_repeating_cycle(&seq) {
                        seq.truncate(trim_len);
                        finished.push((seq, score - 5.0));
                        hit_cycle_guard = true;
                        continue;
                    }
                    next_tokens.push(seq);
                    next_scores.push(score);
                    parent_indices.push(beam_idx);
                }
                if next_tokens.len() >= num_beams && finished.len() >= num_beams {
                    break;
                }
            }

            let best_finished_raw = finished
                .iter()
                .map(|f| f.1)
                .fold(f32::NEG_INFINITY, f32::max);
            let best_active_raw = next_scores.first().copied().unwrap_or(f32::NEG_INFINITY);
            let eos_plateau_reached = first_eos_step.is_some_and(|s0| {
                step.saturating_sub(s0) >= 3
                    || (step.saturating_sub(s0) >= 2 && best_active_raw <= best_finished_raw)
            });

            if finished.len() >= num_beams || eos_plateau_reached || next_tokens.is_empty() {
                break;
            }

            // Reorder present decoder KV cache according to selected parent_indices
            let new_dec_len = past_dec_len + 1;
            let dec_beam_stride = dec_kv_dims[1] * new_dec_len * dec_kv_dims[3];
            let b_next = parent_indices.len();

            for i in 0..Self::NUM_LAYERS {
                let dk_name = Self::PRESENT_DECODER_KEY_NAMES[i];
                let dv_name = Self::PRESENT_DECODER_VALUE_NAMES[i];
                let (_dk_s, dk_data) = step_outputs
                    .get(dk_name)
                    .ok_or_else(|| TranslationError::Ort(format!("Missing ONNX output '{}'", dk_name)))?
                    .try_extract_tensor::<f32>()
                    .map_err(|e| TranslationError::Ort(format!("Beam extract next dk error: {}", e)))?;
                let (_dv_s, dv_data) = step_outputs
                    .get(dv_name)
                    .ok_or_else(|| TranslationError::Ort(format!("Missing ONNX output '{}'", dv_name)))?
                    .try_extract_tensor::<f32>()
                    .map_err(|e| TranslationError::Ort(format!("Beam extract next dv error: {}", e)))?;

                let mut next_dk = Vec::with_capacity(b_next * dec_beam_stride);
                let mut next_dv = Vec::with_capacity(b_next * dec_beam_stride);
                for &p_idx in &parent_indices {
                    let start = p_idx.checked_mul(dec_beam_stride).ok_or_else(|| {
                        TranslationError::Ort("Beam KV stride overflow".to_string())
                    })?;
                    let end = start.checked_add(dec_beam_stride).ok_or_else(|| {
                        TranslationError::Ort("Beam KV slice overflow".to_string())
                    })?;
                    let dk_chunk = dk_data.get(start..end).ok_or_else(|| {
                        TranslationError::Ort(format!("Beam dk tensor too short for layer {}", i))
                    })?;
                    let dv_chunk = dv_data.get(start..end).ok_or_else(|| {
                        TranslationError::Ort(format!("Beam dv tensor too short for layer {}", i))
                    })?;
                    next_dk.extend_from_slice(dk_chunk);
                    next_dv.extend_from_slice(dv_chunk);
                }
                batched_dk[i] = next_dk;
                batched_dv[i] = next_dv;
            }

            past_dec_len = new_dec_len;
            active_tokens = next_tokens;
            active_scores = next_scores;
        }

        // Choose best beam using GNMT length normalization ((5 + len)/6)^alpha so
        // short greetings aren't chopped and long rambling paths cannot outscore crisp outputs.
        let best_tokens = if !finished.is_empty() {
            finished.sort_by(|a, b| {
                let sa = a.1 / ((5.0 + a.0.len().max(1) as f32) / 6.0).powf(Self::LENGTH_PENALTY);
                let sb = b.1 / ((5.0 + b.0.len().max(1) as f32) / 6.0).powf(Self::LENGTH_PENALTY);
                sb.partial_cmp(&sa).unwrap_or(std::cmp::Ordering::Equal)
            });
            finished[0].0.clone()
        } else if !active_tokens.is_empty() {
            active_tokens[0].clone()
        } else {
            Vec::new()
        };

        let decoded = sessions
            .tokenizer
            .decode(&best_tokens, true)
            .map_err(|e| TranslationError::Tokenizer(format!("Tokenizer decode error: {}", e)))?;

        Ok(DecodedPass {
            text: tidy_decoded_quotes(decoded.trim()),
            stopped_by_eos: !finished.is_empty(),
            hit_cycle_guard,
        })
    }

    /// Dispatches decoding through batched beam search (when `num_beams > 1`) or greedy.
    fn decode_best(
        sessions: &mut OpusSessions,
        input_text: &str,
        num_beams: usize,
        max_tokens_opt: Option<usize>,
    ) -> Result<DecodedPass, TranslationError> {
        if num_beams <= 1 {
            Self::decode_raw(sessions, input_text, max_tokens_opt)
        } else {
            Self::decode_beam(sessions, input_text, num_beams, max_tokens_opt)
        }
    }

    /// Runs encoder + autoregressive KV-cached decoding with repetition, cycle,
    /// bad-word, and proportional max-length safeguards.
    fn decode_raw(
        sessions: &mut OpusSessions,
        input_text: &str,
        max_tokens_opt: Option<usize>,
    ) -> Result<DecodedPass, TranslationError> {
        let encoding = sessions
            .tokenizer
            .encode(input_text, true)
            .map_err(|e| TranslationError::Tokenizer(format!("Tokenizer encode error: {}", e)))?;

        let input_ids_vec: Vec<i64> =
            cap_encoder_tokens(encoding.get_ids().iter().map(|&id| id as i64).collect());
        let seq_len = input_ids_vec.len();
        if seq_len == 0 {
            return Ok(DecodedPass {
                text: String::new(),
                stopped_by_eos: true,
                hit_cycle_guard: false,
            });
        }
        let attention_mask_vec: Vec<i64> = vec![1i64; seq_len];

        // Encoder forward pass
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

        let (hidden_shape, hidden_data) = encoder_outputs
            .get("last_hidden_state")
            .ok_or_else(|| TranslationError::Ort("Missing encoder output 'last_hidden_state'".to_string()))?
            .try_extract_tensor::<f32>()
            .map_err(|e| TranslationError::Ort(format!("Failed to extract hidden states: {}", e)))?;
        let enc_hidden_shape = hidden_shape.clone();
        let enc_hidden_vec = hidden_data.to_vec();
        drop(encoder_outputs);

        // Decoder Step 0 (Prefill)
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

        let (_logits_shape, logits_slice) = step0_outputs
            .get("logits")
            .ok_or_else(|| TranslationError::Ort("Missing decoder step 0 output 'logits'".to_string()))?
            .try_extract_tensor::<f32>()
            .map_err(|e| TranslationError::Ort(format!("Failed to extract step 0 logits: {}", e)))?;
        let last_token_logits = extract_last_logits(logits_slice, Self::VOCAB_SIZE, "greedy step 0")?;

        let best_id = select_next_token(last_token_logits, &[], &sessions.tokenizer);
        let next_token_id = best_id as i64;
        if next_token_id == Self::EOS_TOKEN {
            return Ok(DecodedPass {
                text: String::new(),
                stopped_by_eos: true,
                hit_cycle_guard: false,
            });
        }

        let mut generated_tokens = vec![best_id as u32];

        // Store past encoder and decoder keys/values
        let mut past_keys_encoder: Vec<(Shape, Vec<f32>)> = Vec::with_capacity(Self::NUM_LAYERS);
        let mut past_values_encoder: Vec<(Shape, Vec<f32>)> = Vec::with_capacity(Self::NUM_LAYERS);
        let mut past_keys_decoder: Vec<(Shape, Vec<f32>)> = Vec::with_capacity(Self::NUM_LAYERS);
        let mut past_values_decoder: Vec<(Shape, Vec<f32>)> = Vec::with_capacity(Self::NUM_LAYERS);

        for i in 0..Self::NUM_LAYERS {
            let ek_name = Self::PRESENT_ENCODER_KEY_NAMES[i];
            let ev_name = Self::PRESENT_ENCODER_VALUE_NAMES[i];
            let dk_name = Self::PRESENT_DECODER_KEY_NAMES[i];
            let dv_name = Self::PRESENT_DECODER_VALUE_NAMES[i];

            let (ek_shape, ek_data) = step0_outputs
                .get(ek_name)
                .ok_or_else(|| TranslationError::Ort(format!("Missing ONNX output '{}'", ek_name)))?
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract ek error: {}", e)))?;
            let (ev_shape, ev_data) = step0_outputs
                .get(ev_name)
                .ok_or_else(|| TranslationError::Ort(format!("Missing ONNX output '{}'", ev_name)))?
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract ev error: {}", e)))?;
            let (dk_shape, dk_data) = step0_outputs
                .get(dk_name)
                .ok_or_else(|| TranslationError::Ort(format!("Missing ONNX output '{}'", dk_name)))?
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract dk error: {}", e)))?;
            let (dv_shape, dv_data) = step0_outputs
                .get(dv_name)
                .ok_or_else(|| TranslationError::Ort(format!("Missing ONNX output '{}'", dv_name)))?
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract dv error: {}", e)))?;

            past_keys_encoder.push((ek_shape.clone(), ek_data.to_vec()));
            past_values_encoder.push((ev_shape.clone(), ev_data.to_vec()));
            past_keys_decoder.push((dk_shape.clone(), dk_data.to_vec()));
            past_values_decoder.push((dv_shape.clone(), dv_data.to_vec()));
        }
        drop(step0_outputs);

        let mut current_token_id = next_token_id;
        // Cap max steps proportionally to input token length so short inputs never burn 128 steps.
        let requested_max = max_tokens_opt.unwrap_or(128).clamp(4, 256);
        let proportional_cap = (seq_len.saturating_mul(4) + 8).max(16);
        let max_steps = requested_max.min(proportional_cap);

        let mut stopped_by_eos = false;
        let mut hit_cycle_guard = false;

        // Autoregressive Loop with decoder_with_past (steps 1..max_steps)
        for _step in 1..max_steps {
            let dec_input_ids = [current_token_id];
            let mut past_inputs = ort::inputs![
                "encoder_attention_mask" => TensorRef::from_array_view(([1, seq_len], attention_mask_vec.as_slice()))
                    .map_err(|e| TranslationError::Ort(format!("Past mask tensor error: {}", e)))?,
                "input_ids" => TensorRef::from_array_view(([1, 1], dec_input_ids.as_slice()))
                    .map_err(|e| TranslationError::Ort(format!("Past input tensor error: {}", e)))?,
            ];

            for i in 0..Self::NUM_LAYERS {
                past_inputs.push((
                    Self::PAST_DECODER_KEY_NAMES[i].into(),
                    TensorRef::from_array_view((&past_keys_decoder[i].0[..], past_keys_decoder[i].1.as_slice()))
                        .map_err(|e| TranslationError::Ort(format!("Past dk tensor error: {}", e)))?
                        .into(),
                ));
                past_inputs.push((
                    Self::PAST_DECODER_VALUE_NAMES[i].into(),
                    TensorRef::from_array_view((&past_values_decoder[i].0[..], past_values_decoder[i].1.as_slice()))
                        .map_err(|e| TranslationError::Ort(format!("Past dv tensor error: {}", e)))?
                        .into(),
                ));
                past_inputs.push((
                    Self::PAST_ENCODER_KEY_NAMES[i].into(),
                    TensorRef::from_array_view((&past_keys_encoder[i].0[..], past_keys_encoder[i].1.as_slice()))
                        .map_err(|e| TranslationError::Ort(format!("Past ek tensor error: {}", e)))?
                        .into(),
                ));
                past_inputs.push((
                    Self::PAST_ENCODER_VALUE_NAMES[i].into(),
                    TensorRef::from_array_view((&past_values_encoder[i].0[..], past_values_encoder[i].1.as_slice()))
                        .map_err(|e| TranslationError::Ort(format!("Past ev tensor error: {}", e)))?
                        .into(),
                ));
            }

            let step_outputs = sessions
                .decoder_past
                .run(past_inputs)
                .map_err(|e| TranslationError::Ort(format!("Decoder with past step error: {}", e)))?;

            let (_logits_shape, logits_slice) = step_outputs
                .get("logits")
                .ok_or_else(|| TranslationError::Ort("Missing decoder step output 'logits'".to_string()))?
                .try_extract_tensor::<f32>()
                .map_err(|e| TranslationError::Ort(format!("Extract step logits error: {}", e)))?;
            let last_token_logits = extract_last_logits(logits_slice, Self::VOCAB_SIZE, "greedy step")?;

            let best_id = select_next_token(last_token_logits, &generated_tokens, &sessions.tokenizer);
            let next_token_id = best_id as i64;
            if next_token_id == Self::EOS_TOKEN {
                stopped_by_eos = true;
                break;
            }

            generated_tokens.push(best_id as u32);
            if let Some(trim_len) = detect_repeating_cycle(&generated_tokens) {
                generated_tokens.truncate(trim_len);
                hit_cycle_guard = true;
                break;
            }

            current_token_id = next_token_id;

            // Update decoder KV cache
            for i in 0..Self::NUM_LAYERS {
                let dk_name = Self::PRESENT_DECODER_KEY_NAMES[i];
                let dv_name = Self::PRESENT_DECODER_VALUE_NAMES[i];
                let (dk_shape, dk_data) = step_outputs
                    .get(dk_name)
                    .ok_or_else(|| TranslationError::Ort(format!("Missing ONNX output '{}'", dk_name)))?
                    .try_extract_tensor::<f32>()
                    .map_err(|e| TranslationError::Ort(format!("Extract next dk error: {}", e)))?;
                let (dv_shape, dv_data) = step_outputs
                    .get(dv_name)
                    .ok_or_else(|| TranslationError::Ort(format!("Missing ONNX output '{}'", dv_name)))?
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

        Ok(DecodedPass {
            text: tidy_decoded_quotes(decoded.trim()),
            stopped_by_eos,
            hit_cycle_guard,
        })
    }

    /// Translates conditioned input text, handling quotes, acronyms, multi-sentence
    /// splitting, unpunctuated ASR run-on clauses, single words, and fallback recovery.
    fn translate_conditioned(
        sessions: &mut OpusSessions,
        normalized_text: &str,
        num_beams: usize,
        max_tokens_opt: Option<usize>,
    ) -> Result<String, TranslationError> {
        let (outer_quotes, core) = unwrap_outer_quotes(normalized_text);
        if core.is_empty() {
            return Ok(normalized_text.to_string());
        }

        // Preserve non-lexical numbers/symbols and all-caps acronyms (e.g., "IELTS", "UK", "CPU")
        // rather than letting OPUS-MT hallucinate acronyms into random words.
        if is_literal_or_acronym(core) {
            return Ok(rewrap_outer_quotes(core, outer_quotes));
        }

        let segments = split_translation_segments(core);
        if segments.len() > 1 {
            let mut translated_parts = Vec::with_capacity(segments.len());
            for seg in segments {
                let part = Self::translate_single_segment(sessions, &seg, num_beams, max_tokens_opt)?;
                if !part.trim().is_empty() {
                    translated_parts.push(part);
                }
            }
            let joined = translated_parts.join(" ");
            let final_core = if joined.trim().is_empty() {
                core.to_string()
            } else {
                joined
            };
            return Ok(rewrap_outer_quotes(&final_core, outer_quotes));
        }

        let single_seg = segments.into_iter().next().unwrap_or_else(|| core.to_string());
        let translated_core =
            Self::translate_single_segment(sessions, &single_seg, num_beams, max_tokens_opt)?;

        let final_core = if translated_core.trim().is_empty() {
            core.to_string()
        } else {
            translated_core
        };

        Ok(rewrap_outer_quotes(&final_core, outer_quotes))
    }

    fn translate_single_segment(
        sessions: &mut OpusSessions,
        core: &str,
        num_beams: usize,
        max_tokens_opt: Option<usize>,
    ) -> Result<String, TranslationError> {
        let word_count = core.split_whitespace().count();
        let has_terminal_punct = ends_with_sentence_punct(core);

        if word_count == 1 {
            translate_single_word(sessions, core, num_beams, max_tokens_opt)
        } else if word_count <= 4 && !has_terminal_punct {
            translate_short_fragment(sessions, core, word_count, num_beams, max_tokens_opt)
        } else {
            let conditioned = prepare_sentence_for_tokenizer(core);
            // Adaptive beam search: keep fast greedy (~1s) on multi-word sentences (>= 5 words)
            // where beam=4 adds 6x latency for near-identical results, reserving multi-beam for
            // short <= 4 word greetings/phrases or degenerate greedy outputs.
            let primary_beams = if word_count <= 4 { num_beams } else { 1 };
            let pass = Self::decode_best(sessions, &conditioned, primary_beams, max_tokens_opt)?;
            if is_degenerate_output(&pass, word_count <= 5) {
                if word_count <= 5 {
                    translate_with_carrier(sessions, core, num_beams, max_tokens_opt)
                } else if primary_beams == 1 && num_beams > 1 {
                    let retry =
                        Self::decode_best(sessions, &conditioned, num_beams, max_tokens_opt)?;
                    if !is_degenerate_output(&retry, false) {
                        return Ok(retry.text);
                    }
                    if !has_terminal_punct {
                        let punctuated = format!("{}.", conditioned);
                        let punct_retry =
                            Self::decode_best(sessions, &punctuated, num_beams, max_tokens_opt)?;
                        if !is_degenerate_output(&punct_retry, false) {
                            return Ok(punct_retry
                                .text
                                .trim_end_matches('.')
                                .trim()
                                .to_string());
                        }
                    }
                    Ok(if pass.text.trim().is_empty() {
                        retry.text
                    } else {
                        pass.text
                    })
                } else {
                    Ok(pass.text)
                }
            } else {
                Ok(pass.text)
            }
        }
    }
}

fn extract_last_logits<'a>(
    logits_slice: &'a [f32],
    vocab_size: usize,
    context: &str,
) -> Result<&'a [f32], TranslationError> {
    let start = logits_slice.len().checked_sub(vocab_size).ok_or_else(|| {
        TranslationError::Ort(format!(
            "{}: logits slice shorter than vocab size (len={}, vocab={})",
            context,
            logits_slice.len(),
            vocab_size
        ))
    })?;
    Ok(&logits_slice[start..])
}

fn extract_logits_row<'a>(
    logits_slice: &'a [f32],
    offset: usize,
    vocab_size: usize,
    context: &str,
) -> Result<&'a [f32], TranslationError> {
    let end = offset.checked_add(vocab_size).ok_or_else(|| {
        TranslationError::Ort(format!("{}: logits offset overflow", context))
    })?;
    logits_slice.get(offset..end).ok_or_else(|| {
        TranslationError::Ort(format!(
            "{}: logits row out of bounds (len={}, needed {}..{})",
            context,
            logits_slice.len(),
            offset,
            end
        ))
    })
}

/// Applies bad-word suppression, consecutive repeat blocking, 3-gram blocking,
/// and windowed repetition penalty, then computes exact top-K log-probabilities
/// in O(V) without allocating or sorting the full 53k vocabulary.
fn top_k_log_probs(
    logits: &[f32],
    generated: &[u32],
    tokenizer: &Tokenizer,
    allow_eos: bool,
    k: usize,
) -> Vec<(u32, f32)> {
    let last_tok = generated.last().copied();
    let mut banned_3gram: Vec<u32> = Vec::new();
    if generated.len() >= 2 {
        let tail = &generated[generated.len() - 2..];
        for win in generated.windows(3) {
            if win[0] == tail[0] && win[1] == tail[1] {
                banned_3gram.push(win[2]);
            }
        }
    }

    let recent_start = generated.len().saturating_sub(OpusMtEngine::REPETITION_WINDOW);
    let recent = &generated[recent_start..];

    let mut raw_max = f32::NEG_INFINITY;
    for &v in logits {
        if v > raw_max {
            raw_max = v;
        }
    }
    if !raw_max.is_finite() {
        return Vec::new();
    }

    // Collect candidates within 24 nats of raw_max (exp(-24) ≈ 3.8e-11),
    // which yields ~5..80 tokens while avoiding 53,685 exp() calls and full-vocab sort.
    let collect_candidates = |threshold: f32| -> (f32, Vec<(u32, f32)>) {
        let mut adj_max = f32::NEG_INFINITY;
        let mut cands: Vec<(u32, f32)> = Vec::with_capacity(64);
        for (id, &val) in logits.iter().enumerate() {
            if val < threshold {
                continue;
            }
            if id == OpusMtEngine::PAD_TOKEN || id == OpusMtEngine::UNK_TOKEN {
                continue;
            }
            if !allow_eos && id == OpusMtEngine::EOS_TOKEN as usize {
                continue;
            }
            let uid = id as u32;
            if last_tok == Some(uid) && !is_digit_token(tokenizer, uid) {
                continue;
            }
            if banned_3gram.contains(&uid) {
                continue;
            }

            let mut score = val;
            if id != OpusMtEngine::EOS_TOKEN as usize
                && recent.contains(&uid)
                && !is_punctuation_token(tokenizer, uid)
            {
                score = if score > 0.0 {
                    score / OpusMtEngine::REPETITION_PENALTY
                } else {
                    score * OpusMtEngine::REPETITION_PENALTY
                };
            }
            if score > adj_max {
                adj_max = score;
            }
            cands.push((uid, score));
        }
        (adj_max, cands)
    };

    let (mut adj_max, mut cands) = collect_candidates(raw_max - 24.0);
    if cands.len() < k {
        (adj_max, cands) = collect_candidates(f32::NEG_INFINITY);
    }
    if !adj_max.is_finite() || cands.is_empty() {
        return Vec::new();
    }

    let sum_exp: f32 = cands.iter().map(|&(_, s)| (s - adj_max).exp()).sum();
    let log_z = adj_max + sum_exp.ln();

    for item in &mut cands {
        item.1 -= log_z;
    }
    cands.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    cands.truncate(k);
    cands
}

/// Selects the next token ID from logits while enforcing `bad_words_ids` (`<pad>`, `<unk>`),
/// suppressing immediate token repetitions (except pure ASCII digits), blocking repeated 3-grams,
/// and applying a mild windowed repetition penalty.
fn select_next_token(logits: &[f32], generated: &[u32], tokenizer: &Tokenizer) -> usize {
    let last_tok = generated.last().copied();
    let mut banned_3gram: Vec<u32> = Vec::new();
    if generated.len() >= 2 {
        let tail = &generated[generated.len() - 2..];
        for win in generated.windows(3) {
            if win[0] == tail[0] && win[1] == tail[1] {
                banned_3gram.push(win[2]);
            }
        }
    }

    let recent_start = generated.len().saturating_sub(OpusMtEngine::REPETITION_WINDOW);
    let recent = &generated[recent_start..];

    let mut best_id = 0usize;
    let mut best_score = f32::NEG_INFINITY;

    for (id, &val) in logits.iter().enumerate() {
        if id == OpusMtEngine::PAD_TOKEN || id == OpusMtEngine::UNK_TOKEN {
            continue;
        }
        let uid = id as u32;

        if last_tok == Some(uid) && !is_digit_token(tokenizer, uid) {
            continue;
        }
        if banned_3gram.contains(&uid) {
            continue;
        }

        let mut score = val;
        if id != OpusMtEngine::EOS_TOKEN as usize
            && recent.contains(&uid)
            && !is_punctuation_token(tokenizer, uid)
        {
            score = if score > 0.0 {
                score / OpusMtEngine::REPETITION_PENALTY
            } else {
                score * OpusMtEngine::REPETITION_PENALTY
            };
        }

        if score > best_score {
            best_score = score;
            best_id = id;
        }
    }

    best_id
}

fn is_digit_token(tokenizer: &Tokenizer, id: u32) -> bool {
    tokenizer
        .id_to_token(id)
        .map(|tok| {
            let clean = tok.trim_start_matches('\u{2581}');
            !clean.is_empty() && clean.chars().all(|c| c.is_ascii_digit())
        })
        .unwrap_or(false)
}

fn is_punctuation_token(tokenizer: &Tokenizer, id: u32) -> bool {
    tokenizer
        .id_to_token(id)
        .map(|tok| {
            let clean = tok.trim_start_matches('\u{2581}');
            !clean.is_empty() && clean.chars().all(|c| c.is_ascii_punctuation())
        })
        .unwrap_or(false)
}

/// Detects repeating 2-token or 3-token cycles at the tail of `tokens` and returns
/// the truncated length keeping only the first occurrence if a cycle is detected.
pub(crate) fn detect_repeating_cycle(tokens: &[u32]) -> Option<usize> {
    let len = tokens.len();
    for period in [2usize, 3, 4] {
        if len >= period * 3
            && tokens[len - period..len] == tokens[len - 2 * period..len - period]
            && tokens[len - 2 * period..len - period] == tokens[len - 3 * period..len - 2 * period]
        {
            return Some(len - 2 * period);
        }
    }
    None
}

fn is_degenerate_output(pass: &DecodedPass, require_eos: bool) -> bool {
    let text = pass.text.trim();
    if text.is_empty() || pass.hit_cycle_guard || (require_eos && !pass.stopped_by_eos) {
        return true;
    }
    if !text.chars().any(|c| c.is_alphabetic()) {
        return true;
    }
    has_cached_repetition_or_spam(text)
}

pub(crate) fn unwrap_outer_quotes(text: &str) -> (Option<(char, char)>, &str) {
    let trimmed = text.trim();
    let pairs = [('"', '"'), ('\'', '\''), ('\u{201C}', '\u{201D}'), ('\u{2018}', '\u{2019}')];
    for &(open, close) in &pairs {
        if let Some(rest) = trimmed.strip_prefix(open) {
            if let Some(inner) = rest.strip_suffix(close) {
                let inner_trimmed = inner.trim();
                // Guard against mismatched nested quotes like `"a" and "b"`
                if !inner_trimmed.contains(open) && !inner_trimmed.contains(close) {
                    return (Some((open, close)), inner_trimmed);
                }
            }
        }
    }
    (None, trimmed)
}

fn rewrap_outer_quotes(text: &str, outer: Option<(char, char)>) -> String {
    match outer {
        Some((open, close)) => format!("{}{}{}", open, text, close),
        None => text.to_string(),
    }
}

/// Inserts spaces around inline double quotes so `WhitespaceSplit` + `Metaspace`
/// tokenizes quoted words using standard `▁word` entries rather than shattering them.
pub(crate) fn space_inline_quotes(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 8);
    let chars: Vec<char> = text.chars().collect();
    for (idx, &ch) in chars.iter().enumerate() {
        let is_double_quote = matches!(ch, '"' | '\u{201C}' | '\u{201D}');
        if is_double_quote {
            if idx > 0 && !chars[idx - 1].is_whitespace() {
                out.push(' ');
            }
            out.push('"');
            if idx + 1 < chars.len() && !chars[idx + 1].is_whitespace() {
                out.push(' ');
            }
        } else {
            out.push(ch);
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Cleans extra spaces inside quotation marks introduced during tokenizer conditioning.
pub(crate) fn tidy_decoded_quotes(text: &str) -> String {
    let mut result = text.to_string();
    for &(open, close) in &[('"', '"'), ('\u{201C}', '\u{201D}')] {
        // Normalize `" word "` -> `"word"` when paired around a span
        let mut out = String::with_capacity(result.len());
        let chars: Vec<char> = result.chars().collect();
        let mut inside = false;
        let mut i = 0;
        while i < chars.len() {
            let ch = chars[i];
            if ch == open && !inside {
                inside = true;
                out.push(ch);
                while i + 1 < chars.len() && chars[i + 1] == ' ' {
                    i += 1;
                }
            } else if ch == close && inside {
                while out.ends_with(' ') {
                    out.pop();
                }
                inside = false;
                out.push(ch);
            } else {
                out.push(ch);
            }
            i += 1;
        }
        result = out;
    }
    result.trim().to_string()
}

pub(crate) fn is_literal_or_acronym(core: &str) -> bool {
    if !core.chars().any(|c| c.is_alphabetic()) {
        return true;
    }
    if core.split_whitespace().count() != 1 {
        return false;
    }
    let clean = core.trim_matches(|c: char| !c.is_alphanumeric());
    if clean.len() < 2 {
        return false;
    }
    let all_upper_alnum = clean
        .chars()
        .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        && clean.chars().any(|c| c.is_ascii_uppercase());
    if !all_upper_alnum {
        return false;
    }
    const SHOUT_WORDS: &[&str] = &[
        "OK", "NO", "YES", "HI", "BYE", "STOP", "HELP", "HELLO", "THANKS", "SORRY", "PLEASE",
        "GO", "RUN", "EAT", "WALK", "TALK", "READ", "BOOK", "WORK", "PLAY", "GOOD",
    ];
    !SHOUT_WORDS.contains(&clean)
}

fn ends_with_sentence_punct(text: &str) -> bool {
    let trimmed = text.trim_end();
    trimmed.ends_with('.') || trimmed.ends_with('!') || trimmed.ends_with('?')
}

fn capitalize_first_ascii(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        None => String::new(),
        Some(first) if first.is_ascii_lowercase() => {
            format!("{}{}", first.to_ascii_uppercase(), chars.as_str())
        }
        Some(first) => format!("{}{}", first, chars.as_str()),
    }
}

fn lowercase_first_ascii(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        None => String::new(),
        Some(first) if first.is_ascii_uppercase() => {
            format!("{}{}", first.to_ascii_lowercase(), chars.as_str())
        }
        Some(first) => format!("{}{}", first, chars.as_str()),
    }
}

fn expand_short_contractions(text: &str) -> String {
    const CONTRACTIONS: &[(&str, &str)] = &[
        ("i'm", "I am"),
        ("you're", "you are"),
        ("we're", "we are"),
        ("they're", "they are"),
        ("don't", "do not"),
        ("doesn't", "does not"),
        ("didn't", "did not"),
        ("can't", "cannot"),
        ("won't", "will not"),
        ("isn't", "is not"),
        ("aren't", "are not"),
    ];

    let mut out = Vec::new();
    for raw in text.split_whitespace() {
        let trimmed_end = raw.trim_end_matches(|c: char| matches!(c, '.' | ',' | '!' | '?'));
        let suffix = &raw[trimmed_end.len()..];
        let lower = trimmed_end.to_ascii_lowercase();
        if let Some((_, expanded)) = CONTRACTIONS.iter().find(|&&(k, _)| k == lower) {
            let cased = if trimmed_end
                .chars()
                .next()
                .map_or(false, |c| c.is_ascii_uppercase())
            {
                capitalize_first_ascii(expanded)
            } else {
                (*expanded).to_string()
            };
            out.push(format!("{}{}", cased, suffix));
        } else {
            out.push(raw.to_string());
        }
    }
    out.join(" ")
}

fn prepare_sentence_for_tokenizer(text: &str) -> String {
    let spaced = space_inline_quotes(text);
    capitalize_first_ascii(&spaced)
}

fn is_standalone_interjection(word_lower: &str) -> bool {
    matches!(
        word_lower,
        "hello"
            | "hi"
            | "hey"
            | "bye"
            | "goodbye"
            | "yes"
            | "no"
            | "thanks"
            | "sorry"
            | "please"
            | "okay"
            | "ok"
            | "great"
            | "sure"
            | "fine"
    )
}

fn looks_like_clause_or_greeting(phrase_lower: &str) -> bool {
    const CLAUSE_STARTERS: &[&str] = &[
        "i ", "you ", "he ", "she ", "it ", "we ", "they ", "there ", "this ", "that ",
        "these ", "those ", "what ", "who ", "where ", "when ", "why ", "how ", "please ",
        "let ", "come on", "hi ", "hello ", "hey ", "good morning", "good afternoon",
        "good evening", "good night", "thank you", "hello world",
    ];
    CLAUSE_STARTERS.iter().any(|&p| phrase_lower.starts_with(p))
}

fn translate_single_word(
    sessions: &mut OpusSessions,
    core: &str,
    num_beams: usize,
    max_tokens_opt: Option<usize>,
) -> Result<String, TranslationError> {
    let had_period = core.ends_with('.');
    let had_excl = core.ends_with('!');
    let had_q = core.ends_with('?');
    let clean = core.trim_end_matches(|c: char| matches!(c, '.' | ',' | '!' | '?' | ';' | ':'));
    if clean.is_empty() {
        return Ok(core.to_string());
    }

    let lower = clean.to_ascii_lowercase();
    if is_standalone_interjection(&lower) {
        let punct = if had_q { "?" } else { "!" };
        let prompt = format!("{}{}", capitalize_first_ascii(&lower), punct);
        let pass = OpusMtEngine::decode_best(sessions, &prompt, num_beams, max_tokens_opt)?;
        if !is_degenerate_output(&pass, true) {
            let mut res = pass.text;
            if !had_excl && !had_q {
                res = res.trim_end_matches(|c: char| matches!(c, '!' | '.')).to_string();
                if had_period && !res.is_empty() {
                    res.push('.');
                }
            }
            return Ok(match_initial_case(clean, &res));
        }
    }

    let mut translated = translate_with_carrier(sessions, &lower, num_beams, max_tokens_opt)?;
    if had_period && !translated.ends_with('.') {
        translated.push('.');
    } else if had_excl && !translated.ends_with('!') {
        translated.push('!');
    } else if had_q && !translated.ends_with('?') {
        translated.push('?');
    }
    Ok(match_initial_case(clean, &translated))
}

fn translate_short_fragment(
    sessions: &mut OpusSessions,
    core: &str,
    word_count: usize,
    num_beams: usize,
    max_tokens_opt: Option<usize>,
) -> Result<String, TranslationError> {
    let expanded = expand_short_contractions(core);
    let lower = expanded.to_ascii_lowercase();

    if word_count >= 4 || looks_like_clause_or_greeting(&lower) {
        let prompt = format!("{}.", prepare_sentence_for_tokenizer(&expanded));
        let pass = OpusMtEngine::decode_best(sessions, &prompt, num_beams, max_tokens_opt)?;
        if !is_degenerate_output(&pass, true) {
            let stripped = pass.text.trim_end_matches('.').trim().to_string();
            if !stripped.is_empty() {
                return Ok(stripped);
            }
        }
    }

    translate_with_carrier(
        sessions,
        &lowercase_first_ascii(&expanded),
        num_beams,
        max_tokens_opt,
    )
}

/// Wraps isolated words and short non-clause phrases in neutral sentence carriers
/// (`"For example, {x}."` -> `"It means {x}."` -> `"It is about {x}."` -> direct fallback),
/// using fast greedy decoding primary with beam fallback and rejecting placeholder/acronyms.
fn translate_with_carrier(
    sessions: &mut OpusSessions,
    fragment: &str,
    num_beams: usize,
    max_tokens_opt: Option<usize>,
) -> Result<String, TranslationError> {
    let clean_fragment = space_inline_quotes(
        fragment.trim_end_matches(|c: char| matches!(c, '.' | ',' | '!' | '?' | ';' | ':')),
    );
    let beam_fallback = num_beams.clamp(1, 2);

    const EX_PREFIXES: &[&str] = &[
        "ví dụ như là",
        "ví dụ như",
        "ví dụ",
        "chẳng hạn như là",
        "chẳng hạn như",
        "chẳng hạn",
        "như là",
    ];

    let ex_prompt = format!("For example, {}.", clean_fragment);
    let ex_pass = OpusMtEngine::decode_best(sessions, &ex_prompt, 1, max_tokens_opt)?;
    if !is_degenerate_output(&ex_pass, true) {
        if let Some(extracted) = strip_carrier_prefix(&ex_pass.text, EX_PREFIXES) {
            let cleaned = strip_carrier_artifacts(&clean_fragment, &extracted);
            if !is_suspicious_carrier_extraction(&clean_fragment, &cleaned) {
                return Ok(cleaned);
            }
        }
    }

    const MEANS_PREFIXES: &[&str] = &[
        "điều đó có nghĩa là",
        "nó có nghĩa là",
        "nó nghĩa là",
        "có nghĩa là",
        "nghĩa là",
    ];

    let means_prompt = format!("It means {}.", clean_fragment);
    let means_pass = OpusMtEngine::decode_best(sessions, &means_prompt, 1, max_tokens_opt)?;
    if !is_degenerate_output(&means_pass, true) {
        if let Some(extracted) = strip_carrier_prefix(&means_pass.text, MEANS_PREFIXES) {
            let cleaned = strip_carrier_artifacts(&clean_fragment, &extracted);
            if !is_suspicious_carrier_extraction(&clean_fragment, &cleaned) {
                return Ok(cleaned);
            }
        }
    }

    const ABOUT_PREFIXES: &[&str] = &[
        "đó là về việc",
        "mà là về việc",
        "nó là về việc",
        "đó là về",
        "mà là về",
        "nó là về",
        "điều đó là về",
    ];

    let about_prompt = format!("It is about {}.", clean_fragment);
    let about_pass = OpusMtEngine::decode_best(sessions, &about_prompt, 1, max_tokens_opt)?;
    if !is_degenerate_output(&about_pass, true) {
        if let Some(extracted) = strip_carrier_prefix(&about_pass.text, ABOUT_PREFIXES) {
            let cleaned = strip_carrier_artifacts(&clean_fragment, &extracted);
            if !is_suspicious_carrier_extraction(&clean_fragment, &cleaned) {
                return Ok(cleaned);
            }
        }
    }

    // Direct beam fallback if all fast carrier passes were rejected or incomplete
    let direct_pass =
        OpusMtEngine::decode_best(sessions, &clean_fragment, beam_fallback, max_tokens_opt)?;
    if !is_degenerate_output(&direct_pass, true) {
        let cleaned = strip_carrier_artifacts(&clean_fragment, direct_pass.text.trim_end_matches('.').trim());
        if !cleaned.is_empty() && !is_suspicious_carrier_extraction(&clean_fragment, &cleaned) {
            return Ok(cleaned);
        }
    }

    let fallback_prompt = format!("{}.", capitalize_first_ascii(&clean_fragment));
    let fallback_pass =
        OpusMtEngine::decode_best(sessions, &fallback_prompt, 1, max_tokens_opt)?;
    Ok(strip_carrier_artifacts(
        &clean_fragment,
        fallback_pass.text.trim_end_matches('.').trim(),
    ))
}

fn strip_carrier_artifacts(source_fragment: &str, candidate: &str) -> String {
    let mut s = candidate.trim();
    if !source_fragment.trim_start().starts_with(|c| matches!(c, '-' | '–' | '•')) {
        s = s.trim_start_matches(|c: char| matches!(c, '-' | '–' | '•' | ' '));
    }
    let src_lower = source_fragment.trim().to_ascii_lowercase();
    let is_imperative_src = src_lower.starts_with("please ")
        || src_lower.starts_with("let's ")
        || src_lower.starts_with("let ")
        || src_lower.starts_with("don't ")
        || src_lower.starts_with("do not ");
    if !is_imperative_src {
        let lower = s.to_lowercase();
        if lower.starts_with("hãy ") {
            let prefix_chars = "hãy ".chars().count();
            let byte_offset = s
                .char_indices()
                .nth(prefix_chars)
                .map(|(idx, _)| idx)
                .unwrap_or(s.len());
            let trimmed_rest = s[byte_offset..].trim();
            if trimmed_rest.chars().any(|c| c.is_alphabetic()) {
                return trimmed_rest.to_string();
            }
        }
    }
    s.to_string()
}

pub(crate) fn strip_carrier_prefix(decoded: &str, prefixes: &[&str]) -> Option<String> {
    let trimmed = decoded.trim().trim_end_matches('.').trim();
    let lower = trimmed.to_lowercase();
    for &prefix in prefixes {
        if lower.starts_with(prefix) {
            let prefix_chars = prefix.chars().count();
            let byte_end = trimmed
                .char_indices()
                .nth(prefix_chars)
                .map(|(idx, _)| idx)
                .unwrap_or(trimmed.len());
            let after_prefix = &trimmed[byte_end..];
            // Require a word/punctuation boundary immediately after the prefix so
            // "ví dụ như" doesn't split "ví dụ như là" into "là".
            let valid_boundary = after_prefix.is_empty()
                || after_prefix.starts_with(|c: char| c.is_whitespace() || matches!(c, ',' | ':'));
            if !valid_boundary {
                continue;
            }
            let rest = after_prefix
                .trim_start_matches(|c: char| matches!(c, ',' | ':' | ' '))
                .trim();
            if !rest.is_empty() && rest.chars().any(|c| c.is_alphabetic()) {
                return Some(tidy_decoded_quotes(rest));
            }
            return None;
        }
    }
    None
}

fn is_suspicious_carrier_extraction(source_fragment: &str, extracted: &str) -> bool {
    let lower = extracted.trim().to_lowercase();
    let src_lower = source_fragment.trim().to_lowercase();

    // Generic deictic placeholders emitted when a carrier ignores the target slot
    if matches!(
        lower.as_str(),
        "vậy" | "thế" | "như vậy" | "như thế" | "gì" | "đó" | "này" | "có thể" | "cái" | "về"
            | "đây"
    ) && !matches!(
        src_lower.as_str(),
        "so" | "that" | "this" | "what" | "maybe" | "here" | "about"
    ) {
        return true;
    }

    // Stray spurious quotes introduced by carrier when input had no quotes
    if !source_fragment.contains('"') && extracted.contains('"') {
        return true;
    }

    // Spurious all-caps acronyms (e.g., "NB", "ITS") not present in the input
    let src_has_upper_acronym = source_fragment
        .split_whitespace()
        .any(|w| w.len() >= 2 && w.chars().all(|c| c.is_ascii_uppercase()));
    if !src_has_upper_acronym
        && extracted.split_whitespace().any(|w| {
            let clean = w.trim_matches(|c: char| !c.is_alphanumeric());
            clean.len() >= 2
                && clean.chars().all(|c| c.is_ascii_uppercase())
                && !matches!(clean, "OK" | "TV" | "AI")
        })
    {
        return true;
    }

    false
}

/// Splits multi-sentence text on real sentence-ending punctuation (protecting abbreviations,
/// decimals, and quoted spans) and segments long unpunctuated ASR run-on dialogues at clear
/// question-tag or conversational turn boundaries so OPUS-MT never drops clauses.
pub(crate) fn split_translation_segments(text: &str) -> Vec<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    // Stage 1: Split on real sentence-ending punctuation (. ! ?)
    let mut punctuated_segments = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = trimmed.chars().collect();
    let mut in_quotes = false;
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        if ch == '"' {
            in_quotes = !in_quotes;
        }
        current.push(ch);

        if !in_quotes && matches!(ch, '.' | '!' | '?') {
            // Keep consecutive punctuation together (e.g. "..." or "?!")
            while i + 1 < chars.len() && matches!(chars[i + 1], '.' | '!' | '?') {
                i += 1;
                current.push(chars[i]);
            }

            let next_non_ws = chars[i + 1..].iter().find(|c| !c.is_whitespace()).copied();
            let has_following_ws = i + 1 < chars.len() && chars[i + 1].is_whitespace();
            let is_decimal = ch == '.'
                && i > 0
                && chars[i - 1].is_ascii_digit()
                && i + 1 < chars.len()
                && chars[i + 1].is_ascii_digit();

            if has_following_ws
                && !is_decimal
                && next_non_ws.is_some()
                && !(ch == '.' && ends_with_abbreviation(&current))
            {
                let seg = current.trim().to_string();
                if !seg.is_empty() {
                    punctuated_segments.push(seg);
                }
                current.clear();
            }
        }
        i += 1;
    }

    let tail = current.trim().to_string();
    if !tail.is_empty() {
        punctuated_segments.push(tail);
    }

    // Stage 2: Split long unpunctuated ASR run-on segments at question tags & turn boundaries
    let mut final_segments = Vec::new();
    for seg in punctuated_segments {
        if ends_with_sentence_punct(&seg) || seg.split_whitespace().count() < 7 {
            final_segments.push(seg);
        } else {
            final_segments.extend(split_unpunctuated_runon(&seg));
        }
    }

    if final_segments.is_empty() {
        vec![trimmed.to_string()]
    } else {
        final_segments
    }
}

fn ends_with_abbreviation(span: &str) -> bool {
    let last_word = span.split_whitespace().last().unwrap_or("");
    let lower = last_word.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "mr." | "mrs." | "ms." | "dr." | "prof." | "sr." | "jr." | "st." | "vs." | "etc."
            | "e.g." | "i.e." | "a.m." | "p.m." | "u.s." | "u.k." | "no." | "fig."
    ) {
        return true;
    }
    // Single-letter initials (e.g. "J.")
    let stem = last_word.trim_end_matches('.');
    stem.len() == 1 && stem.chars().all(|c| c.is_ascii_uppercase())
}

fn split_unpunctuated_runon(segment: &str) -> Vec<String> {
    const TAG_QUESTIONS: &[(&str, &str)] = &[
        ("didn't", "we"),
        ("didn't", "you"),
        ("didn't", "they"),
        ("didn't", "he"),
        ("didn't", "she"),
        ("isn't", "it"),
        ("isn't", "he"),
        ("isn't", "she"),
        ("aren't", "you"),
        ("aren't", "they"),
        ("aren't", "we"),
        ("don't", "you"),
        ("don't", "we"),
        ("don't", "they"),
        ("doesn't", "it"),
        ("won't", "you"),
        ("can't", "we"),
        ("can't", "you"),
        ("wasn't", "it"),
        ("weren't", "they"),
        ("haven't", "you"),
        ("hasn't", "it"),
        ("wouldn't", "you"),
        ("shouldn't", "we"),
    ];

    const CONTRACTED_PRONOUN_STARTERS: &[&str] = &[
        "I'm", "I've", "I'll", "I'd", "We're", "We've", "We'll", "You're", "You've", "You'll",
        "He's", "She's", "They're", "It's", "That's", "There's",
    ];

    const TURN_INTERJECTIONS: &[&str] = &[
        "Hi", "Hello", "Hey", "Okay", "Ok", "Great", "Well", "Sure", "Fine", "Right", "Thanks",
        "Sorry",
    ];

    const REACTION_INTERJECTIONS: &[&str] = &[
        "Okay", "Ok", "Great", "Well", "Sure", "Fine", "Right", "Thanks", "Sorry",
    ];

    const PRONOUN_STARTERS: &[&str] = &["I", "We", "You", "They", "He", "She", "It"];

    const CLAUSE_LINKER_PREV: &[&str] = &[
        "that", "which", "who", "whom", "whose", "because", "when", "where", "while", "if",
        "although", "though", "since", "before", "after", "until", "unless", "as", "so", "but",
        "and", "or", "like", "than", "say", "said", "think", "thought", "know", "knew", "mean",
        "hope", "wish", "sure", "glad", "sorry", "called", "named", "about", "from", "at", "in",
        "on", "to", "for", "of", "with", "the", "a", "an", "my", "your", "his", "her", "our",
        "their", "this", "that", "these", "those", "very", "too", "really", "pretty", "quite",
        "feel", "look", "be", "is", "was", "are", "were", "sounds", "mr", "mrs", "ms", "dr",
        "prof", "section", "part", "page", "test", "question", "questions",
    ];

    let words: Vec<&str> = segment.split_whitespace().collect();
    if words.len() < 7 {
        return vec![segment.to_string()];
    }

    let mut chunks: Vec<String> = Vec::new();
    let mut cur: Vec<&str> = Vec::new();

    for (idx, &word) in words.iter().enumerate() {
        let clean_word = word.trim_matches(|c: char| matches!(c, ',' | ';' | ':'));
        let starts_upper = clean_word
            .chars()
            .next()
            .map_or(false, |c| c.is_ascii_uppercase());

        let mut split_before_here = false;
        let mut finish_as_question = false;

        if idx >= 2 && starts_upper && cur.len() == 1 {
            let cur_clean = cur[0].trim_matches(|c: char| matches!(c, ',' | ';' | ':'));
            if REACTION_INTERJECTIONS.contains(&cur_clean)
                && (PRONOUN_STARTERS.contains(&clean_word)
                    || CONTRACTED_PRONOUN_STARTERS.contains(&clean_word))
            {
                split_before_here = true;
            }
        } else if idx >= 2 && starts_upper && cur.len() >= 2 {
            let prev_clean = cur[cur.len() - 1]
                .trim_matches(|c: char| matches!(c, ',' | ';' | ':'))
                .to_ascii_lowercase();
            let prev2_clean = cur[cur.len() - 2]
                .trim_matches(|c: char| matches!(c, ',' | ';' | ':'))
                .to_ascii_lowercase();

            // 1. After tag question ("... didn't we Come ...")
            if TAG_QUESTIONS
                .iter()
                .any(|&(a, b)| prev2_clean == a && prev_clean == b)
            {
                split_before_here = true;
                finish_as_question = true;
            }
            // 2. Immediately after an interjection ("... Great I ...")
            else if TURN_INTERJECTIONS.iter().any(|&t| {
                cur[cur.len() - 1].trim_matches(|c: char| matches!(c, ',' | ';' | ':')) == t
            }) {
                split_before_here = true;
            }
            // 3. Unambiguous pronoun-contraction turn boundary ("... Jim I'm ...")
            else if CONTRACTED_PRONOUN_STARTERS.contains(&clean_word)
                && !CLAUSE_LINKER_PREV.contains(&prev_clean.as_str())
            {
                split_before_here = true;
            }
            // 4. Standalone greeting/interjection mid-stream ("... room Hi ...", "... in Great I ...")
            else if TURN_INTERJECTIONS.contains(&clean_word)
                && (!CLAUSE_LINKER_PREV.contains(&prev_clean.as_str())
                    || words
                        .get(idx + 1)
                        .map_or(false, |nxt| PRONOUN_STARTERS.contains(&nxt.trim_matches(',')) || CONTRACTED_PRONOUN_STARTERS.contains(&nxt.trim_matches(','))))
            {
                split_before_here = true;
            }
            // 5. Capitalized pronoun/imperative after a non-linker word ("... Peter We ...")
            else if (PRONOUN_STARTERS.contains(&clean_word) || clean_word == "Come")
                && !CLAUSE_LINKER_PREV.contains(&prev_clean.as_str())
            {
                split_before_here = true;
            }
        }

        if split_before_here && !cur.is_empty() {
            let mut text_chunk = cur.join(" ");
            if !ends_with_sentence_punct(&text_chunk) {
                text_chunk.push(if finish_as_question { '?' } else { '.' });
            }
            chunks.push(text_chunk);
            cur.clear();
        }

        cur.push(word);
    }

    if !cur.is_empty() {
        let mut last_chunk = cur.join(" ");
        // If final chunk ends with a tag question (e.g. "didn't we"), terminate with '?'
        if last_chunk.split_whitespace().count() >= 2 {
            let lw: Vec<String> = last_chunk
                .split_whitespace()
                .map(|w| w.trim_matches(',').to_ascii_lowercase())
                .collect();
            let n = lw.len();
            if TAG_QUESTIONS
                .iter()
                .any(|&(a, b)| lw[n - 2] == a && lw[n - 1] == b)
                && !ends_with_sentence_punct(&last_chunk)
            {
                last_chunk.push('?');
            }
        }
        chunks.push(last_chunk);
    }

    chunks
}

/// Returns true if a cached translation row should be invalidated and recomputed
/// (e.g., stale pre-v2 entries from the broken decoder loop or empty/corrupted strings).
pub(crate) fn is_stale_or_corrupted_cache(
    normalized_text: &str,
    cached: &CachedTranslation,
) -> bool {
    let trans = cached.translated_text.trim();
    let (_outer, src_core) = unwrap_outer_quotes(normalized_text);
    if trans.is_empty() && normalized_text.chars().any(|c| c.is_alphanumeric()) {
        return true;
    }
    if normalized_text.chars().any(|c| c.is_alphabetic())
        && !is_literal_or_acronym(src_core)
        && !trans.chars().any(|c| c.is_alphabetic())
    {
        return true;
    }

    // Reject obvious symbol spam or repetition loops at any cache version
    if has_cached_repetition_or_spam(trans) {
        return true;
    }

    if cached.metadata.as_deref() == Some(OpusMtEngine::CACHE_SCHEMA_VERSION) {
        return false;
    }

    // Any older explicit schema tag (e.g., "v2", "v1") is invalidated so stale
    // pre-beam-search entries (such as v2 "hibernation" -> "\"NB\"") auto-refresh.
    if cached.metadata.is_some() {
        return true;
    }

    // Legacy unversioned entries (`metadata == None`): invalidate single-word and
    // short unpunctuated fragments where the v1 engine suffered from collapse/loops,
    // while preserving valid multi-word sentence cache entries for backwards compatibility.
    let word_count = src_core.split_whitespace().count();
    word_count <= 3 && !ends_with_sentence_punct(src_core)
}

/// Shared predicate used by both decode-time degeneracy checks and SQLite cache validation
/// to detect symbol spam (`#`, `@`, `%`, `&`, `♪`, `♫`, `_`) and consecutive token loops
/// (triple single words or 2..=4 word n-gram repeats such as AB-AB).
pub(crate) fn has_cached_repetition_or_spam(text: &str) -> bool {
    let symbol_count = text
        .chars()
        .filter(|c| matches!(c, '#' | '@' | '%' | '&' | '♪' | '♫' | '_'))
        .count();
    if symbol_count >= 2 && symbol_count * 3 >= text.chars().count() {
        return true;
    }

    let tokens: Vec<String> = text
        .split_whitespace()
        .map(|w| w.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase())
        .filter(|w| !w.is_empty())
        .collect();

    if tokens.windows(3).any(|w| w[0] == w[1] && w[1] == w[2]) {
        return true;
    }
    (2..=4).any(|period| {
        tokens
            .windows(period * 2)
            .any(|w| w[..period] == w[period..])
    })
}

fn persist_cache_entry_if_valid(
    db: &Database,
    normalized_text: &str,
    entry: &CachedTranslation,
) -> bool {
    if is_stale_or_corrupted_cache(normalized_text, entry) {
        return false;
    }
    db.save_translation(entry).is_ok()
}

fn match_initial_case(source: &str, target: &str) -> String {
    let src_upper = source
        .chars()
        .next()
        .map_or(false, |c| c.is_uppercase());
    let mut chars = target.chars();
    match chars.next() {
        None => String::new(),
        Some(first) if src_upper => {
            format!("{}{}", first.to_uppercase(), chars.as_str())
        }
        Some(first) => {
            format!("{}{}", first.to_lowercase(), chars.as_str())
        }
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

        // 2. Check SQLite persistent cache (invalidating legacy corrupted/short entries)
        if use_cache {
            if let Some(ref db) = self.database {
                if let Ok(Some(cached)) = db.get_cached_translation(&cache_hash) {
                    if !is_stale_or_corrupted_cache(&normalized_text, &cached) {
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
        }

        // 3. Ensure ONNX sessions loaded
        let threads = options.intra_threads.unwrap_or(self.intra_threads);
        let mut guard = self.lock_and_ensure_loaded(threads)?;
        let sessions = guard.as_mut().ok_or_else(|| {
            TranslationError::Internal("Sessions not initialized after ensure_loaded".to_string())
        })?;

        // 4. Conditioned neural translation (batched beam search + smart chunking)
        let translated_text = Self::translate_conditioned(
            sessions,
            &normalized_text,
            self.num_beams,
            options.max_tokens,
        )?;
        let latency_ms = start_time.elapsed().as_millis() as u64;

        // 5. Write to SQLite cache (tagged with v3 schema marker) only if it passes read validation
        if use_cache {
            if let Some(ref db) = self.database {
                let cached_entry = CachedTranslation {
                    source_hash: cache_hash,
                    source_text: normalized_text.clone(),
                    translated_text: translated_text.clone(),
                    model_name: model_name.to_string(),
                    metadata: Some(Self::CACHE_SCHEMA_VERSION.to_string()),
                    created_at: chrono::Utc::now().to_rfc3339(),
                };
                persist_cache_entry_if_valid(db, &normalized_text, &cached_entry);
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

#[cfg(test)]
mod engine_unit_tests {
    use super::*;

    #[test]
    fn test_retryable_env_init_retries_after_transient_failure_then_caches() {
        let slot: Mutex<Option<u32>> = Mutex::new(None);
        let mut calls = 0u32;

        let first: Result<u32, String> = get_or_init_retryable(&slot, || {
            calls += 1;
            Err("transient dylib load failure".to_string())
        });
        assert!(first.is_err());

        // A failed init must NOT be cached permanently: the next call retries.
        let second: Result<u32, String> = get_or_init_retryable(&slot, || {
            calls += 1;
            Ok(42)
        });
        assert_eq!(second, Ok(42));

        // Once successful, the value is cached and init is not called again.
        let third: Result<u32, String> = get_or_init_retryable(&slot, || {
            calls += 1;
            Ok(7)
        });
        assert_eq!(third, Ok(42));
        assert_eq!(calls, 2);
    }

    #[test]
    fn test_cap_encoder_tokens_truncates_to_max_and_preserves_eos() {
        assert_eq!(MAX_ENCODER_TOKENS, 510);

        let short = vec![5i64, 6, 7, OpusMtEngine::EOS_TOKEN];
        assert_eq!(cap_encoder_tokens(short.clone()), short);

        let mut long: Vec<i64> = (1..=1000).map(|i| i as i64).collect();
        long.push(OpusMtEngine::EOS_TOKEN);
        let capped = cap_encoder_tokens(long);
        assert_eq!(capped.len(), MAX_ENCODER_TOKENS);
        assert_eq!(*capped.last().unwrap(), OpusMtEngine::EOS_TOKEN);
        assert_eq!(capped[0], 1);
        assert_eq!(capped[MAX_ENCODER_TOKENS - 2], (MAX_ENCODER_TOKENS - 1) as i64);

        let no_eos: Vec<i64> = (1..=600).map(|i| i as i64).collect();
        let capped_no_eos = cap_encoder_tokens(no_eos);
        assert_eq!(capped_no_eos.len(), MAX_ENCODER_TOKENS);
        assert_eq!(*capped_no_eos.last().unwrap(), MAX_ENCODER_TOKENS as i64);
    }

    #[test]
    fn test_lock_and_ensure_loaded_reports_missing_model_and_keeps_sessions_empty() {
        let dir = tempfile::tempdir().expect("tempdir");
        let engine = OpusMtEngine::new(dir.path());
        match engine.lock_and_ensure_loaded(1) {
            Err(TranslationError::ModelNotFound(_)) => {}
            Err(other) => panic!("Expected ModelNotFound, got {:?}", other),
            Ok(_) => panic!("Expected ModelNotFound, got loaded sessions"),
        }
        assert!(!engine.is_loaded());
        // The lock must have been released on error (no deadlock on next access).
        engine.unload();
        assert!(!engine.is_loaded());
    }

    #[test]
    fn test_strip_carrier_artifacts_utf8_lowercase_expansion_no_panic() {
        // Turkish capital dotted I ('\u{0130}', 2 bytes) lowercases to "i\u{0307}" (3 bytes),
        // causing `lower.len() > s.len()` and an underflow/mid-char slice panic in naive byte subtraction.
        let candidate = "Hãy \u{0130}\u{0130}\u{0130}\u{0130}\u{0130}\u{0130} test";
        let cleaned = strip_carrier_artifacts("test", candidate);
        assert_eq!(cleaned, "\u{0130}\u{0130}\u{0130}\u{0130}\u{0130}\u{0130} test");
    }

    #[test]
    fn test_extract_logits_bounds_guard() {
        let data = [1.0f32, 2.0, 3.0, 4.0];
        assert_eq!(extract_last_logits(&data, 2, "test").unwrap(), &[3.0, 4.0]);
        assert!(extract_last_logits(&data, 5, "test").is_err());

        assert_eq!(extract_logits_row(&data, 2, 2, "test").unwrap(), &[3.0, 4.0]);
        assert!(extract_logits_row(&data, 3, 2, "test").is_err());
        assert!(extract_logits_row(&data, usize::MAX, 2, "test").is_err());
    }

    #[test]
    fn test_repetition_penalty_skips_punctuation_and_penalizes_recent_words() {
        let tok_json = br#"{"version":"1.0","model":{"type":"WordLevel","vocab":{"</s>":0,"<unk>":1,"hello":2,",":3,"world":4},"unk_token":"<unk>"}}"#;
        let tokenizer = Tokenizer::from_bytes(tok_json).expect("minimal tokenizer");

        // Token 2 ("hello") is in recent history (not last_tok), token 4 ("world") is not.
        // Without penalty token 2 (10.0) beats token 4 (9.0); with 1.18 penalty: 10.0 / 1.18 = 8.47 < 9.0.
        let logits = [0.0f32, 0.0, 10.0, 5.0, 9.0];
        let picked = select_next_token(&logits, &[2, 3], &tokenizer);
        assert_eq!(picked, 4, "recent content token should be penalized below fresh token");

        // Punctuation token 3 (",") in recent history (not last_tok) must NOT be penalized.
        let logits_punct = [0.0f32, 0.0, 8.0, 10.0, 9.0];
        let picked_punct = select_next_token(&logits_punct, &[3, 2], &tokenizer);
        assert_eq!(picked_punct, 3, "recent punctuation token must not be penalized");

        // Verify top_k_log_probs ranks fresh token 4 above penalized recent token 2
        let top = top_k_log_probs(&logits, &[2, 3], &tokenizer, false, 2);
        assert_eq!(top.len(), 2);
        assert_eq!(top[0].0, 4);
        assert_eq!(top[1].0, 2);
    }

    #[test]
    fn test_is_degenerate_output_catches_ab_ab_repetition_with_eos() {
        let greedy_loop = DecodedPass {
            text: "Tội phạm tội phạm có liên quan đến các vụ phạm tội âm là liên kết liên có liên kết với các liên quan".to_string(),
            stopped_by_eos: true,
            hit_cycle_guard: false,
        };
        assert!(
            is_degenerate_output(&greedy_loop, false),
            "AB-AB repetition must be treated as degenerate even when stopped_by_eos=true"
        );
        assert!(has_cached_repetition_or_spam(&greedy_loop.text));

        let valid_reduplication = DecodedPass {
            text: "Ngày ngày mọi người đều cố gắng hơn.".to_string(),
            stopped_by_eos: true,
            hit_cycle_guard: false,
        };
        assert!(!is_degenerate_output(&valid_reduplication, false));
        assert!(!has_cached_repetition_or_spam(&valid_reduplication.text));
    }

    #[test]
    fn test_persist_cache_entry_skips_corrupted_output() {
        let db = Database::open_in_memory().expect("in-memory db");
        let source = "corporate crime is connected with companies";
        let hash = OpusMtEngine::compute_cache_hash(source, OpusMtEngine::DEFAULT_MODEL_NAME);

        let bad_entry = CachedTranslation {
            source_hash: hash.clone(),
            source_text: source.to_string(),
            translated_text: "Tội phạm tội phạm có liên quan".to_string(),
            model_name: OpusMtEngine::DEFAULT_MODEL_NAME.to_string(),
            metadata: Some(OpusMtEngine::CACHE_SCHEMA_VERSION.to_string()),
            created_at: chrono::Utc::now().to_rfc3339(),
        };
        assert!(
            !persist_cache_entry_if_valid(&db, source, &bad_entry),
            "corrupted entry failing read validation must not be cached"
        );
        assert!(db.get_cached_translation(&hash).unwrap().is_none());

        let good_entry = CachedTranslation {
            translated_text: "Tội phạm doanh nghiệp có liên quan đến các công ty.".to_string(),
            ..bad_entry
        };
        assert!(persist_cache_entry_if_valid(&db, source, &good_entry));
        assert!(db.get_cached_translation(&hash).unwrap().is_some());
    }
}

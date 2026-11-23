//! English → Vietnamese offline neural machine translation module.
//!
//! Powered by quantized OPUS-MT INT8 weights via ONNX Runtime (`ort`).
//! Includes spoken English reduction normalization, IELTS idiom context mapping,
//! persistent SQLite translation caching, and mutual-exclusion model resource management.

pub mod engine;
pub mod normalizer;
pub mod resource;

#[cfg(test)]
pub mod tests;

pub use engine::{MockTranslationEngine, OpusMtEngine, TranslationEngine};
pub use normalizer::TranslationNormalizer;
pub use resource::ModelResourceManager;

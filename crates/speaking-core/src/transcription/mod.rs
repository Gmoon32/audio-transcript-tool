//! Speech recognition module: traits, Whisper CPU engine, and model manager.
//! Owned by `@transcribe-dev`.

pub mod engine;
pub mod manager;

#[cfg(test)]
mod tests;

pub use engine::{MockTranscriptionEngine, TranscriptionEngine, WhisperEngine};
pub use manager::ModelManager;

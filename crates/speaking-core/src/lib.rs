//! # speaking-core
//!
//! Core library for the IELTS Speaking Studio desktop and cross-platform engine.
//! Provides audio decoding, speech recognition via Whisper, monotonic timing alignment,
//! dual-view transcripts (Full Script & Timeline), local SQLite persistence, question document
//! management, and an asynchronous background transcription job queue.

pub mod audio;
pub mod transcription;
pub mod alignment;
pub mod transcript;
pub mod storage;
pub mod documents;
pub mod jobs;
pub mod translation;

pub mod errors;
pub mod models;

// Convenient flat re-exports
pub use errors::*;
pub use models::*;

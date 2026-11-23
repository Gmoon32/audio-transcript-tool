//! Cache utilities and hashing for audio and transcription settings.

use crate::models::storage::CacheKey;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{Read, Result as IoResult};
use std::path::Path;

/// Computes the SHA-256 hash of a byte slice and returns the lowercase hex string.
pub fn compute_sha256(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    format!("{:x}", hasher.finalize())
}

/// Computes the SHA-256 hash of an entire file streaming in 64KB chunks.
pub fn compute_file_sha256<P: AsRef<Path>>(path: P) -> IoResult<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 65536];

    loop {
        let bytes_read = file.read(&mut buffer)?;
        if bytes_read == 0 {
            break;
        }
        hasher.update(&buffer[..bytes_read]);
    }

    Ok(format!("{:x}", hasher.finalize()))
}

/// Computes a deterministic SHA-256 hash of transcription settings from a serializable struct or JSON value.
/// Normalizes keys via serde_json::Value to ensure strict canonical BTreeMap key ordering.
pub fn compute_settings_hash<T: serde::Serialize>(settings: &T) -> Result<String, serde_json::Error> {
    let value = serde_json::to_value(settings)?;
    let json_bytes = serde_json::to_vec(&value)?;
    Ok(compute_sha256(&json_bytes))
}

/// Builds a `CacheKey` from raw audio data, model name, and transcription settings.
pub fn build_cache_key<T: serde::Serialize>(
    audio_data: &[u8],
    model_name: &str,
    settings: &T,
) -> Result<CacheKey, serde_json::Error> {
    let audio_hash = compute_sha256(audio_data);
    let settings_hash = compute_settings_hash(settings)?;
    Ok(CacheKey::new(audio_hash, model_name, settings_hash))
}

/// Builds a `CacheKey` from a pre-calculated audio content SHA-256 hash, model name, and settings.
pub fn build_cache_key_from_hash<T: serde::Serialize>(
    audio_hash: &str,
    model_name: &str,
    settings: &T,
) -> Result<CacheKey, serde_json::Error> {
    let settings_hash = compute_settings_hash(settings)?;
    Ok(CacheKey::new(audio_hash, model_name, settings_hash))
}

/// Builds a `CacheKey` from an audio file on disk streaming chunks, avoiding full memory buffering.
pub fn build_cache_key_from_file<P: AsRef<Path>, T: serde::Serialize>(
    path: P,
    model_name: &str,
    settings: &T,
) -> Result<CacheKey, crate::errors::StorageError> {
    let audio_hash = compute_file_sha256(path).map_err(crate::errors::StorageError::DocumentIo)?;
    let settings_hash = compute_settings_hash(settings)?;
    Ok(CacheKey::new(audio_hash, model_name, settings_hash))
}

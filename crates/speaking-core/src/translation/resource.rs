use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::sync::RwLock;

use crate::models::translation::ModelMemoryStatus;

/// Global model resource manager coordinating memory allocation and mutual exclusion
/// between Whisper speech recognition and OPUS-MT translation engines.
///
/// Ensures low-spec hardware (4GB RAM) never holds Whisper models and OPUS-MT models
/// simultaneously in memory unless explicitly allowed.
#[derive(Debug, Default)]
pub struct ModelResourceManager {
    /// Number of currently active Whisper contexts. A refcount (rather than a bool) ensures
    /// one finishing transcription does not mark Whisper unloaded while another is running.
    whisper_active: AtomicUsize,
    translation_active: AtomicBool,
    whisper_model_name: Arc<RwLock<Option<String>>>,
    translation_model_name: Arc<RwLock<Option<String>>>,
}

impl ModelResourceManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Notifies the manager that Whisper transcription is starting.
    pub async fn on_whisper_loaded(&self, model_name: &str) {
        let mut name = self.whisper_model_name.write().await;
        self.whisper_active.fetch_add(1, Ordering::SeqCst);
        *name = Some(model_name.to_string());
    }

    /// Notifies the manager that Whisper transcription has finished or context dropped.
    /// Saturates at zero so unbalanced unload calls never underflow.
    pub async fn on_whisper_unloaded(&self) {
        let mut name = self.whisper_model_name.write().await;
        let mut current = self.whisper_active.load(Ordering::SeqCst);
        while current > 0 {
            match self.whisper_active.compare_exchange_weak(
                current,
                current - 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => break,
                Err(observed) => current = observed,
            }
        }
        if self.whisper_active.load(Ordering::SeqCst) == 0 {
            *name = None;
        }
    }

    /// Notifies the manager that OPUS-MT translation model is loaded into RAM.
    pub async fn on_translation_loaded(&self, model_name: &str) {
        self.translation_active.store(true, Ordering::SeqCst);
        let mut name = self.translation_model_name.write().await;
        *name = Some(model_name.to_string());
    }

    /// Notifies the manager that OPUS-MT translation model has been unloaded from RAM.
    pub async fn on_translation_unloaded(&self) {
        self.translation_active.store(false, Ordering::SeqCst);
        let mut name = self.translation_model_name.write().await;
        *name = None;
    }

    /// Returns the current active memory status of all models.
    pub async fn get_memory_status(&self) -> ModelMemoryStatus {
        let w_name = self.whisper_model_name.read().await;
        let t_name = self.translation_model_name.read().await;

        ModelMemoryStatus {
            whisper_loaded: self.whisper_active.load(Ordering::SeqCst) > 0,
            translation_loaded: self.translation_active.load(Ordering::SeqCst),
            whisper_model: w_name.clone(),
            translation_model: t_name.clone(),
        }
    }

    /// Returns true while at least one Whisper context is active.
    pub fn is_whisper_loaded(&self) -> bool {
        self.whisper_active.load(Ordering::SeqCst) > 0
    }

    pub fn is_translation_loaded(&self) -> bool {
        self.translation_active.load(Ordering::SeqCst)
    }
}

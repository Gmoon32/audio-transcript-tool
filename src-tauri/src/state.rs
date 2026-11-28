//! Managed application state for Tauri IPC commands.

use chrono::{DateTime, Utc};
use speaking_core::documents::DocumentManager;
use speaking_core::errors::TranslationError;
use speaking_core::jobs::{JobManager, MAX_RETAINED_FINISHED_JOBS};
use speaking_core::models::jobs::JobProgress;
use speaking_core::models::translation::{TranslationOptions, TranslationResult};
use speaking_core::storage::Database;
use speaking_core::translation::{ModelResourceManager, OpusMtEngine, TranslationEngine};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, RwLock as StdRwLock};
use tokio::sync::RwLock;
use uuid::Uuid;

/// Maximum number of finished job runtime metadata entries retained in memory.
pub const MAX_RETAINED_JOB_RUNTIME: usize = MAX_RETAINED_FINISHED_JOBS;

/// A verified or pending desktop update staged by the Rust updater service.
#[cfg(desktop)]
pub struct StagedUpdate {
    pub version: String,
    pub channel: crate::commands::updater::UpdateChannel,
    pub update: tauri_plugin_updater::Update,
    pub verified_bytes: Option<Vec<u8>>,
}

/// Managed auto-updater state holding any staged update and active background download task.
#[derive(Default)]
pub struct UpdaterState {
    #[cfg(desktop)]
    pub pending: tokio::sync::Mutex<Option<StagedUpdate>>,
    #[cfg(desktop)]
    pub active_download: tokio::sync::Mutex<Option<(Uuid, tokio::task::JoinHandle<()>)>>,
}

/// Runtime metadata tracked per background transcription job submitted from Tauri commands.
#[derive(Debug, Clone)]
pub struct JobRuntimeMeta {
    pub session_id: Option<Uuid>,
    pub transcript_id: Option<Uuid>,
    pub latest_progress: Option<JobProgress>,
    pub finished: bool,
    pub updated_at: DateTime<Utc>,
}

impl Default for JobRuntimeMeta {
    fn default() -> Self {
        Self {
            session_id: None,
            transcript_id: None,
            latest_progress: None,
            finished: false,
            updated_at: Utc::now(),
        }
    }
}

/// Thread-safe handle around `OpusMtEngine` that supports re-resolving the model directory
/// at runtime so ONNX weights added to `<app_dir>/models/opus-mt-en-vi` after startup can
/// be picked up by `preload_translation_model` or translation calls without restarting.
#[derive(Clone)]
pub struct ManagedTranslationEngine {
    inner: Arc<StdRwLock<(PathBuf, Arc<OpusMtEngine>)>>,
}

impl ManagedTranslationEngine {
    pub fn new(models_dir: PathBuf, database: Arc<Database>) -> Self {
        let engine = Arc::new(
            OpusMtEngine::new(&models_dir)
                .with_threads(2)
                .with_database(database),
        );
        Self {
            inner: Arc::new(StdRwLock::new((models_dir, engine))),
        }
    }

    /// Returns the currently configured OPUS-MT model directory.
    pub fn current_models_dir(&self) -> PathBuf {
        self.inner
            .read()
            .expect("ManagedTranslationEngine lock poisoned")
            .0
            .clone()
    }

    /// Returns a cloned handle to the active underlying `OpusMtEngine`.
    pub fn engine(&self) -> Arc<OpusMtEngine> {
        self.inner
            .read()
            .expect("ManagedTranslationEngine lock poisoned")
            .1
            .clone()
    }

    /// Re-points the engine to `new_dir` if the engine is not currently loaded in RAM,
    /// `new_dir` differs from the active directory, and `new_dir` contains all required OPUS-MT files.
    pub fn refresh_dir_if_needed(&self, new_dir: PathBuf, database: &Arc<Database>) -> bool {
        if !AppState::has_required_opus_files(&new_dir) {
            return false;
        }
        let mut guard = self
            .inner
            .write()
            .expect("ManagedTranslationEngine lock poisoned");
        if guard.0 == new_dir || guard.1.is_loaded() {
            return false;
        }
        let fresh_engine = Arc::new(
            OpusMtEngine::new(&new_dir)
                .with_threads(2)
                .with_database(database.clone()),
        );
        guard.0 = new_dir;
        guard.1 = fresh_engine;
        true
    }

    pub fn is_loaded(&self) -> bool {
        self.engine().is_loaded()
    }

    pub fn unload(&self) {
        self.engine().unload();
    }

    pub fn preload(&self) -> Result<(), TranslationError> {
        self.engine().preload()
    }
}

impl TranslationEngine for ManagedTranslationEngine {
    fn translate(
        &self,
        text: &str,
        options: &TranslationOptions,
    ) -> Result<TranslationResult, TranslationError> {
        self.engine().translate(text, options)
    }

    fn translate_batch(
        &self,
        texts: &[String],
        options: &TranslationOptions,
    ) -> Result<Vec<TranslationResult>, TranslationError> {
        self.engine().translate_batch(texts, options)
    }

    fn preload(&self) -> Result<(), TranslationError> {
        self.engine().preload()
    }
}

pub struct AppState {
    pub app_dir: PathBuf,
    pub audio_dir: PathBuf,
    pub job_manager: Arc<JobManager>,
    pub database: Arc<Database>,
    pub document_manager: Arc<DocumentManager>,
    pub resource_manager: Arc<ModelResourceManager>,
    pub translation_engine: ManagedTranslationEngine,
    pub job_runtime: Arc<RwLock<HashMap<Uuid, JobRuntimeMeta>>>,
    pub is_updating: Arc<AtomicBool>,
    pub updater: Arc<UpdaterState>,
}

impl AppState {
    /// Initializes application state with a persistent SQLite database, documents directory, and audio directory.
    pub fn new<P1: AsRef<Path>, P2: AsRef<Path>>(
        db_path: P1,
        docs_dir: P2,
        concurrency_limit: usize,
    ) -> Result<Self, speaking_core::errors::StorageError> {
        let db_path_ref = db_path.as_ref();
        let docs_path = docs_dir.as_ref().to_path_buf();

        let app_dir = db_path_ref
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| {
                docs_path
                    .parent()
                    .filter(|p| !p.as_os_str().is_empty())
                    .map(|p| p.to_path_buf())
                    .unwrap_or_else(|| docs_path.clone())
            });

        let audio_dir = app_dir.join("audio");
        let _ = std::fs::create_dir_all(&docs_path);
        let _ = std::fs::create_dir_all(&audio_dir);

        let database = Arc::new(Database::open(db_path_ref)?);
        let job_manager = Arc::new(JobManager::with_database(concurrency_limit, database.clone()));
        let document_manager = Arc::new(DocumentManager::with_database(docs_path, database.clone()));
        let resource_manager = Arc::new(ModelResourceManager::new());

        let opus_model_dir = Self::resolve_opus_model_dir(&app_dir);
        let translation_engine = ManagedTranslationEngine::new(opus_model_dir, database.clone());

        Ok(Self {
            app_dir,
            audio_dir,
            job_manager,
            database,
            document_manager,
            resource_manager,
            translation_engine,
            job_runtime: Arc::new(RwLock::new(HashMap::new())),
            is_updating: Arc::new(AtomicBool::new(false)),
            updater: Arc::new(UpdaterState::default()),
        })
    }

    /// Initializes application state with an in-memory SQLite database (ideal for tests and ephemeral runs).
    pub fn new_in_memory<P: AsRef<Path>>(
        docs_dir: P,
        concurrency_limit: usize,
    ) -> Result<Self, speaking_core::errors::StorageError> {
        let docs_path = docs_dir.as_ref().to_path_buf();
        let app_dir = docs_path.clone();
        let audio_dir = docs_path.join("audio");
        let _ = std::fs::create_dir_all(&docs_path);
        let _ = std::fs::create_dir_all(&audio_dir);

        let database = Arc::new(Database::open_in_memory()?);
        let job_manager = Arc::new(JobManager::with_database(concurrency_limit, database.clone()));
        let document_manager = Arc::new(DocumentManager::with_database(docs_path, database.clone()));
        let resource_manager = Arc::new(ModelResourceManager::new());

        let opus_model_dir = Self::resolve_opus_model_dir(&app_dir);
        let translation_engine = ManagedTranslationEngine::new(opus_model_dir, database.clone());

        Ok(Self {
            app_dir,
            audio_dir,
            job_manager,
            database,
            document_manager,
            resource_manager,
            translation_engine,
            job_runtime: Arc::new(RwLock::new(HashMap::new())),
            is_updating: Arc::new(AtomicBool::new(false)),
            updater: Arc::new(UpdaterState::default()),
        })
    }

    /// Re-evaluates candidate OPUS-MT model directories and switches the translation engine if
    /// weights were added to `<app_dir>/models/opus-mt-en-vi` (or another candidate) after startup.
    pub fn refresh_translation_engine_if_needed(&self) -> bool {
        let resolved = Self::resolve_opus_model_dir(&self.app_dir);
        self.translation_engine
            .refresh_dir_if_needed(resolved, &self.database)
    }

    /// Prunes the oldest finished entries from `job_runtime` beyond `max_retained` while
    /// preserving all active (non-finished) job records.
    pub fn prune_finished_job_runtime(
        map: &mut HashMap<Uuid, JobRuntimeMeta>,
        max_retained: usize,
    ) {
        let mut finished: Vec<(Uuid, DateTime<Utc>)> = map
            .iter()
            .filter(|(_, meta)| meta.finished)
            .map(|(id, meta)| (*id, meta.updated_at))
            .collect();

        if finished.len() <= max_retained {
            return;
        }

        finished.sort_by_key(|(_, ts)| *ts);
        let to_remove = finished.len() - max_retained;
        for (id, _) in finished.into_iter().take(to_remove) {
            map.remove(&id);
        }
    }

    /// Candidate directories searched for local Whisper GGML `.bin` model files.
    /// Prioritizes user-writable persistent `<app_dir>/models` ahead of `<exe_dir>/models`.
    /// Relative CWD directories (`./models`, `../models`) are only searched in debug builds
    /// to prevent CWD hijacking in release installations.
    pub fn resolve_model_search_dirs(&self) -> Vec<PathBuf> {
        let mut candidates = Vec::with_capacity(4);
        candidates.push(self.app_dir.join("models"));

        #[cfg(debug_assertions)]
        {
            candidates.push(PathBuf::from("models"));
            candidates.push(PathBuf::from("..").join("models"));
        }

        if let Ok(exe_path) = std::env::current_exe() {
            if let Some(exe_dir) = exe_path.parent() {
                candidates.push(exe_dir.join("models"));
            }
        }

        // Deduplicate while preserving search order
        let mut unique = Vec::with_capacity(candidates.len());
        for dir in candidates {
            let key = std::fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
            let already_seen = unique.iter().any(|existing: &PathBuf| {
                let existing_key =
                    std::fs::canonicalize(existing).unwrap_or_else(|_| existing.clone());
                existing_key == key
            });
            if !already_seen {
                unique.push(dir);
            }
        }

        unique
    }

    /// Candidate directories searched for local OPUS-MT EN-VI ONNX model files.
    /// Prioritizes `<app_dir>/models/opus-mt-en-vi` ahead of `<exe_dir>/models/opus-mt-en-vi`
    /// and restricts CWD-relative candidates to debug builds.
    pub fn resolve_opus_model_candidates(app_dir: &Path) -> Vec<PathBuf> {
        let mut candidates = Vec::with_capacity(4);
        candidates.push(app_dir.join("models").join("opus-mt-en-vi"));

        #[cfg(debug_assertions)]
        {
            candidates.push(PathBuf::from("models").join("opus-mt-en-vi"));
            candidates.push(PathBuf::from("..").join("models").join("opus-mt-en-vi"));
        }

        if let Ok(exe_path) = std::env::current_exe() {
            if let Some(exe_dir) = exe_path.parent() {
                candidates.push(exe_dir.join("models").join("opus-mt-en-vi"));
            }
        }

        candidates
    }

    /// Returns true if `dir` exists and contains all required OPUS-MT ONNX model and tokenizer files.
    pub fn has_required_opus_files(dir: &Path) -> bool {
        const REQUIRED_FILES: &[&str] = &[
            "encoder_model_quantized.onnx",
            "decoder_model_quantized.onnx",
            "decoder_with_past_model_quantized.onnx",
            "tokenizer.json",
        ];

        dir.is_dir() && REQUIRED_FILES.iter().all(|file| dir.join(file).is_file())
    }

    /// Selects the first candidate directory containing all required OPUS-MT model files.
    pub fn select_opus_model_dir(candidates: &[PathBuf]) -> PathBuf {
        for dir in candidates {
            if Self::has_required_opus_files(dir) {
                return dir.clone();
            }
        }

        PathBuf::from("models").join("opus-mt-en-vi")
    }

    /// Resolves the local OPUS-MT EN-VI ONNX model directory across app-data, dev, and bundled locations.
    pub fn resolve_opus_model_dir(app_dir: &Path) -> PathBuf {
        let candidates = Self::resolve_opus_model_candidates(app_dir);
        for dir in &candidates {
            if Self::has_required_opus_files(dir) {
                return dir.clone();
            }
        }
        app_dir.join("models").join("opus-mt-en-vi")
    }
}

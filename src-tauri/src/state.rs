//! Managed application state for Tauri IPC commands.

use speaking_core::documents::DocumentManager;
use speaking_core::jobs::JobManager;
use speaking_core::models::jobs::JobProgress;
use speaking_core::storage::Database;
use speaking_core::translation::{ModelResourceManager, OpusMtEngine};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::RwLock;
use uuid::Uuid;

/// Runtime metadata tracked per background transcription job submitted from Tauri commands.
#[derive(Debug, Clone, Default)]
pub struct JobRuntimeMeta {
    pub session_id: Option<Uuid>,
    pub transcript_id: Option<Uuid>,
    pub latest_progress: Option<JobProgress>,
}

pub struct AppState {
    pub app_dir: PathBuf,
    pub audio_dir: PathBuf,
    pub job_manager: Arc<JobManager>,
    pub database: Arc<Database>,
    pub document_manager: Arc<DocumentManager>,
    pub resource_manager: Arc<ModelResourceManager>,
    pub translation_engine: Arc<OpusMtEngine>,
    pub job_runtime: Arc<RwLock<HashMap<Uuid, JobRuntimeMeta>>>,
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
        let translation_engine = Arc::new(
            OpusMtEngine::new(opus_model_dir)
                .with_threads(2)
                .with_database(database.clone()),
        );

        Ok(Self {
            app_dir,
            audio_dir,
            job_manager,
            database,
            document_manager,
            resource_manager,
            translation_engine,
            job_runtime: Arc::new(RwLock::new(HashMap::new())),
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
        let translation_engine = Arc::new(
            OpusMtEngine::new(opus_model_dir)
                .with_threads(2)
                .with_database(database.clone()),
        );

        Ok(Self {
            app_dir,
            audio_dir,
            job_manager,
            database,
            document_manager,
            resource_manager,
            translation_engine,
            job_runtime: Arc::new(RwLock::new(HashMap::new())),
        })
    }

    /// Candidate directories searched for local Whisper GGML `.bin` model files.
    /// Covers workspace root (`./models`), `npm run tauri dev` from `src-tauri/` (`../models`),
    /// installed binary directory (`<exe_dir>/models`), and persistent app data (`<app_dir>/models`).
    pub fn resolve_model_search_dirs(&self) -> Vec<PathBuf> {
        let mut candidates = Vec::with_capacity(4);
        candidates.push(PathBuf::from("models"));
        candidates.push(PathBuf::from("..").join("models"));

        if let Ok(exe_path) = std::env::current_exe() {
            if let Some(exe_dir) = exe_path.parent() {
                candidates.push(exe_dir.join("models"));
            }
        }

        candidates.push(self.app_dir.join("models"));

        // Deduplicate while preserving search order
        let mut unique = Vec::with_capacity(candidates.len());
        for dir in candidates {
            let key = std::fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
            let already_seen = unique.iter().any(|existing: &PathBuf| {
                let existing_key = std::fs::canonicalize(existing).unwrap_or_else(|_| existing.clone());
                existing_key == key
            });
            if !already_seen {
                unique.push(dir);
            }
        }

        unique
    }

    /// Candidate directories searched for local OPUS-MT EN-VI ONNX model files.
    pub fn resolve_opus_model_candidates(app_dir: &Path) -> Vec<PathBuf> {
        let mut candidates = vec![
            PathBuf::from("models").join("opus-mt-en-vi"),
            PathBuf::from("..").join("models").join("opus-mt-en-vi"),
        ];

        if let Ok(exe_path) = std::env::current_exe() {
            if let Some(exe_dir) = exe_path.parent() {
                candidates.push(exe_dir.join("models").join("opus-mt-en-vi"));
            }
        }

        candidates.push(app_dir.join("models").join("opus-mt-en-vi"));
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

    /// Resolves the local OPUS-MT EN-VI ONNX model directory across dev, bundled, and app-data locations.
    pub fn resolve_opus_model_dir(app_dir: &Path) -> PathBuf {
        let candidates = Self::resolve_opus_model_candidates(app_dir);
        Self::select_opus_model_dir(&candidates)
    }
}

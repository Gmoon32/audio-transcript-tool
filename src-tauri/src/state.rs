//! Managed application state for Tauri IPC commands.

use speaking_core::documents::DocumentManager;
use speaking_core::jobs::JobManager;
use speaking_core::storage::Database;
use speaking_core::translation::{ModelResourceManager, OpusMtEngine};
use std::path::Path;
use std::sync::Arc;

pub struct AppState {
    pub job_manager: Arc<JobManager>,
    pub database: Arc<Database>,
    pub document_manager: Arc<DocumentManager>,
    pub resource_manager: Arc<ModelResourceManager>,
    pub translation_engine: Arc<OpusMtEngine>,
}

impl AppState {
    /// Initializes application state with a persistent SQLite database and documents directory.
    pub fn new<P1: AsRef<Path>, P2: AsRef<Path>>(
        db_path: P1,
        docs_dir: P2,
        concurrency_limit: usize,
    ) -> Result<Self, speaking_core::errors::StorageError> {
        let database = Database::open(db_path)?;
        let database = Arc::new(database);
        let job_manager = Arc::new(JobManager::new(concurrency_limit));
        let document_manager = Arc::new(DocumentManager::with_database(docs_dir, database.clone()));
        let resource_manager = Arc::new(ModelResourceManager::new());
        let translation_engine = Arc::new(
            OpusMtEngine::new("models/opus-mt-en-vi")
                .with_threads(1)
                .with_database(database.clone()),
        );

        Ok(Self {
            job_manager,
            database,
            document_manager,
            resource_manager,
            translation_engine,
        })
    }

    /// Initializes application state with an in-memory SQLite database (ideal for tests and ephemeral runs).
    pub fn new_in_memory<P: AsRef<Path>>(
        docs_dir: P,
        concurrency_limit: usize,
    ) -> Result<Self, speaking_core::errors::StorageError> {
        let database = Database::open_in_memory()?;
        let database = Arc::new(database);
        let job_manager = Arc::new(JobManager::new(concurrency_limit));
        let document_manager = Arc::new(DocumentManager::with_database(docs_dir, database.clone()));
        let resource_manager = Arc::new(ModelResourceManager::new());
        let translation_engine = Arc::new(
            OpusMtEngine::new("models/opus-mt-en-vi")
                .with_threads(1)
                .with_database(database.clone()),
        );

        Ok(Self {
            job_manager,
            database,
            document_manager,
            resource_manager,
            translation_engine,
        })
    }
}

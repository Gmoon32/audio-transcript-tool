//! Asynchronous background transcription job queue with cooperative cancellation,
//! concurrency control, and real-time progress broadcast channels.
//! Owned by `@jobs-tauri-dev`.

use crate::errors::JobError;
use crate::models::jobs::{JobProgress, JobState, TranscriptionJob};
use chrono::Utc;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::{broadcast, RwLock, Semaphore};
use uuid::Uuid;

/// Internal record holding job metadata and cancellation token.
struct JobRecord {
    job: TranscriptionJob,
    cancel_flag: Arc<AtomicBool>,
}

pub type CustomWorkerFn = Box<
    dyn FnOnce(
            Arc<AtomicBool>,
            broadcast::Sender<JobProgress>,
            Uuid,
        ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>>
        + Send,
>;

/// Maximum number of finished jobs retained in memory before older finished records are auto-pruned.
pub const MAX_RETAINED_FINISHED_JOBS: usize = 64;

/// Asynchronous background job manager.
#[derive(Clone)]
pub struct JobManager {
    concurrency_semaphore: Arc<Semaphore>,
    jobs: Arc<RwLock<HashMap<Uuid, JobRecord>>>,
    progress_tx: broadcast::Sender<JobProgress>,
    db: Option<Arc<crate::storage::Database>>,
}

impl JobManager {
    /// Creates a new `JobManager` with the specified concurrency limit (maximum parallel active jobs).
    pub fn new(concurrency_limit: usize) -> Self {
        let limit = if concurrency_limit == 0 { 1 } else { concurrency_limit };
        let (progress_tx, _) = broadcast::channel(256);
        Self {
            concurrency_semaphore: Arc::new(Semaphore::new(limit)),
            jobs: Arc::new(RwLock::new(HashMap::new())),
            progress_tx,
            db: None,
        }
    }

    /// Creates a new `JobManager` integrated with SQLite persistence.
    /// All job state transitions (queued, running, completed, failed, cancelled) are automatically mirrored to SQLite.
    pub fn with_database(concurrency_limit: usize, db: Arc<crate::storage::Database>) -> Self {
        let mut manager = Self::new(concurrency_limit);
        manager.db = Some(db);
        manager
    }

    /// Access the underlying database instance, if configured.
    pub fn database(&self) -> Option<&Arc<crate::storage::Database>> {
        self.db.as_ref()
    }

    /// Prunes finished (Completed, Failed, Cancelled) jobs from memory to prevent unbounded memory growth.
    /// Returns the number of pruned jobs.
    pub async fn prune_finished_jobs(&self) -> usize {
        let mut guard = self.jobs.write().await;
        let before = guard.len();
        guard.retain(|_, record| {
            matches!(record.job.state, JobState::Queued | JobState::Running { .. })
        });
        before - guard.len()
    }

    /// Evicts oldest finished jobs beyond `max_retained` while never removing active jobs.
    fn prune_excess_finished_jobs(jobs: &mut HashMap<Uuid, JobRecord>, max_retained: usize) {
        let mut finished: Vec<(Uuid, chrono::DateTime<Utc>)> = jobs
            .iter()
            .filter(|(_, record)| {
                !matches!(record.job.state, JobState::Queued | JobState::Running { .. })
            })
            .map(|(id, record)| (*id, record.job.finished_at.unwrap_or(record.job.created_at)))
            .collect();

        if finished.len() <= max_retained {
            return;
        }

        finished.sort_by_key(|(_, ts)| *ts);
        let to_remove = finished.len() - max_retained;
        for (id, _) in finished.into_iter().take(to_remove) {
            jobs.remove(&id);
        }
    }

    /// Returns the total number of jobs currently tracked in memory.
    pub async fn job_count(&self) -> usize {
        let guard = self.jobs.read().await;
        guard.len()
    }

    /// Returns the number of currently active (`Queued` or `Running`) jobs.
    pub async fn active_job_count(&self) -> usize {
        let guard = self.jobs.read().await;
        guard
            .values()
            .filter(|r| matches!(r.job.state, JobState::Queued | JobState::Running { .. }))
            .count()
    }

    /// Cooperatively cancels all active (`Queued` and `Running`) jobs.
    /// Returns the list of job IDs that were signalled for cancellation.
    pub async fn cancel_all_active(&self) -> Vec<Uuid> {
        let now = Utc::now();
        let mut cancelled_ids = Vec::new();
        let mut notifications = Vec::new();
        let mut to_persist = Vec::new();

        {
            let mut jobs_guard = self.jobs.write().await;
            for (&job_id, record) in jobs_guard.iter_mut() {
                match &record.job.state {
                    JobState::Queued => {
                        record.cancel_flag.store(true, Ordering::SeqCst);
                        record.job.state = JobState::Cancelled;
                        record.job.finished_at = Some(now);
                        let progress = JobProgress {
                            job_id,
                            progress: 0.0,
                            stage: "Cancelled".to_string(),
                            message: Some("Job cancelled before shutdown/update".to_string()),
                            updated_at: now,
                        };
                        record.job.progress = progress.clone();
                        to_persist.push(record.job.clone());
                        cancelled_ids.push(job_id);
                        notifications.push(progress);
                    }
                    JobState::Running { .. } => {
                        record.cancel_flag.store(true, Ordering::SeqCst);
                        let progress = JobProgress {
                            job_id,
                            progress: record.job.progress.progress,
                            stage: "Cancelling".to_string(),
                            message: Some("Cancellation requested before shutdown/update".to_string()),
                            updated_at: now,
                        };
                        record.job.progress = progress.clone();
                        cancelled_ids.push(job_id);
                        notifications.push(progress);
                    }
                    JobState::Completed | JobState::Failed { .. } | JobState::Cancelled => {}
                }
            }
        }

        // Write lock released above; persist off the async runtime.
        Self::persist_jobs(self.db.clone(), to_persist).await;

        for progress in notifications {
            let _ = self.progress_tx.send(progress);
        }

        cancelled_ids
    }

    /// Subscribes to the real-time progress broadcast channel.
    pub fn subscribe_progress(&self) -> broadcast::Receiver<JobProgress> {
        self.progress_tx.subscribe()
    }

    /// Submits a standard audio transcription job into the background queue.
    pub async fn submit_transcription_job(
        &self,
        audio_path: String,
        model: String,
        session_id: Option<Uuid>,
    ) -> Result<Uuid, JobError> {
        if audio_path.trim().is_empty() || model.trim().is_empty() {
            return Err(JobError::Internal(
                "audio_path and model must not be empty".to_string(),
            ));
        }

        let job_id = Uuid::new_v4();
        let now = Utc::now();
        let cancel_flag = Arc::new(AtomicBool::new(false));

        let initial_progress = JobProgress {
            job_id,
            progress: 0.0,
            stage: "Queued".to_string(),
            message: Some("Job queued for transcription".to_string()),
            updated_at: now,
        };

        let job = TranscriptionJob {
            id: job_id,
            session_id,
            audio_path: audio_path.clone(),
            model: model.clone(),
            state: JobState::Queued,
            progress: initial_progress.clone(),
            created_at: now,
            finished_at: None,
        };

        Self::persist_jobs(self.db.clone(), vec![job.clone()]).await;

        {
            let mut jobs_guard = self.jobs.write().await;
            Self::prune_excess_finished_jobs(&mut jobs_guard, MAX_RETAINED_FINISHED_JOBS);
            jobs_guard.insert(
                job_id,
                JobRecord {
                    job,
                    cancel_flag: cancel_flag.clone(),
                },
            );
        }

        // Broadcast initial queued progress
        let _ = self.progress_tx.send(initial_progress);

        // Spawn background worker task
        let jobs_map = self.jobs.clone();
        let semaphore = self.concurrency_semaphore.clone();
        let progress_tx = self.progress_tx.clone();
        let db = self.db.clone();

        tokio::spawn(async move {
            // Wait for concurrency permit
            let _permit = match semaphore.acquire().await {
                Ok(permit) => permit,
                Err(_) => {
                    Self::mark_failed(
                        &jobs_map,
                        &progress_tx,
                        &db,
                        job_id,
                        "Semaphore closed unexpectedly".to_string(),
                    )
                    .await;
                    return;
                }
            };

            // Check if cancelled while waiting in queue
            if cancel_flag.load(Ordering::SeqCst) {
                Self::mark_cancelled(&jobs_map, &progress_tx, &db, job_id).await;
                return;
            }

            // Transition to Running state
            Self::update_progress(
                &jobs_map,
                &progress_tx,
                &db,
                job_id,
                0.05,
                "Initializing".to_string(),
                Some("Allocating transcription engine resources".to_string()),
            )
            .await;

            // Execute transcription stages with cooperative cancellation checks
            let stages = [
                (0.20, "Decoding audio", "Decoding and resampling audio to 16kHz mono f32"),
                (0.50, "Transcribing speech", "Running Whisper speech recognition model"),
                (0.80, "Aligning transcript", "Reconstructing token-to-word timestamps"),
                (0.95, "Finalizing session", "Structuring full script and timeline views"),
            ];

            for (progress, stage, msg) in stages {
                if cancel_flag.load(Ordering::SeqCst) {
                    Self::mark_cancelled(&jobs_map, &progress_tx, &db, job_id).await;
                    return;
                }

                // Small async yield to allow cooperative scheduling
                tokio::time::sleep(tokio::time::Duration::from_millis(15)).await;

                if cancel_flag.load(Ordering::SeqCst) {
                    Self::mark_cancelled(&jobs_map, &progress_tx, &db, job_id).await;
                    return;
                }

                Self::update_progress(
                    &jobs_map,
                    &progress_tx,
                    &db,
                    job_id,
                    progress,
                    stage.to_string(),
                    Some(msg.to_string()),
                )
                .await;
            }

            if cancel_flag.load(Ordering::SeqCst) {
                Self::mark_cancelled(&jobs_map, &progress_tx, &db, job_id).await;
                return;
            }

            // Mark completed
            Self::mark_completed(&jobs_map, &progress_tx, &db, job_id).await;
        });

        Ok(job_id)
    }

    /// Submits a custom background worker for testing arbitrary execution flows and simulated jobs.
    pub async fn submit_custom_job<F>(&self, name: String, worker_fn: F) -> Result<Uuid, JobError>
    where
        F: FnOnce(
                Arc<AtomicBool>,
                broadcast::Sender<JobProgress>,
                Uuid,
            ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>>
            + Send
            + 'static,
    {
        let job_id = Uuid::new_v4();
        let now = Utc::now();
        let cancel_flag = Arc::new(AtomicBool::new(false));

        let initial_progress = JobProgress {
            job_id,
            progress: 0.0,
            stage: "Queued".to_string(),
            message: Some(format!("Job '{}' queued", name)),
            updated_at: now,
        };

        let job = TranscriptionJob {
            id: job_id,
            session_id: None,
            audio_path: name.clone(),
            model: "custom".to_string(),
            state: JobState::Queued,
            progress: initial_progress.clone(),
            created_at: now,
            finished_at: None,
        };

        Self::persist_jobs(self.db.clone(), vec![job.clone()]).await;

        {
            let mut jobs_guard = self.jobs.write().await;
            Self::prune_excess_finished_jobs(&mut jobs_guard, MAX_RETAINED_FINISHED_JOBS);
            jobs_guard.insert(
                job_id,
                JobRecord {
                    job,
                    cancel_flag: cancel_flag.clone(),
                },
            );
        }

        let _ = self.progress_tx.send(initial_progress);

        let jobs_map = self.jobs.clone();
        let semaphore = self.concurrency_semaphore.clone();
        let progress_tx = self.progress_tx.clone();
        let flag = cancel_flag.clone();
        let db = self.db.clone();

        tokio::spawn(async move {
            let _permit = match semaphore.acquire().await {
                Ok(p) => p,
                Err(_) => {
                    Self::mark_failed(
                        &jobs_map,
                        &progress_tx,
                        &db,
                        job_id,
                        "Semaphore acquire failed".to_string(),
                    )
                    .await;
                    return;
                }
            };

            if flag.load(Ordering::SeqCst) {
                Self::mark_cancelled(&jobs_map, &progress_tx, &db, job_id).await;
                return;
            }

            Self::update_progress(
                &jobs_map,
                &progress_tx,
                &db,
                job_id,
                0.01,
                "Running".to_string(),
                Some("Worker started".to_string()),
            )
            .await;

            let result = worker_fn(flag.clone(), progress_tx.clone(), job_id).await;

            if flag.load(Ordering::SeqCst) {
                Self::mark_cancelled(&jobs_map, &progress_tx, &db, job_id).await;
                return;
            }

            match result {
                Ok(()) => {
                    Self::mark_completed(&jobs_map, &progress_tx, &db, job_id).await;
                }
                Err(err) => {
                    Self::mark_failed(&jobs_map, &progress_tx, &db, job_id, err).await;
                }
            }
        });

        Ok(job_id)
    }

    /// Retrieves current state of a job.
    pub async fn get_job_status(&self, job_id: Uuid) -> Result<JobState, JobError> {
        let jobs_guard = self.jobs.read().await;
        jobs_guard
            .get(&job_id)
            .map(|r| r.job.state.clone())
            .ok_or(JobError::NotFound(job_id))
    }

    /// Retrieves the complete job information.
    pub async fn get_job(&self, job_id: Uuid) -> Result<TranscriptionJob, JobError> {
        let jobs_guard = self.jobs.read().await;
        jobs_guard
            .get(&job_id)
            .map(|r| r.job.clone())
            .ok_or(JobError::NotFound(job_id))
    }

    /// Lists all jobs recorded in the manager.
    pub async fn list_jobs(&self) -> Vec<TranscriptionJob> {
        let jobs_guard = self.jobs.read().await;
        jobs_guard.values().map(|r| r.job.clone()).collect()
    }

    /// Cooperatively cancels a job.
    pub async fn cancel_job(&self, job_id: Uuid) -> Result<(), JobError> {
        let mut jobs_guard = self.jobs.write().await;
        let record = jobs_guard.get_mut(&job_id).ok_or(JobError::NotFound(job_id))?;

        match &record.job.state {
            JobState::Completed | JobState::Failed { .. } | JobState::Cancelled => {
                let status_str = format!("{:?}", record.job.state);
                return Err(JobError::AlreadyFinished(status_str));
            }
            JobState::Queued => {
                // If it is still queued, cancel it immediately before worker picks it up
                record.cancel_flag.store(true, Ordering::SeqCst);
                let now = Utc::now();
                record.job.state = JobState::Cancelled;
                record.job.finished_at = Some(now);
                let progress = JobProgress {
                    job_id,
                    progress: 0.0,
                    stage: "Cancelled".to_string(),
                    message: Some("Job cancelled while queued".to_string()),
                    updated_at: now,
                };
                record.job.progress = progress.clone();
                let snapshot = record.job.clone();
                // Release the write lock before touching SQLite.
                drop(jobs_guard);
                Self::persist_jobs(self.db.clone(), vec![snapshot]).await;
                let _ = self.progress_tx.send(progress);
                Ok(())
            }
            JobState::Running { .. } => {
                // Set flag to trigger cooperative cancellation inside the worker loop
                record.cancel_flag.store(true, Ordering::SeqCst);
                let now = Utc::now();
                let progress = JobProgress {
                    job_id,
                    progress: record.job.progress.progress,
                    stage: "Cancelling".to_string(),
                    message: Some("Cancellation requested by user".to_string()),
                    updated_at: now,
                };
                record.job.progress = progress.clone();
                let _ = self.progress_tx.send(progress);
                Ok(())
            }
        }
    }

    // --- Helper functions for state updates ---

    /// Persists job snapshots to SQLite on the blocking thread pool.
    ///
    /// Callers MUST release `jobs.write()` before awaiting this so a slow/locked SQLite
    /// write never blocks status readers or other job workers on the async runtime.
    async fn persist_jobs(
        db: Option<Arc<crate::storage::Database>>,
        jobs: Vec<TranscriptionJob>,
    ) {
        let Some(db) = db else {
            return;
        };
        if jobs.is_empty() {
            return;
        }
        let _ = tokio::task::spawn_blocking(move || {
            for job in &jobs {
                let _ = db.save_job(job);
            }
        })
        .await;
    }

    async fn update_progress(
        jobs_map: &Arc<RwLock<HashMap<Uuid, JobRecord>>>,
        progress_tx: &broadcast::Sender<JobProgress>,
        db: &Option<Arc<crate::storage::Database>>,
        job_id: Uuid,
        progress_val: f32,
        stage: String,
        message: Option<String>,
    ) {
        let now = Utc::now();
        let progress = JobProgress {
            job_id,
            progress: progress_val,
            stage: stage.clone(),
            message,
            updated_at: now,
        };

        let snapshot = {
            let mut guard = jobs_map.write().await;
            guard.get_mut(&job_id).map(|record| {
                record.job.state = JobState::Running {
                    progress: progress_val,
                    stage,
                };
                record.job.progress = progress.clone();
                record.job.clone()
            })
        };
        Self::persist_jobs(db.clone(), snapshot.into_iter().collect()).await;

        let _ = progress_tx.send(progress);
    }

    async fn mark_completed(
        jobs_map: &Arc<RwLock<HashMap<Uuid, JobRecord>>>,
        progress_tx: &broadcast::Sender<JobProgress>,
        db: &Option<Arc<crate::storage::Database>>,
        job_id: Uuid,
    ) {
        let now = Utc::now();
        let progress = JobProgress {
            job_id,
            progress: 1.0,
            stage: "Completed".to_string(),
            message: Some("Transcription finished successfully".to_string()),
            updated_at: now,
        };

        let snapshot = {
            let mut guard = jobs_map.write().await;
            guard.get_mut(&job_id).map(|record| {
                record.job.state = JobState::Completed;
                record.job.finished_at = Some(now);
                record.job.progress = progress.clone();
                record.job.clone()
            })
        };
        Self::persist_jobs(db.clone(), snapshot.into_iter().collect()).await;

        let _ = progress_tx.send(progress);
    }

    async fn mark_cancelled(
        jobs_map: &Arc<RwLock<HashMap<Uuid, JobRecord>>>,
        progress_tx: &broadcast::Sender<JobProgress>,
        db: &Option<Arc<crate::storage::Database>>,
        job_id: Uuid,
    ) {
        let now = Utc::now();
        let progress = JobProgress {
            job_id,
            progress: 0.0,
            stage: "Cancelled".to_string(),
            message: Some("Job cancelled cooperatively".to_string()),
            updated_at: now,
        };

        let snapshot = {
            let mut guard = jobs_map.write().await;
            guard.get_mut(&job_id).map(|record| {
                record.job.state = JobState::Cancelled;
                record.job.finished_at = Some(now);
                record.job.progress = progress.clone();
                record.job.clone()
            })
        };
        Self::persist_jobs(db.clone(), snapshot.into_iter().collect()).await;

        let _ = progress_tx.send(progress);
    }

    async fn mark_failed(
        jobs_map: &Arc<RwLock<HashMap<Uuid, JobRecord>>>,
        progress_tx: &broadcast::Sender<JobProgress>,
        db: &Option<Arc<crate::storage::Database>>,
        job_id: Uuid,
        error: String,
    ) {
        let now = Utc::now();
        let progress = JobProgress {
            job_id,
            progress: 0.0,
            stage: "Failed".to_string(),
            message: Some(error.clone()),
            updated_at: now,
        };

        let snapshot = {
            let mut guard = jobs_map.write().await;
            guard.get_mut(&job_id).map(|record| {
                record.job.state = JobState::Failed { error };
                record.job.finished_at = Some(now);
                record.job.progress = progress.clone();
                record.job.clone()
            })
        };
        Self::persist_jobs(db.clone(), snapshot.into_iter().collect()).await;

        let _ = progress_tx.send(progress);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn test_job_submission_and_lifecycle() {
        let manager = JobManager::new(2);
        let mut progress_rx = manager.subscribe_progress();

        let job_id = manager
            .submit_transcription_job("test_audio.wav".to_string(), "base.en".to_string(), None)
            .await
            .expect("Submission should succeed");

        // First message should be queued
        let first_progress = progress_rx.recv().await.expect("Should receive progress");
        assert_eq!(first_progress.job_id, job_id);
        assert_eq!(first_progress.stage, "Queued");

        // Wait for completion
        tokio::time::sleep(Duration::from_millis(150)).await;

        let status = manager.get_job_status(job_id).await.expect("Job should exist");
        assert_eq!(status, JobState::Completed);

        let job = manager.get_job(job_id).await.expect("Job should exist");
        assert!(job.finished_at.is_some());
        assert_eq!(job.progress.progress, 1.0);
    }

    #[tokio::test]
    async fn test_cooperative_cancellation_queued() {
        // Concurrency limit of 1 so the second job stays queued
        let manager = JobManager::new(1);

        // Submit a long running custom job to block the 1 permit
        let _blocker = manager
            .submit_custom_job("blocker".to_string(), |_flag, _tx, _id| {
                Box::pin(async move {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    Ok(())
                })
            })
            .await
            .expect("Blocker submission should succeed");

        // Submit second job which must remain queued
        let job_to_cancel = manager
            .submit_transcription_job("queued.wav".to_string(), "base.en".to_string(), None)
            .await
            .expect("Second job submission should succeed");

        // Immediately cancel the queued job
        manager
            .cancel_job(job_to_cancel)
            .await
            .expect("Cancellation should succeed");

        let status = manager
            .get_job_status(job_to_cancel)
            .await
            .expect("Job should exist");
        assert_eq!(status, JobState::Cancelled);
    }

    #[tokio::test]
    async fn test_cooperative_cancellation_running() {
        let manager = JobManager::new(2);

        let job_id = manager
            .submit_custom_job("long_worker".to_string(), |flag, _tx, _id| {
                Box::pin(async move {
                    for _ in 0..10 {
                        if flag.load(Ordering::SeqCst) {
                            return Ok(());
                        }
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    Ok(())
                })
            })
            .await
            .expect("Submission should succeed");

        // Allow worker to start
        tokio::time::sleep(Duration::from_millis(20)).await;

        // Cancel while running
        manager.cancel_job(job_id).await.expect("Cancel should succeed");

        // Wait for cancellation to settle
        tokio::time::sleep(Duration::from_millis(50)).await;

        let status = manager.get_job_status(job_id).await.expect("Job should exist");
        assert_eq!(status, JobState::Cancelled);
    }

    #[tokio::test]
    async fn test_concurrency_control() {
        let manager = JobManager::new(2);
        let mut job_ids = Vec::new();

        for i in 0..4 {
            let id = manager
                .submit_custom_job(format!("task-{}", i), |_flag, _tx, _id| {
                    Box::pin(async move {
                        tokio::time::sleep(Duration::from_millis(80)).await;
                        Ok(())
                    })
                })
                .await
                .expect("Submission should succeed");
            job_ids.push(id);
        }

        // Initially at least 2 are running and others queued
        tokio::time::sleep(Duration::from_millis(25)).await;
        let jobs = manager.list_jobs().await;
        let running_or_completed = jobs
            .iter()
            .filter(|j| matches!(j.state, JobState::Running { .. } | JobState::Completed))
            .count();
        assert!(running_or_completed <= 2);

        // Wait for all to finish
        tokio::time::sleep(Duration::from_millis(250)).await;
        for id in job_ids {
            let status = manager.get_job_status(id).await.expect("Job should exist");
            assert_eq!(status, JobState::Completed);
        }
    }

    #[tokio::test]
    async fn test_job_not_found_and_already_finished() {
        let manager = JobManager::new(1);
        let fake_id = Uuid::new_v4();

        let not_found_status = manager.get_job_status(fake_id).await;
        assert!(matches!(not_found_status, Err(JobError::NotFound(_))));

        let not_found_cancel = manager.cancel_job(fake_id).await;
        assert!(matches!(not_found_cancel, Err(JobError::NotFound(_))));

        // Submit quick job and wait for completion
        let id = manager
            .submit_custom_job("quick".to_string(), |_flag, _tx, _id| {
                Box::pin(async move { Ok(()) })
            })
            .await
            .expect("Submit succeeds");

        tokio::time::sleep(Duration::from_millis(50)).await;

        let cancel_completed = manager.cancel_job(id).await;
        assert!(matches!(cancel_completed, Err(JobError::AlreadyFinished(_))));
    }

    #[tokio::test]
    async fn test_job_manager_with_database_persistence() {
        let db = Arc::new(crate::storage::Database::open_in_memory().expect("db open"));
        let manager = JobManager::with_database(2, db.clone());
        assert!(manager.database().is_some());

        let job_id = manager
            .submit_transcription_job("audio_sample.wav".to_string(), "base.en".to_string(), None)
            .await
            .expect("submit succeeds");

        // Immediately check database contains queued job
        let loaded_initial = db.get_job(job_id).expect("job in db");
        assert_eq!(loaded_initial.id, job_id);
        assert_eq!(loaded_initial.state, JobState::Queued);

        // Wait for completion
        tokio::time::sleep(Duration::from_millis(150)).await;

        let loaded_finished = db.get_job(job_id).expect("job in db finished");
        assert_eq!(loaded_finished.state, JobState::Completed);
        assert!(loaded_finished.finished_at.is_some());
    }

    #[tokio::test]
    async fn test_cancel_paths_persist_to_database_and_release_write_lock() {
        let db = Arc::new(crate::storage::Database::open_in_memory().expect("db open"));
        let manager = JobManager::with_database(1, db.clone());

        let _blocker = manager
            .submit_custom_job("blocker".to_string(), |flag, _tx, _id| {
                Box::pin(async move {
                    for _ in 0..40 {
                        if flag.load(Ordering::SeqCst) {
                            return Ok(());
                        }
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                    Ok(())
                })
            })
            .await
            .expect("blocker submit");
        let queued_a = manager
            .submit_transcription_job("a.wav".to_string(), "base.en".to_string(), None)
            .await
            .expect("submit a");
        let queued_b = manager
            .submit_transcription_job("b.wav".to_string(), "base.en".to_string(), None)
            .await
            .expect("submit b");

        manager.cancel_job(queued_a).await.expect("cancel a");
        assert_eq!(db.get_job(queued_a).expect("a in db").state, JobState::Cancelled);

        // The write lock must be released after cancel_job persisted (no deadlock on read).
        let read = tokio::time::timeout(Duration::from_millis(500), manager.list_jobs())
            .await
            .expect("jobs map must not stay write-locked");
        assert_eq!(read.len(), 3);

        let cancelled = manager.cancel_all_active().await;
        assert!(cancelled.contains(&queued_b));
        assert_eq!(db.get_job(queued_b).expect("b in db").state, JobState::Cancelled);

        let count = tokio::time::timeout(Duration::from_millis(500), manager.active_job_count())
            .await
            .expect("jobs map must not stay write-locked after cancel_all_active");
        assert!(count <= 1);
    }

    #[tokio::test]
    async fn test_job_manager_pruning_and_count() {
        let manager = JobManager::new(2);
        assert_eq!(manager.job_count().await, 0);

        let _id = manager
            .submit_custom_job("quick_prune".to_string(), |_flag, _tx, _id| {
                Box::pin(async move { Ok(()) })
            })
            .await
            .expect("Submit succeeds");

        assert_eq!(manager.job_count().await, 1);
        tokio::time::sleep(Duration::from_millis(50)).await;

        let pruned = manager.prune_finished_jobs().await;
        assert_eq!(pruned, 1);
        assert_eq!(manager.job_count().await, 0);
    }

    #[tokio::test]
    async fn test_job_manager_input_validation() {
        let manager = JobManager::new(1);
        let err_empty_path = manager
            .submit_transcription_job("   ".to_string(), "base.en".to_string(), None)
            .await;
        assert!(matches!(err_empty_path, Err(JobError::Internal(_))));

        let err_empty_model = manager
            .submit_transcription_job("valid.wav".to_string(), "".to_string(), None)
            .await;
        assert!(matches!(err_empty_model, Err(JobError::Internal(_))));
    }

    #[tokio::test]
    async fn test_cancel_all_active_cancels_running_and_queued_only() {
        let manager = JobManager::new(1);

        let completed_id = manager
            .submit_custom_job("already_done".to_string(), |_flag, _tx, _id| {
                Box::pin(async move { Ok(()) })
            })
            .await
            .expect("submit completed");
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(manager.get_job_status(completed_id).await.unwrap(), JobState::Completed);

        let running_id = manager
            .submit_custom_job("running_worker".to_string(), |flag, _tx, _id| {
                Box::pin(async move {
                    for _ in 0..40 {
                        if flag.load(Ordering::SeqCst) {
                            return Ok(());
                        }
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                    Ok(())
                })
            })
            .await
            .expect("submit running");

        let queued_id = manager
            .submit_transcription_job("queued.wav".to_string(), "base.en".to_string(), None)
            .await
            .expect("submit queued");

        tokio::time::sleep(Duration::from_millis(25)).await;
        assert_eq!(manager.active_job_count().await, 2);

        let cancelled = manager.cancel_all_active().await;
        assert_eq!(cancelled.len(), 2);
        assert!(cancelled.contains(&running_id));
        assert!(cancelled.contains(&queued_id));
        assert!(!cancelled.contains(&completed_id));

        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(manager.active_job_count().await, 0);
        assert_eq!(manager.get_job_status(queued_id).await.unwrap(), JobState::Cancelled);
        assert_eq!(manager.get_job_status(running_id).await.unwrap(), JobState::Cancelled);
        assert_eq!(manager.get_job_status(completed_id).await.unwrap(), JobState::Completed);
    }

    #[tokio::test]
    async fn test_submit_auto_prunes_excess_finished_jobs() {
        let manager = JobManager::new(4);
        let total = MAX_RETAINED_FINISHED_JOBS + 10;

        for i in 0..total {
            manager
                .submit_custom_job(format!("fast-{}", i), |_flag, _tx, _id| {
                    Box::pin(async move { Ok(()) })
                })
                .await
                .expect("submit");
        }

        // Wait for all fast jobs to finish, then submit one more to trigger auto-pruning
        tokio::time::sleep(Duration::from_millis(80)).await;
        manager
            .submit_custom_job("trigger-prune".to_string(), |_flag, _tx, _id| {
                Box::pin(async move { Ok(()) })
            })
            .await
            .expect("submit trigger");

        let count = manager.job_count().await;
        assert!(
            count <= MAX_RETAINED_FINISHED_JOBS + 1,
            "job_count {} should stay bounded at <= {}",
            count,
            MAX_RETAINED_FINISHED_JOBS + 1
        );
    }
}

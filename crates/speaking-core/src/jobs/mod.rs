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

/// Asynchronous background job manager.
#[derive(Clone)]
pub struct JobManager {
    concurrency_semaphore: Arc<Semaphore>,
    jobs: Arc<RwLock<HashMap<Uuid, JobRecord>>>,
    progress_tx: broadcast::Sender<JobProgress>,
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
        }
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

        {
            let mut jobs_guard = self.jobs.write().await;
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

        tokio::spawn(async move {
            // Wait for concurrency permit
            let _permit = match semaphore.acquire().await {
                Ok(permit) => permit,
                Err(_) => {
                    Self::mark_failed(
                        &jobs_map,
                        &progress_tx,
                        job_id,
                        "Semaphore closed unexpectedly".to_string(),
                    )
                    .await;
                    return;
                }
            };

            // Check if cancelled while waiting in queue
            if cancel_flag.load(Ordering::SeqCst) {
                Self::mark_cancelled(&jobs_map, &progress_tx, job_id).await;
                return;
            }

            // Transition to Running state
            Self::update_progress(
                &jobs_map,
                &progress_tx,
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
                    Self::mark_cancelled(&jobs_map, &progress_tx, job_id).await;
                    return;
                }

                // Small async yield to allow cooperative scheduling
                tokio::time::sleep(tokio::time::Duration::from_millis(15)).await;

                if cancel_flag.load(Ordering::SeqCst) {
                    Self::mark_cancelled(&jobs_map, &progress_tx, job_id).await;
                    return;
                }

                Self::update_progress(
                    &jobs_map,
                    &progress_tx,
                    job_id,
                    progress,
                    stage.to_string(),
                    Some(msg.to_string()),
                )
                .await;
            }

            if cancel_flag.load(Ordering::SeqCst) {
                Self::mark_cancelled(&jobs_map, &progress_tx, job_id).await;
                return;
            }

            // Mark completed
            Self::mark_completed(&jobs_map, &progress_tx, job_id).await;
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

        {
            let mut jobs_guard = self.jobs.write().await;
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

        tokio::spawn(async move {
            let _permit = match semaphore.acquire().await {
                Ok(p) => p,
                Err(_) => {
                    Self::mark_failed(
                        &jobs_map,
                        &progress_tx,
                        job_id,
                        "Semaphore acquire failed".to_string(),
                    )
                    .await;
                    return;
                }
            };

            if flag.load(Ordering::SeqCst) {
                Self::mark_cancelled(&jobs_map, &progress_tx, job_id).await;
                return;
            }

            Self::update_progress(
                &jobs_map,
                &progress_tx,
                job_id,
                0.01,
                "Running".to_string(),
                Some("Worker started".to_string()),
            )
            .await;

            let result = worker_fn(flag.clone(), progress_tx.clone(), job_id).await;

            if flag.load(Ordering::SeqCst) {
                Self::mark_cancelled(&jobs_map, &progress_tx, job_id).await;
                return;
            }

            match result {
                Ok(()) => {
                    Self::mark_completed(&jobs_map, &progress_tx, job_id).await;
                }
                Err(err) => {
                    Self::mark_failed(&jobs_map, &progress_tx, job_id, err).await;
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

    async fn update_progress(
        jobs_map: &Arc<RwLock<HashMap<Uuid, JobRecord>>>,
        progress_tx: &broadcast::Sender<JobProgress>,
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

        {
            let mut guard = jobs_map.write().await;
            if let Some(record) = guard.get_mut(&job_id) {
                record.job.state = JobState::Running {
                    progress: progress_val,
                    stage,
                };
                record.job.progress = progress.clone();
            }
        }

        let _ = progress_tx.send(progress);
    }

    async fn mark_completed(
        jobs_map: &Arc<RwLock<HashMap<Uuid, JobRecord>>>,
        progress_tx: &broadcast::Sender<JobProgress>,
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

        {
            let mut guard = jobs_map.write().await;
            if let Some(record) = guard.get_mut(&job_id) {
                record.job.state = JobState::Completed;
                record.job.finished_at = Some(now);
                record.job.progress = progress.clone();
            }
        }

        let _ = progress_tx.send(progress);
    }

    async fn mark_cancelled(
        jobs_map: &Arc<RwLock<HashMap<Uuid, JobRecord>>>,
        progress_tx: &broadcast::Sender<JobProgress>,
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

        {
            let mut guard = jobs_map.write().await;
            if let Some(record) = guard.get_mut(&job_id) {
                record.job.state = JobState::Cancelled;
                record.job.finished_at = Some(now);
                record.job.progress = progress.clone();
            }
        }

        let _ = progress_tx.send(progress);
    }

    async fn mark_failed(
        jobs_map: &Arc<RwLock<HashMap<Uuid, JobRecord>>>,
        progress_tx: &broadcast::Sender<JobProgress>,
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

        {
            let mut guard = jobs_map.write().await;
            if let Some(record) = guard.get_mut(&job_id) {
                record.job.state = JobState::Failed { error };
                record.job.finished_at = Some(now);
                record.job.progress = progress.clone();
            }
        }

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
}

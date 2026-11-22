use thiserror::Error;

#[derive(Error, Debug)]
pub enum JobError {
    #[error("Job not found: {0}")]
    NotFound(uuid::Uuid),

    #[error("Job is already running: {0}")]
    AlreadyRunning(uuid::Uuid),

    #[error("Job has already terminated with status: {0}")]
    AlreadyFinished(String),

    #[error("Job queue is full (capacity: {0})")]
    QueueFull(usize),

    #[error("Job execution cancelled: {0}")]
    Cancelled(uuid::Uuid),

    #[error("Worker thread or background task panicked: {0}")]
    WorkerPanicked(String),

    #[error("Internal job error: {0}")]
    Internal(String),
}

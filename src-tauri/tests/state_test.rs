use ielts_speaking_studio_lib::state::{AppState, TRANSCRIPTION_JOB_CONCURRENCY};
use std::fs;
use std::path::PathBuf;
use tempfile::tempdir;

const OPUS_FILES: [&str; 4] = [
    "encoder_model_quantized.onnx",
    "decoder_model_quantized.onnx",
    "decoder_with_past_model_quantized.onnx",
    "tokenizer.json",
];

fn write_complete_opus_dir(dir: &std::path::Path) {
    fs::create_dir_all(dir).expect("create opus dir");
    for file in OPUS_FILES {
        fs::write(dir.join(file), b"stub").expect("write opus stub");
    }
}

#[test]
fn test_app_state_creates_models_dir_on_startup() {
    let temp = tempdir().expect("tempdir");
    let app_dir = temp.path().join("app");
    fs::create_dir_all(&app_dir).expect("create app dir");

    let _state = AppState::new(app_dir.join("studio.db"), app_dir.join("documents"), 1)
        .expect("AppState::new");
    assert!(app_dir.join("models").is_dir(), "<app_dir>/models must be created on startup");

    let mem_dir = temp.path().join("mem");
    let _mem_state = AppState::new_in_memory(&mem_dir, 1).expect("AppState::new_in_memory");
    assert!(mem_dir.join("models").is_dir());
}

#[test]
fn test_transcription_job_concurrency_is_one() {
    assert_eq!(TRANSCRIPTION_JOB_CONCURRENCY, 1);
}

#[tokio::test]
async fn test_app_state_clamps_transcription_job_concurrency_to_one() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::sync::Notify;

    let temp = tempdir().expect("tempdir");
    // Even if a caller passes >1, AppState must clamp job concurrency to 1.
    let state = AppState::new_in_memory(temp.path(), 4).expect("AppState");
    let active = Arc::new(AtomicUsize::new(0));
    let max_seen = Arc::new(AtomicUsize::new(0));
    let release = Arc::new(Notify::new());

    for idx in 0..2 {
        let active_c = active.clone();
        let max_c = max_seen.clone();
        let rel_c = release.clone();
        state
            .job_manager
            .submit_custom_job(format!("job-{idx}.wav"), move |_, _, _| {
                Box::pin(async move {
                    let cur = active_c.fetch_add(1, Ordering::SeqCst) + 1;
                    max_c.fetch_max(cur, Ordering::SeqCst);
                    rel_c.notified().await;
                    active_c.fetch_sub(1, Ordering::SeqCst);
                    Ok(())
                })
            })
            .await
            .expect("submit job");
    }

    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
    assert_eq!(max_seen.load(Ordering::SeqCst), 1, "only 1 job may execute concurrently");
    release.notify_waiters();
    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
    release.notify_waiters();
}

#[test]
fn test_opus_candidates_check_resource_dir_after_app_dir() {
    let temp = tempdir().expect("tempdir");
    let app_dir = temp.path().join("app");
    let resource_dir = temp.path().join("Contents").join("Resources");

    let candidates =
        AppState::resolve_opus_model_candidates_with_resources(&app_dir, Some(&resource_dir));
    assert_eq!(candidates[0], app_dir.join("models").join("opus-mt-en-vi"));
    assert_eq!(candidates[1], resource_dir.join("models").join("opus-mt-en-vi"));

    // Only the bundled resource dir has complete weights -> it is selected.
    write_complete_opus_dir(&resource_dir.join("models").join("opus-mt-en-vi"));
    let selected = AppState::resolve_opus_model_dir_with_resources(&app_dir, Some(&resource_dir));
    assert_eq!(selected, resource_dir.join("models").join("opus-mt-en-vi"));

    // User-installed weights in <app_dir>/models take precedence.
    write_complete_opus_dir(&app_dir.join("models").join("opus-mt-en-vi"));
    let selected = AppState::resolve_opus_model_dir_with_resources(&app_dir, Some(&resource_dir));
    assert_eq!(selected, app_dir.join("models").join("opus-mt-en-vi"));
}

#[test]
fn test_model_search_dirs_include_resource_dir_models() {
    let temp = tempdir().expect("tempdir");
    let resource_dir = temp.path().join("Resources");
    fs::create_dir_all(resource_dir.join("models")).expect("create resource models");

    let state = AppState::new_in_memory(temp.path().join("app"), 1)
        .expect("AppState")
        .with_resource_dir(Some(resource_dir.clone()));
    let dirs = state.resolve_model_search_dirs();
    assert_eq!(dirs[0], state.app_dir.join("models"));
    assert!(
        dirs.contains(&resource_dir.join("models")),
        "resource_dir/models must be searched, got {:?}",
        dirs
    );
}

#[test]
fn test_select_opus_model_dir_never_falls_back_to_relative_models_path() {
    let temp = tempdir().expect("tempdir");
    let empty = temp.path().join("empty");
    fs::create_dir_all(&empty).expect("create empty");

    let fallback = AppState::select_opus_model_dir(&[empty.clone()]);
    assert_ne!(fallback, PathBuf::from("models").join("opus-mt-en-vi"));
    assert!(fallback.is_absolute(), "fallback must be absolute, got {:?}", fallback);
    assert_eq!(fallback, empty);
}

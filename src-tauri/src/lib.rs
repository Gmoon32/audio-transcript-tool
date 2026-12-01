//! Tauri 2 application integration and event orchestration for IELTS Speaking Studio.

pub mod commands;
pub mod events;
pub mod state;

use state::AppState;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use tauri::{Emitter, Manager};

/// Resolves a persistent per-user application data directory for SQLite, imported audio, and documents.
fn resolve_persistent_app_dir<R: tauri::Runtime>(app: &tauri::App<R>) -> PathBuf {
    if let Ok(dir) = app.path().app_data_dir() {
        if std::fs::create_dir_all(&dir).is_ok() {
            return dir;
        }
    }

    #[cfg(target_os = "windows")]
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let dir = PathBuf::from(local_app_data).join("IELTSListeningStudio");
        if std::fs::create_dir_all(&dir).is_ok() {
            return dir;
        }
    }

    #[cfg(not(target_os = "windows"))]
    if let Ok(home) = std::env::var("HOME") {
        let dir = PathBuf::from(home).join(".ielts-listening-studio");
        if std::fs::create_dir_all(&dir).is_ok() {
            return dir;
        }
    }

    let fallback = std::env::temp_dir().join("ielts_listening_studio");
    let _ = std::fs::create_dir_all(&fallback);
    fallback
}

/// Sets up background progress & terminal state event forwarding to Tauri frontend windows.
pub fn setup_app<R: tauri::Runtime>(
    app: &mut tauri::App<R>,
) -> Result<(), Box<dyn std::error::Error>> {
    let app_handle = app.handle().clone();
    let state = app.state::<AppState>();
    let mut progress_rx = state.job_manager.subscribe_progress();

    tauri::async_runtime::spawn(async move {
        use events::{
            TranscriptionProgressPayload, TranscriptionStateChangedPayload,
            EVENT_TRANSCRIPTION_PROGRESS, EVENT_TRANSCRIPTION_PROGRESS_LEGACY,
            EVENT_TRANSCRIPTION_STATE_CHANGED, EVENT_TRANSCRIPTION_STATE_CHANGED_LEGACY,
        };
        use speaking_core::models::jobs::JobState;
        use tokio::sync::broadcast::error::RecvError;

        loop {
            let progress = match progress_rx.recv().await {
                Ok(p) => p,
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => break,
            };

            let payload = TranscriptionProgressPayload {
                job_id: progress.job_id,
                progress: progress.progress,
                stage: progress.stage.clone(),
                message: progress.message.clone(),
                updated_at: progress.updated_at,
            };

            let _ = app_handle.emit(EVENT_TRANSCRIPTION_PROGRESS, &payload);
            let _ = app_handle.emit(EVENT_TRANSCRIPTION_PROGRESS_LEGACY, &payload);

            // Immediately emit state-changed events on terminal stages
            let terminal_state = match progress.stage.as_str() {
                "Completed" => Some(JobState::Completed),
                "Failed" => Some(JobState::Failed {
                    error: progress
                        .message
                        .clone()
                        .unwrap_or_else(|| "Transcription failed".to_string()),
                }),
                "Cancelled" => Some(JobState::Cancelled),
                _ => None,
            };

            if let Some(job_state) = terminal_state {
                let state_payload = TranscriptionStateChangedPayload {
                    job_id: progress.job_id,
                    state: job_state,
                    timestamp: progress.updated_at,
                };
                let _ = app_handle.emit(EVENT_TRANSCRIPTION_STATE_CHANGED, &state_payload);
                let _ = app_handle.emit(EVENT_TRANSCRIPTION_STATE_CHANGED_LEGACY, &state_payload);
            }
        }
    });

    // 2. Pre-warm / preload OPUS-MT translation engine in background if weights exist on disk
    let app_handle = app.handle().clone();
    let translation_engine = state.translation_engine.clone();
    let resource_manager = state.resource_manager.clone();
    let is_updating = state.is_updating.clone();
    tauri::async_runtime::spawn(async move {
        if is_updating.load(Ordering::SeqCst) {
            return;
        }
        let engine_for_unload = translation_engine.clone();
        let res = tokio::task::spawn_blocking(move || translation_engine.preload()).await;

        if is_updating.load(Ordering::SeqCst) {
            engine_for_unload.unload();
            resource_manager.on_translation_unloaded().await;
            return;
        }

        if let Ok(Ok(())) = res {
            resource_manager
                .on_translation_loaded("opus-mt-en-vi-int8")
                .await;
            #[cfg(debug_assertions)]
            eprintln!("[speaking-core] OPUS-MT translation engine preloaded and warm in RAM, ready for instant translation.");
        } else if let Ok(Err(_err)) = res {
            #[cfg(debug_assertions)]
            eprintln!("[speaking-core] OPUS-MT background preload note: {}", _err);
        }
        let _ = app_handle.emit(events::EVENT_MODEL_STARTUP_PRELOAD_FINISHED, ());
    });

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            // Register desktop updater plugin only when `plugins.updater` is configured
            // (official release overlay) so local dev and community fork builds launch cleanly.
            #[cfg(desktop)]
            {
                if commands::updater::has_updater_plugin_config(app.config()) {
                    app.handle()
                        .plugin(tauri_plugin_updater::Builder::new().build())?;
                }
            }

            let app_dir = resolve_persistent_app_dir(app);
            let db_path = app_dir.join("studio.db");
            let docs_dir = app_dir.join("documents");
            // Bundled resources (e.g. `Contents/Resources` on macOS) may ship models.
            let resource_dir = app.path().resource_dir().ok();

            let app_state = AppState::new(
                db_path,
                docs_dir,
                crate::state::TRANSCRIPTION_JOB_CONCURRENCY,
            )
            .map_err(|e| Box::new(e) as Box<dyn std::error::Error>)?
            .with_resource_dir(resource_dir);
            app.manage(app_state);

            setup_app(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::import_audio,
            commands::import_audio_bytes,
            commands::start_transcription,
            commands::get_transcription_status,
            commands::cancel_transcription,
            commands::get_transcript,
            commands::get_full_script,
            commands::get_timeline,
            commands::get_word_at_time,
            commands::seek_to_word,
            commands::seek_to_sentence,
            commands::import_document,
            commands::import_document_bytes,
            commands::attach_document_to_session,
            commands::get_document_metadata,
            commands::read_document_content,
            commands::read_document_text,
            commands::save_document_text,
            commands::save_document_bytes,
            commands::get_document_annotations,
            commands::save_document_annotations,
            commands::delete_document,
            commands::list_documents_for_session,
            commands::list_learning_sessions,
            commands::save_learning_session,
            commands::delete_learning_session,
            commands::export_transcript,
            commands::translate_text,
            commands::translate_transcript,
            commands::get_transcript_translation,
            commands::unload_translation_model,
            commands::unload_transcription_model,
            commands::get_model_status,
            commands::clear_translation_cache,
            commands::preload_translation_model,
            commands::updater::get_updater_runtime_info,
            commands::updater::check_for_update,
            commands::updater::download_update,
            commands::updater::cancel_update_download,
            commands::updater::discard_pending_update,
            commands::updater::install_update_and_relaunch,
            commands::updater::open_external_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

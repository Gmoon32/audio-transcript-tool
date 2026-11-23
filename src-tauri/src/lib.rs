//! Tauri 2 application integration and event orchestration for IELTS Speaking Studio.

pub mod commands;
pub mod events;
pub mod state;

use state::AppState;
use tauri::Manager;

/// Sets up background progress event forwarding to Tauri frontend windows.
pub fn setup_app<R: tauri::Runtime>(app: &mut tauri::App<R>) -> Result<(), Box<dyn std::error::Error>> {
    let app_handle = app.handle().clone();
    let state = app.state::<AppState>();
    let mut progress_rx = state.job_manager.subscribe_progress();

    tauri::async_runtime::spawn(async move {
        while let Ok(progress) = progress_rx.recv().await {
            use events::{
                TranscriptionProgressPayload, EVENT_TRANSCRIPTION_PROGRESS,
                EVENT_TRANSCRIPTION_PROGRESS_LEGACY,
            };
            use tauri::Emitter;

            let payload = TranscriptionProgressPayload {
                job_id: progress.job_id,
                progress: progress.progress,
                stage: progress.stage,
                message: progress.message,
                updated_at: progress.updated_at,
            };

            let _ = app_handle.emit(EVENT_TRANSCRIPTION_PROGRESS, &payload);
            let _ = app_handle.emit(EVENT_TRANSCRIPTION_PROGRESS_LEGACY, &payload);
        }
    });

    // 2. Pre-warm / preload OPUS-MT translation engine in background so it is instantly ready on startup
    let translation_engine = state.translation_engine.clone();
    let resource_manager = state.resource_manager.clone();
    tauri::async_runtime::spawn(async move {
        let res = tokio::task::spawn_blocking(move || {
            translation_engine.preload()
        })
        .await;

        if let Ok(Ok(())) = res {
            resource_manager.on_translation_loaded("opus-mt-en-vi-int8").await;
            #[cfg(debug_assertions)]
            eprintln!("[speaking-core] OPUS-MT translation engine preloaded and warm in RAM, ready for instant translation.");
        } else if let Ok(Err(_err)) = res {
            #[cfg(debug_assertions)]
            eprintln!("[speaking-core] OPUS-MT background preload note: {}", _err);
        }
    });

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app_dir = std::env::temp_dir().join("ielts_speaking_studio");
    let _ = std::fs::create_dir_all(&app_dir);
    let db_path = app_dir.join("studio.db");
    let docs_dir = app_dir.join("documents");

    let app_state = AppState::new(db_path, docs_dir, 2)
        .expect("Failed to initialize application state");

    tauri::Builder::default()
        .manage(app_state)
        .setup(|app| {
            setup_app(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::import_audio,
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

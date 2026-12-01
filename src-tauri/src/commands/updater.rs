//! Rust-owned auto-updater service and vetted external URL opener for IELTS Listening Studio.
//!
//! Security & reliability invariants:
//! - WebView has zero direct access to `updater:*`, `process:*`, or `opener:*` permissions.
//! - Channel manifest URLs are hardcoded in Rust (never supplied by JS).
//! - Remote artifact download URLs must pass strict `https://` + GitHub host allowlist checks.
//! - `install_update_and_relaunch` sets `is_updating = true`, drains active Whisper jobs,
//!   unloads OPUS-MT ONNX sessions, checkpoints/backs up SQLite via `prepare_for_update_backup`,
//!   and executes `update.install(&bytes)` before restarting on non-Windows targets.

use crate::commands::CommandError;
use crate::state::AppState;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;
#[cfg(not(desktop))]
use tauri::Url;
#[cfg(desktop)]
use url::Url;
use uuid::Uuid;

#[cfg(desktop)]
use crate::commands::ensure_not_updating;
#[cfg(desktop)]
use crate::events::{UpdaterDownloadProgressPayload, EVENT_UPDATER_DOWNLOAD_PROGRESS};
#[cfg(desktop)]
use crate::state::StagedUpdate;
#[cfg(desktop)]
use std::sync::atomic::Ordering;
#[cfg(desktop)]
use std::sync::Arc;
#[cfg(desktop)]
use std::time::Instant;
#[cfg(desktop)]
use tauri::Emitter;
#[cfg(desktop)]
use tauri_plugin_updater::UpdaterExt;

pub const MANUAL_DOWNLOAD_URL: &str =
    "https://github.com/Gmoon32/audio-transcript-tool/releases/latest";
pub const STABLE_ENDPOINT_URL: &str =
    "https://github.com/Gmoon32/audio-transcript-tool/releases/latest/download/latest.json";
pub const BETA_ENDPOINT_URL: &str =
    "https://github.com/Gmoon32/audio-transcript-tool/releases/download/channel-beta/latest.json";
const RELEASE_TAG_BASE_URL: &str =
    "https://github.com/Gmoon32/audio-transcript-tool/releases/tag/";
const PLACEHOLDER_PUBKEY_MARKER: &str = "REPLACE_WITH_MINISIGN_PUBKEY";
const ALLOWED_DOWNLOAD_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];
const JOB_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(desktop)]
const CHECK_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
#[cfg(desktop)]
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    Stable,
    Beta,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterRuntimeInfo {
    pub current_version: String,
    pub enabled: bool,
    pub unsupported_reason: Option<String>,
    pub supports_in_app_install: bool,
    pub manual_download_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub version: String,
    pub channel: UpdateChannel,
    pub pub_date: Option<String>,
    pub notes: String,
    pub release_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DownloadStartedResponse {
    pub download_id: Uuid,
}

/// Pure input snapshot used to deterministically compute `UpdaterRuntimeInfo`.
#[derive(Debug, Clone)]
pub struct RuntimeProbeInput {
    pub current_version: String,
    pub is_desktop: bool,
    pub is_debug_build: bool,
    pub dev_updater_env_enabled: bool,
    pub configured_pubkey: Option<String>,
    pub supports_in_app_install: bool,
}

/// Maps an update channel to its hardcoded GitHub CDN manifest URL.
pub fn endpoint_for_channel(channel: UpdateChannel) -> &'static str {
    match channel {
        UpdateChannel::Stable => STABLE_ENDPOINT_URL,
        UpdateChannel::Beta => BETA_ENDPOINT_URL,
    }
}

/// Builds the canonical GitHub Release tag URL for a given SemVer version string.
pub fn build_release_tag_url(version: &str) -> String {
    let trimmed = version.trim();
    if trimmed.is_empty() {
        return MANUAL_DOWNLOAD_URL.to_string();
    }
    if trimmed.starts_with('v') {
        format!("{}{}", RELEASE_TAG_BASE_URL, trimmed)
    } else {
        format!("{}v{}", RELEASE_TAG_BASE_URL, trimmed)
    }
}

/// Returns `true` when `pubkey` is a non-empty, non-placeholder Minisign public key string.
pub fn is_valid_minisign_pubkey(pubkey: &str) -> bool {
    let trimmed = pubkey.trim();
    !trimmed.is_empty() && !trimmed.contains(PLACEHOLDER_PUBKEY_MARKER)
}

/// Extracts `plugins.updater.pubkey` from Tauri's runtime configuration, if present.
pub fn extract_configured_pubkey(config: &tauri::Config) -> Option<String> {
    config
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("pubkey"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
}

/// Returns `true` when `plugins.updater` is present in Tauri config with a string `pubkey` field,
/// ensuring `tauri_plugin_updater::Builder::new().build()` will deserialize cleanly without panicking
/// on fork/dev builds that omit `tauri.release.conf.json`.
pub fn has_updater_plugin_config(config: &tauri::Config) -> bool {
    extract_configured_pubkey(config).is_some()
}

/// Pure, platform-agnostic runtime capability evaluator.
pub fn evaluate_runtime_info(input: &RuntimeProbeInput) -> UpdaterRuntimeInfo {
    if !input.is_desktop {
        return UpdaterRuntimeInfo {
            current_version: input.current_version.clone(),
            enabled: false,
            unsupported_reason: Some("unsupported-platform".to_string()),
            supports_in_app_install: false,
            manual_download_url: MANUAL_DOWNLOAD_URL.to_string(),
        };
    }

    if input.is_debug_build && !input.dev_updater_env_enabled {
        return UpdaterRuntimeInfo {
            current_version: input.current_version.clone(),
            enabled: false,
            unsupported_reason: Some("dev-build".to_string()),
            supports_in_app_install: false,
            manual_download_url: MANUAL_DOWNLOAD_URL.to_string(),
        };
    }

    let pubkey_ok = input
        .configured_pubkey
        .as_deref()
        .is_some_and(is_valid_minisign_pubkey);
    if !pubkey_ok {
        return UpdaterRuntimeInfo {
            current_version: input.current_version.clone(),
            enabled: false,
            unsupported_reason: Some("unconfigured".to_string()),
            supports_in_app_install: false,
            manual_download_url: MANUAL_DOWNLOAD_URL.to_string(),
        };
    }

    UpdaterRuntimeInfo {
        current_version: input.current_version.clone(),
        enabled: true,
        unsupported_reason: None,
        supports_in_app_install: input.supports_in_app_install,
        manual_download_url: MANUAL_DOWNLOAD_URL.to_string(),
    }
}

/// Validates a remote update artifact URL against strict `https://` + GitHub host allowlist rules.
pub fn validate_download_url(raw_url: &str) -> Result<Url, CommandError> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty()
        || trimmed
            .bytes()
            .any(|b| b <= 0x1F || b == 0x7F || b.is_ascii_whitespace())
    {
        return Err(CommandError::new(
            "CHECK_FAILED",
            "Update download URL contains invalid characters.",
            None,
        ));
    }

    let parsed = Url::parse(trimmed).map_err(|e| {
        CommandError::new(
            "CHECK_FAILED",
            format!("Invalid update download URL: {}", e),
            None,
        )
    })?;

    if parsed.scheme() != "https" {
        return Err(CommandError::new(
            "CHECK_FAILED",
            "Update download URL must use https://.",
            None,
        ));
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(CommandError::new(
            "CHECK_FAILED",
            "Update download URL must not contain embedded credentials.",
            None,
        ));
    }

    let host = parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase())
        .unwrap_or_default();
    if !ALLOWED_DOWNLOAD_HOSTS.contains(&host.as_str()) {
        return Err(CommandError::new(
            "CHECK_FAILED",
            format!(
                "Update download host '{}' is not in the trusted GitHub Releases allowlist.",
                host
            ),
            None,
        ));
    }

    Ok(parsed)
}

/// Validates an external URL requested by the UI before delegating to the OS browser opener.
/// Strictly requires `https://` with a non-empty host and no credentials or control characters.
pub fn validate_external_https_url(raw_url: &str) -> Result<String, CommandError> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty()
        || trimmed
            .bytes()
            .any(|b| b <= 0x1F || b == 0x7F || b.is_ascii_whitespace())
    {
        return Err(CommandError::new(
            "INVALID_ARGUMENT",
            "External URL is empty or contains invalid characters.",
            None,
        ));
    }

    let parsed = Url::parse(trimmed).map_err(|e| {
        CommandError::new(
            "INVALID_ARGUMENT",
            format!("Invalid external URL: {}", e),
            None,
        )
    })?;

    if parsed.scheme() != "https" {
        return Err(CommandError::new(
            "INVALID_ARGUMENT",
            "Only https:// URLs can be opened externally.",
            None,
        ));
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(CommandError::new(
            "INVALID_ARGUMENT",
            "External URL must not contain embedded credentials.",
            None,
        ));
    }

    if parsed.host_str().is_none_or(|h| h.is_empty()) {
        return Err(CommandError::new(
            "INVALID_ARGUMENT",
            "External URL must include a valid hostname.",
            None,
        ));
    }

    Ok(parsed.to_string())
}

/// Executes the safe pre-install teardown sequence on `AppState`:
/// 1. Cancels all active jobs and awaits drain (up to 5s).
/// 2. Unloads OPUS-MT ONNX translation sessions from RAM.
/// 3. Checkpoints SQLite WAL (`TRUNCATE`) and creates an atomic pre-update backup snapshot.
pub async fn prepare_app_state_for_update(
    state: &AppState,
    target_version: &str,
) -> Result<PathBuf, CommandError> {
    // 1. Cooperatively cancel active Whisper/background jobs and drain up to 5 seconds.
    let _cancelled = state.job_manager.cancel_all_active().await;
    let deadline = tokio::time::Instant::now() + JOB_DRAIN_TIMEOUT;
    while state.job_manager.active_job_count().await > 0 {
        if tokio::time::Instant::now() >= deadline {
            return Err(CommandError::new(
                "PRE_INSTALL_FLUSH_FAILED",
                "Active transcription jobs did not stop within 5 seconds before installing update.",
                None,
            ));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // 2. Unload OPUS-MT ONNX sessions off the async runtime to release RAM & file handles cleanly.
    let te = state.translation_engine.clone();
    let _ = tokio::task::spawn_blocking(move || {
        te.unload();
    })
    .await;
    state.resource_manager.on_translation_unloaded().await;

    // 3. Flush SQLite WAL and write atomic online backup snapshot off the async runtime.
    let database = state.database.clone();
    let backups_dir = state.app_dir.join("backups");
    let version_owned = target_version.to_string();

    tokio::task::spawn_blocking(move || {
        database.prepare_for_update_backup(&backups_dir, &version_owned)
    })
    .await
    .map_err(|e| {
        CommandError::new(
            "PRE_INSTALL_FLUSH_FAILED",
            format!("Database pre-update backup task failed: {}", e),
            None,
        )
    })?
    .map_err(|e| {
        CommandError::new(
            "PRE_INSTALL_FLUSH_FAILED",
            format!("Failed to checkpoint and back up studio.db before update: {}", e),
            None,
        )
    })
}

/// Finds the enclosing `.app` bundle's parent directory (e.g. `/Applications` for
/// `/Applications/App.app/Contents/MacOS/app`), falling back to `exe_path.parent()`.
fn macos_app_bundle_parent(exe_path: &Path) -> Option<&Path> {
    for ancestor in exe_path.ancestors() {
        if ancestor
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
        {
            return ancestor.parent();
        }
    }
    exe_path.parent()
}

/// Evaluates macOS in-app updater eligibility from executable path, CPU arch, and a
/// bundle-parent-directory writability predicate:
/// - Rejects `x86_64` (and any non-`aarch64`) macOS binaries.
/// - Rejects mounted DMGs (`/Volumes/`) and Gatekeeper translocation (`/AppTranslocation/`).
/// - Rejects non-writable `.app` parent directories.
pub fn evaluate_macos_in_app_install_with<F>(
    exe_path: &Path,
    arch: &str,
    is_dir_writable: F,
) -> bool
where
    F: FnOnce(&Path) -> bool,
{
    if arch != "aarch64" {
        return false;
    }
    let lossy = exe_path.to_string_lossy();
    if lossy.contains("/Volumes/") || lossy.contains("/AppTranslocation/") {
        return false;
    }
    macos_app_bundle_parent(exe_path).is_some_and(is_dir_writable)
}

/// Checks whether `dir` is an existing writable directory by creating and removing a unique
/// probe file (handles macOS/POSIX ACLs and read-only mounts accurately).
pub fn is_directory_writable(dir: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(dir) else {
        return false;
    };
    if !meta.is_dir() {
        return false;
    }
    let probe_path = dir.join(format!(".ielts-write-probe-{}", Uuid::new_v4()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe_path)
    {
        Ok(file) => {
            drop(file);
            let _ = std::fs::remove_file(&probe_path);
            true
        }
        Err(_) => false,
    }
}

#[cfg(desktop)]
fn detect_supports_in_app_install() -> bool {
    #[cfg(target_os = "windows")]
    {
        let is_portable = std::env::current_exe()
            .ok()
            .and_then(|exe| {
                exe.parent()
                    .map(|dir| std::fs::metadata(dir.join("portable.flag")).is_ok())
            })
            .unwrap_or(false);
        !is_portable
    }
    #[cfg(target_os = "linux")]
    {
        std::env::var_os("APPIMAGE").is_some_and(|v| !v.is_empty())
    }
    #[cfg(target_os = "macos")]
    {
        std::env::current_exe().is_ok_and(|exe| {
            evaluate_macos_in_app_install_with(&exe, std::env::consts::ARCH, is_directory_writable)
        })
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        false
    }
}

async fn current_runtime_info_async(app: &AppHandle) -> UpdaterRuntimeInfo {
    let current_version = app.package_info().version.to_string();

    #[cfg(desktop)]
    {
        let dev_updater_env_enabled = std::env::var("IELTS_ENABLE_DEV_UPDATER")
            .ok()
            .is_some_and(|v| v.trim() == "1");
        let configured_pubkey = extract_configured_pubkey(app.config());
        let supports_in_app_install =
            tokio::task::spawn_blocking(detect_supports_in_app_install)
                .await
                .unwrap_or(false);

        evaluate_runtime_info(&RuntimeProbeInput {
            current_version,
            is_desktop: true,
            is_debug_build: cfg!(debug_assertions),
            dev_updater_env_enabled,
            configured_pubkey,
            supports_in_app_install,
        })
    }

    #[cfg(not(desktop))]
    {
        evaluate_runtime_info(&RuntimeProbeInput {
            current_version,
            is_desktop: false,
            is_debug_build: cfg!(debug_assertions),
            dev_updater_env_enabled: false,
            configured_pubkey: None,
            supports_in_app_install: false,
        })
    }
}

#[cfg(desktop)]
fn map_updater_plugin_error(err: &tauri_plugin_updater::Error, default_code: &str) -> CommandError {
    use tauri_plugin_updater::Error;

    let code = match err {
        Error::Minisign(_)
        | Error::Base64(_)
        | Error::SignatureUtf8(_)
        | Error::SignedVersionMismatch { .. }
        | Error::MissingSignedVersion => "SIGNATURE_INVALID",
        Error::Reqwest(req_err) if req_err.is_timeout() => "TIMEOUT",
        Error::Reqwest(req_err) if req_err.is_connect() || req_err.is_request() => {
            "NETWORK_OFFLINE"
        }
        Error::UnsupportedOs | Error::UnsupportedArch | Error::EmptyEndpoints => {
            "UNSUPPORTED_RUNTIME"
        }
        Error::Network(msg) => {
            let lower = msg.to_ascii_lowercase();
            if lower.contains("timed out") || lower.contains("timeout") {
                "TIMEOUT"
            } else if lower.contains("dns")
                || lower.contains("connect")
                || lower.contains("offline")
            {
                "NETWORK_OFFLINE"
            } else {
                default_code
            }
        }
        _ => default_code,
    };

    CommandError::new(code, err.to_string(), None)
}

// ============================================================================
// Tauri 2 IPC Commands
// ============================================================================

/// Returns updater runtime availability, platform install capability, and fallback GitHub URL.
#[tauri::command]
pub async fn get_updater_runtime_info(
    app: AppHandle,
) -> Result<UpdaterRuntimeInfo, CommandError> {
    Ok(current_runtime_info_async(&app).await)
}

/// Checks GitHub Releases CDN manifest for the selected channel and stages update metadata in Rust.
#[tauri::command]
pub async fn check_for_update(
    channel: UpdateChannel,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<UpdateCheckResult>, CommandError> {
    #[cfg(not(desktop))]
    {
        let _ = (channel, app, state);
        Err(CommandError::new(
            "UNSUPPORTED_RUNTIME",
            "In-app automatic updates are only supported on desktop platforms.",
            None,
        ))
    }

    #[cfg(desktop)]
    {
        let runtime = current_runtime_info_async(&app).await;
        if !runtime.enabled || !has_updater_plugin_config(app.config()) {
            return Err(CommandError::new(
                "UNSUPPORTED_RUNTIME",
                format!(
                    "Updater is unavailable in this build ({}).",
                    runtime
                        .unsupported_reason
                        .as_deref()
                        .unwrap_or("unconfigured")
                ),
                None,
            ));
        }

        let endpoint_url = Url::parse(endpoint_for_channel(channel)).map_err(|e| {
            CommandError::new(
                "CHECK_FAILED",
                format!("Invalid hardcoded updater endpoint: {}", e),
                None,
            )
        })?;

        let updater = app
            .updater_builder()
            .endpoints(vec![endpoint_url])
            .map_err(|e| map_updater_plugin_error(&e, "CHECK_FAILED"))?
            .timeout(CHECK_REQUEST_TIMEOUT)
            .build()
            .map_err(|e| map_updater_plugin_error(&e, "CHECK_FAILED"))?;

        let maybe_update = updater
            .check()
            .await
            .map_err(|e| map_updater_plugin_error(&e, "CHECK_FAILED"))?;

        let Some(update) = maybe_update else {
            return Ok(None);
        };

        // Enforce strict HTTPS + GitHub Releases host allowlist before staging.
        validate_download_url(update.download_url.as_str())?;

        let pub_date = update.date.and_then(|dt| {
            chrono::DateTime::from_timestamp(dt.unix_timestamp(), dt.nanosecond())
                .map(|c| c.to_rfc3339())
        });
        let version = update.version.clone();
        let current_version = update.current_version.clone();
        let notes = update.body.clone().unwrap_or_default();
        let release_url = build_release_tag_url(&version);

        // Abort any superseded download and replace any prior staged update cleanly.
        if let Some((_, prev_handle)) = state.updater.active_download.lock().await.take() {
            prev_handle.abort();
        }
        *state.updater.pending.lock().await = Some(StagedUpdate {
            version: version.clone(),
            channel,
            update,
            verified_bytes: None,
        });

        Ok(Some(UpdateCheckResult {
            current_version,
            version,
            channel,
            pub_date,
            notes,
            release_url,
        }))
    }
}

/// Downloads and cryptographically verifies the staged update in a background Tokio task,
/// streaming throttled `updater://download-progress` events to the frontend.
#[tauri::command]
pub async fn download_update(
    expected_version: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DownloadStartedResponse, CommandError> {
    #[cfg(not(desktop))]
    {
        let _ = (expected_version, app, state);
        Err(CommandError::new(
            "UNSUPPORTED_RUNTIME",
            "In-app automatic updates are only supported on desktop platforms.",
            None,
        ))
    }

    #[cfg(desktop)]
    {
        ensure_not_updating(&state)?;

        let runtime = current_runtime_info_async(&app).await;
        if !runtime.enabled || !runtime.supports_in_app_install {
            return Err(CommandError::new(
                "UNSUPPORTED_RUNTIME",
                "In-app update installation is unavailable on this build; download manually from GitHub.",
                None,
            ));
        }

        // TOCTOU guard: verify staged update matches `expected_version` and re-check host allowlist.
        let update_to_download = {
            let pending_guard = state.updater.pending.lock().await;
            let staged = pending_guard.as_ref().ok_or_else(|| {
                CommandError::new(
                    "DOWNLOAD_FAILED",
                    "No update is currently staged. Check for updates again first.",
                    None,
                )
            })?;
            if staged.version != expected_version {
                return Err(CommandError::new(
                    "DOWNLOAD_FAILED",
                    format!(
                        "Staged update version '{}' does not match requested '{}'.",
                        staged.version, expected_version
                    ),
                    None,
                ));
            }
            validate_download_url(staged.update.download_url.as_str())?;
            staged.update.clone()
        };

        // Cancel any superseded active download.
        if let Some((_, prev_handle)) = state.updater.active_download.lock().await.take() {
            prev_handle.abort();
        }

        let download_id = Uuid::new_v4();
        let updater_state = Arc::clone(&state.updater);
        let app_handle = app.clone();
        let expected_ver = expected_version.clone();

        let task_handle = tokio::spawn(async move {
            let _ = app_handle.emit(
                EVENT_UPDATER_DOWNLOAD_PROGRESS,
                &UpdaterDownloadProgressPayload {
                    download_id,
                    event: "started".to_string(),
                    content_length: None,
                    chunk_length: None,
                    downloaded_bytes: Some(0),
                    error: None,
                },
            );

            let mut downloaded_bytes: u64 = 0;
            let mut last_content_length: Option<u64> = None;
            let mut last_emit = Instant::now()
                .checked_sub(PROGRESS_EMIT_INTERVAL * 2)
                .unwrap_or_else(Instant::now);

            let app_for_chunk = app_handle.clone();
            let result = update_to_download
                .download(
                    |chunk_len, content_len| {
                        downloaded_bytes = downloaded_bytes.saturating_add(chunk_len as u64);
                        if content_len.is_some() {
                            last_content_length = content_len;
                        }
                        if last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
                            last_emit = Instant::now();
                            let _ = app_for_chunk.emit(
                                EVENT_UPDATER_DOWNLOAD_PROGRESS,
                                &UpdaterDownloadProgressPayload {
                                    download_id,
                                    event: "progress".to_string(),
                                    content_length: last_content_length,
                                    chunk_length: Some(chunk_len),
                                    downloaded_bytes: Some(downloaded_bytes),
                                    error: None,
                                },
                            );
                        }
                    },
                    || {
                        // Do not emit "finished" here; `Update::download` runs Minisign signature
                        // verification immediately after this callback returns.
                    },
                )
                .await;

            // Clear active download handle if it still corresponds to this download_id.
            {
                let mut active = updater_state.active_download.lock().await;
                if active.as_ref().is_some_and(|(id, _)| *id == download_id) {
                    *active = None;
                }
            }

            match result {
                Ok(verified_bytes) => {
                    let final_len = verified_bytes.len() as u64;
                    {
                        let mut pending = updater_state.pending.lock().await;
                        if let Some(staged) = pending.as_mut() {
                            if staged.version == expected_ver {
                                staged.verified_bytes = Some(verified_bytes);
                            }
                        }
                    }

                    let _ = app_handle.emit(
                        EVENT_UPDATER_DOWNLOAD_PROGRESS,
                        &UpdaterDownloadProgressPayload {
                            download_id,
                            event: "finished".to_string(),
                            content_length: last_content_length.or(Some(final_len)),
                            chunk_length: None,
                            downloaded_bytes: Some(final_len),
                            error: None,
                        },
                    );
                }
                Err(err) => {
                    let cmd_err = map_updater_plugin_error(&err, "DOWNLOAD_FAILED");
                    let _ = app_handle.emit(
                        EVENT_UPDATER_DOWNLOAD_PROGRESS,
                        &UpdaterDownloadProgressPayload {
                            download_id,
                            event: "failed".to_string(),
                            content_length: last_content_length,
                            chunk_length: None,
                            downloaded_bytes: Some(downloaded_bytes),
                            error: Some(cmd_err.error),
                        },
                    );
                }
            }
        });

        *state.updater.active_download.lock().await = Some((download_id, task_handle));

        Ok(DownloadStartedResponse { download_id })
    }
}

/// Cancels an active update download task and emits a `"cancelled"` progress event.
#[tauri::command]
pub async fn cancel_update_download(
    download_id: Uuid,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    #[cfg(not(desktop))]
    {
        let _ = (download_id, app, state);
        Ok(())
    }

    #[cfg(desktop)]
    {
        let cancelled = {
            let mut active = state.updater.active_download.lock().await;
            if active.as_ref().is_some_and(|(id, _)| *id == download_id) {
                if let Some((_, handle)) = active.take() {
                    handle.abort();
                }
                true
            } else {
                false
            }
        };

        if cancelled {
            let _ = app.emit(
                EVENT_UPDATER_DOWNLOAD_PROGRESS,
                &UpdaterDownloadProgressPayload {
                    download_id,
                    event: "cancelled".to_string(),
                    content_length: None,
                    chunk_length: None,
                    downloaded_bytes: None,
                    error: None,
                },
            );
        }

        Ok(())
    }
}

/// Drops any staged update metadata and verified installer bytes from memory.
#[tauri::command]
pub async fn discard_pending_update(state: State<'_, AppState>) -> Result<(), CommandError> {
    #[cfg(not(desktop))]
    {
        let _ = state;
        Ok(())
    }

    #[cfg(desktop)]
    {
        if let Some((_, handle)) = state.updater.active_download.lock().await.take() {
            handle.abort();
        }
        *state.updater.pending.lock().await = None;
        Ok(())
    }
}

/// Executes atomic pre-install teardown (write freeze -> cancel/drain jobs -> unload OPUS-MT
/// -> SQLite WAL checkpoint & backup) and installs the verified staged update.
#[tauri::command]
pub async fn install_update_and_relaunch(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    #[cfg(not(desktop))]
    {
        let _ = (app, state);
        Err(CommandError::new(
            "UNSUPPORTED_RUNTIME",
            "In-app update installation is only supported on desktop platforms.",
            None,
        ))
    }

    #[cfg(desktop)]
    {
        let runtime = current_runtime_info_async(&app).await;
        if !runtime.enabled || !runtime.supports_in_app_install {
            return Err(CommandError::new(
                "UNSUPPORTED_RUNTIME",
                "In-app update installation is unavailable on this build.",
                None,
            ));
        }

        // Atomically acquire exclusive update-install guard so concurrent writes are blocked.
        if state
            .is_updating
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err(CommandError::new(
                "INSTALL_FAILED",
                "An update installation is already in progress.",
                None,
            ));
        }

        let staged = {
            let mut pending = state.updater.pending.lock().await;
            match pending.take() {
                Some(s) if s.verified_bytes.is_some() => s,
                other => {
                    *pending = other;
                    state.is_updating.store(false, Ordering::SeqCst);
                    return Err(CommandError::new(
                        "INSTALL_FAILED",
                        "No verified update package is ready to install.",
                        None,
                    ));
                }
            }
        };

        // Safe teardown: cancel/drain jobs -> unload translation ONNX -> WAL checkpoint & backup.
        if let Err(err) = prepare_app_state_for_update(&state, &staged.version).await {
            *state.updater.pending.lock().await = Some(staged);
            state.is_updating.store(false, Ordering::SeqCst);
            return Err(err);
        }

        let install_res = tokio::task::spawn_blocking(move || {
            let bytes = staged.verified_bytes.as_deref().unwrap_or(&[]);
            match staged.update.install(bytes) {
                Ok(()) => Ok(()),
                Err(err) => Err(Box::new((err, staged))),
            }
        })
        .await;

        match install_res {
            Ok(Ok(())) => {
                // On Windows, `Update::install` launches NSIS and exits the process directly.
                // On macOS/Linux, restart the app cleanly into the newly installed binary.
                #[cfg(not(target_os = "windows"))]
                app.restart();

                Ok(())
            }
            Ok(Err(boxed)) => {
                let (err, restored_staged) = *boxed;
                *state.updater.pending.lock().await = Some(restored_staged);
                state.is_updating.store(false, Ordering::SeqCst);
                Err(map_updater_plugin_error(&err, "INSTALL_FAILED"))
            }
            Err(join_err) => {
                state.is_updating.store(false, Ordering::SeqCst);
                Err(CommandError::new(
                    "INSTALL_FAILED",
                    format!("Update installation task panicked: {}", join_err),
                    None,
                ))
            }
        }
    }
}

/// Opens a vetted `https://` URL in the user's system browser via `tauri-plugin-opener`.
#[tauri::command]
pub async fn open_external_url(url: String, app: AppHandle) -> Result<(), CommandError> {
    let safe_url = validate_external_https_url(&url)?;
    tokio::task::spawn_blocking(move || {
        app.opener()
            .open_url(safe_url, None::<&str>)
            .map_err(|e| CommandError::new("OPENER_FAILED", e.to_string(), None))
    })
    .await
    .map_err(|e| CommandError::new("TASK_ERROR", e.to_string(), None))?
}

use ielts_speaking_studio_lib::commands::updater::{
    build_release_tag_url, endpoint_for_channel, evaluate_runtime_info, is_valid_minisign_pubkey,
    prepare_app_state_for_update, validate_download_url, validate_external_https_url,
    DownloadStartedResponse, RuntimeProbeInput, UpdateChannel, UpdateCheckResult,
    UpdaterRuntimeInfo, MANUAL_DOWNLOAD_URL,
};
use ielts_speaking_studio_lib::commands::CommandErrorDetail;
use ielts_speaking_studio_lib::events::{
    UpdaterDownloadProgressPayload, EVENT_UPDATER_DOWNLOAD_PROGRESS,
};
use ielts_speaking_studio_lib::state::AppState;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tempfile::tempdir;
use uuid::Uuid;

#[test]
fn test_updater_runtime_info_matrix_for_dev_fork_portable_and_mobile() {
    // 1. Mobile / Android runtime -> unsupported-platform
    let mobile = evaluate_runtime_info(&RuntimeProbeInput {
        current_version: "0.1.0".to_string(),
        is_desktop: false,
        is_debug_build: false,
        dev_updater_env_enabled: false,
        configured_pubkey: Some("RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3".to_string()),
        supports_in_app_install: false,
    });
    assert!(!mobile.enabled);
    assert_eq!(mobile.unsupported_reason.as_deref(), Some("unsupported-platform"));
    assert!(!mobile.supports_in_app_install);
    assert_eq!(mobile.manual_download_url, MANUAL_DOWNLOAD_URL);

    // 2. Desktop debug build without IELTS_ENABLE_DEV_UPDATER=1 -> dev-build
    let dev = evaluate_runtime_info(&RuntimeProbeInput {
        current_version: "0.1.0".to_string(),
        is_desktop: true,
        is_debug_build: true,
        dev_updater_env_enabled: false,
        configured_pubkey: Some("RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3".to_string()),
        supports_in_app_install: true,
    });
    assert!(!dev.enabled);
    assert_eq!(dev.unsupported_reason.as_deref(), Some("dev-build"));
    assert!(!dev.supports_in_app_install);

    // 3. Release community fork (missing pubkey) -> unconfigured
    let fork = evaluate_runtime_info(&RuntimeProbeInput {
        current_version: "0.1.0".to_string(),
        is_desktop: true,
        is_debug_build: false,
        dev_updater_env_enabled: false,
        configured_pubkey: None,
        supports_in_app_install: true,
    });
    assert!(!fork.enabled);
    assert_eq!(fork.unsupported_reason.as_deref(), Some("unconfigured"));
    assert!(!fork.supports_in_app_install);

    // 4. Release with placeholder pubkey -> unconfigured
    let placeholder = evaluate_runtime_info(&RuntimeProbeInput {
        current_version: "0.1.0".to_string(),
        is_desktop: true,
        is_debug_build: false,
        dev_updater_env_enabled: false,
        configured_pubkey: Some("REPLACE_WITH_MINISIGN_PUBKEY_BEFORE_RELEASE".to_string()),
        supports_in_app_install: true,
    });
    assert!(!placeholder.enabled);
    assert_eq!(placeholder.unsupported_reason.as_deref(), Some("unconfigured"));
    assert!(!placeholder.supports_in_app_install);

    // 5. Release with valid pubkey on portable/non-AppImage/AppTranslocation -> enabled, manual-only
    let portable = evaluate_runtime_info(&RuntimeProbeInput {
        current_version: "0.1.0".to_string(),
        is_desktop: true,
        is_debug_build: false,
        dev_updater_env_enabled: false,
        configured_pubkey: Some("dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDEyMzQ=".to_string()),
        supports_in_app_install: false,
    });
    assert!(portable.enabled);
    assert_eq!(portable.unsupported_reason, None);
    assert!(!portable.supports_in_app_install);

    // 6. Release with valid pubkey on standard desktop install -> fully enabled
    let standard = evaluate_runtime_info(&RuntimeProbeInput {
        current_version: "0.2.0".to_string(),
        is_desktop: true,
        is_debug_build: false,
        dev_updater_env_enabled: false,
        configured_pubkey: Some("dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDEyMzQ=".to_string()),
        supports_in_app_install: true,
    });
    assert!(standard.enabled);
    assert_eq!(standard.unsupported_reason, None);
    assert!(standard.supports_in_app_install);
    assert_eq!(standard.current_version, "0.2.0");

    // 7. Debug build with IELTS_ENABLE_DEV_UPDATER=1 + valid pubkey -> enabled
    let dev_override = evaluate_runtime_info(&RuntimeProbeInput {
        current_version: "0.1.0".to_string(),
        is_desktop: true,
        is_debug_build: true,
        dev_updater_env_enabled: true,
        configured_pubkey: Some("dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDEyMzQ=".to_string()),
        supports_in_app_install: true,
    });
    assert!(dev_override.enabled);
    assert_eq!(dev_override.unsupported_reason, None);
    assert!(dev_override.supports_in_app_install);

    assert!(!is_valid_minisign_pubkey(""));
    assert!(!is_valid_minisign_pubkey("   "));
    assert!(!is_valid_minisign_pubkey("REPLACE_WITH_MINISIGN_PUBKEY_BEFORE_RELEASE"));
    assert!(is_valid_minisign_pubkey("dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDEyMzQ="));
}

#[test]
fn test_updater_endpoints_and_url_security_allowlists() {
    assert_eq!(
        endpoint_for_channel(UpdateChannel::Stable),
        "https://github.com/Gmoon32/audio-transcript-tool/releases/latest/download/latest.json"
    );
    assert_eq!(
        endpoint_for_channel(UpdateChannel::Beta),
        "https://github.com/Gmoon32/audio-transcript-tool/releases/download/channel-beta/latest.json"
    );
    assert_eq!(
        build_release_tag_url("0.2.0"),
        "https://github.com/Gmoon32/audio-transcript-tool/releases/tag/v0.2.0"
    );
    assert_eq!(
        build_release_tag_url("v0.2.0"),
        "https://github.com/Gmoon32/audio-transcript-tool/releases/tag/v0.2.0"
    );

    // Download URL allowlist: strictly https:// + GitHub release hosts
    assert!(validate_download_url(
        "https://github.com/Gmoon32/audio-transcript-tool/releases/download/v0.2.0/app.exe"
    )
    .is_ok());
    assert!(validate_download_url(
        "https://objects.githubusercontent.com/github-production-release-asset-123/app.exe"
    )
    .is_ok());
    assert!(validate_download_url(
        "https://release-assets.githubusercontent.com/github-production-release-asset-123/app.exe"
    )
    .is_ok());

    for bad_download in [
        "http://github.com/Gmoon32/audio-transcript-tool/releases/download/v0.2.0/app.exe",
        "https://evil.example.com/app.exe",
        "https://github.com.evil.example/app.exe",
        "https://user:pass@github.com/app.exe",
        "file:///C:/Windows/System32/calc.exe",
        "javascript:alert(1)",
    ] {
        assert!(
            validate_download_url(bad_download).is_err(),
            "download URL must be rejected: {}",
            bad_download
        );
    }

    // External URL validator: strictly https:// with non-empty host, no credentials/control chars
    assert!(validate_external_https_url(MANUAL_DOWNLOAD_URL).is_ok());
    assert!(validate_external_https_url("https://example.org/docs").is_ok());
    for bad_external in [
        "",
        "http://github.com/Gmoon32/audio-transcript-tool",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "https://user@github.com/repo",
        "https://github.com/repo\nLocation: evil",
        "https://github.com/with space",
    ] {
        assert!(
            validate_external_https_url(bad_external).is_err(),
            "external URL must be rejected: {:?}",
            bad_external
        );
    }
}

#[test]
fn test_updater_wire_contract_camel_case_serialization() {
    assert_eq!(EVENT_UPDATER_DOWNLOAD_PROGRESS, "updater://download-progress");

    let info = UpdaterRuntimeInfo {
        current_version: "0.1.0".to_string(),
        enabled: true,
        unsupported_reason: None,
        supports_in_app_install: true,
        manual_download_url: MANUAL_DOWNLOAD_URL.to_string(),
    };
    let info_json = serde_json::to_string(&info).expect("serialize UpdaterRuntimeInfo");
    assert!(info_json.contains("\"currentVersion\":\"0.1.0\""));
    assert!(info_json.contains("\"unsupportedReason\":null"));
    assert!(info_json.contains("\"supportsInAppInstall\":true"));
    assert!(info_json.contains("\"manualDownloadUrl\""));

    let check = UpdateCheckResult {
        current_version: "0.1.0".to_string(),
        version: "0.2.0".to_string(),
        channel: UpdateChannel::Stable,
        pub_date: Some("2026-11-26T12:00:00Z".to_string()),
        notes: "## What's New".to_string(),
        release_url: build_release_tag_url("0.2.0"),
    };
    let check_json = serde_json::to_string(&check).expect("serialize UpdateCheckResult");
    assert!(check_json.contains("\"currentVersion\":\"0.1.0\""));
    assert!(check_json.contains("\"channel\":\"stable\""));
    assert!(check_json.contains("\"pubDate\":\"2026-11-26T12:00:00Z\""));
    assert!(check_json.contains("\"releaseUrl\""));

    let download_id = Uuid::new_v4();
    let started = DownloadStartedResponse { download_id };
    let started_json = serde_json::to_string(&started).expect("serialize DownloadStartedResponse");
    assert!(started_json.contains("\"downloadId\""));

    let progress_evt = UpdaterDownloadProgressPayload {
        download_id,
        event: "failed".to_string(),
        content_length: Some(1024),
        chunk_length: Some(256),
        downloaded_bytes: Some(512),
        error: Some(CommandErrorDetail {
            code: "SIGNATURE_INVALID".to_string(),
            message: "Signature verification failed".to_string(),
            details: None,
        }),
    };
    let evt_json = serde_json::to_string(&progress_evt).expect("serialize progress payload");
    assert!(evt_json.contains("\"downloadId\""));
    assert!(evt_json.contains("\"contentLength\":1024"));
    assert!(evt_json.contains("\"chunkLength\":256"));
    assert!(evt_json.contains("\"downloadedBytes\":512"));
    assert!(evt_json.contains("\"code\":\"SIGNATURE_INVALID\""));
}

#[tokio::test]
async fn test_prepare_app_state_for_update_cancels_jobs_unloads_translation_and_backs_up_db() {
    let temp_dir = tempdir().expect("create temp dir");
    let db_path = temp_dir.path().join("studio.db");
    let docs_dir = temp_dir.path().join("documents");
    let state = AppState::new(&db_path, &docs_dir, 2).expect("initialize persistent AppState");

    // Mark translation loaded in resource manager
    state
        .resource_manager
        .on_translation_loaded("opus-mt-en-vi-int8")
        .await;
    assert!(state.resource_manager.is_translation_loaded());

    // Start a cooperative background job that only exits once cancel_flag is set
    let observed_cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let observed_cancel_worker = observed_cancel.clone();
    let _job_id = state
        .job_manager
        .submit_custom_job("pre_update.wav".to_string(), move |cancel, _, _| {
            Box::pin(async move {
                while !cancel.load(Ordering::SeqCst) {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                observed_cancel_worker.store(true, Ordering::SeqCst);
                Ok(())
            })
        })
        .await
        .expect("submit job");

    // Wait briefly so worker starts running
    tokio::time::sleep(std::time::Duration::from_millis(30)).await;

    let backup_path = prepare_app_state_for_update(&state, "0.2.0")
        .await
        .expect("prepare_app_state_for_update should succeed");

    assert!(
        observed_cancel.load(Ordering::SeqCst),
        "active worker must receive cancellation signal"
    );
    assert_eq!(
        state.job_manager.active_job_count().await,
        0,
        "all active jobs must be drained before install"
    );
    assert!(
        !state.resource_manager.is_translation_loaded(),
        "translation model status must be unloaded before install"
    );
    assert!(
        backup_path.is_file(),
        "SQLite pre-update backup snapshot must exist on disk: {}",
        backup_path.display()
    );
    assert!(
        backup_path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| name.starts_with("studio-pre-v0.2.0-") && name.ends_with(".db")),
        "unexpected backup filename: {}",
        backup_path.display()
    );
}

#[test]
fn test_tauri_configs_enforce_fork_safety_and_least_privilege_capabilities() {
    let manifest_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));

    let base_conf: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(manifest_dir.join("tauri.conf.json"))
            .expect("read tauri.conf.json"),
    )
    .expect("parse tauri.conf.json");

    assert_eq!(base_conf["bundle"]["createUpdaterArtifacts"], true);
    assert_eq!(base_conf["bundle"]["windows"]["nsis"]["installMode"], "currentUser");
    assert_eq!(base_conf["bundle"]["macOS"]["minimumSystemVersion"], "11.0");
    assert_eq!(base_conf["bundle"]["macOS"]["signingIdentity"], "-");
    assert!(
        base_conf.get("plugins").and_then(|p| p.get("updater")).is_none(),
        "tauri.conf.json must NOT configure plugins.updater (fork safety)"
    );

    let release_conf: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(manifest_dir.join("tauri.release.conf.json"))
            .expect("read tauri.release.conf.json"),
    )
    .expect("parse tauri.release.conf.json");

    let updater_cfg = &release_conf["plugins"]["updater"];
    assert_eq!(updater_cfg["allowDowngrades"], false);
    assert_eq!(updater_cfg["dangerousInsecureTransportProtocol"], false);
    assert_eq!(updater_cfg["windows"]["installMode"], "passive");
    let pubkey = updater_cfg["pubkey"]
        .as_str()
        .expect("tauri.release.conf.json updater pubkey must be a string");
    assert!(
        is_valid_minisign_pubkey(pubkey),
        "tauri.release.conf.json must contain a valid non-placeholder Minisign public key"
    );

    let cap: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(manifest_dir.join("capabilities/default.json"))
            .expect("read capabilities/default.json"),
    )
    .expect("parse capabilities/default.json");

    let perms: Vec<&str> = cap["permissions"]
        .as_array()
        .expect("permissions array")
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert_eq!(
        perms,
        vec!["core:default", "dialog:allow-open", "dialog:allow-save"]
    );
}

#[test]
fn test_evaluate_macos_in_app_install_rules_and_directory_writability() {
    use ielts_speaking_studio_lib::commands::updater::{
        evaluate_macos_in_app_install_with, is_directory_writable,
    };
    use std::cell::RefCell;
    use std::path::{Path, PathBuf};

    // 1. Standard writable /Applications .app on Apple Silicon (aarch64) -> allowed, checks parent dir
    let probed_parent: RefCell<Option<PathBuf>> = RefCell::new(None);
    let ok = evaluate_macos_in_app_install_with(
        Path::new("/Applications/IELTS Speaking Studio.app/Contents/MacOS/ielts-speaking-studio"),
        "aarch64",
        |dir| {
            *probed_parent.borrow_mut() = Some(dir.to_path_buf());
            true
        },
    );
    assert!(ok, "writable /Applications .app on aarch64 must allow in-app install");
    assert_eq!(
        probed_parent.borrow().as_deref(),
        Some(Path::new("/Applications")),
        "must probe .app parent directory"
    );

    // 2. Mounted DMG (/Volumes/) -> blocked
    assert!(!evaluate_macos_in_app_install_with(
        Path::new("/Volumes/IELTS Studio/IELTS Speaking Studio.app/Contents/MacOS/app"),
        "aarch64",
        |_| true,
    ));

    // 3. Gatekeeper AppTranslocation -> blocked
    assert!(!evaluate_macos_in_app_install_with(
        Path::new("/private/var/folders/xx/T/AppTranslocation/1234/d/App.app/Contents/MacOS/app"),
        "aarch64",
        |_| true,
    ));

    // 4. Non-writable .app parent dir -> blocked
    assert!(!evaluate_macos_in_app_install_with(
        Path::new("/Applications/IELTS Speaking Studio.app/Contents/MacOS/app"),
        "aarch64",
        |_| false,
    ));

    // 5. Intel macOS (x86_64) -> blocked
    assert!(!evaluate_macos_in_app_install_with(
        Path::new("/Applications/IELTS Speaking Studio.app/Contents/MacOS/app"),
        "x86_64",
        |_| true,
    ));

    // 6. Real is_directory_writable probe returns true for tempdir with no leftovers, false for missing
    let temp = tempdir().expect("tempdir");
    assert!(is_directory_writable(temp.path()));
    assert!(
        std::fs::read_dir(temp.path()).expect("read_dir").next().is_none(),
        "writability probe must remove its temp file"
    );
    assert!(!is_directory_writable(&temp.path().join("does_not_exist")));
}

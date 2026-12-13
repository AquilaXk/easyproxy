#![deny(unsafe_op_in_unsafe_fn)]

use std::fs;
use std::path::PathBuf;

use epx_child::cli::AttachRollbackSnapshot;
use epx_child::codex_home::{ClaimPolicy, CodexHomeGuard};
use epx_child::codex_settings::{HomeCodexSettings, parse_home_codex_settings_document};
use epx_child::http_wire::{BodyFraming, stream_upstream_to_chunked_client};
use epx_child::journal::{
    DetachError, DetachOutcome, JournalWriteFault, apply_attach_or_sync,
    apply_attach_or_sync_with_fault, offline_detach,
};
use epx_child::state::ChildPaths;

fn owned(paths: &ChildPaths) -> CodexHomeGuard {
    CodexHomeGuard::acquire(paths, true, true, ClaimPolicy::Attach).expect("claim Codex home")
}

fn detach_guard(paths: &ChildPaths) -> CodexHomeGuard {
    CodexHomeGuard::acquire(paths, true, false, ClaimPolicy::Detach).expect("lock Codex home")
}

struct ScratchGuard(PathBuf);

impl Drop for ScratchGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn homes_fixture() -> (ScratchGuard, ChildPaths, ChildPaths, HomeCodexSettings) {
    let scratch = std::env::temp_dir().join(format!(
        "epx-child-homes-{}-{}",
        std::process::id(),
        epx_child::platform::random_hex(6).unwrap()
    ));
    let guard = ScratchGuard(scratch.clone());
    let original = ChildPaths::new(scratch.join("epx"), scratch.join("codex-a"));
    let other = ChildPaths::new(scratch.join("epx"), scratch.join("codex-b"));
    fs::create_dir_all(&original.easyproxy_home).unwrap();
    fs::create_dir_all(&original.codex_home).unwrap();
    fs::create_dir_all(&other.codex_home).unwrap();
    let settings = HomeCodexSettings {
        fast_mode: None,
        multi_agent_mode: None,
        web_search_sidecar_enabled: true,
        subagent_defaults: None,
    };
    (guard, original, other, settings)
}

#[test]
fn failed_first_attach_rollback_keeps_the_recovery_journal() {
    let (_guard, paths, _other, settings) = homes_fixture();
    fs::create_dir_all(&paths.child_dir).unwrap();
    fs::write(&paths.key_file, b"previous-fixture-key").unwrap();
    fs::write(&paths.state_file, b"previous-fixture-state").unwrap();
    let snapshot = AttachRollbackSnapshot::capture(&owned(&paths), None).unwrap();
    apply_attach_or_sync(
        &owned(&paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        br#"{"models":[{"slug":"home"}]}"#,
        &settings,
    )
    .unwrap();
    fs::write(&paths.key_file, b"replacement-fixture-key").unwrap();
    fs::remove_file(paths.codex_config_path()).unwrap();
    fs::create_dir(paths.codex_config_path()).unwrap();

    assert!(snapshot.restore(&detach_guard(&paths)).is_err());
    assert!(
        paths.journal_file.is_file(),
        "recovery journal must survive an incomplete rollback"
    );
    let rollback = fs::read(paths.child_dir.join("attach-rollback.json"))
        .expect("durable rollback snapshot must survive an incomplete rollback");
    let decoded: serde_json::Value = serde_json::from_slice(&rollback).unwrap();
    let expected: Vec<u8> = b"previous-fixture-key".to_vec();
    assert!(
        decoded["key"] == serde_json::json!(expected),
        "prior key was not preserved"
    );
}

#[test]
fn detach_recovers_a_durable_incomplete_attach_snapshot() {
    let (_guard, paths, other, settings) = homes_fixture();
    let snapshot = AttachRollbackSnapshot::capture(&owned(&paths), None).unwrap();
    apply_attach_or_sync(
        &owned(&paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        br#"{"models":[{"slug":"home"}]}"#,
        &settings,
    )
    .unwrap();
    fs::remove_file(paths.codex_config_path()).unwrap();
    fs::create_dir(paths.codex_config_path()).unwrap();
    assert!(snapshot.restore(&detach_guard(&paths)).is_err());
    assert!(paths.rollback_file.is_file());
    let wrong_home = std::process::Command::new(env!("CARGO_BIN_EXE_epx-child"))
        .arg("detach")
        .env("EASYPROXY_HOME", &other.easyproxy_home)
        .env("CODEX_HOME", &other.codex_home)
        .output()
        .unwrap();
    assert!(!wrong_home.status.success());
    assert!(paths.rollback_file.is_file());
    assert!(paths.codex_config_path().is_dir());
    fs::remove_dir(paths.codex_config_path()).unwrap();

    let result = std::process::Command::new(env!("CARGO_BIN_EXE_epx-child"))
        .arg("detach")
        .env("EASYPROXY_HOME", &paths.easyproxy_home)
        .env("CODEX_HOME", &paths.codex_home)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "detach recovery failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(!paths.rollback_file.exists());
    assert!(!paths.journal_file.exists());
    assert!(!paths.codex_config_path().exists());
}

#[cfg(unix)]
#[test]
fn rollback_recovery_refuses_a_replaced_codex_home_directory() {
    let (guard, paths, _other, settings) = homes_fixture();
    let snapshot = AttachRollbackSnapshot::capture(&owned(&paths), None).unwrap();
    apply_attach_or_sync(
        &owned(&paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        br#"{"models":[{"slug":"home"}]}"#,
        &settings,
    )
    .unwrap();
    fs::remove_file(paths.codex_config_path()).unwrap();
    fs::create_dir(paths.codex_config_path()).unwrap();
    assert!(snapshot.restore(&detach_guard(&paths)).is_err());
    let saved = guard.0.join("saved-codex");
    fs::rename(&paths.codex_home, &saved).unwrap();
    fs::create_dir(&paths.codex_home).unwrap();

    let result = std::process::Command::new(env!("CARGO_BIN_EXE_epx-child"))
        .arg("detach")
        .env("EASYPROXY_HOME", &paths.easyproxy_home)
        .env("CODEX_HOME", &paths.codex_home)
        .output()
        .unwrap();
    assert!(!result.status.success());
    assert!(paths.rollback_file.is_file());
    assert!(saved.join("config.toml").is_dir());
    assert!(!paths.codex_config_path().exists());
}

#[test]
fn detach_preserves_orphaned_key_when_the_journal_is_missing() {
    let (_guard, paths, _other, _settings) = homes_fixture();
    fs::create_dir_all(&paths.child_dir).unwrap();
    fs::write(&paths.key_file, b"fixture-key").unwrap();
    let result = std::process::Command::new(env!("CARGO_BIN_EXE_epx-child"))
        .arg("detach")
        .env("EASYPROXY_HOME", &paths.easyproxy_home)
        .env("CODEX_HOME", &paths.codex_home)
        .output()
        .unwrap();
    assert!(
        !result.status.success(),
        "orphaned key must require recovery"
    );
    assert!(fs::read(&paths.key_file).unwrap() == b"fixture-key");
}

#[cfg(unix)]
struct RestoreMode(PathBuf);

#[cfg(unix)]
impl Drop for RestoreMode {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o700));
    }
}

#[cfg(unix)]
#[test]
fn detach_keeps_recovery_journal_when_required_file_removal_fails() {
    use std::os::unix::fs::PermissionsExt;

    let (_guard, paths, _other, settings) = homes_fixture();
    apply_attach_or_sync(
        &owned(&paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        br#"{"models":[{"slug":"home"}]}"#,
        &settings,
    )
    .unwrap();
    fs::remove_file(paths.codex_models_cache_path()).unwrap();
    let _restore_mode = RestoreMode(paths.codex_home.clone());
    fs::set_permissions(&paths.codex_home, fs::Permissions::from_mode(0o500)).unwrap();

    assert!(matches!(
        offline_detach(&detach_guard(&paths), false),
        Err(DetachError::Io(_))
    ));
    assert!(paths.journal_file.is_file());
    assert!(paths.codex_config_path().is_file());
}

#[test]
fn conformance_multiline_placement_and_write_ahead_journal_crash_recovery() {
    let scratch = std::env::temp_dir().join(format!("epx-child-wal-{}", std::process::id()));
    let _ = fs::remove_dir_all(&scratch);
    let _guard = ScratchGuard(scratch.clone());
    let epx_home = scratch.join("easyproxy");
    let codex_home = scratch.join("codex");
    fs::create_dir_all(&epx_home).unwrap();
    fs::create_dir_all(&codex_home).unwrap();
    let paths = ChildPaths::new(epx_home, codex_home);

    let pre_toml = "developer_instructions = \"\"\"\n[Important]\nNever inject inside me\n\"\"\"\n";
    let pre_cat = b"{\"models\":[{\"slug\":\"native-prior\"}]}\n";
    fs::write(paths.codex_config_path(), pre_toml.as_bytes()).unwrap();
    fs::write(paths.codex_catalog_path(), pre_cat).unwrap();

    let settings = HomeCodexSettings {
        fast_mode: Some(true),
        multi_agent_mode: Some("v1".to_owned()),
        web_search_sidecar_enabled: true,
        subagent_defaults: None,
    };
    let cat_v1 = b"{\"models\":[{\"slug\":\"m-v1\"}]}\n";
    apply_attach_or_sync(
        &owned(&paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        cat_v1,
        &settings,
    )
    .unwrap();

    // 1. Verify root keys landed AFTER closing triple quotes, never inside [Important]
    let injected = fs::read_to_string(paths.codex_config_path()).unwrap();
    assert!(injected.starts_with(pre_toml), "injected was:\n{injected}");
    assert!(injected.contains("openai_base_url = \"http://127.0.0.1:10100/v1\""));
    let cache_v1 = fs::read(paths.codex_models_cache_path()).unwrap();

    // 2. Two consecutive interrupted syncs:
    //    - sync v2 fails right after write_journal (catalog, cache, config remain v1)
    //    - sync v3 fails right after catalog write (catalog is v3, cache & config remain v1)
    let cat_v2 = b"{\"models\":[{\"slug\":\"m-v2\"}]}\n";
    let cat_v3 = b"{\"models\":[{\"slug\":\"m-v3\"}]}\n";
    let settings_v2 = HomeCodexSettings {
        fast_mode: Some(false),
        ..settings.clone()
    };
    let settings_v3 = HomeCodexSettings {
        multi_agent_mode: Some("v2".to_owned()),
        ..settings_v2.clone()
    };
    assert!(
        apply_attach_or_sync_with_fault(
            &owned(&paths),
            "lnk_0123456789abcdef",
            "link:t",
            10100,
            cat_v2,
            &settings_v2,
            Some(JournalWriteFault::AfterJournalWrite),
        )
        .is_err()
    );
    assert!(
        apply_attach_or_sync_with_fault(
            &owned(&paths),
            "lnk_0123456789abcdef",
            "link:t",
            10100,
            cat_v3,
            &settings_v3,
            Some(JournalWriteFault::AfterCatalogWrite),
        )
        .is_err()
    );
    assert_eq!(fs::read(paths.codex_catalog_path()).unwrap(), cat_v3);
    assert_eq!(fs::read(paths.codex_models_cache_path()).unwrap(), cache_v1);
    assert_eq!(
        fs::read_to_string(paths.codex_config_path()).unwrap(),
        injected
    );

    let outcome = offline_detach(&detach_guard(&paths), false).unwrap();
    assert_eq!(outcome, DetachOutcome::ExactRestore);
    assert_eq!(
        fs::read_to_string(paths.codex_config_path()).unwrap(),
        pre_toml
    );
    assert_eq!(fs::read(paths.codex_catalog_path()).unwrap(), pre_cat);
    assert!(!paths.codex_models_cache_path().exists());

    // 3. Two consecutive failed catalog writes (AfterJournalWrite twice) with no pre-attach catalog/cache
    fs::remove_file(paths.codex_catalog_path()).unwrap();
    apply_attach_or_sync(
        &owned(&paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        cat_v1,
        &settings,
    )
    .unwrap();
    for (cat, set) in [
        (cat_v2.as_slice(), &settings_v2),
        (cat_v3.as_slice(), &settings_v3),
    ] {
        assert!(
            apply_attach_or_sync_with_fault(
                &owned(&paths),
                "lnk_0123456789abcdef",
                "link:t",
                10100,
                cat,
                set,
                Some(JournalWriteFault::AfterJournalWrite),
            )
            .is_err()
        );
    }
    assert_eq!(fs::read(paths.codex_catalog_path()).unwrap(), cat_v1);
    assert!(paths.codex_models_cache_path().exists());

    let outcome = offline_detach(&detach_guard(&paths), false).unwrap();
    assert_eq!(outcome, DetachOutcome::ExactRestore);
    assert_eq!(
        fs::read_to_string(paths.codex_config_path()).unwrap(),
        pre_toml
    );
    assert!(!paths.codex_catalog_path().exists());
    assert!(!paths.codex_models_cache_path().exists());
}

#[test]
fn strict_settings_validation_chunk_eof_and_catalog_sync_ownership_guards() {
    // 1. Reject omitted keys, U+001B escape, uppercase effort, and UTF-16 > 256
    let omitted_fast = br#"{"version":1,"home":{"name":"h","version":"2.98.0"},"settings":{"multiAgentMode":null,"webSearchSidecarEnabled":true,"subagentDefaults":null}}"#;
    assert!(parse_home_codex_settings_document(omitted_fast).is_none());
    let esc_model = "{\"version\":1,\"home\":{\"name\":\"h\",\"version\":\"2.98.0\"},\"settings\":{\"fastMode\":null,\"multiAgentMode\":null,\"webSearchSidecarEnabled\":true,\"subagentDefaults\":{\"model\":\"bad\\u001bmodel\",\"reasoningEffort\":null}}}";
    assert!(parse_home_codex_settings_document(esc_model.as_bytes()).is_none());
    let upper_effort = br#"{"version":1,"home":{"name":"h","version":"2.98.0"},"settings":{"fastMode":null,"multiAgentMode":null,"webSearchSidecarEnabled":true,"subagentDefaults":{"model":"gpt-5.6","reasoningEffort":"HIGH"}}}"#;
    assert!(parse_home_codex_settings_document(upper_effort).is_none());
    // 128 astral emojis = 256 UTF-16 code units (valid); 129 emojis = 258 UTF-16 units (rejected)
    let ok_astral = "😀".repeat(128);
    let over_astral = "😀".repeat(129);
    let ok_doc = format!(
        "{{ \"version\": 1, \"home\": {{ \"name\": \"h\", \"version\": \"2.98.0\" }}, \"settings\": {{ \"fastMode\": null, \"multiAgentMode\": null, \"webSearchSidecarEnabled\": true, \"subagentDefaults\": {{ \"model\": \"{ok_astral}\", \"reasoningEffort\": \"high\" }} }} }}"
    );
    let bad_doc = format!(
        "{{ \"version\": 1, \"home\": {{ \"name\": \"h\", \"version\": \"2.98.0\" }}, \"settings\": {{ \"fastMode\": null, \"multiAgentMode\": null, \"webSearchSidecarEnabled\": true, \"subagentDefaults\": {{ \"model\": \"{over_astral}\", \"reasoningEffort\": \"high\" }} }} }}"
    );
    assert!(parse_home_codex_settings_document(ok_doc.as_bytes()).is_some());
    assert!(parse_home_codex_settings_document(bad_doc.as_bytes()).is_none());
    // ECMAScript trim: U+FEFF is trimmed, while U+0085 is retained (matching String.prototype.trim)
    let feff_doc = "{\"version\":1,\"home\":{\"name\":\"h\",\"version\":\"2.98.0\"},\"settings\":{\"fastMode\":null,\"multiAgentMode\":null,\"webSearchSidecarEnabled\":true,\"subagentDefaults\":{\"model\":\"\\ufeffgpt-5.6\",\"reasoningEffort\":null}}}";
    let nel_doc = "{\"version\":1,\"home\":{\"name\":\"h\",\"version\":\"2.98.0\"},\"settings\":{\"fastMode\":null,\"multiAgentMode\":null,\"webSearchSidecarEnabled\":true,\"subagentDefaults\":{\"model\":\"\\u0085gpt-5.6\",\"reasoningEffort\":null}}}";
    assert_eq!(
        parse_home_codex_settings_document(feff_doc.as_bytes())
            .unwrap()
            .settings
            .subagent_defaults
            .unwrap()
            .model,
        "gpt-5.6"
    );
    assert_eq!(
        parse_home_codex_settings_document(nel_doc.as_bytes())
            .unwrap()
            .settings
            .subagent_defaults
            .unwrap()
            .model,
        "\u{0085}gpt-5.6"
    );

    // 2. Truncated chunked upstream EOF returns UnexpectedEof without emitting 0\r\n\r\n
    let mut truncated_upstream = std::io::Cursor::new(b"5\r\nhello\r\n".to_vec());
    let mut downstream = Vec::new();
    let stream_err = stream_upstream_to_chunked_client(
        &mut truncated_upstream,
        &mut downstream,
        BodyFraming::Chunked,
        Some(1024),
    )
    .unwrap_err();
    assert_eq!(stream_err.kind(), std::io::ErrorKind::UnexpectedEof);
    assert!(!downstream.ends_with(b"0\r\n\r\n"));

    // 3. External catalog edit during attachment refuses sync and detach preserves user edit
    let scratch = std::env::temp_dir().join(format!("epx-child-cat-guard-{}", std::process::id()));
    let _ = fs::remove_dir_all(&scratch);
    let paths = ChildPaths::new(scratch.join("epx"), scratch.join("codex"));
    fs::create_dir_all(&paths.easyproxy_home).unwrap();
    fs::create_dir_all(&paths.codex_home).unwrap();
    let set = HomeCodexSettings {
        fast_mode: None,
        multi_agent_mode: None,
        web_search_sidecar_enabled: true,
        subagent_defaults: None,
    };
    apply_attach_or_sync(
        &owned(&paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        b"{\"models\":[{\"slug\":\"m1\"}]}\n",
        &set,
    )
    .unwrap();
    let user_cat = b"{\"models\":[{\"slug\":\"user-edited\"}]}\n";
    fs::write(paths.codex_catalog_path(), user_cat).unwrap();
    let sync_err = apply_attach_or_sync(
        &owned(&paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        b"{\"models\":[{\"slug\":\"m2\"}]}\n",
        &set,
    )
    .unwrap_err();
    assert!(sync_err.contains("client_catalog_ownership_changed"));
    assert_eq!(fs::read(paths.codex_catalog_path()).unwrap(), user_cat);
    assert!(matches!(
        offline_detach(&detach_guard(&paths), false),
        Err(DetachError::Conflict(_))
    ));
    assert_eq!(fs::read(paths.codex_catalog_path()).unwrap(), user_cat);

    // 4. models_cache.json reconciliation fails closed on missing backup or invalid JSON and restores overwritten native entries
    let _ = fs::remove_dir_all(&scratch);
    let _guard = ScratchGuard(scratch.clone());
    fs::create_dir_all(&paths.easyproxy_home).unwrap();
    fs::create_dir_all(&paths.codex_home).unwrap();
    let pre_cache = br#"{"fetched_at":"2000-01-01T00:00:00Z","client_version":"0.0.0","models":[{"slug":"shared-m","context_window":1}]}"#;
    fs::write(paths.codex_models_cache_path(), pre_cache).unwrap();
    apply_attach_or_sync(&owned(&paths),
        "lnk_0123456789abcdef",
        "link:t",
        10100,
        b"{\"models\":[{\"slug\":\"shared-m\",\"context_window\":2},{\"slug\":\"home-only\",\"context_window\":8}]}\n",
        &set,
    )
    .unwrap();
    // Invalid cache JSON fails closed without deleting journal
    fs::write(paths.codex_models_cache_path(), b"{invalid").unwrap();
    assert!(matches!(
        offline_detach(&detach_guard(&paths), false),
        Err(DetachError::Conflict(_))
    ));
    assert!(paths.journal_file.exists());
    // Valid modified cache + missing catalog backup also fails closed before restoring config
    let ext_cache = br#"{"fetched_at":"2000-01-01T00:00:00Z","client_version":"0.0.0","models":[{"slug":"shared-m","context_window":2},{"slug":"home-only","context_window":8},{"slug":"ext-native","context_window":9}]}"#;
    fs::write(paths.codex_models_cache_path(), ext_cache).unwrap();
    let saved_backup = fs::read(&paths.catalog_backup_file).unwrap();
    fs::remove_file(&paths.catalog_backup_file).unwrap();
    assert!(matches!(
        offline_detach(&detach_guard(&paths), false),
        Err(DetachError::Conflict(_))
    ));
    assert!(paths.journal_file.exists());
    // Restore backup -> detach succeeds, restores shared-m context_window: 1, drops home-only, preserves ext-native
    fs::write(&paths.catalog_backup_file, &saved_backup).unwrap();
    assert_eq!(
        offline_detach(&detach_guard(&paths), false).unwrap(),
        DetachOutcome::ExactRestore
    );
    let final_cache: serde_json::Value =
        serde_json::from_slice(&fs::read(paths.codex_models_cache_path()).unwrap()).unwrap();
    let models = final_cache["models"].as_array().unwrap();
    assert_eq!(models.len(), 2);
    assert_eq!(models[0]["slug"], "shared-m");
    assert_eq!(models[0]["context_window"], 1);
    assert_eq!(models[1]["slug"], "ext-native");
    assert_eq!(models[1]["context_window"], 9);

    // 5. AttachRollbackSnapshot::capture rejects non-NotFound read failure & restore reports incomplete rollback
    let snap_ok = AttachRollbackSnapshot::capture(&owned(&paths), None).unwrap();
    let _ = fs::remove_file(paths.codex_config_path());
    fs::create_dir_all(paths.codex_config_path()).unwrap();
    let cap_err = AttachRollbackSnapshot::capture(&owned(&paths), None)
        .err()
        .expect("directory config.toml must fail capture");
    assert!(
        cap_err.contains("attach failed reading"),
        "err was: {cap_err}"
    );
    let rb_err = snap_ok.restore(&detach_guard(&paths)).unwrap_err();
    assert!(
        rb_err.contains("attach rollback incomplete"),
        "err was: {rb_err}"
    );
}

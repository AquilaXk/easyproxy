use std::fs;
use std::io::{self, Read};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::codex_home::{CodexHomeGuard, OwnershipPhase, RestoreStepError};
use crate::codex_settings::codex_settings_digest;
use crate::daemon::{
    ensure_port_available_for_attach, probe_local_healthz, start_or_rollover_daemon,
    stop_owned_daemon,
};
use crate::journal::{apply_attach_or_sync, remove_optional_file};
use crate::parity::LinkChildParityReport;
use crate::platform::{
    DirectoryIdentity, FileLock, SecretBytes, directory_identity, ensure_private_dir,
    format_iso8601_utc, now_epoch_ms, random_hex, reject_symlink, volatile_zero_bytes,
    write_private_atomic, write_regular_atomic,
};
use crate::relay::{RelayCredentials, fetch_home_authenticated, post_child_parity_report};
use crate::relay_auth::is_valid_link_id;
use crate::routes::RelayAuthKind;
use crate::state::{
    AppliedSettingsRecord, CHILD_STATE_SCHEMA, ChildPaths, ChildStateV1, StateReadOutcome,
    read_child_state, read_verified_link_key, write_child_state, write_link_key,
};

use crate::cli::{
    current_paths, default_listen_port, fetch_home_settings_doc, read_stdin_credential,
};
use crate::cli_detach::detach_receipt_path;

pub struct AttachRollbackSnapshot {
    easyproxy_home: String,
    codex_home: String,
    easyproxy_home_identity: DirectoryIdentity,
    codex_home_identity: DirectoryIdentity,
    prior_state: Option<ChildStateV1>,
    prior_was_serving: bool,
    journal: Option<Vec<u8>>,
    config: Option<Vec<u8>>,
    catalog: Option<Vec<u8>>,
    catalog_backup: Option<Vec<u8>>,
    models_cache: Option<Vec<u8>>,
    key: Option<SecretBytes>,
    state_bytes: Option<Vec<u8>>,
}

pub(crate) const MAX_ROLLBACK_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachRollbackRecordRef<'a> {
    schema: &'static str,
    easyproxy_home: String,
    codex_home: String,
    easyproxy_home_identity: DirectoryIdentity,
    codex_home_identity: DirectoryIdentity,
    prior_state: &'a Option<ChildStateV1>,
    prior_was_serving: bool,
    journal: Option<&'a [u8]>,
    config: Option<&'a [u8]>,
    catalog: Option<&'a [u8]>,
    catalog_backup: Option<&'a [u8]>,
    models_cache: Option<&'a [u8]>,
    key: Option<&'a [u8]>,
    state_bytes: Option<&'a [u8]>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AttachRollbackRecord {
    pub(crate) schema: String,
    pub(crate) easyproxy_home: String,
    pub(crate) codex_home: String,
    pub(crate) easyproxy_home_identity: DirectoryIdentity,
    pub(crate) codex_home_identity: DirectoryIdentity,
    pub(crate) prior_state: Option<ChildStateV1>,
    pub(crate) prior_was_serving: bool,
    pub(crate) journal: Option<Vec<u8>>,
    pub(crate) config: Option<Vec<u8>>,
    pub(crate) catalog: Option<Vec<u8>>,
    pub(crate) catalog_backup: Option<Vec<u8>>,
    pub(crate) models_cache: Option<Vec<u8>>,
    pub(crate) key: Option<Vec<u8>>,
    pub(crate) state_bytes: Option<Vec<u8>>,
}

impl Drop for AttachRollbackRecord {
    fn drop(&mut self) {
        for bytes in [
            &mut self.journal,
            &mut self.config,
            &mut self.catalog,
            &mut self.catalog_backup,
            &mut self.models_cache,
            &mut self.key,
            &mut self.state_bytes,
        ]
        .into_iter()
        .flatten()
        {
            volatile_zero_bytes(bytes);
        }
    }
}

pub(crate) fn rollback_pending(paths: &ChildPaths) -> Result<bool, String> {
    match fs::symlink_metadata(&paths.rollback_file) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("cannot inspect rollback snapshot: {e}")),
    }
}

impl Drop for AttachRollbackSnapshot {
    fn drop(&mut self) {
        for bytes in [
            &mut self.journal,
            &mut self.config,
            &mut self.catalog,
            &mut self.catalog_backup,
            &mut self.models_cache,
            &mut self.state_bytes,
        ]
        .into_iter()
        .flatten()
        {
            volatile_zero_bytes(bytes);
        }
    }
}

impl AttachRollbackSnapshot {
    fn read_optional(path: &std::path::Path) -> Result<Option<Vec<u8>>, String> {
        match fs::read(path) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("attach failed reading {}: {e}", path.display())),
        }
    }

    pub fn capture(
        guard: &CodexHomeGuard,
        prior_state: Option<ChildStateV1>,
    ) -> Result<Self, String> {
        let paths = guard.paths();
        ensure_private_dir(&paths.child_dir)?;
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .create(&paths.codex_home)
            .map_err(|e| format!("cannot create Codex home for rollback: {e}"))?;
        let (easyproxy_home, codex_home) = Self::canonical_homes(paths)?;
        let easyproxy_home_identity = directory_identity(std::path::Path::new(&easyproxy_home))?;
        let codex_home_identity = directory_identity(std::path::Path::new(&codex_home))?;
        let prior_was_serving = prior_state.as_ref().is_some_and(|st| {
            probe_local_healthz(st.listen_port, Duration::from_millis(300)).is_some()
        });
        let snapshot = Self {
            easyproxy_home,
            codex_home,
            easyproxy_home_identity,
            codex_home_identity,
            prior_state,
            prior_was_serving,
            journal: Self::read_optional(&paths.journal_file)?,
            config: Self::read_optional(&paths.codex_config_path())?,
            catalog: Self::read_optional(&paths.codex_catalog_path())?,
            catalog_backup: Self::read_optional(&paths.catalog_backup_file)?,
            models_cache: Self::read_optional(&paths.codex_models_cache_path())?,
            key: Self::read_optional(&paths.key_file)?.map(SecretBytes::new),
            state_bytes: Self::read_optional(&paths.state_file)?,
        };
        snapshot.validate_homes(paths)?;
        snapshot.persist(paths)?;
        Ok(snapshot)
    }

    pub(crate) fn canonical_homes(paths: &ChildPaths) -> Result<(String, String), String> {
        let epx = crate::platform::canonical_path(&paths.easyproxy_home)
            .map_err(|e| format!("cannot resolve EasyProxy home for rollback: {e}"))?;
        let codex = crate::platform::canonical_path(&paths.codex_home)
            .map_err(|e| format!("cannot resolve Codex home for rollback: {e}"))?;
        let epx = epx.to_str().ok_or("EasyProxy home is not UTF-8")?;
        let codex = codex.to_str().ok_or("Codex home is not UTF-8")?;
        Ok((epx.to_owned(), codex.to_owned()))
    }

    fn validate_homes(&self, paths: &ChildPaths) -> Result<(), String> {
        let (epx, codex) = Self::canonical_homes(paths)?;
        if epx != self.easyproxy_home
            || codex != self.codex_home
            || directory_identity(std::path::Path::new(&epx))? != self.easyproxy_home_identity
            || directory_identity(std::path::Path::new(&codex))? != self.codex_home_identity
        {
            return Err("rollback snapshot belongs to a different home".to_owned());
        }
        Ok(())
    }

    fn persist(&self, paths: &ChildPaths) -> Result<(), String> {
        ensure_private_dir(&paths.child_dir)?;
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .create(&paths.codex_home)
            .map_err(|e| format!("cannot create Codex home for rollback: {e}"))?;
        reject_symlink(&paths.rollback_file)?;
        match fs::symlink_metadata(&paths.rollback_file) {
            Ok(_) => return Err("attach refused: unresolved rollback snapshot exists".to_owned()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("cannot inspect rollback snapshot: {e}")),
        }
        self.validate_homes(paths)?;
        let record = AttachRollbackRecordRef {
            schema: "epx.child.attach-rollback/1",
            easyproxy_home_identity: self.easyproxy_home_identity.clone(),
            codex_home_identity: self.codex_home_identity.clone(),
            easyproxy_home: self.easyproxy_home.clone(),
            codex_home: self.codex_home.clone(),
            prior_state: &self.prior_state,
            prior_was_serving: self.prior_was_serving,
            journal: self.journal.as_deref(),
            config: self.config.as_deref(),
            catalog: self.catalog.as_deref(),
            catalog_backup: self.catalog_backup.as_deref(),
            models_cache: self.models_cache.as_deref(),
            key: self.key.as_ref().map(SecretBytes::as_slice),
            state_bytes: self.state_bytes.as_deref(),
        };
        let mut bytes = serde_json::to_vec(&record)
            .map_err(|e| format!("cannot serialize rollback snapshot: {e}"))?;
        if bytes.len() as u64 > MAX_ROLLBACK_BYTES {
            volatile_zero_bytes(&mut bytes);
            return Err("rollback snapshot exceeds size limit".to_owned());
        }
        let result = write_private_atomic(&paths.rollback_file, &bytes);
        volatile_zero_bytes(&mut bytes);
        result
    }

    pub(crate) fn recover(guard: &CodexHomeGuard) -> Result<bool, String> {
        let paths = guard.paths();
        reject_symlink(&paths.rollback_file)?;
        let file = match fs::File::open(&paths.rollback_file) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(format!("cannot open rollback snapshot: {e}")),
        };
        let mut bytes = Vec::new();
        file.take(MAX_ROLLBACK_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("cannot read rollback snapshot: {e}"))?;
        if bytes.len() as u64 > MAX_ROLLBACK_BYTES {
            volatile_zero_bytes(&mut bytes);
            return Err("rollback snapshot exceeds size limit".to_owned());
        }
        let parsed = serde_json::from_slice::<AttachRollbackRecord>(&bytes);
        volatile_zero_bytes(&mut bytes);
        let mut record = parsed.map_err(|e| format!("invalid rollback snapshot: {e}"))?;
        let (epx, codex) = Self::canonical_homes(paths)?;
        if record.schema != "epx.child.attach-rollback/1"
            || record.easyproxy_home != epx
            || record.codex_home != codex
            || record.easyproxy_home_identity != directory_identity(std::path::Path::new(&epx))?
            || record.codex_home_identity != directory_identity(std::path::Path::new(&codex))?
        {
            return Err("rollback snapshot belongs to a different home".to_owned());
        }
        match read_child_state(&paths.state_file) {
            StateReadOutcome::Valid(state) => stop_owned_daemon(&state)?,
            StateReadOutcome::Absent => {}
            StateReadOutcome::Invalid(_) => {
                return Err("cannot recover rollback with invalid child state".to_owned());
            }
        }
        let snapshot = Self {
            easyproxy_home: record.easyproxy_home.clone(),
            codex_home: record.codex_home.clone(),
            easyproxy_home_identity: record.easyproxy_home_identity.clone(),
            codex_home_identity: record.codex_home_identity.clone(),
            prior_state: record.prior_state.take(),
            // A recovery requested by detach restores files without starting a daemon.
            prior_was_serving: false,
            journal: record.journal.take(),
            config: record.config.take(),
            catalog: record.catalog.take(),
            catalog_backup: record.catalog_backup.take(),
            models_cache: record.models_cache.take(),
            key: record.key.take().map(SecretBytes::new),
            state_bytes: record.state_bytes.take(),
        };
        let _ = record.prior_was_serving;
        snapshot.restore(guard)?;
        Ok(true)
    }

    /// Restore one file. An ordinary failure is collected in `errors` so the remaining files
    /// are still attempted; a changed home stops restoration at once (`Err`).
    fn restore_path(
        guard: &CodexHomeGuard,
        path: &std::path::Path,
        bytes: Option<&[u8]>,
        private: bool,
        errors: &mut Vec<String>,
    ) -> Result<(), String> {
        let result = guard.restore_step(|| match bytes {
            Some(b) if private => write_private_atomic(path, b),
            Some(b) => write_regular_atomic(path, b),
            None => remove_optional_file(path),
        });
        match result {
            Ok(()) => Ok(()),
            Err(RestoreStepError::Failed(e)) => {
                errors.push(format!("restore {}: {e}", path.display()));
                Ok(())
            }
            Err(RestoreStepError::HomeChanged(e)) => Err(format!("attach rollback stopped: {e}")),
        }
    }

    pub fn restore(&self, guard: &CodexHomeGuard) -> Result<(), String> {
        let paths = guard.paths();
        self.validate_homes(paths)?;
        let mut errors = Vec::new();
        for (path, bytes) in [
            (paths.codex_config_path(), self.config.as_deref()),
            (paths.codex_catalog_path(), self.catalog.as_deref()),
            (
                paths.codex_models_cache_path(),
                self.models_cache.as_deref(),
            ),
        ] {
            Self::restore_path(guard, &path, bytes, false, &mut errors)?;
        }
        if errors.is_empty() {
            for (path, bytes) in [
                (&paths.catalog_backup_file, self.catalog_backup.as_deref()),
                (
                    &paths.key_file,
                    self.key.as_ref().map(SecretBytes::as_slice),
                ),
                (&paths.state_file, self.state_bytes.as_deref()),
            ] {
                Self::restore_path(guard, path, bytes, true, &mut errors)?;
            }
        }
        if errors.is_empty() {
            Self::restore_path(
                guard,
                &paths.journal_file,
                self.journal.as_deref(),
                true,
                &mut errors,
            )?;
        }
        let mut restarted = None;
        if let Some(mut prev) = self.prior_state.clone()
            && self.prior_was_serving
            && errors.is_empty()
            && probe_local_healthz(prev.listen_port, Duration::from_millis(250)).is_none()
        {
            let state_key_consistent = match read_child_state(&paths.state_file) {
                StateReadOutcome::Valid(st)
                    if st.link_id == prev.link_id
                        && st.token_fingerprint == prev.token_fingerprint =>
                {
                    read_verified_link_key(&paths.key_file, &st.token_fingerprint).is_ok()
                }
                _ => false,
            };
            if !state_key_consistent {
                errors.push("prior relay restart skipped: restored state.json and link-key are inconsistent".to_owned());
            } else {
                // The state naming the new generation and PID is durable once this returns.
                match start_or_rollover_daemon(paths, &mut prev, None) {
                    Ok(pending) => restarted = Some(pending),
                    Err(e) => errors.push(format!("restart prior daemon: {e}")),
                }
            }
        }
        if errors.is_empty() {
            // The rollback record goes only after restoration verified both homes, and before a
            // restarted prior relay is committed, so that relay never serves while recovery
            // could still restore files underneath it. Dropping an uncommitted relay stops it.
            guard
                .restore_step(|| remove_optional_file(&paths.rollback_file))
                .map_err(RestoreStepError::into_message)?;
            if let Some(pending) = restarted {
                pending.commit().map_err(|e| {
                    format!("attach rolled back, but the prior relay did not restart: {e}")
                })?;
            }
            Ok(())
        } else {
            Err(format!("attach rollback incomplete: {}", errors.join("; ")))
        }
    }

    /// Restore after a failed attach; true when every file and record was restored.
    fn restore_and_report(&self, guard: &CodexHomeGuard) -> bool {
        match self.restore(guard) {
            Ok(()) => true,
            Err(rb_err) => {
                eprintln!("{rb_err}");
                false
            }
        }
    }
}

pub(crate) fn cmd_attach_or_connect(args: &[String], native_attach_default_start: bool) -> u8 {
    let mut link_id: Option<String> = None;
    let mut tunnel_port: Option<u16> = None;
    let mut listen_port: u16 = default_listen_port();
    let mut start_daemon = native_attach_default_start;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--link" | "--key-stdin" => i += 1,
            "--start-daemon" => {
                start_daemon = true;
                i += 1;
            }
            "--no-daemon" => {
                start_daemon = false;
                i += 1;
            }
            "--link-id" => {
                link_id = args.get(i + 1).cloned();
                i += 2;
            }
            "--tunnel-port" => {
                tunnel_port = args.get(i + 1).and_then(|s| s.parse::<u16>().ok());
                i += 2;
            }
            "--listen-port" | "--port" => {
                if let Some(p) = args.get(i + 1).and_then(|s| s.parse::<u16>().ok()) {
                    listen_port = p;
                } else {
                    eprintln!("invalid --listen-port");
                    return 2;
                }
                i += 2;
            }
            "--clients" => i += 2,
            other => {
                eprintln!("unrecognized attach/connect argument: {other}");
                return 2;
            }
        }
    }
    let Some(link_id) = link_id.filter(|id| is_valid_link_id(id)) else {
        eprintln!("--link-id lnk_<16hex> is required");
        return 2;
    };
    let Some(tunnel_port) = tunnel_port.filter(|&p| p >= 1024) else {
        eprintln!("--tunnel-port <1024..65535> is required");
        return 2;
    };
    let (api_key_id, raw_key) = match read_stdin_credential() {
        Ok(v) => v,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };

    let local_paths = current_paths();
    let _lock = match FileLock::acquire_blocking(&local_paths.lock_file) {
        Ok(l) => l,
        Err(_) => {
            eprintln!("attach failed: could not acquire child lifecycle lock");
            return 1;
        }
    };
    // A receipt from an earlier detach of this link must not vouch for this new attachment.
    if let Err(e) =
        remove_optional_file(&detach_receipt_path(&local_paths.easyproxy_home, &link_id))
    {
        eprintln!("attach failed clearing an earlier detach receipt: {e}");
        return 1;
    }

    if !matches!(rollback_pending(&local_paths), Ok(false)) {
        eprintln!("attach refused: incomplete attach requires detach recovery");
        return 1;
    }
    // The ownership record names this link (schema /2) before any CODEX_HOME write.
    let mut guard = match CodexHomeGuard::acquire_for_attach(&local_paths, true, true, &link_id) {
        Ok(guard) => guard,
        Err(e) => {
            eprintln!("attach refused: {}", e.message());
            return 1;
        }
    };
    crate::test_hooks::barrier("attach-protected");
    let request = AttachRequest {
        link_id,
        tunnel_port,
        listen_port,
        start_daemon,
        api_key_id,
        raw_key,
    };
    match attach_locked(&mut guard, request) {
        Ok(()) => 0,
        Err(failure) => {
            if failure.left_no_changes
                && let Err(e) = guard.revert_claim()
            {
                eprintln!("attach could not release Codex home ownership: {e}");
            }
            failure.code
        }
    }
}

struct AttachRequest {
    link_id: String,
    tunnel_port: u16,
    listen_port: u16,
    start_daemon: bool,
    api_key_id: String,
    raw_key: SecretBytes,
}

struct AttachFailure {
    code: u8,
    /// True when nothing was changed, or every change was rolled back and recorded as such.
    left_no_changes: bool,
}

fn attach_locked(guard: &mut CodexHomeGuard, request: AttachRequest) -> Result<(), AttachFailure> {
    let AttachRequest {
        link_id,
        tunnel_port,
        listen_port,
        start_daemon,
        api_key_id,
        raw_key,
    } = request;
    let paths = guard.paths().clone();
    let refuse = |code: u8| AttachFailure {
        code,
        left_no_changes: true,
    };
    let prior_state = match read_child_state(&paths.state_file) {
        StateReadOutcome::Valid(st) => Some(*st),
        _ => None,
    };
    let existing_pid = prior_state
        .as_ref()
        .filter(|prev| prev.listen_port == listen_port)
        .and_then(|prev| prev.daemon_pid);
    if let Err(e) = ensure_port_available_for_attach(listen_port, existing_pid) {
        eprintln!("{e}");
        return Err(refuse(1));
    }

    let raw_key_str = match std::str::from_utf8(raw_key.as_slice()) {
        Ok(s) => s,
        Err(_) => {
            eprintln!("invalid credential encoding");
            return Err(refuse(2));
        }
    };
    let fp = crate::relay_auth::token_fingerprint_hex(raw_key_str);
    let creds = RelayCredentials {
        api_key_id: api_key_id.clone(),
        link_id: link_id.clone(),
        token_fingerprint: fp.clone(),
        raw_token: SecretBytes::new(raw_key.as_slice().to_vec()),
    };

    // Probe Home /readyz and pull /v1/catalog + /v1/link-management/codex-settings
    match fetch_home_authenticated(
        tunnel_port,
        &creds,
        "GET",
        "/readyz",
        RelayAuthKind::ApiKeyHeader,
        None,
        64 * 1024,
    ) {
        Ok((h, _, _)) if h.status == 200 => {}
        Ok((h, _, _)) => {
            eprintln!("Home /readyz returned HTTP {}", h.status);
            return Err(refuse(1));
        }
        Err(e) => {
            eprintln!("Home /readyz unreachable over tunnel: {e:?}");
            return Err(refuse(1));
        }
    }

    let catalog_bytes = match fetch_home_authenticated(
        tunnel_port,
        &creds,
        "GET",
        "/v1/catalog",
        RelayAuthKind::Bearer,
        None,
        4 * 1024 * 1024,
    ) {
        Ok((h, b, _)) if h.status == 200 => b,
        Ok((h, _, _)) => {
            eprintln!("Home /v1/catalog returned HTTP {}", h.status);
            return Err(refuse(1));
        }
        Err(e) => {
            eprintln!("Home /v1/catalog failed: {e:?}");
            return Err(refuse(1));
        }
    };

    let settings_doc = match fetch_home_settings_doc(tunnel_port, &creds) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("{e}");
            return Err(refuse(1));
        }
    };

    let rollback = match AttachRollbackSnapshot::capture(guard, prior_state.clone()) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("{e}");
            // A persisted snapshot means changes may need recovery; keep ownership for detach.
            let left_no_changes = matches!(rollback_pending(&paths), Ok(false));
            return Err(AttachFailure {
                code: 1,
                left_no_changes,
            });
        }
    };

    let journal = match apply_attach_or_sync(
        guard,
        &link_id,
        &api_key_id,
        listen_port,
        &catalog_bytes,
        &settings_doc.settings,
    ) {
        Ok(j) => j,
        Err(e) => {
            let restored = rollback.restore_and_report(guard);
            eprintln!("{e}");
            return Err(AttachFailure {
                code: 1,
                left_no_changes: restored,
            });
        }
    };

    if let Err(e) = write_link_key(&paths.key_file, raw_key_str) {
        let restored = rollback.restore_and_report(guard);
        eprintln!("{e}");
        return Err(AttachFailure {
            code: 1,
            left_no_changes: restored,
        });
    }

    let now_ms = now_epoch_ms();
    let now_iso = format_iso8601_utc(now_ms);
    let digest = codex_settings_digest(&settings_doc.settings);
    let shutdown_secret = match random_hex(24) {
        Ok(s) => s,
        Err(e) => {
            let restored = rollback.restore_and_report(guard);
            eprintln!("{e}");
            return Err(AttachFailure {
                code: 1,
                left_no_changes: restored,
            });
        }
    };
    if let Some(prev) = &prior_state
        && prev.listen_port != listen_port
        && let Err(e) = stop_owned_daemon(prev)
    {
        let restored = rollback.restore_and_report(guard);
        eprintln!(
            "attach failed stopping previous relay on port {}: {e}",
            prev.listen_port
        );
        return Err(AttachFailure {
            code: 1,
            left_no_changes: restored,
        });
    }
    let mut state = ChildStateV1 {
        schema: CHILD_STATE_SCHEMA.to_owned(),
        link_id: link_id.clone(),
        api_key_id: api_key_id.clone(),
        token_fingerprint: fp,
        tunnel_port,
        listen_port,
        connected_at: now_iso.clone(),
        catalog_fingerprint: journal.latest_catalog_sha256,
        catalog_synced_at: now_iso.clone(),
        daemon_pid: existing_pid,
        daemon_started_at_ms: None,
        shutdown_secret: shutdown_secret.into(),
        parity_sequence: 0,
        pending_operation: None,
        daemon_generation: None,
        applied_settings: Some(AppliedSettingsRecord {
            link_id: link_id.clone(),
            fetched_at: now_iso.clone(),
            applied_at: now_iso,
            applied_at_ms: now_ms,
            digest: digest.clone(),
            document: settings_doc,
        }),
    };
    crate::test_hooks::barrier("attach-before-state-write");
    if let Err(e) = write_child_state(&paths.state_file, &state) {
        let restored = rollback.restore_and_report(guard);
        eprintln!("{e}");
        return Err(AttachFailure {
            code: 1,
            left_no_changes: restored,
        });
    }

    let pending = if start_daemon {
        crate::test_hooks::barrier("attach-before-daemon-start");
        match start_or_rollover_daemon(&paths, &mut state, Some(now_ms)) {
            Ok(pending) => Some(pending),
            Err(e) => {
                let restored = rollback.restore_and_report(guard);
                eprintln!("{e}");
                return Err(AttachFailure {
                    code: 1,
                    left_no_changes: restored,
                });
            }
        }
    } else {
        None
    };

    if let Err(e) = guard.set_phase(OwnershipPhase::Attached) {
        // Stop the uncommitted daemon before restoring files it could otherwise serve.
        drop(pending);
        let restored = rollback.restore_and_report(guard);
        eprintln!("attach failed recording Codex home ownership: {e}");
        return Err(AttachFailure {
            code: 1,
            left_no_changes: restored,
        });
    }
    if let Err(e) = remove_optional_file(&paths.rollback_file) {
        drop(pending);
        eprintln!("attach failed to clear rollback snapshot: {e}");
        return Err(AttachFailure {
            code: 1,
            left_no_changes: false,
        });
    }
    // The daemon may serve only now: state and ownership are durable and the rollback record
    // is gone, so recovery can no longer restore files underneath it.
    if let Some(pending) = pending {
        match pending.commit() {
            Ok((_, started_ms)) => {
                state.parity_sequence += 1;
                let _ = write_child_state(&paths.state_file, &state);
                let report = LinkChildParityReport {
                    link_id,
                    last_apply_at: Some(now_ms),
                    runtime_started_at: started_ms,
                    applied_codex_settings_digest: Some(digest),
                    sequence: state.parity_sequence,
                };
                let _ = post_child_parity_report(tunnel_port, &creds, &report);
            }
            Err(e) => {
                eprintln!(
                    "attach completed but the client relay did not start: {e}; run `epx-child restart`"
                );
                return Err(AttachFailure {
                    code: 1,
                    left_no_changes: false,
                });
            }
        }
    }
    println!("Connected to http://127.0.0.1:{tunnel_port}.");
    println!("Local Codex CLI: ready (ephemeral epx-child Design B attached).");
    Ok(())
}

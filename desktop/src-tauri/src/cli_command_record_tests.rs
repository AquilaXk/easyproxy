use super::*;
#[cfg(unix)]
use crate::process_spawn::with_spawn;
#[cfg(unix)]
#[test]
fn executable_writes_wait_for_process_spawns_but_record_writes_do_not() {
    use std::{sync::mpsc, thread, time::Duration};
    let t = Temp::new();
    let path = t.0.join("shim");
    let (started_tx, started_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();
    let (writer, early_completion) = with_spawn(|| {
        // Non-executable record writes must still overlap the process-spawn stress test.
        atomic(&t.0.join("record"), None, b"record", 0o600).unwrap();
        let path = path.clone();
        let writer = thread::spawn(move || {
            started_tx.send(()).unwrap();
            let result = atomic(&path, None, b"#!/bin/sh\nexit 0\n", 0o700);
            done_tx.send(()).unwrap();
            result
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let early_completion = done_rx.recv_timeout(Duration::from_millis(100));
        (writer, early_completion)
    });
    if early_completion.is_err() {
        done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    }
    writer.join().unwrap().unwrap();
    assert!(matches!(
        early_completion,
        Err(mpsc::RecvTimeoutError::Timeout)
    ));
    assert_eq!(fs::read(path).unwrap(), b"#!/bin/sh\nexit 0\n");
}
pub(crate) struct Temp(pub PathBuf);
impl Temp {
    pub(crate) fn new() -> Self {
        #[expect(
            clippy::disallowed_methods,
            reason = "test canonicalizes temp root to match OS symlink resolution on macOS"
        )]
        let p = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("epx-cli-{}", Uuid::new_v4()));
        private_dir(&p).unwrap();
        Self(p)
    }
    pub(crate) fn store(&self) -> Store {
        Store::open(self.0.join("record"), vec![self.0.join(".zshrc")]).unwrap()
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
pub(crate) fn bundle() -> Bundle {
    let (app, cli, kind) = match platform() {
        "win32" => (
            "C:\\Desktop\\app.exe",
            "C:\\Desktop\\epx.exe",
            "windows-install",
        ),
        "darwin" => (
            "/Applications/Desktop.app/Contents/MacOS/app",
            "/Applications/Desktop.app/Contents/MacOS/epx",
            "macos-app",
        ),
        _ => ("/usr/bin/app", "/usr/bin/epx", "linux-deb"),
    };
    Bundle {
        platform: platform().into(),
        kind: kind.into(),
        app_executable: app.into(),
        cli_executable: cli.into(),
        version: "1".into(),
    }
}
fn change(p: &Path) -> Change {
    Change {
        kind: "file".into(),
        path: p.to_string_lossy().into_owned(),
        before: Some(b"old".to_vec()),
        after: Some(b"new".to_vec()),
        mode: 0o600,
        backup_path: None,
    }
}
#[test]
fn shared_record_fixtures_match_host_contract_and_first_pending_shape() {
    let t = Temp::new();
    let s = t.store();
    for (json, host, valid) in [
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/notify-pending.json"),
            "win32",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/valid-darwin.json"),
            "darwin",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/valid-win32.json"),
            "win32",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/valid-linux.json"),
            "linux",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/disabled-tombstone.json"),
            "darwin",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/pending-enabled.json"),
            "darwin",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/disabled-with-pending.json"),
            "darwin",
            true,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/appimage-kind.json"),
            "darwin",
            false,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/relative-target.json"),
            "darwin",
            false,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/dotdot-target.json"),
            "darwin",
            false,
        ),
        (
            include_str!("../../../tests/fixtures/desktop-cli-record/first-pending.json"),
            "darwin",
            true,
        ),
    ] {
        // Windows roots carry backslashes, which must stay escaped inside the JSON text.
        let root = s.root.to_str().unwrap().replace('\\', "\\\\");
        let json = json.replace("/fixture/desktop", &root);
        let r: Record = serde_json::from_str(&json).unwrap();
        // Path rules follow the real host, so a Windows test run cannot simulate a POSIX host.
        // There it checks the real contract instead: any record carrying another platform's
        // bundle is refused, and only a bundle-less disabled tombstone stays valid.
        if cfg!(windows) && host != "win32" {
            let tombstone = !r.enabled && r.bundle.is_none();
            assert_eq!(
                s.validate(&r, false).is_ok(),
                tombstone,
                "{host} fixture on win32"
            );
            continue;
        }
        assert_eq!(
            s.validate_for(&r, false, host).is_ok(),
            valid,
            "{host} fixture: {json}"
        );
        if r.enabled && r.bundle.as_ref().unwrap().platform != platform() {
            assert!(s.validate(&r, false).is_err());
        }
    }
}
#[test]
fn record_roundtrip_validation_and_limits() {
    let t = Temp::new();
    let s = t.store();
    let r = Record::fresh(bundle());
    s.save(&r).unwrap();
    assert_eq!(s.read().unwrap(), Some(r.clone()));
    let mut bad = r.clone();
    bad.version = 2;
    assert!(s.save(&bad).is_err());
    bad = r.clone();
    bad.bundle = None;
    assert!(s.save(&bad).is_err());
    bad = r.clone();
    bad.generation = 9_007_199_254_740_992;
    assert!(s.save(&bad).is_err());
    bad = r.clone();
    bad.owner_id = "bad".into();
    assert!(s.save(&bad).is_err());
    bad = r.clone();
    bad.bundle.as_mut().unwrap().version = "x".repeat(RECORD_LIMIT);
    assert_eq!(s.save(&bad).unwrap_err(), "record-too-large");
    let p = s.root.join("cli.json");
    let old = read_bytes(&p).unwrap().unwrap();
    atomic(&p, Some(&old), &vec![b' '; RECORD_LIMIT + 1], 0o600).unwrap();
    assert_eq!(s.read().unwrap_err(), "record-too-large");
}
#[test]
fn unsaved_first_transaction_journals_are_cleaned_on_reopen() {
    let t = Temp::new();
    let s = t.store();
    let p = t.0.join(".zshrc");
    atomic(&p, None, b"old", 0o600).unwrap();
    let mut r = Record::fresh(bundle());
    let pending = s.prepare(&r, r.clone(), &[change(&p)], "install").unwrap();
    let leftover = pending.pending.unwrap().changes[0].journal_file.clone();
    assert!(Path::new(&leftover).is_file());
    drop(s);
    let s = t.store();
    assert!(!Path::new(&leftover).exists());
    let mut c = change(&p);
    c.after = Some(b"different".to_vec());
    s.transact(&mut r.clone(), r.clone(), vec![c], "install")
        .unwrap();
    r = s.read().unwrap().unwrap();
    assert!(r.pending.is_none());
    assert_eq!(fs::read(p).unwrap(), b"different");
}
#[test]
fn final_save_before_journal_deletion_is_cleaned_on_reopen() {
    let t = Temp::new();
    let s = t.store();
    let p = t.0.join(".zshrc");
    let r = Record::fresh(bundle());
    atomic(&p, None, b"old", 0o600).unwrap();
    let pending = s.prepare(&r, r.clone(), &[change(&p)], "install").unwrap();
    let journal = pending.pending.as_ref().unwrap();
    atomic(&p, Some(b"old"), b"new", 0o600).unwrap();
    s.save(&journal.next).unwrap();
    let leftover = journal.changes[0].journal_file.clone();
    drop(s);
    let s = t.store();
    assert!(!Path::new(&leftover).exists());
    assert!(s.read().unwrap().unwrap().pending.is_none());
    assert_eq!(fs::read(p).unwrap(), b"new");
}
#[test]
fn corrupt_record_preserves_all_journals_on_reopen() {
    let t = Temp::new();
    let s = t.store();
    let r = Record::fresh(bundle());
    let pending = s
        .prepare(&r, r.clone(), &[change(&t.0.join(".zshrc"))], "install")
        .unwrap();
    let leftover = pending.pending.unwrap().changes[0].journal_file.clone();
    let bytes = fs::read(&leftover).unwrap();
    atomic(&s.root.join("cli.json"), None, b"{", 0o600).unwrap();
    drop(s);
    assert!(Store::open(t.0.join("record"), vec![]).is_err());
    assert!(fs::read(leftover).unwrap() == bytes);
}
#[test]
fn referenced_legacy_and_txid_journals_survive_cleanup() {
    for legacy in [false, true] {
        let t = Temp::new();
        let s = t.store();
        let r = Record::fresh(bundle());
        let p = t.0.join(".zshrc");
        atomic(&p, None, b"old", 0o600).unwrap();
        let mut pending = s.prepare(&r, r.clone(), &[change(&p)], "install").unwrap();
        let c = &mut pending.pending.as_mut().unwrap().changes[0];
        if legacy {
            let old = s.root.join("journal/2-0.json");
            fs::rename(&c.journal_file, &old).unwrap();
            c.journal_file = old.to_string_lossy().into_owned();
        }
        let referenced = c.journal_file.clone();
        s.save(&pending).unwrap();
        atomic(&s.root.join("journal/unrelated.txt"), None, b"keep", 0o600).unwrap();
        drop(s);
        let s = t.store();
        assert!(Path::new(&referenced).is_file());
        assert!(s.root.join("journal/unrelated.txt").is_file());
        s.recover(&mut pending).unwrap();
        assert_eq!(fs::read(p).unwrap(), b"new");
    }
}
#[test]
fn broadcast_debt_survives_failure_and_remove_then_retries_once() {
    let t = Temp::new();
    let s = t.store();
    let mut r = Record::fresh(bundle());
    r.notify_pending = true;
    s.save(&r).unwrap();
    assert_eq!(
        s.notify_with(&mut r, || Err("environment-broadcast-failed".into()))
            .unwrap_err(),
        "environment-broadcast-failed"
    );
    assert!(s.read().unwrap().unwrap().notify_pending);
    r.enabled = false;
    r.windows = None;
    s.save(&r).unwrap();
    drop(s);
    let s = t.store();
    let mut r = s.read().unwrap().unwrap();
    let count = std::cell::Cell::new(0);
    s.notify_with(&mut r, || {
        count.set(count.get() + 1);
        Ok(())
    })
    .unwrap();
    s.notify_with(&mut r, || panic!("settled debt must not broadcast again"))
        .unwrap();
    assert_eq!(count.get(), 1);
    assert!(!s.read().unwrap().unwrap().notify_pending);
}
#[cfg(windows)]
#[test]
fn registry_install_remove_recovery_and_rollback_keep_durable_broadcast_debt() {
    use std::cell::RefCell;
    for scenario in ["install", "remove", "rollback", "crash-after-write"] {
        let t = Temp::new();
        let s = t.store();
        let mut current = Record::fresh(bundle());
        let mut next = current.clone();
        let (_, owned) =
            crate::cli_command_windows::prepend("old", r"C:\Desktop", "REG_SZ").unwrap();
        if scenario == "remove" {
            current.enabled = false;
            current.windows = Some(owned);
            next = current.clone();
            next.windows = None;
        } else {
            next.windows = Some(owned);
        }
        let c = Change {
            kind: "registry-sz".into(),
            path: "HKCU\\Environment\\Path".into(),
            before: Some(b"old".to_vec()),
            after: Some(b"new".to_vec()),
            mode: 0,
            backup_path: None,
        };
        current = s
            .prepare(
                &current,
                next,
                &[c],
                if scenario == "remove" {
                    "remove"
                } else {
                    "install"
                },
            )
            .unwrap();
        assert!(current.notify_pending);
        s.save(&current).unwrap();
        let registry = RefCell::new(Some(
            if matches!(scenario, "rollback" | "crash-after-write") {
                b"new".to_vec()
            } else {
                b"old".to_vec()
            },
        ));
        if scenario == "rollback" {
            current.enabled = false;
            current.pending.as_mut().unwrap().next.enabled = false;
            // Exercise legacy debt acquisition in the save that starts rollback.
            current.notify_pending = false;
            s.save(&current).unwrap();
        }
        s.recover_with(
            &mut current,
            |_| Ok(registry.borrow().clone()),
            |c| {
                assert!(s.read().unwrap().unwrap().notify_pending);
                *registry.borrow_mut() = c.after.clone();
                Ok(())
            },
        )
        .unwrap();
        assert!(current.pending.is_none() && current.notify_pending);
        assert_eq!(
            registry.into_inner().unwrap(),
            if scenario == "rollback" {
                b"old"
            } else {
                b"new"
            }
        );
        if scenario == "remove" {
            assert!(current.windows.is_none());
        }
        assert!(s
            .notify_with(&mut current, || Err("environment-broadcast-failed".into()))
            .is_err());
        assert!(s.read().unwrap().unwrap().notify_pending);
        drop(s);
        let s = t.store();
        let mut current = s.read().unwrap().unwrap();
        let count = std::cell::Cell::new(0);
        s.notify_with(&mut current, || {
            count.set(count.get() + 1);
            Ok(())
        })
        .unwrap();
        s.notify_with(&mut current, || panic!("broadcast-must-not-repeat"))
            .unwrap();
        assert_eq!(count.get(), 1);
        assert!(!s.read().unwrap().unwrap().notify_pending);
    }
}
#[cfg(target_os = "macos")]
#[test]
fn rc_acl_refuses_replay_and_rollback_without_losing_pending_ownership() {
    for rollback in [false, true] {
        let t = Temp::new();
        let s = t.store();
        let p = t.0.join(".zshrc");
        let mut r = Record::fresh(bundle());
        atomic(&p, None, if rollback { b"new" } else { b"old" }, 0o600).unwrap();
        r = s.prepare(&r, r.clone(), &[change(&p)], "install").unwrap();
        if rollback {
            r.enabled = false;
            r.pending.as_mut().unwrap().next.enabled = false;
        }
        s.save(&r).unwrap();
        chmod_acl(&p, true);
        assert_eq!(s.recover(&mut r).unwrap_err(), "rc-acl-present");
        assert!(s.read().unwrap().unwrap().pending.is_some());
        assert_eq!(
            fs::read(&p).unwrap(),
            if rollback { b"new" } else { b"old" }
        );
        assert!(rc_acl_check(&p).is_err());
        chmod_acl(&p, false);
        s.recover(&mut r).unwrap();
        assert_eq!(fs::read(p).unwrap(), if rollback { b"old" } else { b"new" });
    }
}
#[cfg(target_os = "macos")]
pub(crate) fn chmod_acl(path: &Path, add: bool) {
    let mut command = std::process::Command::new("/bin/chmod");
    if add {
        command.args(["+a", if path.is_dir() { "everyone allow read,readattr,readextattr,readsecurity,file_inherit,directory_inherit" } else { "everyone allow read,readattr,readextattr,readsecurity" }]);
    } else {
        command.arg("-N");
    }
    assert!(
        with_spawn(|| command
            .arg(path)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status())
        .unwrap()
        .success(),
        "acl-command-failed"
    );
}
#[cfg(target_os = "macos")]
#[test]
fn acl_empty_missing_inherited_and_new_store_contract() {
    let t = Temp::new();
    assert!(!acl::present(&t.0).unwrap());
    assert!(acl::present(&t.0.join("missing")).is_err());
    chmod_acl(&t.0, true);
    let inherited = t.0.join("inherited");
    fs::create_dir(&inherited).unwrap();
    fs::set_permissions(&inherited, {
        use std::os::unix::fs::PermissionsExt;
        fs::Permissions::from_mode(0o700)
    })
    .unwrap();
    assert!(acl::present(&inherited).unwrap());
    assert!(private_dir(&inherited).is_err());
    chmod_acl(&inherited, false);
    private_dir(&inherited).unwrap();
    let s = t.store();
    assert!(!acl::present(&s.root).unwrap());
    atomic(&s.root.join("journal/2-0.json"), None, b"test", 0o600).unwrap();
    assert!(!acl::present(&s.root.join("journal/2-0.json")).unwrap());
    let root = s.root.clone();
    drop(s);
    Store::open(root, vec![]).unwrap();
}
#[cfg(target_os = "macos")]
#[test]
fn existing_private_acl_is_refused_before_any_store_write() {
    for name in [
        "",
        "bin",
        "journal",
        "backups",
        "cli.json",
        "cli.lock",
        "bin/epx",
        "path.sh",
        "journal/2-0.json",
        "backups/test",
    ] {
        let t = Temp::new();
        let s = t.store();
        s.save(&Record::fresh(bundle())).unwrap();
        for (file, mode) in [
            ("bin/epx", 0o700),
            ("path.sh", 0o600),
            ("journal/2-0.json", 0o600),
            ("backups/test", 0o600),
        ] {
            atomic(&s.root.join(file), None, b"keep", mode).unwrap();
        }
        let record = fs::read(s.root.join("cli.json")).unwrap();
        let root = s.root.clone();
        drop(s);
        chmod_acl(&root.join(name), true);
        assert!(Store::open(root.clone(), vec![]).is_err());
        assert!(fs::read(root.join("cli.json")).unwrap() == record);
        assert!(root.join("journal/2-0.json").is_file());
        chmod_acl(&root.join(name), false);
    }
}
#[cfg(target_os = "linux")]
#[test]
fn linux_acl_inheritance_clear_and_existing_child_refusal() {
    let t = Temp::new();
    let set = |path: &Path, spec: &str| {
        with_spawn(|| {
            std::process::Command::new("setfacl")
                .args(["-m", spec])
                .arg(path)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
        })
    };
    let result = set(&t.0, "d:u:65534:rwx");
    if result
        .as_ref()
        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    {
        eprintln!("acl-test-skipped-setfacl-unavailable");
        return;
    }
    assert!(result.unwrap().success(), "acl-command-failed");
    let s = t.store();
    assert!(!acl::present(&s.root).unwrap());
    let p = s.root.join("backups/test");
    atomic(&p, None, b"keep", 0o600).unwrap();
    assert!(!acl::present(&p).unwrap());
    assert!(set(&p, "u:65534:r--").unwrap().success());
    // Keep the numeric mode private so this negative specifically proves ACL inspection.
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&p, fs::Permissions::from_mode(0o600)).unwrap();
    }
    let root = s.root.clone();
    drop(s);
    assert!(Store::open(root, vec![]).is_err());
}
#[test]
fn corrupt_record_does_not_become_first_run() {
    let t = Temp::new();
    let s = t.store();
    atomic(&s.root.join("cli.json"), None, b"{", 0o600).unwrap();
    assert_eq!(s.read().unwrap_err(), "record-invalid");
}
#[test]
fn external_journal_recovery_state_table_and_idempotence() {
    for op in ["install", "remove"] {
        for wanted in [false, true] {
            for state in ["before", "after", "other"] {
                let t = Temp::new();
                let s = t.store();
                let p = t.0.join(".zshrc");
                let mut r = Record::fresh(bundle());
                r.enabled = (op == "install") == wanted;
                let c = change(&p);
                let bytes = match state {
                    "before" => b"old",
                    "after" => b"new",
                    _ => b"usr",
                };
                atomic(&p, None, bytes, 0o600).unwrap();
                r = s.prepare(&r, r.clone(), &[c], op).unwrap();
                s.save(&r).unwrap();
                let result = s.recover(&mut r);
                if state == "other" {
                    assert_eq!(result.unwrap_err(), "journal-conflict");
                    assert_eq!(fs::read(&p).unwrap(), b"usr");
                    assert!(s.read().unwrap().unwrap().pending.is_some());
                } else {
                    result.unwrap();
                    assert_eq!(fs::read(&p).unwrap(), if wanted { b"new" } else { b"old" });
                    assert!(r.pending.is_none());
                    s.recover(&mut r).unwrap();
                    assert_eq!(fs::read_dir(s.root.join("journal")).unwrap().count(), 0);
                }
            }
        }
    }
}
#[test]
fn journal_digest_mismatch_and_unauthorized_paths_are_refused() {
    let t = Temp::new();
    let s = t.store();
    let mut r = Record::fresh(bundle());
    assert!(s
        .prepare(&r, r.clone(), &[change(&t.0.join("unowned"))], "install")
        .is_err());
    r = s
        .prepare(&r, r.clone(), &[change(&t.0.join(".zshrc"))], "install")
        .unwrap();
    let c = &r.pending.as_ref().unwrap().changes[0];
    let p = Path::new(&c.journal_file);
    let old = read_bytes(p).unwrap().unwrap();
    let mut j: JournalFile = serde_json::from_slice(&old).unwrap();
    j.after = Some(encode_standard(b"tampered"));
    atomic(p, Some(&old), &serde_json::to_vec(&j).unwrap(), 0o600).unwrap();
    s.save(&r).unwrap();
    assert_eq!(s.recover(&mut r).unwrap_err(), "journal-digest-mismatch");
    assert!(s.read().unwrap().unwrap().pending.is_some());
}
#[test]
fn oversize_journal_and_change_roster_are_refused_before_save() {
    let t = Temp::new();
    let s = t.store();
    let r = Record::fresh(bundle());
    let mut c = change(&t.0.join(".zshrc"));
    c.after = Some(vec![b'x'; JOURNAL_LIMIT]);
    assert_eq!(
        s.prepare(&r, r.clone(), &[c], "install").unwrap_err(),
        "rc-too-large"
    );
    assert!(s
        .prepare(
            &r,
            r.clone(),
            &vec![change(&t.0.join(".zshrc")); 33],
            "install"
        )
        .is_err());
    assert!(s.read().unwrap().is_none());
    assert_eq!(fs::read_dir(s.root.join("journal")).unwrap().count(), 0);
}
#[test]
fn disabled_pending_install_rolls_back_every_completed_prefix() {
    for prefix in 0..=2 {
        let t = Temp::new();
        let s = t.store();
        let mut r = Record::fresh(bundle());
        let changes: Vec<_> = [s.root.join("bin/epx"), s.root.join("path.sh")]
            .iter()
            .map(|p| {
                let mut c = change(p);
                c.before = None;
                c
            })
            .collect();
        r = s.prepare(&r, r.clone(), &changes, "install").unwrap();
        s.save(&r).unwrap();
        for c in changes.iter().take(prefix) {
            atomic(Path::new(&c.path), None, c.after.as_ref().unwrap(), c.mode).unwrap();
        }
        r.enabled = false;
        r.generation += 1;
        let j = r.pending.as_mut().unwrap();
        j.next.enabled = false;
        j.next.generation = r.generation + 1;
        s.save(&r).unwrap();
        let mut reloaded = s.read().unwrap().unwrap();
        s.recover(&mut reloaded).unwrap();
        assert!(!reloaded.enabled && reloaded.pending.is_none());
        for c in changes {
            assert!(!Path::new(&c.path).exists());
        }
    }
}
#[test]
fn large_rc_bytes_stay_in_external_private_journal_and_backup() {
    let t = Temp::new();
    let s = t.store();
    let p = t.0.join(".zshrc");
    let r = Record::fresh(bundle());
    let mut c = change(&p);
    c.before = Some(vec![b'x'; 256 * 1024]);
    c.backup_path = Some(
        s.root
            .join("backups/original")
            .to_string_lossy()
            .into_owned(),
    );
    atomic(&p, None, c.before.as_ref().unwrap(), 0o600).unwrap();
    let mut pending = s.prepare(&r, r.clone(), &[c.clone()], "install").unwrap();
    s.save(&pending).unwrap();
    assert!(fs::metadata(s.root.join("cli.json")).unwrap().len() < RECORD_LIMIT as u64);
    let json: serde_json::Value =
        serde_json::from_slice(&fs::read(s.root.join("cli.json")).unwrap()).unwrap();
    assert!(json["pending"]["changes"][0].get("before").is_none());
    assert!(private_bytes(
        Path::new(&pending.pending.as_ref().unwrap().changes[0].journal_file),
        JOURNAL_LIMIT,
        "limit"
    )
    .unwrap()
    .is_some());
    s.recover(&mut pending).unwrap();
    assert_eq!(fs::read(c.backup_path.unwrap()).unwrap(), c.before.unwrap());
}
#[cfg(unix)]
#[test]
fn rc_ownership_limit_and_lexical_path_validation_are_independent_of_desired_targets() {
    let t = Temp::new();
    let s = t.store();
    let mut r = Record::fresh(bundle());
    r.posix = Some(Posix {
        bin_directory: s.root.join("bin").to_string_lossy().into_owned(),
        files: vec![],
        rc_files: (0..16)
            .map(|i| RcFile {
                shell: "zsh".into(),
                path: t.0.join(format!("old-{i}")).to_string_lossy().into_owned(),
                block_sha256: hash(b"block"),
                created: true,
                backup_path: None,
                result: "installed".into(),
            })
            .collect(),
    });
    s.validate(&r, false).unwrap();
    let mut extra = r.posix.as_ref().unwrap().rc_files[0].clone();
    extra.path = t.0.join("extra").to_string_lossy().into_owned();
    r.posix.as_mut().unwrap().rc_files.push(extra);
    assert!(s.validate(&r, false).is_err());
    r.posix.as_mut().unwrap().rc_files.pop();
    for bad in [
        "relative",
        "/example/./epx",
        "/example/../epx",
        "/example/epx\n",
        "/example/epx\0",
    ] {
        r.bundle.as_mut().unwrap().cli_executable = bad.into();
        assert!(s.validate(&r, false).is_err());
    }
    r.bundle.as_mut().unwrap().cli_executable = format!("/{}", "x".repeat(4096));
    assert!(s.validate(&r, false).is_err());
}
#[test]
fn lock_drop_releases_and_held_store_excludes_second_open() {
    let t = Temp::new();
    let s = t.store();
    let root = s.root.clone();
    assert_eq!(
        Store::open(root.clone(), vec![]).err().as_deref(),
        Some("lock-busy")
    );
    drop(s);
    let reopened = Store::open(root.clone(), vec![]).unwrap();
    assert_eq!(
        Store::open(root, vec![]).err().as_deref(),
        Some("lock-busy")
    );
    drop(reopened);
}
#[cfg(unix)]
#[test]
fn lock_drop_releases_even_with_duplicate_file_description() {
    let t = Temp::new();
    let s = t.store();
    let root = s.root.clone();
    let duplicate = s._lock.file().try_clone().unwrap();
    drop(s);
    let reopened = Store::open(root.clone(), vec![]).unwrap();
    assert_eq!(
        Store::open(root, vec![]).err().as_deref(),
        Some("lock-busy")
    );
    assert_eq!(reopened._lock.release_for_test(), 0);
    drop(duplicate);
}
#[cfg(unix)]
#[test]
fn lock_drop_releases_during_concurrent_process_spawns() {
    use std::{
        process::Command,
        sync::{atomic::AtomicBool, atomic::Ordering, Barrier},
        thread,
    };
    // Present on macOS and on Linux runners; macOS has no /bin/true.
    const TRUE: &str = "/usr/bin/true";
    let t = Temp::new();
    let root = t.store().root.clone();
    let stop = AtomicBool::new(false);
    let ready = Barrier::new(5);
    let mut busy = 0;
    let mut errors = Vec::new();
    let spawns = thread::scope(|scope| {
        let workers: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    ready.wait();
                    let mut spawns = 0;
                    while !stop.load(Ordering::Relaxed) {
                        assert!(with_spawn(|| Command::new(TRUE).status())
                            .unwrap()
                            .success());
                        spawns += 1;
                    }
                    spawns
                })
            })
            .collect();
        ready.wait();
        for _ in 0..2000 {
            // Each cycle opens, drops and reopens, without waiting or retrying a busy lock.
            for _ in 0..2 {
                match Store::open(root.clone(), vec![]) {
                    Ok(store) => drop(store),
                    Err(e) if e == "lock-busy" => busy += 1,
                    Err(e) => errors.push(e),
                }
            }
        }
        stop.store(true, Ordering::Relaxed);
        workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .sum::<usize>()
    });
    eprintln!("lock stress: cycles=2000, spawners=4, spawns={spawns}, lock-busy={busy}");
    assert!(spawns >= 4, "process spawners did not run");
    assert!(errors.is_empty(), "unexpected open errors: {errors:?}");
    assert_eq!(busy, 0);
}
#[test]
fn failed_open_after_lock_acquisition_releases_lock() {
    let t = Temp::new();
    let s = t.store();
    let root = s.root.clone();
    atomic(&root.join("cli.json"), None, b"{", 0o600).unwrap();
    drop(s);
    assert_eq!(
        Store::open(root.clone(), vec![]).err().as_deref(),
        Some("record-invalid")
    );
    let guard = lock(&root).unwrap();
    assert_eq!(lock(&root).err().as_deref(), Some("lock-busy"));
    drop(guard);
    let _guard = lock(&root).unwrap();
}
#[cfg(windows)]
#[test]
fn lock_guard_windows_explicit_release_allows_second_handle_to_relock() {
    let t = Temp::new();
    let s = t.store();
    assert_ne!(s._lock.release_for_test(), 0);
    let root = s.root.clone();
    let second = lock(&root).unwrap();
    drop(s);
    assert_eq!(lock(&root).err().as_deref(), Some("lock-busy"));
    assert_ne!(second.release_for_test(), 0);
    let _third = lock(&root).unwrap();
}
#[test]
fn lock_and_atomic_write_preserve_concurrent_user_edits() {
    let t = Temp::new();
    let s = t.store();
    assert!(Store::open(s.root.clone(), vec![]).is_err());
    drop(s);
    let _s = t.store();
    let p = t.0.join("file");
    atomic(&p, None, b"user", 0o600).unwrap();
    assert_eq!(
        atomic(&p, Some(b"old"), b"replacement", 0o600).unwrap_err(),
        "concurrent-edit"
    );
    assert_eq!(fs::read(p).unwrap(), b"user");
}
#[cfg(unix)]
#[test]
fn symlinks_special_files_readonly_and_unsafe_parents_are_refused() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let t = Temp::new();
    let p = t.0.join("file");
    atomic(&p, None, b"bytes", 0o600).unwrap();
    symlink(&p, t.0.join("link")).unwrap();
    assert!(read_bytes(&t.0.join("link")).is_err());
    assert!(check(&t.0, false).is_err());
    fs::set_permissions(&p, fs::Permissions::from_mode(0o400)).unwrap();
    assert!(read_bytes(&p).is_err());
    symlink(&t.0, t.0.join("parent")).unwrap();
    assert!(atomic(&t.0.join("parent/child"), None, b"x", 0o600).is_err());
}

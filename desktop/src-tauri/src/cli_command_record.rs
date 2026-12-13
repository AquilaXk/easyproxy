use epx_crypto_lite::base64::{decode_standard, encode_standard};
use epx_crypto_lite::sha256::Sha256;
use epx_crypto_lite::uuid::Uuid;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

pub type Result<T> = std::result::Result<T, String>;
pub fn hash(bytes: &[u8]) -> String {
    Sha256::digest_hex(bytes)
}
fn io<T>(value: std::io::Result<T>) -> Result<T> {
    value.map_err(|_| "io-failed".into())
}
fn digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
pub const RECORD_LIMIT: usize = 64 * 1024;
const JOURNAL_LIMIT: usize = 8 * 1024 * 1024;
pub fn platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}
fn absolute_for(s: &str, host: &str) -> bool {
    if s.chars().count() > 4096 || s.contains(['\0', '\n', '\r']) {
        return false;
    }
    let absolute = if host == "win32" {
        let b = s.as_bytes();
        (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'/' | b'\\'))
            || s.starts_with("\\\\")
            || s.starts_with("//")
    } else {
        s.starts_with('/')
    };
    absolute
        && !s
            .split(if host == "win32" {
                &['/', '\\'][..]
            } else {
                &['/'][..]
            })
            .any(|part| matches!(part, "." | ".."))
}
fn absolute(s: &str) -> bool {
    absolute_for(s, platform())
}
fn bundle_valid(b: &Bundle, host: &str) -> bool {
    b.platform == host
        && absolute_for(&b.app_executable, host)
        && absolute_for(&b.cli_executable, host)
        && !b.version.is_empty()
        && matches!(
            (host, b.kind.as_str()),
            ("darwin", "macos-app") | ("win32", "windows-install") | ("linux", "linux-deb")
        )
}
fn fingerprint(bytes: Option<&[u8]>) -> String {
    bytes.map(hash).unwrap_or_else(|| "absent".into())
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Bundle {
    pub platform: String,
    pub app_executable: String,
    pub cli_executable: String,
    pub version: String,
    pub kind: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnedFile {
    pub kind: String,
    pub path: String,
    pub sha256: String,
    pub created: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RcFile {
    pub shell: String,
    pub path: String,
    pub block_sha256: String,
    pub created: bool,
    pub backup_path: Option<String>,
    pub result: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Posix {
    pub bin_directory: String,
    pub files: Vec<OwnedFile>,
    pub rc_files: Vec<RcFile>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Windows {
    pub key: String,
    pub value: String,
    pub entry: String,
    pub value_type: String,
    pub action: String,
    pub previous_before: Option<String>,
    pub previous_after: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Change {
    pub kind: String,
    pub path: String,
    pub before: Option<Vec<u8>>,
    pub after: Option<Vec<u8>>,
    pub mode: u32,
    pub backup_path: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PendingChange {
    pub kind: String,
    pub path: String,
    pub mode: u32,
    pub backup_path: Option<String>,
    pub journal_file: String,
    pub before_sha256: String,
    pub after_sha256: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Journal {
    pub operation: String,
    pub changes: Vec<PendingChange>,
    pub next: Box<Record>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JournalFile {
    version: u32,
    kind: String,
    path: String,
    mode: Option<u32>,
    before: Option<String>,
    after: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Record {
    pub version: u32,
    pub owner_id: String,
    pub install_id: String,
    pub generation: u64,
    pub enabled: bool,
    pub bundle: Option<Bundle>,
    pub posix: Option<Posix>,
    pub windows: Option<Windows>,
    #[serde(default)]
    pub notify_pending: bool,
    pub pending: Option<Journal>,
}
impl Record {
    pub fn fresh(bundle: Bundle) -> Self {
        let install_id = Uuid::new_v4().to_string();
        Self {
            version: 1,
            owner_id: Uuid::new_v4().to_string(),
            install_id,
            generation: 1,
            enabled: true,
            bundle: Some(bundle),
            posix: None,
            windows: None,
            notify_pending: false,
            pending: None,
        }
    }
}
// Desired targets authorize new writes; persisted rc ownership survives environment changes.
pub struct Store {
    pub root: PathBuf,
    pub rc_allowed: Vec<PathBuf>,
    _lock: LockGuard,
}
struct LockGuard {
    _lock: epx_fs_lock::lock::FileLock,
}
impl LockGuard {
    #[cfg(all(test, unix))]
    fn file(&self) -> &fs::File {
        self._lock.file()
    }
    #[cfg(test)]
    fn release_for_test(&self) -> i32 {
        let res = self._lock.unlock();
        #[cfg(unix)]
        {
            if res.is_ok() {
                0
            } else {
                -1
            }
        }
        #[cfg(windows)]
        {
            if res.is_ok() {
                1
            } else {
                0
            }
        }
    }
}
#[cfg(unix)]
unsafe extern "C" {
    fn geteuid() -> u32;
}
#[cfg(target_os = "macos")]
mod acl {
    use super::*;
    use std::{
        ffi::{c_void, CString},
        os::unix::ffi::OsStrExt,
    };
    const EXTENDED: i32 = 0x100;
    unsafe extern "C" {
        fn acl_get_file(path: *const i8, kind: i32) -> *mut c_void;
        fn acl_get_entry(acl: *mut c_void, entry_id: i32, entry: *mut *mut c_void) -> i32;
        fn acl_set_file(path: *const i8, kind: i32, acl: *mut c_void) -> i32;
        fn acl_init(count: i32) -> *mut c_void;
        fn acl_free(acl: *mut c_void) -> i32;
    }
    fn name(path: &Path) -> Result<CString> {
        CString::new(path.as_os_str().as_bytes()).map_err(|_| "private-acl-unsafe".into())
    }
    pub fn present(path: &Path) -> Result<bool> {
        // NULL/ENOENT denotes no ACL only on an existing, non-symlink path.
        let m = fs::symlink_metadata(path).map_err(|_| "private-acl-unsafe")?;
        if m.file_type().is_symlink() {
            return Err("private-acl-unsafe".into());
        }
        let path = name(path)?;
        let acl = unsafe { acl_get_file(path.as_ptr(), EXTENDED) };
        if acl.is_null() {
            return if std::io::Error::last_os_error().raw_os_error() == Some(2) {
                Ok(false)
            } else {
                Err("private-acl-unsafe".into())
            };
        }
        let mut entry = std::ptr::null_mut();
        // Darwin returns 0 for an entry and -1/EINVAL for an empty ACL.
        let result = unsafe { acl_get_entry(acl, 0, &mut entry) };
        let errno = std::io::Error::last_os_error().raw_os_error();
        let freed = unsafe { acl_free(acl) };
        if freed != 0 {
            return Err("private-acl-unsafe".into());
        }
        match (result, errno) {
            (0, _) => Ok(true),
            (-1, Some(22)) => Ok(false),
            _ => Err("private-acl-unsafe".into()),
        }
    }
    pub fn clear(path: &Path) -> Result<()> {
        let path = name(path)?;
        let acl = unsafe { acl_init(0) };
        if acl.is_null() {
            return Err("private-acl-unsafe".into());
        }
        let result = unsafe { acl_set_file(path.as_ptr(), EXTENDED, acl) };
        let freed = unsafe { acl_free(acl) };
        if result != 0 || freed != 0 {
            Err("private-acl-unsafe".into())
        } else {
            Ok(())
        }
    }
}
#[cfg(target_os = "linux")]
mod acl {
    use super::*;
    use std::{
        ffi::{c_void, CString},
        os::unix::ffi::OsStrExt,
    };
    const NAMES: [&[u8]; 2] = [b"system.posix_acl_access\0", b"system.posix_acl_default\0"];
    unsafe extern "C" {
        fn getxattr(path: *const i8, name: *const i8, value: *mut c_void, size: usize) -> isize;
        fn removexattr(path: *const i8, name: *const i8) -> i32;
    }
    fn name(path: &Path) -> Result<CString> {
        CString::new(path.as_os_str().as_bytes()).map_err(|_| "private-acl-unsafe".into())
    }
    pub fn present(path: &Path) -> Result<bool> {
        let m = fs::symlink_metadata(path).map_err(|_| "private-acl-unsafe")?;
        if m.file_type().is_symlink() {
            return Err("private-acl-unsafe".into());
        }
        let path = name(path)?;
        for attr in NAMES {
            let n =
                unsafe { getxattr(path.as_ptr(), attr.as_ptr().cast(), std::ptr::null_mut(), 0) };
            if n >= 0 {
                return Ok(true);
            }
            if !matches!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(61 | 95)
            ) {
                return Err("private-acl-unsafe".into());
            }
        }
        Ok(false)
    }
    pub fn clear(path: &Path) -> Result<()> {
        let path = name(path)?;
        for attr in NAMES {
            if unsafe { removexattr(path.as_ptr(), attr.as_ptr().cast()) } != 0
                && !matches!(
                    std::io::Error::last_os_error().raw_os_error(),
                    Some(61 | 95)
                )
            {
                return Err("private-acl-unsafe".into());
            }
        }
        Ok(())
    }
}
pub fn rc_acl_check(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("rc-acl-present".into()),
        Ok(_) => {}
    }
    #[cfg(unix)]
    if acl::present(path).map_err(|_| "rc-acl-present")? {
        return Err("rc-acl-present".into());
    }
    Ok(())
}
fn private_check(path: &Path, directory: bool, mode: u32, root: bool) -> Result<()> {
    check(path, directory).map_err(|_| "private-acl-unsafe")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let m = fs::symlink_metadata(path).map_err(|_| "private-acl-unsafe")?;
        if m.mode() & 0o777 != mode || acl::present(path)? {
            return Err("private-acl-unsafe".into());
        }
        let _ = root;
    }
    #[cfg(windows)]
    {
        let _ = mode;
        crate::cli_command_windows::private_acl::verify(path, root)?;
    }
    Ok(())
}
fn harden_new(path: &Path, directory: bool) -> Result<()> {
    #[cfg(unix)]
    {
        acl::clear(path)?;
        if acl::present(path)? {
            return Err("private-acl-unsafe".into());
        }
        let _ = directory;
    }
    #[cfg(windows)]
    crate::cli_command_windows::private_acl::harden(path, directory)?;
    Ok(())
}
pub fn check(path: &Path, directory: bool) -> Result<()> {
    let m = io(fs::symlink_metadata(path))?;
    if !path.is_absolute() {
        return Err("unsafe-parent".into());
    }
    epx_fs_lock::symlink::reject_ancestor_symlinks(path).map_err(|_| "unsafe-parent")?;
    if epx_fs_lock::symlink::is_symlink_or_reparse(&m)
        || (directory && !m.is_dir())
        || (!directory && !m.is_file())
    {
        return Err("unsafe-file".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if m.uid() != unsafe { geteuid() } {
            return Err("foreign-owner".into());
        }
        if m.mode() & 0o222 == 0 {
            return Err("read-only".into());
        }
    }
    if m.permissions().readonly() {
        return Err("read-only".into());
    }
    Ok(())
}
pub fn private_dir(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => private_check(path, true, 0o700, true)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                let mut b = fs::DirBuilder::new();
                b.mode(0o700);
                io(b.create(path))?;
            }
            #[cfg(not(unix))]
            io(fs::create_dir(path))?;
            harden_new(path, true)?;
        }
        Err(_) => return Err("io-failed".into()),
    }
    private_check(path, true, 0o700, true)
}
fn read_limited(path: &Path, limit: usize, reason: &str) -> Result<Option<Vec<u8>>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("io-failed".into()),
        Ok(m) if m.len() > limit as u64 => return Err(reason.into()),
        Ok(_) => check(path, false)?,
    }
    let mut f = io(fs::File::open(path))?;
    let mut out = Vec::new();
    io((&mut f).take(limit as u64 + 1).read_to_end(&mut out))?;
    if out.len() > limit {
        return Err(reason.into());
    }
    Ok(Some(out))
}
pub fn read_bytes(path: &Path) -> Result<Option<Vec<u8>>> {
    read_limited(path, JOURNAL_LIMIT, "rc-too-large")
}
fn private_bytes(path: &Path, limit: usize, reason: &str) -> Result<Option<Vec<u8>>> {
    let bytes = read_limited(path, limit, reason)?;
    if bytes.is_some() {
        private_check(path, false, 0o600, false)?;
    }
    Ok(bytes)
}
fn sync_dir(path: &Path) -> Result<()> {
    #[cfg(unix)]
    io(fs::File::open(path).and_then(|f| f.sync_all()))?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}
fn new_file(path: &Path, mode: u32) -> Result<fs::File> {
    let mut o = fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(mode);
    }
    #[cfg(not(unix))]
    let _ = mode;
    let file = io(o.open(path))?;
    harden_new(path, false)?;
    Ok(file)
}
#[cfg(windows)]
fn replace(from: &Path, to: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(a: *const u16, b: *const u16, flags: u32) -> i32;
    }
    let a: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let b: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    if unsafe { MoveFileExW(a.as_ptr(), b.as_ptr(), 0x1 | 0x8) } == 0 {
        Err("rename-failed".into())
    } else {
        Ok(())
    }
}
#[cfg(not(windows))]
fn replace(from: &Path, to: &Path) -> Result<()> {
    io(fs::rename(from, to))
}
pub fn atomic(path: &Path, before: Option<&[u8]>, after: &[u8], mode: u32) -> Result<()> {
    #[cfg(unix)]
    let _executable_write = (mode & 0o111 != 0).then(crate::process_spawn::executable_write);
    let parent = path.parent().ok_or("unsafe-file")?;
    check(parent, true)?;
    rc_acl_check(path)?;
    let tmp = parent.join(format!(".epx-cli-{}", Uuid::new_v4()));
    let result = (|| {
        let original = fs::symlink_metadata(path).ok();
        let mut f = new_file(&tmp, mode)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            io(f.set_permissions(fs::Permissions::from_mode(mode)))?;
        }
        io(f.write_all(after))?;
        io(f.sync_all())?;
        let observed = fs::symlink_metadata(path).ok();
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if original
                .as_ref()
                .map(|m| (m.dev(), m.ino(), m.mode(), m.mtime(), m.mtime_nsec()))
                != observed
                    .as_ref()
                    .map(|m| (m.dev(), m.ino(), m.mode(), m.mtime(), m.mtime_nsec()))
            {
                return Err("concurrent-edit".into());
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if original
                .as_ref()
                .map(|m| (m.creation_time(), m.last_write_time(), m.file_attributes()))
                != observed
                    .as_ref()
                    .map(|m| (m.creation_time(), m.last_write_time(), m.file_attributes()))
            {
                return Err("concurrent-edit".into());
            }
        }
        rc_acl_check(path)?;
        if read_bytes(path)?.as_deref() != before {
            return Err("concurrent-edit".into());
        }
        // Publish only after releasing our writer; a terminal may execute the new shim immediately.
        drop(f);
        replace(&tmp, path)?;
        #[cfg(unix)]
        io(fs::File::open(parent).and_then(|f| f.sync_all()))?;
        Ok(())
    })();
    let _ = fs::remove_file(tmp);
    result
}
fn lock(root: &Path) -> Result<LockGuard> {
    let p = root.join("cli.lock");
    let existed = fs::symlink_metadata(&p).is_ok();
    if existed {
        check(&p, false)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if io(fs::metadata(&p))?.permissions().mode() & 0o777 != 0o600 {
                return Err("lock-permissions".into());
            }
        }
    }
    let f = epx_fs_lock::lock::open_lock_file(&p).map_err(|_| "io-failed")?;
    if !existed {
        harden_new(&p, false)?;
    }
    private_check(&p, false, 0o600, false)?;
    // LOCK_EX | LOCK_NB: immediate exclusion; the guard unlocks before closing.
    // A failed acquisition must only close its own file, never unlock another owner.
    let lock =
        epx_fs_lock::lock::FileLock::lock_file(f, epx_fs_lock::lock::LockMode::Exclusive, false)
            .map_err(|err| {
                if err.is_would_block() {
                    "lock-busy"
                } else {
                    "io-failed"
                }
            })?;
    Ok(LockGuard { _lock: lock })
}
impl Store {
    pub fn open(root: PathBuf, rc_allowed: Vec<PathBuf>) -> Result<Self> {
        // Inspect every existing private path before creating even the lock file.
        if fs::symlink_metadata(&root).is_ok() {
            private_check(&root, true, 0o700, true)?;
            for (name, directory, mode) in [
                ("bin", true, 0o700),
                ("journal", true, 0o700),
                ("backups", true, 0o700),
                ("cli.json", false, 0o600),
                ("cli.lock", false, 0o600),
                ("bin/epx", false, 0o700),
                ("path.sh", false, 0o600),
            ] {
                let path = root.join(name);
                match fs::symlink_metadata(&path) {
                    Ok(_) => private_check(&path, directory, mode, false)?,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(_) => return Err("private-acl-unsafe".into()),
                }
                if matches!(name, "journal" | "backups") {
                    for entry in io(fs::read_dir(&path))? {
                        private_check(&io(entry)?.path(), false, 0o600, false)?;
                    }
                }
            }
        }
        private_dir(&root)?;
        let guard = lock(&root)?;
        for name in ["bin", "backups", "journal"] {
            let path = root.join(name);
            if fs::symlink_metadata(&path).is_ok() {
                private_check(&path, true, 0o700, false)?;
            } else {
                private_dir(&path)?;
            }
        }
        let store = Self {
            root,
            rc_allowed,
            _lock: guard,
        };
        let record = store.read()?; // A missing record is a validated empty record.
        store.clean_unreferenced(record.as_ref())?;
        Ok(store)
    }
    fn owned_path(&self, s: &str, r: &Record, next: &Record) -> bool {
        let p = Path::new(s);
        absolute(s)
            && (p == self.root.join("bin/epx")
                || p == self.root.join("path.sh")
                || self.rc_allowed.iter().any(|r| r == p)
                || [r, next].iter().any(|r| {
                    r.posix
                        .as_ref()
                        .is_some_and(|v| v.rc_files.iter().any(|f| f.path == s))
                }))
    }
    fn backup_path(&self, s: &str) -> bool {
        absolute(s) && Path::new(s).parent() == Some(self.root.join("backups").as_path())
    }
    fn journal_path(&self, s: &str) -> bool {
        let p = Path::new(s);
        if !absolute(s)
            || p.parent() != Some(self.root.join("journal").as_path())
            || p.extension().and_then(|s| s.to_str()) != Some("json")
        {
            return false;
        }
        p.file_stem().and_then(|s| s.to_str()).is_some_and(|s| {
            let parts: Vec<_> = s.split('-').collect();
            let (g, i) = match parts.as_slice() {
                [g, i] => (*g, *i),
                [g, tx, i]
                    if tx.len() == 32
                        && tx
                            .bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) =>
                {
                    (*g, *i)
                }
                _ => return false,
            };
            g.parse::<u64>()
                .is_ok_and(|n| n > 0 && n <= 9_007_199_254_740_991)
                && i.parse::<usize>().is_ok_and(|n| n < 32)
        })
    }
    fn clean_unreferenced(&self, record: Option<&Record>) -> Result<()> {
        let referenced: std::collections::HashSet<_> = record
            .and_then(|r| r.pending.as_ref())
            .map(|j| {
                j.changes
                    .iter()
                    .map(|c| Path::new(&c.journal_file))
                    .collect()
            })
            .unwrap_or_default();
        for entry in io(fs::read_dir(self.root.join("journal")))? {
            let entry = io(entry)?;
            let path = entry.path();
            if io(entry.file_type())?.is_file()
                && self.journal_path(&path.to_string_lossy())
                && !referenced.contains(path.as_path())
            {
                io(fs::remove_file(path))?;
            }
        }
        sync_dir(&self.root.join("journal"))
    }
    pub fn validate(&self, r: &Record, nested: bool) -> Result<()> {
        self.validate_for(r, nested, platform())
    }
    fn validate_for(&self, r: &Record, nested: bool, host: &str) -> Result<()> {
        let invalid = || "record-invalid".to_owned();
        if r.version != 1
            || Uuid::parse_str(&r.owner_id).is_err()
            || r.install_id.is_empty()
            || r.install_id.len() > 256
            || r.generation == 0
            || r.generation > 9_007_199_254_740_991
        {
            return Err(invalid());
        }
        if let Some(b) = &r.bundle {
            if !bundle_valid(b, host)
                || (b.platform == "win32" && r.posix.is_some())
                || (b.platform != "win32" && r.windows.is_some())
            {
                return Err(invalid());
            }
        } else if r.enabled || r.posix.is_some() || r.windows.is_some() {
            return Err(invalid());
        }
        if let Some(p) = &r.posix {
            if p.bin_directory != self.root.join("bin").to_string_lossy()
                || p.files.len() > 2
                || p.rc_files.len() > 16
            {
                return Err(invalid());
            }
            let mut paths = std::collections::HashSet::new();
            for f in &p.files {
                let expected = match f.kind.as_str() {
                    "shim" => self.root.join("bin/epx"),
                    "path-helper" => self.root.join("path.sh"),
                    _ => return Err(invalid()),
                };
                if Path::new(&f.path) != expected || !digest(&f.sha256) || !paths.insert(&f.path) {
                    return Err(invalid());
                }
            }
            for f in &p.rc_files {
                if !matches!(f.shell.as_str(), "zsh" | "bash" | "fish")
                    || !absolute(&f.path)
                    || !paths.insert(&f.path)
                    || !digest(&f.block_sha256)
                    || f.result != "installed"
                    || f.backup_path
                        .as_deref()
                        .is_some_and(|s| !self.backup_path(s))
                {
                    return Err(invalid());
                }
            }
        }
        if let Some(w) = &r.windows {
            if w.key != "HKCU\\Environment"
                || w.value != "Path"
                || !absolute_for(&w.entry, "win32")
                || w.entry.contains(';')
                || !matches!(w.value_type.as_str(), "REG_SZ" | "REG_EXPAND_SZ")
                || !matches!(w.action.as_str(), "inserted" | "moved-existing")
                || [&w.previous_before, &w.previous_after].iter().any(|s| {
                    s.as_ref()
                        .is_some_and(|s| s.contains([';', '\0', '\r', '\n']))
                })
            {
                return Err(invalid());
            }
        }
        if let Some(j) = &r.pending {
            if nested
                || !matches!(j.operation.as_str(), "install" | "remove")
                || j.changes.len() > 32
                || j.next.pending.is_some()
                || r.owner_id != j.next.owner_id
                || r.install_id != j.next.install_id
                || r.enabled != j.next.enabled
                || j.next.generation != r.generation + 1
            {
                return Err(invalid());
            }
            self.validate_for(&j.next, true, host)?;
            let mut paths = std::collections::HashSet::new();
            let mut journals = std::collections::HashSet::new();
            for c in &j.changes {
                if !paths.insert(&c.path)
                    || !journals.insert(&c.journal_file)
                    || !self.journal_path(&c.journal_file)
                    || ![&c.before_sha256, &c.after_sha256]
                        .iter()
                        .all(|s| *s == "absent" || digest(s))
                    || c.backup_path
                        .as_deref()
                        .is_some_and(|s| !self.backup_path(s))
                {
                    return Err(invalid());
                }
                match c.kind.as_str() {
                    "file" if self.owned_path(&c.path, r, &j.next) && c.mode <= 0o777 => {}
                    "registry-sz" | "registry-expand"
                        if host == "win32"
                            && c.path == "HKCU\\Environment\\Path"
                            && c.mode == 0
                            && c.backup_path.is_none() => {}
                    _ => return Err(invalid()),
                }
            }
        }
        Ok(())
    }
    pub fn read(&self) -> Result<Option<Record>> {
        let Some(b) = private_bytes(
            &self.root.join("cli.json"),
            RECORD_LIMIT,
            "record-too-large",
        )?
        else {
            return Ok(None);
        };
        let r: Record = serde_json::from_slice(&b).map_err(|_| "record-invalid")?;
        self.validate(&r, false)?;
        Ok(Some(r))
    }
    fn encoded(&self, r: &Record) -> Result<Vec<u8>> {
        self.validate(r, false)?;
        let b = serde_json::to_vec(r).map_err(|_| "record-invalid")?;
        if b.len() > RECORD_LIMIT {
            return Err("record-too-large".into());
        }
        Ok(b)
    }
    pub fn save(&self, r: &Record) -> Result<()> {
        let b = self.encoded(r)?;
        let p = self.root.join("cli.json");
        let old = private_bytes(&p, RECORD_LIMIT, "record-too-large")?;
        if old.as_deref() == Some(b.as_slice()) {
            return Ok(());
        }
        atomic(&p, old.as_deref(), &b, 0o600)
    }
    fn prepare(
        &self,
        current: &Record,
        mut next: Record,
        changes: &[Change],
        op: &str,
    ) -> Result<Record> {
        next.generation = current.generation + 1;
        next.pending = None;
        let registry_changed = changes.iter().any(|c| c.kind.starts_with("registry-"));
        next.notify_pending |= registry_changed || current.notify_pending;
        let txid = Uuid::new_v4().simple().to_string();
        let mut refs = Vec::new();
        let mut payloads = Vec::new();
        for (i, c) in changes.iter().enumerate() {
            let journal_file = self
                .root
                .join("journal")
                .join(format!("{}-{txid}-{i}.json", next.generation));
            let payload = JournalFile {
                version: 1,
                kind: c.kind.clone(),
                path: c.path.clone(),
                mode: (c.kind == "file").then_some(c.mode),
                before: c.before.as_ref().map(|b| encode_standard(b)),
                after: c.after.as_ref().map(|b| encode_standard(b)),
            };
            let bytes = serde_json::to_vec(&payload).map_err(|_| "journal-invalid")?;
            if bytes.len() > JOURNAL_LIMIT {
                return Err("rc-too-large".into());
            }
            refs.push(PendingChange {
                kind: c.kind.clone(),
                path: c.path.clone(),
                mode: c.mode,
                backup_path: c.backup_path.clone(),
                journal_file: journal_file.to_string_lossy().into_owned(),
                before_sha256: fingerprint(c.before.as_deref()),
                after_sha256: fingerprint(c.after.as_deref()),
            });
            payloads.push((journal_file, bytes));
        }
        let mut pending = current.clone();
        pending.notify_pending |= registry_changed;
        pending.pending = Some(Journal {
            operation: op.into(),
            changes: refs,
            next: Box::new(next),
        });
        self.encoded(&pending)?; // Validate all paths and the 64 KiB bound before creating any journal.
        for (path, bytes) in payloads {
            let old = private_bytes(&path, JOURNAL_LIMIT, "journal-too-large")?;
            if old.as_deref().is_some_and(|old| old != bytes) {
                return Err("journal-conflict".into());
            }
            if old.is_none() {
                atomic(&path, None, &bytes, 0o600)?;
            }
        }
        sync_dir(&self.root.join("journal"))?;
        Ok(pending)
    }
    pub fn transact(
        &self,
        current: &mut Record,
        next: Record,
        changes: Vec<Change>,
        op: &str,
    ) -> Result<()> {
        if changes.is_empty() && *current == next {
            return Ok(());
        }
        let pending = self.prepare(current, next, &changes, op)?;
        self.save(&pending)?;
        *current = pending;
        self.recover(current)
    }
    fn load_change(&self, c: &PendingChange) -> Result<Change> {
        let bytes = private_bytes(
            Path::new(&c.journal_file),
            JOURNAL_LIMIT,
            "journal-too-large",
        )?
        .ok_or("journal-missing")?;
        let j: JournalFile = serde_json::from_slice(&bytes).map_err(|_| "journal-invalid")?;
        let decode = |s: Option<String>| {
            s.map(|s| decode_standard(&s).map_err(|_| "journal-invalid".to_owned()))
                .transpose()
        };
        let before = decode(j.before)?;
        let after = decode(j.after)?;
        if j.version != 1
            || j.kind != c.kind
            || j.path != c.path
            || j.mode != (c.kind == "file").then_some(c.mode)
            || fingerprint(before.as_deref()) != c.before_sha256
            || fingerprint(after.as_deref()) != c.after_sha256
        {
            return Err("journal-digest-mismatch".into());
        }
        Ok(Change {
            kind: c.kind.clone(),
            path: c.path.clone(),
            before,
            after,
            mode: c.mode,
            backup_path: c.backup_path.clone(),
        })
    }
    pub fn recover(&self, current: &mut Record) -> Result<()> {
        self.recover_with(
            current,
            crate::cli_command_windows::read_change,
            crate::cli_command_windows::apply_change,
        )
    }
    fn recover_with(
        &self,
        current: &mut Record,
        mut read_registry: impl FnMut(&Change) -> Result<Option<Vec<u8>>>,
        mut write_registry: impl FnMut(&Change) -> Result<()>,
    ) -> Result<()> {
        self.validate(current, false)?;
        let Some(j) = current.pending.clone() else {
            return Ok(());
        };
        let wanted = (j.operation == "install") == current.enabled;
        if j.changes.iter().any(|c| c.kind.starts_with("registry-")) && !current.notify_pending {
            current.notify_pending = true;
            self.save(current)?;
        }
        // State table for BOTH operations: wanted: before -> after, after -> done.
        // Cancelled: before -> leave, after -> before (reverse completed prefix).
        // Any third state or unverifiable journal -> stop, preserve pending and backups.
        let mut changes = j
            .changes
            .iter()
            .map(|c| self.load_change(c))
            .collect::<Result<Vec<_>>>()?;
        if !wanted {
            changes.reverse();
        }
        for c in changes {
            if c.kind == "file" && !Path::new(&c.path).starts_with(&self.root) {
                rc_acl_check(Path::new(&c.path))?;
            }
            let (before, after) = if wanted {
                (&c.before, &c.after)
            } else {
                (&c.after, &c.before)
            };
            let found = if c.kind == "file" {
                read_bytes(Path::new(&c.path))?
            } else {
                read_registry(&c)?
            };
            if found == *after {
                continue;
            }
            if found != *before {
                return Err("journal-conflict".into());
            }
            if wanted {
                if let (Some(name), Some(bytes)) = (&c.backup_path, &c.before) {
                    let p = Path::new(name);
                    if let Some(old) = private_bytes(p, JOURNAL_LIMIT, "backup-too-large")? {
                        if old != *bytes {
                            return Err("backup-conflict".into());
                        }
                    } else {
                        atomic(p, None, bytes, 0o600)?;
                    }
                }
            }
            if c.kind == "file" {
                let p = Path::new(&c.path);
                if !p.starts_with(&self.root) {
                    rc_acl_check(p)?;
                }
                if let Some(b) = after {
                    atomic(p, before.as_deref(), b, c.mode)?;
                } else {
                    if read_bytes(p)? != *before {
                        return Err("concurrent-edit".into());
                    }
                    io(fs::remove_file(p))?;
                    sync_dir(p.parent().ok_or("unsafe-file")?)?;
                }
            } else {
                // Old pending records also acquire debt before replay/rollback writes.
                if !current.notify_pending {
                    current.notify_pending = true;
                    self.save(current)?;
                }
                let mut step = c.clone();
                step.before = before.clone();
                step.after = after.clone();
                write_registry(&step)?;
            }
        }
        let mut settled = if wanted { *j.next } else { current.clone() };
        settled.pending = None;
        settled.notify_pending |= current.notify_pending;
        settled.generation = current.generation + 1;
        self.save(&settled)?;
        *current = settled;
        for c in j.changes {
            io(fs::remove_file(c.journal_file))?;
        }
        sync_dir(&self.root.join("journal"))
    }
    pub fn notify_with(
        &self,
        current: &mut Record,
        broadcast: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        if current.notify_pending {
            broadcast()?;
            let mut settled = current.clone();
            settled.notify_pending = false;
            self.save(&settled)?;
            *current = settled;
        }
        Ok(())
    }
    pub fn journal_issues(&self, r: &Record) -> Vec<String> {
        let referenced: std::collections::HashSet<_> = r
            .pending
            .as_ref()
            .map(|j| j.changes.iter().map(|c| c.journal_file.as_str()).collect())
            .unwrap_or_default();
        let orphan = fs::read_dir(self.root.join("journal"))
            .map(|v| {
                v.filter_map(|e| e.ok())
                    .any(|e| !referenced.contains(e.path().to_string_lossy().as_ref()))
            })
            .unwrap_or(true);
        if orphan {
            vec!["orphan-journal".into()]
        } else {
            Vec::new()
        }
    }
}

#[cfg(test)]
#[path = "cli_command_record_tests.rs"]
pub(crate) mod tests;

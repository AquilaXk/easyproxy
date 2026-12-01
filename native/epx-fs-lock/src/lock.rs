use std::fs::{File, OpenOptions};
use std::io;
use std::path::Path;

use crate::symlink::{is_symlink_or_reparse, reject_symlink};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockMode {
    Shared,
    Exclusive,
}

#[derive(Debug)]
pub enum LockError {
    WouldBlock,
    Io(io::Error),
    InvalidPath(String),
}

impl LockError {
    pub fn is_would_block(&self) -> bool {
        matches!(self, Self::WouldBlock)
    }
}

impl std::fmt::Display for LockError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::WouldBlock => f.write_str("lock is busy"),
            Self::Io(e) => write!(f, "lock I/O error: {e}"),
            Self::InvalidPath(msg) => f.write_str(msg),
        }
    }
}

impl std::error::Error for LockError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(e) => Some(e),
            _ => None,
        }
    }
}

/// Opens (or creates) a lock file without following symlinks or Windows reparse points,
/// and verifies the opened handle refers to a plain regular file.
pub fn open_lock_file(path: &Path) -> Result<File, LockError> {
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(crate::symlink::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = opts.open(path).map_err(LockError::Io)?;
    let metadata = file.metadata().map_err(LockError::Io)?;
    if !metadata.is_file() || is_symlink_or_reparse(&metadata) {
        return Err(LockError::InvalidPath(format!(
            "refusing non-regular or reparse lock path: {}",
            path.display()
        )));
    }
    Ok(file)
}

/// Advisory file lock (`flock(2)` on Unix, `LockFileEx` on Windows) that explicitly unlocks
/// before closing the underlying handle on `Drop`.
pub struct FileLock {
    file: File,
}

impl FileLock {
    pub fn open(path: &Path, mode: LockMode, blocking: bool) -> Result<Self, LockError> {
        Self::open_with_barrier(path, mode, blocking, || {})
    }

    pub fn open_with_barrier<F>(
        path: &Path,
        mode: LockMode,
        blocking: bool,
        before_open: F,
    ) -> Result<Self, LockError>
    where
        F: FnOnce(),
    {
        reject_symlink(path).map_err(LockError::InvalidPath)?;
        before_open();
        let file = open_lock_file(path)?;
        Self::lock_file(file, mode, blocking)
    }

    /// Acquires the advisory lock on an already-opened regular lock file.
    /// On failure, the caller's `File` is dropped without unlocking another holder's lock.
    pub fn lock_file(file: File, mode: LockMode, blocking: bool) -> Result<Self, LockError> {
        if blocking {
            loop {
                let res = match mode {
                    LockMode::Shared => file.lock_shared(),
                    LockMode::Exclusive => file.lock(),
                };
                match res {
                    Ok(()) => return Ok(Self { file }),
                    Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                    Err(err) => return Err(LockError::Io(err)),
                }
            }
        } else {
            loop {
                let res = match mode {
                    LockMode::Shared => file.try_lock_shared(),
                    LockMode::Exclusive => file.try_lock(),
                };
                match res {
                    Ok(()) => return Ok(Self { file }),
                    Err(std::fs::TryLockError::WouldBlock) => return Err(LockError::WouldBlock),
                    Err(std::fs::TryLockError::Error(err))
                        if err.kind() == io::ErrorKind::Interrupted =>
                    {
                        continue;
                    }
                    Err(std::fs::TryLockError::Error(err)) => {
                        if err.kind() == io::ErrorKind::WouldBlock {
                            return Err(LockError::WouldBlock);
                        }
                        return Err(LockError::Io(err));
                    }
                }
            }
        }
    }

    pub fn file(&self) -> &File {
        &self.file
    }

    pub fn unlock(&self) -> io::Result<()> {
        loop {
            match self.file.unlock() {
                Ok(()) => return Ok(()),
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) => return Err(err),
            }
        }
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = self.unlock();
    }
}

use crate::{
    exit::{AbortedRestart, ExitCoordinator, ExitPhase, RestartReadiness},
    logging, tray,
};
use epx_crypto_lite::uuid::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::to_value;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::watch;

// WHY: bound persisted update-channel file reads so corrupt or adversarial files fail closed.
const MAX_CHANNEL_FILE_BYTES: u64 = 1024;
const CHANNEL_FILE_NAME: &str = "update-channel";
const STABLE_UPDATER_ENDPOINT: &str =
    "https://github.com/AquilaXk/easyproxy/releases/latest/download/latest.json";
const BETA_UPDATER_ENDPOINT: &str =
    "https://github.com/AquilaXk/easyproxy/releases/download/beta/latest.json";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    #[default]
    Stable,
    Beta,
}

impl UpdateChannel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Beta => "beta",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "stable" => Some(Self::Stable),
            "beta" => Some(Self::Beta),
            _ => None,
        }
    }

    pub fn endpoint_url(self) -> Url {
        let raw = match self {
            Self::Stable => STABLE_UPDATER_ENDPOINT,
            Self::Beta => BETA_UPDATER_ENDPOINT,
        };
        Url::parse(raw).expect("hardcoded updater endpoint URL is valid")
    }
}

pub fn load_channel_in(directory: &Path) -> UpdateChannel {
    let path = directory.join(CHANNEL_FILE_NAME);
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
        return UpdateChannel::Stable;
    };
    if !meta.file_type().is_file() || meta.len() > MAX_CHANNEL_FILE_BYTES {
        return UpdateChannel::Stable;
    }
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return UpdateChannel::Stable;
    };
    UpdateChannel::parse(&raw).unwrap_or(UpdateChannel::Stable)
}

pub fn save_channel_in(directory: &Path, channel: UpdateChannel) -> Result<(), String> {
    std::fs::create_dir_all(directory)
        .map_err(|error| format!("failed to prepare config dir: {error}"))?;
    let path = directory.join(CHANNEL_FILE_NAME);
    if let Ok(meta) = std::fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err("refusing to write update channel to non-regular file".to_owned());
        }
    }
    std::fs::write(&path, format!("{}\n", channel.as_str()))
        .map_err(|error| format!("failed to save update channel: {error}"))
}

pub fn current_channel(app: &AppHandle) -> UpdateChannel {
    app.path()
        .app_config_dir()
        .ok()
        .map_or(UpdateChannel::Stable, |dir| load_channel_in(&dir))
}

pub fn set_channel(app: &AppHandle, channel: UpdateChannel) -> Result<PageUpdateStatus, String> {
    if tray::is_installing(app) {
        return Err("cannot switch update channel while an update is installing".to_owned());
    }
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|error| format!("failed to resolve app config dir: {error}"))?;
    save_channel_in(&dir, channel)?;
    // Switching channel invalidates both cached updates and any in-flight check from the prior channel.
    app.state::<CheckGeneration>()
        .invalidate_in_flight_checks(|| {
            if let Ok(mut pending) = app.state::<PendingUpdate>().0.lock() {
                *pending = None;
            }
            if let Some(tray_state) = app.try_state::<tray::TrayState>() {
                tray_state.update_pending.store(false, Ordering::Release);
            }
            app.state::<DesktopUpdateState>().set_channel(channel);
        });
    tray::show_up_to_date(app);
    Ok(page_status(app))
}

#[derive(Clone)]
pub enum UiProjection {
    Available(String),
    Current,
    Installing(String),
}

#[derive(Clone)]
struct UiUpdate {
    revision: u64,
    projection: UiProjection,
}

pub struct CheckGeneration {
    latest_started: AtomicU64,
    install_epoch: AtomicU64,
    application: Mutex<()>,
    latest_ui_revision: AtomicU64,
    ui: watch::Sender<Option<UiUpdate>>,
}

impl Default for CheckGeneration {
    fn default() -> Self {
        let (ui, _) = watch::channel(None);
        Self {
            latest_started: AtomicU64::new(0),
            install_epoch: AtomicU64::new(0),
            application: Mutex::new(()),
            latest_ui_revision: AtomicU64::new(0),
            ui,
        }
    }
}

impl CheckGeneration {
    pub fn begin_if_not_installing(
        &self,
        installing: &std::sync::atomic::AtomicBool,
        publish_checking: impl FnOnce(),
    ) -> Option<(u64, u64)> {
        let _guard = self
            .application
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if installing.load(Ordering::Acquire) {
            return None;
        }
        let generation = self.latest_started.fetch_add(1, Ordering::AcqRel) + 1;
        let epoch = self.install_epoch.load(Ordering::Acquire);
        publish_checking();
        Some((generation, epoch))
    }

    pub fn claim_install(
        &self,
        installing: &std::sync::atomic::AtomicBool,
        pending_version: impl FnOnce() -> Option<String>,
        on_claim: impl FnOnce(),
    ) -> InstallClaim {
        let _guard = self
            .application
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if installing.load(Ordering::Acquire) {
            return InstallClaim::Busy;
        }
        let Some(version) = pending_version() else {
            return InstallClaim::NoPending;
        };
        if installing
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return InstallClaim::Busy;
        }
        self.install_epoch.fetch_add(1, Ordering::AcqRel);
        self.latest_ui_revision.fetch_add(1, Ordering::AcqRel);
        on_claim();
        self.queue_ui(UiProjection::Installing(version));
        InstallClaim::Claimed
    }

    pub fn epoch_is_current(&self, epoch: u64) -> bool {
        self.install_epoch.load(Ordering::Acquire) == epoch
    }

    pub fn apply_if_current<T>(&self, generation: u64, apply: impl FnOnce() -> T) -> Option<T> {
        let _guard = self
            .application
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.latest_started.load(Ordering::Acquire) != generation {
            return None;
        }
        Some(apply())
    }

    pub fn inspect<T>(&self, read: impl FnOnce() -> T) -> T {
        let _guard = self
            .application
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        read()
    }

    pub fn invalidate_in_flight_checks(&self, on_invalidate: impl FnOnce()) {
        let _guard = self
            .application
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.latest_started.fetch_add(1, Ordering::AcqRel);
        on_invalidate();
        self.queue_ui(UiProjection::Current);
    }

    // Call only inside application/inspect. This is an in-memory send, never a Tauri setter.
    fn queue_ui(&self, projection: UiProjection) {
        let revision = self.latest_ui_revision.fetch_add(1, Ordering::AcqRel) + 1;
        self.ui.send_replace(Some(UiUpdate {
            revision,
            projection,
        }));
    }

    fn apply_ui_projection_if_current(
        &self,
        update: UiUpdate,
        apply: impl FnOnce(UiProjection),
    ) -> bool {
        if update.revision != self.latest_ui_revision.load(Ordering::Acquire) {
            return false;
        }
        apply(update.projection);
        true
    }
}

pub fn start_ui_projection_worker(app: AppHandle) {
    let mut receiver = app.state::<CheckGeneration>().ui.subscribe();
    tauri::async_runtime::spawn(async move {
        while receiver.changed().await.is_ok() {
            let Some(update) = receiver.borrow_and_update().clone() else {
                continue;
            };
            app.state::<CheckGeneration>()
                .apply_ui_projection_if_current(update, |projection| match projection {
                    UiProjection::Available(version) => tray::show_update_available(&app, &version),
                    UiProjection::Current => tray::show_up_to_date(&app),
                    UiProjection::Installing(version) => tray::show_installing(&app, &version),
                });
        }
    });
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSnapshot {
    session_id: String,
    current_version: String,
    latest_version: Option<String>,
    available: bool,
    checked_at_ms: Option<u64>,
    phase: &'static str,
    // COUPLING: proxy desktop-update-snapshot wire schema accepts exactly the 6 fields above.
    #[serde(skip)]
    channel: UpdateChannel,
}

pub struct DesktopUpdateState {
    session_id: String,
    tx: watch::Sender<DesktopSnapshot>,
}

impl DesktopUpdateState {
    #[cfg(test)]
    pub fn new(current_version: String) -> Self {
        Self::with_channel(current_version, UpdateChannel::Stable)
    }

    pub fn with_channel(current_version: String, channel: UpdateChannel) -> Self {
        let session_id = Uuid::new_v4().to_string();
        let (tx, _) = watch::channel(DesktopSnapshot {
            session_id: session_id.clone(),
            current_version,
            latest_version: None,
            available: false,
            checked_at_ms: None,
            phase: "idle",
            channel,
        });
        Self { session_id, tx }
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn set_channel(&self, channel: UpdateChannel) {
        let previous = self.tx.borrow().clone();
        let next = DesktopSnapshot {
            session_id: self.session_id.clone(),
            current_version: previous.current_version,
            available: false,
            latest_version: None,
            checked_at_ms: previous.checked_at_ms,
            phase: "idle",
            channel,
        };
        self.tx.send_replace(next);
    }

    pub fn publish(&self, phase: &'static str, latest: Option<String>, checked: Option<u64>) {
        let previous = self.tx.borrow().clone();
        let next = DesktopSnapshot {
            session_id: self.session_id.clone(),
            current_version: previous.current_version,
            available: latest.is_some(),
            latest_version: latest,
            checked_at_ms: checked,
            phase,
            channel: previous.channel,
        };
        self.tx.send_replace(next);
    }

    pub fn retain_phase(&self, phase: &'static str) {
        let previous = self.tx.borrow().clone();
        self.publish(phase, previous.latest_version, previous.checked_at_ms);
    }

    pub fn wake(&self) {
        self.wake_with_before_notify(|| {});
    }

    fn wake_with_before_notify(&self, before_notify: impl FnOnce()) {
        before_notify();
        self.tx.send_modify(|_| {});
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u128::from(u64::MAX)) as u64
}

pub fn start_snapshot_publisher(app: AppHandle) {
    let mut receiver = app.state::<DesktopUpdateState>().tx.subscribe();
    tauri::async_runtime::spawn(async move {
        loop {
            let snapshot = receiver.borrow_and_update().clone();
            if let Some(proxy) = app
                .try_state::<crate::AppState>()
                .and_then(|state| state.proxy())
            {
                if let Ok(body) = to_value(&snapshot) {
                    let _ = proxy.post_desktop_snapshot(&body).await;
                }
            }
            if matches!(
                tokio::time::timeout(Duration::from_secs(60), receiver.changed()).await,
                Ok(Err(_))
            ) {
                break;
            }
        }
    });
}

pub struct PendingUpdate(pub Mutex<Option<Update>>);

#[derive(Debug, PartialEq, Eq)]
pub enum InstallClaim {
    Claimed,
    Busy,
    NoPending,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageUpdateStatus {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub available: bool,
    pub installing: bool,
    pub checking: bool,
    pub channel: UpdateChannel,
}

pub fn page_status(app: &AppHandle) -> PageUpdateStatus {
    app.state::<CheckGeneration>().inspect(|| {
        let pending = app.state::<PendingUpdate>();
        let pending = pending
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let latest_version = pending.as_ref().map(|update| update.version.clone());
        let installing = tray::is_installing(app);
        let snapshot = app.state::<DesktopUpdateState>().tx.borrow().clone();
        let checking = snapshot.phase == "checking";
        PageUpdateStatus {
            current_version: env!("CARGO_PKG_VERSION").to_owned(),
            available: latest_version.is_some(),
            latest_version,
            installing,
            checking,
            channel: snapshot.channel,
        }
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallFailure {
    message: String,
    manual_download: bool,
    #[serde(skip)]
    diagnostic: Option<String>,
}

enum PackageStep {
    Download,
    Install,
}

impl InstallFailure {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            manual_download: false,
            diagnostic: None,
        }
    }

    fn package(step: PackageStep, error: tauri_plugin_updater::Error) -> Self {
        use tauri_plugin_updater::Error;
        let (message, manual_download) = match (step, &error) {
            (
                _,
                Error::Minisign(_)
                | Error::Base64(_)
                | Error::SignatureUtf8(_)
                | Error::SignedVersionMismatch { .. }
                | Error::MissingSignedVersion,
            ) => (
                "The update package failed signature verification. Installation was blocked.",
                false,
            ),
            (PackageStep::Download, Error::Network(_) | Error::Reqwest(_)) => {
                ("The update package could not be downloaded.", true)
            }
            (PackageStep::Download, _) => {
                ("The updater could not acquire the update package.", false)
            }
            (PackageStep::Install, _) => (
                "The platform installer could not install the verified update package.",
                false,
            ),
        };
        Self {
            message: message.into(),
            manual_download,
            diagnostic: Some(error.to_string()),
        }
    }

    pub fn log(&self) {
        logging::log_once(
            "updater install failed",
            self.diagnostic.as_deref().unwrap_or(&self.message),
        );
    }
}

pub async fn install_pending(app: &AppHandle) -> Result<PageUpdateStatus, InstallFailure> {
    let state = app.state::<tray::TrayState>();
    let gate = app.state::<CheckGeneration>();
    match gate.claim_install(
        &state.installing,
        || {
            app.state::<PendingUpdate>()
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .as_ref()
                .map(|update| update.version.clone())
        },
        || app.state::<DesktopUpdateState>().retain_phase("installing"),
    ) {
        InstallClaim::Claimed => {}
        InstallClaim::Busy => return Err(InstallFailure::new("An update is already installing.")),
        InstallClaim::NoPending => {
            return Err(InstallFailure::new("No update is ready to install."))
        }
    }
    let pending = app.state::<PendingUpdate>();
    let update = pending
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take();
    let Some(update) = update else {
        gate.inspect(|| {
            state.installing.store(false, Ordering::Release);
            app.state::<DesktopUpdateState>().retain_phase("current");
            gate.queue_ui(UiProjection::Current);
        });
        return Err(InstallFailure::new("No update is ready to install."));
    };
    let version = update.version.clone();
    let retry_update = update.clone();
    let result = install(app, update).await;
    if let Err(error) = result {
        gate.inspect(|| {
            let pending = app.state::<PendingUpdate>();
            *pending
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(retry_update);
            state.installing.store(false, Ordering::Release);
            state.update_pending.store(true, Ordering::Release);
            app.state::<DesktopUpdateState>()
                .retain_phase("install-failed");
            gate.queue_ui(UiProjection::Available(version));
        });
        return Err(error);
    }
    state.installing.store(false, Ordering::Release);
    Ok(page_status(app))
}

/// The manifest key a Linux install must resolve, or None to keep the updater's default
/// os-arch key (linux-x86_64, windows-x86_64, darwin-*).
///
/// A deb install cannot apply the AppImage payload: the updater validates the downloaded
/// bytes as a real .deb before installing through package-manager elevation, so it must
/// resolve the deb's own manifest key. The bundle type is patched into the binary at
/// packaging time, so the answer is embedded per artifact, not detected at runtime. The
/// AppImage keeps the default key, which is also what installs from releases before the
/// deb target existed already resolve.
#[cfg(any(target_os = "linux", test))]
pub fn linux_updater_target(
    bundle: Option<tauri::utils::config::BundleType>,
) -> Option<&'static str> {
    match bundle {
        Some(tauri::utils::config::BundleType::Deb) => Some("linux-x86_64-deb"),
        _ => None,
    }
}

#[cfg(target_os = "linux")]
fn configured_updater_target() -> Option<&'static str> {
    linux_updater_target(tauri::utils::platform::bundle_type())
}

#[cfg(not(target_os = "linux"))]
fn configured_updater_target() -> Option<&'static str> {
    None
}

pub async fn check(app: &AppHandle) -> Result<Option<Update>, String> {
    let channel = current_channel(app);
    let mut builder = app
        .updater_builder()
        .endpoints(vec![channel.endpoint_url()])
        .map_err(|error| error.to_string())?;
    if let Some(target) = configured_updater_target() {
        builder = builder.target(target);
    }
    builder
        .build()
        .map_err(|error| error.to_string())?
        .check()
        .await
        .map_err(|error| error.to_string())
}

pub async fn install(app: &AppHandle, update: Update) -> Result<(), InstallFailure> {
    // Download and verify first, and separately from installing. The pinned updater checks the
    // release signature inside `download`, so these bytes are the ones the key signed; nothing has
    // been replaced yet, and a failure here costs only the download.
    let package = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|error| InstallFailure::package(PackageStep::Download, error))?;

    #[cfg(target_os = "windows")]
    let package = tauri::async_runtime::spawn_blocking(move || {
        verify_windows_msi_package(&package)?;
        Ok::<Vec<u8>, InstallFailure>(package)
    })
    .await
    .map_err(|error| {
        InstallFailure::new(format!(
            "The update was downloaded, but Authenticode verification task panicked: {error}. Installation has not started."
        ))
    })??;

    // Then stop the runtime, and confirm it stopped, *before* anything is replaced. Asking for the
    // restart after `install` is the shape that does not work: the pinned Windows installer hands off
    // to the installer process and ends this one, so the call after it is never reached and the
    // update would replace files under a runtime that is still serving. R2 still holds — this is a
    // coordinated restart and not a quit — but the coordination has to finish first.
    let readiness = crate::exit::prepare_restart(app).await;
    if readiness != RestartReadiness::Ready {
        // Not an ending after all: the app goes back to running, so a close hides again, Quit
        // works and Install can be retried. A drain somebody else owns is left alone.
        recover_after_failed_install(app);
        return Err(InstallFailure::new(format!(
            "The update was downloaded and verified, but {}. Installation has not started.",
            readiness.describe()
        )));
    }

    if let Err(error) = crate::process_spawn::with_spawn(|| update.install(package)) {
        // The installer returned a failure. The runtime was stopped for an install that did not
        // happen, so the app brings one back instead of sitting drained.
        recover_after_failed_install(app);
        return Err(InstallFailure::package(PackageStep::Install, error));
    }
    // Only reached where the installer returns. On Windows it does not.
    crate::exit::complete_restart(app)
}

/// Hand a failed install back to a running app. True when the drain had already stopped the
/// runtime, so the startup sequence has to bring one back; a drain that failed left it running.
/// Intent captured before the drain and a newer startup retry are both authoritative.
fn after_install_failure(coordinator: &ExitCoordinator) -> bool {
    coordinator.abort_restart()
        == Some(AbortedRestart {
            phase: ExitPhase::Drained,
            runtime_was_wanted: true,
        })
}

fn recover_after_failed_install(app: &AppHandle) {
    let restart = app
        .try_state::<ExitCoordinator>()
        .is_some_and(|coordinator| after_install_failure(&coordinator));
    if restart {
        // Recover, not Launch: nobody is waiting on a prompt, and only a proven absence starts one.
        crate::startup::begin_with(app, crate::startup::Mode::Recover);
    }
}

pub fn update_label(version: &str) -> String {
    format!("Install update v{version}")
}

#[cfg(target_os = "windows")]
const MAX_WINDOWS_MSI_BYTES: usize = 1024 * 1024 * 1024;

#[cfg(any(target_os = "windows", test))]
const WINDOWS_AUTHENTICODE_PS_SCRIPT: &str = concat!(
    "$ErrorActionPreference='Stop'; ",
    "$s=Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $env:EPX_UPDATE_MSI_PATH; ",
    "[pscustomobject]@{ status=[string]$s.Status; hasSigner=($null -ne $s.SignerCertificate); ",
    "hasTimestamp=($null -ne $s.TimeStamperCertificate); message=[string]$s.StatusMessage } ",
    "| Microsoft.PowerShell.Utility\\ConvertTo-Json -Compress"
);

#[cfg(any(target_os = "windows", test))]
fn windows_powershell_path_from(system_root: Option<&str>) -> std::path::PathBuf {
    let base = system_root
        .map(str::trim)
        .filter(|root| {
            !root.is_empty()
                && !root.contains('\0')
                && (root.starts_with("\\\\")
                    || (root.len() >= 3
                        && root.as_bytes()[0].is_ascii_alphabetic()
                        && root.as_bytes()[1] == b':'
                        && (root.as_bytes()[2] == b'\\' || root.as_bytes()[2] == b'/')))
        })
        .unwrap_or(r"C:\Windows");
    let trimmed = base.trim_end_matches(['\\', '/']);
    std::path::PathBuf::from(format!(
        r"{trimmed}\System32\WindowsPowerShell\v1.0\powershell.exe"
    ))
}

#[cfg(target_os = "windows")]
fn windows_powershell_path() -> std::path::PathBuf {
    let env_root = std::env::var("SystemRoot")
        .ok()
        .or_else(|| std::env::var("WINDIR").ok());
    windows_powershell_path_from(env_root.as_deref())
}

#[cfg(any(target_os = "windows", test))]
fn windows_authenticode_command_args() -> [&'static str; 4] {
    [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        WINDOWS_AUTHENTICODE_PS_SCRIPT,
    ]
}

#[cfg(any(target_os = "windows", test))]
fn classify_windows_authenticode_output(
    succeeded: bool,
    stdout: &[u8],
    stderr: &[u8],
) -> Result<(), String> {
    if !succeeded {
        let err = String::from_utf8_lossy(stderr);
        let out = String::from_utf8_lossy(stdout);
        let detail = if !err.trim().is_empty() {
            err.trim()
        } else {
            out.trim()
        };
        let bounded: String = detail.chars().take(240).collect();
        return Err(format!(
            "Windows Authenticode verification process failed ({bounded})"
        ));
    }
    if stdout.len() > 64 * 1024 {
        return Err("Windows Authenticode verification output exceeded size limit".into());
    }
    let trimmed = String::from_utf8_lossy(stdout).trim().to_string();
    let value: serde_json::Value = serde_json::from_str(&trimmed)
        .map_err(|_| "Windows Authenticode verification returned invalid output".to_string())?;
    let status = value
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("Unknown");
    let has_signer = value
        .get("hasSigner")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let has_timestamp = value
        .get("hasTimestamp")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if status == "Valid" && has_signer && has_timestamp {
        return Ok(());
    }
    let message = value
        .get("message")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(240).collect::<String>())
        .unwrap_or_else(|| {
            format!("status={status}, signer={has_signer}, timestamp={has_timestamp}")
        });
    Err(format!(
        "Downloaded MSI failed Windows Authenticode verification ({message})"
    ))
}

#[cfg(any(target_os = "windows", test))]
struct TempMsiFile {
    path: std::path::PathBuf,
}

#[cfg(any(target_os = "windows", test))]
impl TempMsiFile {
    fn create_at_path_limit(
        path: &std::path::Path,
        bytes: &[u8],
        max_bytes: usize,
    ) -> Result<Self, std::io::Error> {
        use std::io::Write;
        if bytes.len() > max_bytes {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "downloaded MSI exceeded maximum verification size",
            ));
        }
        // Only take ownership of `path` after `create_new` succeeds so `Drop` can never unlink a
        // pre-existing file on `AlreadyExists` or permission errors, while write errors clean up.
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)?;
        let guard = Self {
            path: path.to_path_buf(),
        };
        file.write_all(bytes)?;
        file.flush()?;
        Ok(guard)
    }

    #[cfg(test)]
    fn create_with_bytes_limit(bytes: &[u8], max_bytes: usize) -> Result<Self, std::io::Error> {
        let path = std::env::temp_dir().join(format!(
            "epx-update-verify-{}-{}.msi",
            std::process::id(),
            Uuid::new_v4()
        ));
        Self::create_at_path_limit(&path, bytes, max_bytes)
    }

    #[cfg(target_os = "windows")]
    fn create_with_bytes(bytes: &[u8]) -> Result<Self, std::io::Error> {
        let path = std::env::temp_dir().join(format!(
            "epx-update-verify-{}-{}.msi",
            std::process::id(),
            Uuid::new_v4()
        ));
        Self::create_at_path_limit(&path, bytes, MAX_WINDOWS_MSI_BYTES)
    }

    #[cfg(target_os = "windows")]
    fn path(&self) -> &std::path::Path {
        &self.path
    }
}

#[cfg(any(target_os = "windows", test))]
impl Drop for TempMsiFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(any(target_os = "windows", test))]
const WINDOWS_AUTHENTICODE_TIMEOUT: Duration = Duration::from_secs(20);
#[cfg(any(target_os = "windows", test))]
const MAX_AUTHENTICODE_PIPE_BYTES: usize = 64 * 1024;

#[cfg(any(target_os = "windows", test))]
fn read_bounded_pipe<R: std::io::Read>(mut reader: R, limit: usize) -> Vec<u8> {
    use std::io::Read;
    let mut out = Vec::new();
    let _ = reader
        .by_ref()
        .take((limit as u64).saturating_add(1))
        .read_to_end(&mut out);
    out
}

#[cfg(target_os = "windows")]
static AUTHENTICODE_BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(any(target_os = "windows", test))]
struct AuthenticodeSlot {
    flag: &'static std::sync::atomic::AtomicBool,
}

#[cfg(any(target_os = "windows", test))]
impl AuthenticodeSlot {
    fn try_acquire(flag: &'static std::sync::atomic::AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self { flag })
    }
}

#[cfg(any(target_os = "windows", test))]
impl Drop for AuthenticodeSlot {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

#[cfg(any(target_os = "windows", test))]
type PipeReader = (
    std::sync::mpsc::Receiver<Vec<u8>>,
    std::thread::JoinHandle<()>,
);

#[cfg(any(target_os = "windows", test))]
fn spawn_bounded_pipe_reader(
    pipe: Option<impl std::io::Read + Send + 'static>,
    limit: usize,
) -> PipeReader {
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = std::thread::spawn(move || {
        let bytes = pipe
            .map(|reader| read_bounded_pipe(reader, limit))
            .unwrap_or_default();
        let _ = tx.send(bytes);
    });
    (rx, handle)
}

#[cfg(any(target_os = "windows", test))]
fn abandon_authenticode_child(
    slot: AuthenticodeSlot,
    mut child: std::process::Child,
    readers: [PipeReader; 2],
    temp_msi: Option<TempMsiFile>,
) {
    // The desktop shell never forces child termination (`tests/clients/desktop-exit-ownership.test.ts`).
    // Reap the timed-out child and its pipe readers on a background thread while holding the
    // single verification slot and temp MSI file until the process finishes.
    std::thread::spawn(move || {
        let _ = child.wait();
        for (_, handle) in readers {
            let _ = handle.join();
        }
        drop(temp_msi);
        drop(slot);
    });
}

#[cfg(any(target_os = "windows", test))]
struct ChildRunOutput {
    status: std::process::ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

#[cfg(any(target_os = "windows", test))]
fn run_bounded_child_with_slot(
    busy_flag: &'static std::sync::atomic::AtomicBool,
    prepare: impl FnOnce() -> Result<(Option<TempMsiFile>, std::process::Child), String>,
    timeout: Duration,
    poll_interval: Duration,
) -> Result<ChildRunOutput, String> {
    let slot = AuthenticodeSlot::try_acquire(busy_flag).ok_or_else(|| {
        "Windows Authenticode verification is still busy from an earlier attempt".to_string()
    })?;
    let (temp_msi, mut child) = prepare()?;
    let readers = [
        spawn_bounded_pipe_reader(child.stdout.take(), MAX_AUTHENTICODE_PIPE_BYTES),
        spawn_bounded_pipe_reader(child.stderr.take(), MAX_AUTHENTICODE_PIPE_BYTES),
    ];
    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                let now = std::time::Instant::now();
                if now >= deadline {
                    abandon_authenticode_child(slot, child, readers, temp_msi);
                    return Err(format!(
                        "Windows Authenticode verification timed out after {}s",
                        timeout.as_secs()
                    ));
                }
                let remaining = deadline.saturating_duration_since(now);
                std::thread::sleep(poll_interval.min(remaining));
            }
            Err(error) => {
                abandon_authenticode_child(slot, child, readers, temp_msi);
                return Err(format!(
                    "Windows Authenticode verification wait failed: {error}"
                ));
            }
        }
    };
    let mut outputs = Vec::with_capacity(2);
    for (rx, _) in &readers {
        // The child already exited within `deadline`; grant a brief pipe-drain grace window so a
        // near-deadline completion does not race with the reader thread's final `tx.send(bytes)`.
        let remaining = deadline
            .saturating_duration_since(std::time::Instant::now())
            .max(Duration::from_millis(50));
        match rx.recv_timeout(remaining) {
            Ok(bytes) => outputs.push(bytes),
            Err(_) => {
                abandon_authenticode_child(slot, child, readers, temp_msi);
                return Err(format!(
                    "Windows Authenticode verification timed out after {}s",
                    timeout.as_secs()
                ));
            }
        }
    }
    for (_, handle) in readers {
        let _ = handle.join();
    }
    drop(temp_msi);
    drop(slot);
    let mut iter = outputs.into_iter();
    let stdout = iter.next().unwrap_or_default();
    let stderr = iter.next().unwrap_or_default();
    Ok(ChildRunOutput {
        status,
        stdout,
        stderr,
    })
}

#[cfg(target_os = "windows")]
fn verify_windows_msi_package(bytes: &[u8]) -> Result<(), InstallFailure> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let output = run_bounded_child_with_slot(
        &AUTHENTICODE_BUSY,
        || {
            let temp_msi = TempMsiFile::create_with_bytes(bytes).map_err(|error| {
                format!("The update was downloaded, but Authenticode staging failed: {error}")
            })?;
            let powershell = windows_powershell_path();
            let child = Command::new(&powershell)
                .args(windows_authenticode_command_args())
                .env("EPX_UPDATE_MSI_PATH", temp_msi.path())
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|error| {
                    format!(
                        "The update was downloaded, but Windows Authenticode verification could not run: {error}"
                    )
                })?;
            Ok((Some(temp_msi), child))
        },
        WINDOWS_AUTHENTICODE_TIMEOUT,
        Duration::from_millis(50),
    )
    .map_err(|reason| InstallFailure::new(format!("{reason}. Installation has not started.")))?;
    classify_windows_authenticode_output(output.status.success(), &output.stdout, &output.stderr)
        .map_err(|reason| InstallFailure::new(format!("{reason}. Installation has not started.")))
}

pub fn start_background_checks(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        loop {
            let _ = check_and_show(&app).await;
            tokio::time::sleep(std::time::Duration::from_secs(6 * 60 * 60)).await;
        }
    });
}

pub async fn check_and_show(app: &AppHandle) -> Result<(), String> {
    let gate = app.state::<CheckGeneration>();
    let state = app.state::<tray::TrayState>();
    let Some((generation, epoch)) = gate.begin_if_not_installing(&state.installing, || {
        app.state::<DesktopUpdateState>().retain_phase("checking");
    }) else {
        return Ok(());
    };
    let answer = check(app).await;
    let applied = gate.apply_if_current(generation, || {
        if tray::is_installing(app) || !gate.epoch_is_current(epoch) {
            return Ok(());
        }
        match answer {
            Ok(Some(update)) => {
                let version = update.version.clone();
                if let Ok(mut pending) = app.state::<PendingUpdate>().0.lock() {
                    *pending = Some(update);
                }
                app.state::<DesktopUpdateState>().publish(
                    "available",
                    Some(version.clone()),
                    Some(now_ms()),
                );
                state.update_pending.store(true, Ordering::Release);
                gate.queue_ui(UiProjection::Available(version));
                Ok(())
            }
            Ok(None) => {
                if let Ok(mut pending) = app.state::<PendingUpdate>().0.lock() {
                    *pending = None;
                }
                app.state::<DesktopUpdateState>()
                    .publish("current", None, Some(now_ms()));
                state.update_pending.store(false, Ordering::Release);
                gate.queue_ui(UiProjection::Current);
                Ok(())
            }
            Err(error) => {
                app.state::<DesktopUpdateState>().retain_phase("error");
                Err(error)
            }
        }
    });
    if let Some(Err(error)) = &applied {
        logging::log_once("updater check failed", error);
    }
    applied.unwrap_or(Ok(()))
}

#[cfg(test)]
mod tests {
    use super::{
        after_install_failure, classify_windows_authenticode_output, linux_updater_target,
        read_bounded_pipe, run_bounded_child_with_slot, update_label,
        windows_authenticode_command_args, windows_powershell_path_from, CheckGeneration,
        DesktopUpdateState, InstallClaim, TempMsiFile, UiProjection, MAX_AUTHENTICODE_PIPE_BYTES,
        WINDOWS_AUTHENTICODE_TIMEOUT,
    };
    use crate::exit::{DrainVerdict, ExitCoordinator, ExitDecision, ExitReason};
    use crate::tray_availability::TrayAvailability;
    use epx_crypto_lite::uuid::Uuid;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc};
    use std::time::Duration;
    use tauri::utils::config::BundleType;

    #[test]
    fn install_failures_publish_only_the_stage_and_download_advice() {
        use super::{InstallFailure, PackageStep};
        use tauri_plugin_updater::Error;
        let private = "private-updater-detail";
        for (step, error, stage, manual) in [
            (
                PackageStep::Download,
                Error::Network(private.into()),
                "downloaded",
                true,
            ),
            (
                PackageStep::Download,
                Error::SignatureUtf8(private.into()),
                "signature",
                false,
            ),
            (
                PackageStep::Install,
                Error::MissingSignedVersion,
                "signature",
                false,
            ),
            (
                PackageStep::Install,
                Error::Io(std::io::Error::other(private)),
                "installer",
                false,
            ),
        ] {
            let value = serde_json::to_value(InstallFailure::package(step, error)).unwrap();
            assert!(value["message"].as_str().unwrap().contains(stage));
            assert_eq!(value["manualDownload"], manual);
            assert_eq!(value.as_object().unwrap().len(), 2);
            assert!(!value.to_string().contains(private));
        }
    }

    #[test]
    fn a_failed_install_restarts_the_runtime_only_when_the_drain_had_stopped_it() {
        let coordinator = ExitCoordinator::new();
        coordinator.claim_drain(ExitReason::CoordinatedRestart);
        coordinator.finish_drain(DrainVerdict::Drained);
        assert!(after_install_failure(&coordinator));
        assert!(coordinator.supervision_allowed());
        assert!(coordinator.begin_spawn());

        // A drain that failed left the runtime serving: back to running, nothing to start.
        let coordinator = ExitCoordinator::new();
        coordinator.claim_drain(ExitReason::CoordinatedRestart);
        coordinator.finish_drain(DrainVerdict::Failed);
        assert!(!after_install_failure(&coordinator));
        assert!(coordinator.supervision_allowed());

        // A quit that took the drain is never turned back into a running app.
        let coordinator = ExitCoordinator::new();
        coordinator.claim_drain(ExitReason::UserQuit);
        coordinator.finish_drain(DrainVerdict::Drained);
        assert!(!after_install_failure(&coordinator));
        assert_eq!(coordinator.decision(), ExitDecision::Proceed);

        // A completed tray Stop remains the person's intent across repeated failed updates.
        let coordinator = ExitCoordinator::new();
        coordinator.set_tray(TrayAvailability::Available);
        assert!(coordinator.begin_stop());
        assert_eq!(coordinator.finish_stop(), None);
        for _ in 0..2 {
            coordinator.claim_drain(ExitReason::CoordinatedRestart);
            coordinator.finish_drain(DrainVerdict::Drained);
            assert!(!after_install_failure(&coordinator));
            assert!(!coordinator.supervision_allowed());
            assert_eq!(coordinator.decision(), ExitDecision::Hide);
        }

        // A newer retry wins over the stopped intent that the update captured at claim time.
        coordinator.claim_drain(ExitReason::CoordinatedRestart);
        coordinator.resume();
        coordinator.finish_drain(DrainVerdict::Drained);
        assert!(after_install_failure(&coordinator));
        assert!(coordinator.supervision_allowed());
    }

    #[test]
    fn desktop_snapshot_serializes_the_bounded_wire_fields() {
        let state = DesktopUpdateState::new("2.61.0".into());
        state.publish("available", Some("2.62.0".into()), Some(1_790_000_000_000));
        let value = serde_json::to_value(state.tx.borrow().clone()).unwrap();
        assert!(Uuid::parse_str(state.session_id()).is_ok());
        assert_eq!(value["sessionId"], state.session_id());
        assert_eq!(value["currentVersion"], "2.61.0");
        assert_eq!(value["latestVersion"], "2.62.0");
        assert_eq!(value["available"], true);
        assert_eq!(value["checkedAtMs"], 1_790_000_000_000u64);
        assert!(value["checkedAtMs"].as_u64().unwrap() >= 946_684_800_000);
        assert_eq!(value["phase"], "available");
        assert_eq!(value.as_object().unwrap().len(), 6);
    }

    #[test]
    fn wake_preserves_a_snapshot_published_during_notification() {
        let state = DesktopUpdateState::new("2.61.0".into());
        state.publish("checking", None, None);
        state.wake_with_before_notify(|| {
            state.publish("available", Some("2.62.0".into()), Some(123));
        });
        let snapshot = state.tx.borrow();
        assert_eq!(snapshot.phase, "available");
        assert_eq!(snapshot.latest_version.as_deref(), Some("2.62.0"));
        assert_eq!(snapshot.checked_at_ms, Some(123));
    }

    #[test]
    fn wake_notifies_without_changing_the_snapshot() {
        let state = DesktopUpdateState::new("2.61.0".into());
        let mut receiver = state.tx.subscribe();
        let before = serde_json::to_value(receiver.borrow_and_update().clone()).unwrap();
        state.wake();
        assert!(receiver.has_changed().unwrap());
        let after = serde_json::to_value(receiver.borrow_and_update().clone()).unwrap();
        assert_eq!(after, before);
    }

    #[test]
    fn a_delayed_older_none_cannot_clear_a_newer_pending_update() {
        let checks = CheckGeneration::default();
        let installing = AtomicBool::new(false);
        let (older, _) = checks.begin_if_not_installing(&installing, || {}).unwrap();
        let (newer, _) = checks.begin_if_not_installing(&installing, || {}).unwrap();
        let mut pending: Option<&str> = None;
        let mut phase = "checking";
        assert_eq!(
            checks.apply_if_current(newer, || {
                pending = Some("2.62.0");
                phase = "available";
            }),
            Some(())
        );
        assert_eq!(
            checks.apply_if_current(older, || {
                pending = None;
                phase = "current";
            }),
            None
        );
        assert_eq!(pending, Some("2.62.0"));
        assert_eq!(phase, "available");
        let (third, _) = checks.begin_if_not_installing(&installing, || {}).unwrap();
        assert_eq!(
            checks.apply_if_current(newer, || {
                pending = None;
            }),
            None
        );
        assert_eq!(pending, Some("2.62.0"));
        assert_eq!(
            checks.apply_if_current(third, || {
                pending = None;
            }),
            Some(())
        );
        assert_eq!(pending, None);
    }

    #[test]
    fn checking_publication_rechecks_install_claim_inside_the_gate() {
        let checks = CheckGeneration::default();
        let installing = AtomicBool::new(false);
        assert_eq!(
            checks.claim_install(&installing, || Some("2.66.0".into()), || {}),
            InstallClaim::Claimed
        );
        let mut published = false;
        assert_eq!(
            checks.begin_if_not_installing(&installing, || {
                published = true;
            }),
            None
        );
        assert!(!published);
    }

    #[test]
    fn install_claim_has_one_winner_and_can_retry_after_failure() {
        let gate = CheckGeneration::default();
        let installing = AtomicBool::new(false);
        assert_eq!(
            gate.claim_install(&installing, || Some("2.66.0".into()), || {}),
            InstallClaim::Claimed
        );
        assert_eq!(gate.install_epoch.load(Ordering::Acquire), 1);
        assert_eq!(
            gate.claim_install(&installing, || Some("2.66.0".into()), || {}),
            InstallClaim::Busy
        );
        assert_eq!(gate.install_epoch.load(Ordering::Acquire), 1);
        installing.store(false, Ordering::Release);
        assert_eq!(
            gate.claim_install(&installing, || Some("2.66.0".into()), || {}),
            InstallClaim::Claimed
        );
        assert_eq!(gate.install_epoch.load(Ordering::Acquire), 2);
    }

    #[test]
    fn install_click_without_pending_leaves_in_flight_check_valid() {
        let gate = CheckGeneration::default();
        let installing = AtomicBool::new(false);
        let (generation, epoch) = gate.begin_if_not_installing(&installing, || {}).unwrap();
        let revision = gate.latest_ui_revision.load(Ordering::Acquire);
        let mut claimed_hook = false;
        assert_eq!(
            gate.claim_install(
                &installing,
                || None,
                || {
                    claimed_hook = true;
                }
            ),
            InstallClaim::NoPending
        );
        assert!(!claimed_hook);
        assert!(!installing.load(Ordering::Acquire));
        assert_eq!(gate.install_epoch.load(Ordering::Acquire), 0);
        assert_eq!(gate.latest_ui_revision.load(Ordering::Acquire), revision);
        assert!(gate.epoch_is_current(epoch));
        assert_eq!(
            gate.apply_if_current(generation, || "current"),
            Some("current")
        );
    }

    #[test]
    fn page_check_started_before_tray_check_cannot_override_it_in_either_completion_order() {
        let gate = CheckGeneration::default();
        let installing = AtomicBool::new(false);
        let mut pending = Some("previous");
        let mut phase = "available";

        let (page, _) = gate
            .begin_if_not_installing(&installing, || {
                phase = "checking";
            })
            .unwrap();
        let (tray, _) = gate
            .begin_if_not_installing(&installing, || {
                phase = "checking";
            })
            .unwrap();
        assert_eq!(
            gate.apply_if_current(page, || {
                pending = None;
                phase = "current";
            }),
            None
        );
        assert_eq!((pending, phase), (Some("previous"), "checking"));
        assert_eq!(
            gate.apply_if_current(tray, || {
                pending = Some("tray");
                phase = "available";
            }),
            Some(())
        );
        assert_eq!((pending, phase), (Some("tray"), "available"));

        let (page, _) = gate
            .begin_if_not_installing(&installing, || {
                phase = "checking";
            })
            .unwrap();
        let (tray, _) = gate
            .begin_if_not_installing(&installing, || {
                phase = "checking";
            })
            .unwrap();
        assert_eq!(
            gate.apply_if_current(tray, || {
                pending = Some("new tray");
                phase = "available";
            }),
            Some(())
        );
        assert_eq!(
            gate.apply_if_current(page, || {
                pending = None;
                phase = "current";
            }),
            None
        );
        assert_eq!((pending, phase), (Some("new tray"), "available"));
    }

    #[test]
    fn install_claim_cannot_land_between_check_guard_and_pending_tray_write() {
        let gate = Arc::new(CheckGeneration::default());
        let installing = Arc::new(AtomicBool::new(false));
        let (generation, epoch) = gate.begin_if_not_installing(&installing, || {}).unwrap();
        let (attempt_tx, attempt_rx) = mpsc::channel();
        let (claimed_tx, claimed_rx) = mpsc::channel();
        let mut pending = None;
        let mut tray_visible = false;

        let claim_thread = gate
            .apply_if_current(generation, || {
                assert!(!installing.load(Ordering::Acquire));
                assert!(gate.epoch_is_current(epoch));
                let claim_gate = Arc::clone(&gate);
                let claim_flag = Arc::clone(&installing);
                let thread = std::thread::spawn(move || {
                    attempt_tx.send(()).unwrap();
                    claimed_tx
                        .send(claim_gate.claim_install(
                            &claim_flag,
                            || Some("signed update".into()),
                            || {},
                        ))
                        .unwrap();
                });
                attempt_rx
                    .recv_timeout(std::time::Duration::from_secs(1))
                    .unwrap();
                assert_eq!(
                    claimed_rx.recv_timeout(std::time::Duration::from_millis(25)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                );
                pending = Some("signed update");
                tray_visible = true;
                assert!(!installing.load(Ordering::Acquire));
                thread
            })
            .unwrap();
        assert_eq!((pending, tray_visible), (Some("signed update"), true));
        assert_eq!(
            claimed_rx
                .recv_timeout(std::time::Duration::from_secs(1))
                .unwrap(),
            InstallClaim::Claimed
        );
        claim_thread.join().unwrap();
        assert!(installing.load(Ordering::Acquire));
        assert!(!gate.epoch_is_current(epoch));
    }

    #[test]
    fn status_read_completes_while_check_ui_setter_is_blocked() {
        let gate = Arc::new(CheckGeneration::default());
        let installing = AtomicBool::new(false);
        let (generation, _) = gate.begin_if_not_installing(&installing, || {}).unwrap();
        let mut pending = None;
        assert_eq!(
            gate.apply_if_current(generation, || {
                pending = Some("signed update");
                gate.queue_ui(UiProjection::Available("2.66.0".into()));
            }),
            Some(())
        );
        let projected = gate.ui.borrow().clone().unwrap();
        let (setter_entered_tx, setter_entered_rx) = mpsc::channel();
        let (status_returned_tx, status_returned_rx) = mpsc::channel();
        let setter_gate = Arc::clone(&gate);
        let setter = std::thread::spawn(move || {
            setter_gate.apply_ui_projection_if_current(projected, |_| {
                setter_entered_tx.send(()).unwrap();
                status_returned_rx
                    .recv_timeout(std::time::Duration::from_secs(1))
                    .unwrap();
            })
        });
        setter_entered_rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .unwrap();
        let read_gate = Arc::clone(&gate);
        let (read_tx, read_rx) = mpsc::channel();
        let reader = std::thread::spawn(move || {
            read_tx.send(read_gate.inspect(|| "available")).unwrap();
        });
        assert_eq!(
            read_rx
                .recv_timeout(std::time::Duration::from_secs(1))
                .unwrap(),
            "available"
        );
        status_returned_tx.send(()).unwrap();
        reader.join().unwrap();
        assert!(setter.join().unwrap());
        assert_eq!(pending, Some("signed update"));
    }

    #[test]
    fn superseded_ui_projection_never_enters_its_setter() {
        let gate = CheckGeneration::default();
        gate.inspect(|| gate.queue_ui(UiProjection::Current));
        let old = gate.ui.borrow().clone().unwrap();
        gate.inspect(|| gate.queue_ui(UiProjection::Available("2.66.0".into())));
        let newest = gate.ui.borrow().clone().unwrap();
        assert!(!gate.apply_ui_projection_if_current(old, |_| panic!("stale setter ran")));
        let mut applied = false;
        assert!(gate.apply_ui_projection_if_current(newest, |_| applied = true));
        assert!(applied);
    }

    #[test]
    fn formats_update_menu_label() {
        assert_eq!(update_label("2.62.0"), "Install update v2.62.0");
    }

    #[test]
    fn deb_installs_resolve_their_own_updater_key() {
        assert_eq!(
            linux_updater_target(Some(BundleType::Deb)),
            Some("linux-x86_64-deb")
        );
    }

    #[test]
    fn appimage_installs_keep_the_default_updater_key() {
        assert_eq!(linux_updater_target(Some(BundleType::AppImage)), None);
    }

    #[test]
    fn unbundled_builds_keep_the_default_updater_key() {
        // Dev builds and any format without a patcher entry resolve the default key.
        assert_eq!(linux_updater_target(None), None);
    }

    #[test]
    fn windows_authenticode_powershell_path_and_args_are_strict() {
        assert_eq!(
            windows_powershell_path_from(Some(r"D:\Windows\")),
            std::path::PathBuf::from(r"D:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe")
        );
        assert_eq!(
            windows_powershell_path_from(Some("relative\\path")),
            std::path::PathBuf::from(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe")
        );
        assert_eq!(
            windows_powershell_path_from(None),
            std::path::PathBuf::from(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe")
        );
        let args = windows_authenticode_command_args();
        assert_eq!(args[0], "-NoProfile");
        assert_eq!(args[1], "-NonInteractive");
        assert_eq!(args[2], "-Command");
        assert!(args[3].contains("$env:EPX_UPDATE_MSI_PATH"));
    }

    #[test]
    fn windows_authenticode_classifier_accepts_only_valid_signed_timestamped_msi() {
        let valid = br#"{"status":"Valid","hasSigner":true,"hasTimestamp":true,"message":"Signature verified."}"#;
        assert!(classify_windows_authenticode_output(true, valid, b"").is_ok());

        for bad in [
            br#"{"status":"HashMismatch","hasSigner":true,"hasTimestamp":true,"message":"bad hash"}"#.as_slice(),
            br#"{"status":"NotSigned","hasSigner":false,"hasTimestamp":false,"message":"unsigned"}"#.as_slice(),
            br#"{"status":"Valid","hasSigner":true,"hasTimestamp":false,"message":"no stamp"}"#.as_slice(),
            br#"{"status":"Valid","hasSigner":false,"hasTimestamp":true,"message":"no signer"}"#.as_slice(),
            b"not-json".as_slice(),
        ] {
            assert!(
                classify_windows_authenticode_output(true, bad, b"").is_err(),
                "must reject: {}",
                String::from_utf8_lossy(bad)
            );
        }
        assert!(classify_windows_authenticode_output(false, b"", b"boom").is_err());
    }

    #[test]
    fn temp_msi_guard_cleans_up_on_drop_and_preserves_existing_collisions() {
        let payload = b"msi-bytes";
        assert!(TempMsiFile::create_with_bytes_limit(payload, 4).is_err());

        // Pre-existing file collision must fail without unlinking the caller's existing file.
        let collision = std::env::temp_dir().join(format!(
            "epx-update-collision-{}-{}.msi",
            std::process::id(),
            Uuid::new_v4()
        ));
        std::fs::write(&collision, b"existing-owner").unwrap();
        let err = TempMsiFile::create_at_path_limit(&collision, payload, 64);
        assert!(err.is_err());
        assert_eq!(std::fs::read(&collision).unwrap(), b"existing-owner");
        let _ = std::fs::remove_file(&collision);

        let captured = {
            let guard = TempMsiFile::create_with_bytes_limit(payload, 64).unwrap();
            assert!(guard.path.exists());
            assert_eq!(std::fs::read(&guard.path).unwrap(), payload);
            guard.path.clone()
        };
        assert!(!captured.exists());
    }

    #[test]
    fn windows_authenticode_child_waiter_enforces_timeout_and_bounded_pipe() {
        assert_eq!(WINDOWS_AUTHENTICODE_TIMEOUT.as_secs(), 20);
        assert_eq!(MAX_AUTHENTICODE_PIPE_BYTES, 64 * 1024);

        let oversized = vec![b'a'; 128];
        let bounded = read_bounded_pipe(std::io::Cursor::new(oversized), 32);
        assert_eq!(bounded.len(), 33);

        #[cfg(unix)]
        {
            static TEST_BUSY: AtomicBool = AtomicBool::new(false);
            let temp_fast = TempMsiFile::create_with_bytes_limit(b"msi", 64).unwrap();
            let temp_fast_path = temp_fast.path.clone();
            let ok_output = run_bounded_child_with_slot(
                &TEST_BUSY,
                || {
                    let child = std::process::Command::new("/bin/sh")
                        .args(["-c", "printf ok && printf warn >&2"])
                        .stdout(std::process::Stdio::piped())
                        .stderr(std::process::Stdio::piped())
                        .spawn()
                        .unwrap();
                    Ok((Some(temp_fast), child))
                },
                Duration::from_secs(2),
                Duration::from_millis(5),
            )
            .unwrap();
            assert!(ok_output.status.success());
            assert_eq!(ok_output.stdout, b"ok");
            assert_eq!(ok_output.stderr, b"warn");
            assert!(!temp_fast_path.exists());
            assert!(!TEST_BUSY.load(Ordering::Acquire));

            let temp_slow = TempMsiFile::create_with_bytes_limit(b"msi", 64).unwrap();
            let temp_slow_path = temp_slow.path.clone();
            let started = std::time::Instant::now();
            let err = run_bounded_child_with_slot(
                &TEST_BUSY,
                || {
                    let child = std::process::Command::new("/bin/sh")
                        .args(["-c", "sleep 1"])
                        .stdout(std::process::Stdio::piped())
                        .stderr(std::process::Stdio::piped())
                        .spawn()
                        .unwrap();
                    Ok((Some(temp_slow), child))
                },
                Duration::from_millis(40),
                Duration::from_millis(5),
            )
            .err()
            .unwrap();
            assert!(err.contains("timed out"), "{err}");
            assert!(started.elapsed() < Duration::from_millis(500));
            assert!(temp_slow_path.exists());
            let busy_err = run_bounded_child_with_slot(
                &TEST_BUSY,
                || panic!("busy slot must reject before spawn"),
                Duration::from_secs(1),
                Duration::from_millis(5),
            )
            .err()
            .unwrap();
            assert!(busy_err.contains("busy"), "{busy_err}");

            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while TEST_BUSY.load(Ordering::Acquire) {
                assert!(
                    std::time::Instant::now() < deadline,
                    "abandoned child slot never cleared"
                );
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(!temp_slow_path.exists());
        }

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            static TEST_BUSY: AtomicBool = AtomicBool::new(false);
            let powershell = super::windows_powershell_path();

            let temp_fast = TempMsiFile::create_with_bytes_limit(b"msi", 64).unwrap();
            let temp_fast_path = temp_fast.path.clone();
            let ps_fast = powershell.clone();
            let ok_output = run_bounded_child_with_slot(
                &TEST_BUSY,
                || {
                    let child = std::process::Command::new(&ps_fast)
                        .args([
                            "-NoProfile",
                            "-NonInteractive",
                            "-Command",
                            "[Console]::Out.Write('ok'); [Console]::Error.Write('warn')",
                        ])
                        .creation_flags(CREATE_NO_WINDOW)
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::piped())
                        .stderr(std::process::Stdio::piped())
                        .spawn()
                        .unwrap();
                    Ok((Some(temp_fast), child))
                },
                Duration::from_secs(10),
                Duration::from_millis(5),
            )
            .unwrap();
            assert!(ok_output.status.success());
            assert_eq!(ok_output.stdout, b"ok");
            assert_eq!(ok_output.stderr, b"warn");
            assert!(!temp_fast_path.exists());
            assert!(!TEST_BUSY.load(Ordering::Acquire));

            let temp_slow = TempMsiFile::create_with_bytes_limit(b"msi", 64).unwrap();
            let temp_slow_path = temp_slow.path.clone();
            let started = std::time::Instant::now();
            let err = run_bounded_child_with_slot(
                &TEST_BUSY,
                || {
                    let child = std::process::Command::new(&powershell)
                        .args([
                            "-NoProfile",
                            "-NonInteractive",
                            "-Command",
                            "Start-Sleep -Seconds 2",
                        ])
                        .creation_flags(CREATE_NO_WINDOW)
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::piped())
                        .stderr(std::process::Stdio::piped())
                        .spawn()
                        .unwrap();
                    Ok((Some(temp_slow), child))
                },
                Duration::from_millis(40),
                Duration::from_millis(5),
            )
            .err()
            .unwrap();
            assert!(err.contains("timed out"), "{err}");
            assert!(started.elapsed() < Duration::from_millis(1500));
            assert!(temp_slow_path.exists());
            let busy_err = run_bounded_child_with_slot(
                &TEST_BUSY,
                || panic!("busy slot must reject before spawn"),
                Duration::from_secs(1),
                Duration::from_millis(5),
            )
            .err()
            .unwrap();
            assert!(busy_err.contains("busy"), "{busy_err}");

            let deadline = std::time::Instant::now() + Duration::from_secs(15);
            while TEST_BUSY.load(Ordering::Acquire) {
                assert!(
                    std::time::Instant::now() < deadline,
                    "abandoned child slot never cleared"
                );
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(!temp_slow_path.exists());
        }
    }

    #[test]
    fn update_channel_parses_persists_and_fails_closed() {
        use super::{load_channel_in, save_channel_in, UpdateChannel, CHANNEL_FILE_NAME};

        assert_eq!(UpdateChannel::parse("stable"), Some(UpdateChannel::Stable));
        assert_eq!(UpdateChannel::parse("BETA\n"), Some(UpdateChannel::Beta));
        assert_eq!(UpdateChannel::parse("nightly"), None);
        assert!(UpdateChannel::Stable
            .endpoint_url()
            .as_str()
            .ends_with("/releases/latest/download/latest.json"));
        assert!(UpdateChannel::Beta
            .endpoint_url()
            .as_str()
            .ends_with("/releases/download/beta/latest.json"));

        let dir = std::env::temp_dir().join(format!(
            "epx-update-channel-test-{}",
            epx_crypto_lite::uuid::Uuid::new_v4()
        ));
        assert_eq!(load_channel_in(&dir), UpdateChannel::Stable);
        save_channel_in(&dir, UpdateChannel::Beta).expect("save beta channel");
        assert_eq!(load_channel_in(&dir), UpdateChannel::Beta);
        save_channel_in(&dir, UpdateChannel::Stable).expect("save stable channel");
        assert_eq!(load_channel_in(&dir), UpdateChannel::Stable);

        // Oversized or garbage channel file fails closed to Stable.
        std::fs::write(dir.join(CHANNEL_FILE_NAME), "x".repeat(2048)).unwrap();
        assert_eq!(load_channel_in(&dir), UpdateChannel::Stable);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn channel_switch_invalidates_in_flight_check_generation() {
        let gate = CheckGeneration::default();
        let installing = AtomicBool::new(false);
        let (beta_gen, _) = gate
            .begin_if_not_installing(&installing, || {})
            .expect("start beta check");
        let mut pending: Option<&'static str> = Some("0.2.0-beta.1");
        gate.invalidate_in_flight_checks(|| {
            pending = None;
        });
        assert!(pending.is_none());
        let applied = gate.apply_if_current(beta_gen, || {
            pending = Some("0.2.0-beta.1");
        });
        assert!(applied.is_none());
        assert!(pending.is_none());
    }
}

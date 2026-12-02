//! Cleanroom Start-at-Login management replacing `tauri-plugin-autostart` and `winreg`.
//!
//! Exposes `AutostartExt::autolaunch` strictly for reading state and disabling; all shell-owned
//! enables enter through [`enable`], preserving the `desktop-start-at-login-default` invariant.

use tauri::AppHandle;

pub trait AutostartExt {
    fn autolaunch(&self) -> AutostartManager<'_>;
}

impl AutostartExt for AppHandle {
    fn autolaunch(&self) -> AutostartManager<'_> {
        AutostartManager { app: self }
    }
}

pub struct AutostartManager<'a> {
    app: &'a AppHandle,
}

impl AutostartManager<'_> {
    pub fn is_enabled(&self) -> Result<bool, String> {
        os::is_enabled(self.app)
    }

    pub fn disable(&self) -> Result<(), String> {
        os::disable(self.app)
    }
}

/// All shell-owned enables use this entry point; `autolaunch()` only exposes status and disable.
pub fn enable(app: &AppHandle) -> Result<(), String> {
    os::enable(app)
}

#[cfg(target_os = "macos")]
mod os {
    use std::fs::{self, Permissions};
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use tauri::{AppHandle, Manager};

    const SERVICE_LABEL: &str = "EasyProxy";

    fn plist_path(app: &AppHandle) -> Result<PathBuf, String> {
        let home = app.path().home_dir().map_err(|error| error.to_string())?;
        Ok(home
            .join("Library")
            .join("LaunchAgents")
            .join(format!("{SERVICE_LABEL}.plist")))
    }

    pub(crate) fn escape_xml(input: &str) -> Result<String, String> {
        if input.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err("autostart argument contains control characters".to_owned());
        }
        let mut out = String::with_capacity(input.len());
        for ch in input.chars() {
            match ch {
                '&' => out.push_str("&amp;"),
                '<' => out.push_str("&lt;"),
                '>' => out.push_str("&gt;"),
                '"' => out.push_str("&quot;"),
                '\'' => out.push_str("&apos;"),
                other => out.push(other),
            }
        }
        Ok(out)
    }

    pub(crate) fn render_launch_agent_plist(
        executable: &str,
        flag: &str,
    ) -> Result<String, String> {
        let exe_xml = escape_xml(executable)?;
        let flag_xml = escape_xml(flag)?;
        Ok(format!(
            concat!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
                "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" ",
                "\"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n",
                "<plist version=\"1.0\">\n",
                "<dict>\n",
                "  <key>Label</key>\n",
                "  <string>{label}</string>\n",
                "  <key>ProgramArguments</key>\n",
                "  <array>\n",
                "    <string>{exe}</string>\n",
                "    <string>{flag}</string>\n",
                "  </array>\n",
                "  <key>RunAtLoad</key>\n",
                "  <true/>\n",
                "</dict>\n",
                "</plist>\n"
            ),
            label = SERVICE_LABEL,
            exe = exe_xml,
            flag = flag_xml,
        ))
    }

    fn reject_symlink_if_exists(path: &Path) -> Result<(), String> {
        epx_fs_lock::symlink::reject_symlink(path).map_err(|error| error.to_string())
    }

    pub fn is_enabled(app: &AppHandle) -> Result<bool, String> {
        let plist = plist_path(app)?;
        match fs::symlink_metadata(&plist) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "refusing symlinked LaunchAgent {}",
                        plist.display()
                    ));
                }
                Ok(meta.file_type().is_file())
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error.to_string()),
        }
    }

    pub fn enable(app: &AppHandle) -> Result<(), String> {
        let plist = plist_path(app)?;
        let dir = plist
            .parent()
            .ok_or_else(|| "missing LaunchAgents directory".to_owned())?;
        if let Some(lib_dir) = dir.parent() {
            fs::create_dir_all(lib_dir).map_err(|error| error.to_string())?;
            reject_symlink_if_exists(lib_dir)?;
        }
        fs::create_dir_all(dir).map_err(|error| error.to_string())?;
        reject_symlink_if_exists(dir)?;
        reject_symlink_if_exists(&plist)?;

        let executable = std::env::current_exe().map_err(|error| error.to_string())?;
        #[expect(
            clippy::disallowed_methods,
            reason = "resolves real executable target before writing macOS LaunchAgent plist"
        )]
        let executable = fs::canonicalize(&executable).map_err(|error| error.to_string())?;
        let executable = executable
            .to_str()
            .ok_or_else(|| "autostart executable path is not Unicode".to_owned())?;
        let contents = render_launch_agent_plist(executable, crate::startup::AUTOSTART_FLAG)?;

        let tmp = dir.join(format!(".{SERVICE_LABEL}.plist.tmp.{}", std::process::id()));
        let _ = fs::remove_file(&tmp);
        fs::write(&tmp, contents.as_bytes()).map_err(|error| error.to_string())?;
        fs::set_permissions(&tmp, Permissions::from_mode(0o644)).map_err(|error| {
            let _ = fs::remove_file(&tmp);
            error.to_string()
        })?;
        fs::rename(&tmp, &plist).map_err(|error| {
            let _ = fs::remove_file(&tmp);
            error.to_string()
        })?;
        Ok(())
    }

    pub fn disable(app: &AppHandle) -> Result<(), String> {
        let plist = plist_path(app)?;
        match fs::symlink_metadata(&plist) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "refusing symlinked LaunchAgent {}",
                        plist.display()
                    ));
                }
                fs::remove_file(&plist).map_err(|error| error.to_string())
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

#[cfg(target_os = "linux")]
mod os {
    use std::fs::{self, Permissions};
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use tauri::{AppHandle, Manager};

    fn desktop_entry_path(app: &AppHandle) -> Result<PathBuf, String> {
        // `desktop-startup.ts` reads `$HOME/.config/autostart/EasyProxy.desktop` intentionally.
        let home = app.path().home_dir().map_err(|error| error.to_string())?;
        Ok(home
            .join(".config")
            .join("autostart")
            .join("EasyProxy.desktop"))
    }

    fn current_executable(app: &AppHandle) -> Result<PathBuf, String> {
        if let Some(appimage) = app.env().appimage {
            if !appimage.is_empty() {
                return Ok(PathBuf::from(appimage));
            }
        }
        std::env::current_exe().map_err(|error| error.to_string())
    }

    pub(crate) fn render_desktop_entry(executable: &str, flag: &str) -> Result<String, String> {
        if executable.is_empty()
            || !executable.starts_with('/')
            || executable.bytes().any(|b| {
                b <= 0x20
                    || b == 0x7f
                    || matches!(
                        b,
                        b'"' | b'\''
                            | b'\\'
                            | b'%'
                            | b'`'
                            | b'>'
                            | b'<'
                            | b'~'
                            | b'|'
                            | b'&'
                            | b';'
                            | b'$'
                            | b'*'
                            | b'?'
                            | b'#'
                            | b'('
                            | b')'
                    )
            })
        {
            return Err("autostart executable path contains unsupported characters".to_owned());
        }
        if flag.is_empty() || flag.bytes().any(|b| b <= 0x20 || b == 0x7f) {
            return Err("autostart flag contains invalid characters".to_owned());
        }
        Ok(format!(
            "[Desktop Entry]\nType=Application\nName=EasyProxy\nExec={executable} {flag}\nX-GNOME-Autostart-enabled=true\n"
        ))
    }

    fn reject_symlink_if_exists(path: &Path) -> Result<(), String> {
        epx_fs_lock::symlink::reject_symlink(path).map_err(|error| error.to_string())
    }

    pub fn is_enabled(app: &AppHandle) -> Result<bool, String> {
        let entry = desktop_entry_path(app)?;
        match fs::symlink_metadata(&entry) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "refusing symlinked desktop entry {}",
                        entry.display()
                    ));
                }
                Ok(meta.file_type().is_file())
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error.to_string()),
        }
    }

    pub fn enable(app: &AppHandle) -> Result<(), String> {
        let entry = desktop_entry_path(app)?;
        let dir = entry
            .parent()
            .ok_or_else(|| "missing autostart directory".to_owned())?;
        if let Some(cfg_dir) = dir.parent() {
            fs::create_dir_all(cfg_dir).map_err(|error| error.to_string())?;
            reject_symlink_if_exists(cfg_dir)?;
        }
        fs::create_dir_all(dir).map_err(|error| error.to_string())?;
        reject_symlink_if_exists(dir)?;
        reject_symlink_if_exists(&entry)?;

        let executable = current_executable(app)?;
        let executable = executable
            .to_str()
            .ok_or_else(|| "autostart executable path is not Unicode".to_owned())?;
        let contents = render_desktop_entry(executable, crate::startup::AUTOSTART_FLAG)?;

        let tmp = dir.join(format!(".EasyProxy.desktop.tmp.{}", std::process::id()));
        let _ = fs::remove_file(&tmp);
        fs::write(&tmp, contents.as_bytes()).map_err(|error| error.to_string())?;
        fs::set_permissions(&tmp, Permissions::from_mode(0o644)).map_err(|error| {
            let _ = fs::remove_file(&tmp);
            error.to_string()
        })?;
        fs::rename(&tmp, &entry).map_err(|error| {
            let _ = fs::remove_file(&tmp);
            error.to_string()
        })?;
        Ok(())
    }

    pub fn disable(app: &AppHandle) -> Result<(), String> {
        let entry = desktop_entry_path(app)?;
        match fs::symlink_metadata(&entry) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "refusing symlinked autostart file {}",
                        entry.display()
                    ));
                }
                fs::remove_file(&entry).map_err(|error| error.to_string())
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

#[cfg(target_os = "windows")]
mod os {
    use crate::windows_reg::{
        RegKey, RegValue, HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE, REG_BINARY,
    };
    use tauri::AppHandle;

    const RUN_KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
    const STARTUP_APPROVED_KEY: &str =
        r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

    pub fn is_enabled(app: &AppHandle) -> Result<bool, String> {
        let name = &app.package_info().name;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let run = match hkcu.open_subkey_with_flags(RUN_KEY, KEY_READ) {
            Ok(key) => key,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error.to_string()),
        };
        match run.get_value::<String, _>(name) {
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error.to_string()),
        }
        if let Ok(approved) = hkcu.open_subkey_with_flags(STARTUP_APPROVED_KEY, KEY_READ) {
            if let Ok(raw) = approved.get_raw_value(name) {
                if raw.vtype == REG_BINARY {
                    if let Some(&first) = raw.bytes.first() {
                        // Task Manager writes 0x03 (or other odd bit) when disabled, 0x02/0x06 when enabled.
                        if (first & 1) == 1 {
                            return Ok(false);
                        }
                    }
                }
            }
        }
        Ok(true)
    }

    pub fn enable(app: &AppHandle) -> Result<(), String> {
        let executable = std::env::current_exe().map_err(|error| error.to_string())?;
        let executable = executable
            .to_str()
            .ok_or("autostart executable path is not Unicode")?;
        let command =
            crate::windows_autostart_command::command(executable, crate::startup::AUTOSTART_FLAG)?;
        let name = &app.package_info().name;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let run_key = match hkcu.open_subkey_with_flags(RUN_KEY, KEY_SET_VALUE) {
            Ok(key) => key,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => hkcu
                .create_subkey(RUN_KEY)
                .map(|(key, _)| key)
                .map_err(|error| error.to_string())?,
            Err(error) => return Err(error.to_string()),
        };
        run_key
            .set_value(name, &command)
            .map_err(|error| error.to_string())?;

        // Mark explicitly enabled when Task Manager holds a StartupApproved override.
        if let Ok(key) = hkcu.open_subkey_with_flags(STARTUP_APPROVED_KEY, KEY_SET_VALUE) {
            key.set_raw_value(
                name,
                &RegValue {
                    vtype: REG_BINARY,
                    bytes: vec![2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
                },
            )
            .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub fn disable(app: &AppHandle) -> Result<(), String> {
        let name = &app.package_info().name;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let key = match hkcu.open_subkey_with_flags(RUN_KEY, KEY_SET_VALUE) {
            Ok(key) => key,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.to_string()),
        };
        match key.delete_value(name) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "macos")]
    #[test]
    fn launch_agent_plist_escapes_xml_and_rejects_control_chars() {
        let plist = super::os::render_launch_agent_plist(
            "/Applications/Easy&Proxy.app/Contents/MacOS/easyproxy-desktop",
            "--autostart",
        )
        .unwrap();
        assert!(plist.contains("<string>EasyProxy</string>"));
        assert!(plist.contains("/Applications/Easy&amp;Proxy.app/Contents/MacOS/easyproxy-desktop"));
        assert!(plist.contains("<string>--autostart</string>"));
        assert!(super::os::render_launch_agent_plist("/tmp/bad\npath", "--autostart").is_err());
    }
}

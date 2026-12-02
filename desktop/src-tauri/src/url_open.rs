//! Cleanroom Fail-Closed OS URL launcher replacing `tauri-plugin-opener`.
//!
//! Only `http:`, `https:`, and (on macOS) `x-apple.systempreferences:` URLs are allowed.
//! Arguments are passed directly via `Command::arg` / `ShellExecuteW` without any shell.

use tauri::Url;

const MAX_URL_BYTES: usize = 8192;

pub fn validate_open_url(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > MAX_URL_BYTES {
        return Err("URL is empty or exceeds maximum length".to_owned());
    }
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("URL contains control characters".to_owned());
    }
    if raw.starts_with('-') {
        return Err("URL cannot start with an option prefix".to_owned());
    }

    let parsed = Url::parse(raw).map_err(|error| format!("invalid URL: {error}"))?;
    match parsed.scheme() {
        "http" | "https" => {
            let raw_bytes = raw.as_bytes();
            let prefix_ok = (parsed.scheme() == "http"
                && raw_bytes
                    .get(..7)
                    .is_some_and(|p| p.eq_ignore_ascii_case(b"http://"))
                && !raw_bytes
                    .get(..8)
                    .is_some_and(|p| p.eq_ignore_ascii_case(b"http:///")))
                || (parsed.scheme() == "https"
                    && raw_bytes
                        .get(..8)
                        .is_some_and(|p| p.eq_ignore_ascii_case(b"https://"))
                    && !raw_bytes
                        .get(..9)
                        .is_some_and(|p| p.eq_ignore_ascii_case(b"https:///")));
            if !prefix_ok || parsed.host_str().is_none_or(str::is_empty) {
                return Err("web URL must carry a host".to_owned());
            }
            Ok(parsed.into())
        }
        #[cfg(target_os = "macos")]
        "x-apple.systempreferences" => {
            let rest = raw
                .strip_prefix("x-apple.systempreferences:")
                .ok_or_else(|| "invalid System Preferences URL".to_owned())?;
            if rest.is_empty()
                || !rest.bytes().all(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':' | b'?')
                })
            {
                return Err("System Preferences URL contains disallowed characters".to_owned());
            }
            Ok(raw.to_owned())
        }
        other => Err(format!("disallowed URL scheme: {other}")),
    }
}

pub fn open_url(url: &str) -> Result<(), String> {
    let validated = validate_open_url(url)?;

    #[cfg(target_os = "macos")]
    {
        use std::process::{Command, Stdio};
        let mut child = Command::new("/usr/bin/open")
            .arg(&validated)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("failed to launch /usr/bin/open: {error}"))?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        use std::process::{Command, Stdio};
        let mut child = Command::new("xdg-open")
            .arg(&validated)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("failed to launch xdg-open: {error}"))?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        use std::ffi::c_void;
        use std::ptr;

        const COINIT_APARTMENTTHREADED: u32 = 0x2;
        const COINIT_DISABLE_OLE1DDE: u32 = 0x4;
        const S_OK: i32 = 0;
        const S_FALSE: i32 = 1;
        const SW_SHOWNORMAL: i32 = 1;

        #[link(name = "ole32")]
        unsafe extern "system" {
            fn CoInitializeEx(pv_reserved: *const c_void, dw_co_init: u32) -> i32;
            fn CoUninitialize();
        }
        #[link(name = "shell32")]
        unsafe extern "system" {
            fn ShellExecuteW(
                hwnd: *mut c_void,
                lp_operation: *const u16,
                lp_file: *const u16,
                lp_parameters: *const u16,
                lp_directory: *const u16,
                n_show_cmd: i32,
            ) -> isize;
        }

        let wide_op: Vec<u16> = "open\0".encode_utf16().collect();
        let wide_url: Vec<u16> = validated.encode_utf16().chain(Some(0)).collect();

        // SAFETY: wide pointers are valid NUL-terminated UTF-16 buffers; COM state is balanced.
        unsafe {
            let hr = CoInitializeEx(
                ptr::null(),
                COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE,
            );
            let result = ShellExecuteW(
                ptr::null_mut(),
                wide_op.as_ptr(),
                wide_url.as_ptr(),
                ptr::null(),
                ptr::null(),
                SW_SHOWNORMAL,
            );
            if hr == S_OK || hr == S_FALSE {
                CoUninitialize();
            }
            if result <= 32 {
                return Err(format!("ShellExecuteW failed with code {result}"));
            }
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = validated;
        Err("URL opening is unsupported on this platform".to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::validate_open_url;

    #[test]
    fn allows_expected_http_https_and_platform_settings_urls() {
        assert!(validate_open_url("http://127.0.0.1:10100/#/usage").is_ok());
        assert_eq!(
            validate_open_url("HTTP://127.0.0.1:10100/path").as_deref(),
            Ok("http://127.0.0.1:10100/path")
        );
        assert!(validate_open_url("https://github.com/AquilaXk/easyproxy").is_ok());

        let sys_prefs = "x-apple.systempreferences:com.apple.LoginItems-Settings.extension";
        if cfg!(target_os = "macos") {
            assert_eq!(validate_open_url(sys_prefs).as_deref(), Ok(sys_prefs));
        } else {
            assert!(validate_open_url(sys_prefs).is_err());
        }
    }

    #[test]
    fn rejects_dangerous_schemes_control_chars_and_oversized_inputs() {
        for bad in [
            "",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "smb://attacker/share",
            "ms-msdt:/id PCWDiagnostic",
            "-flag-injection",
            "https://example.com/\nopen",
            "https://example.com/\0bad",
            "http://",
            "http:///no-host",
            "HTTP:///no-host",
            "http:127.0.0.1",
            "x-apple.systempreferences:foo;rm -rf /",
        ] {
            assert!(
                validate_open_url(bad).is_err(),
                "expected rejection for {bad:?}"
            );
        }

        let too_long = format!("https://example.com/{}", "a".repeat(8200));
        assert!(validate_open_url(&too_long).is_err());
    }
}

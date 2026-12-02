//! Cleanroom Win32 Registry client over `advapi32`, plus portable UTF-16LE helpers.

#[cfg(target_os = "windows")]
use std::io;

pub const MAX_REG_VALUE_BYTES: usize = 256 * 1024;

#[cfg_attr(
    all(not(target_os = "windows"), not(test)),
    expect(
        dead_code,
        reason = "Win32 registry helper only used on Windows OS module; unit tests exercise UTF-16 encoding cross-platform"
    )
)]
pub fn encode_utf16_nul(value: &str) -> Result<Vec<u16>, &'static str> {
    if value.contains('\0') {
        return Err("registry string contains embedded NUL");
    }
    Ok(value.encode_utf16().chain(Some(0)).collect())
}

#[cfg_attr(
    all(not(target_os = "windows"), not(test)),
    expect(
        dead_code,
        reason = "Win32 registry helper only used on Windows OS module; unit tests exercise UTF-16 decoding cross-platform"
    )
)]
pub fn decode_utf16_bytes(bytes: &[u8]) -> Result<String, &'static str> {
    if bytes.len() > MAX_REG_VALUE_BYTES || !bytes.len().is_multiple_of(2) {
        return Err("invalid registry UTF-16 byte length");
    }
    let (pairs, _) = bytes.as_chunks::<2>();
    let mut words: Vec<u16> = pairs.iter().map(|&pair| u16::from_le_bytes(pair)).collect();
    while words.last() == Some(&0) {
        words.pop();
    }
    if words.contains(&0) {
        return Err("registry string contains interior NUL");
    }
    String::from_utf16(&words).map_err(|_| "invalid UTF-16 registry data")
}

#[cfg(target_os = "windows")]
mod os {
    use super::{decode_utf16_bytes, encode_utf16_nul, MAX_REG_VALUE_BYTES};
    use std::ffi::c_void;
    use std::io;
    use std::ptr;

    pub type HKEY = isize;

    pub const HKEY_CURRENT_USER: HKEY = 0x8000_0001_u32 as i32 as isize;
    pub const HKEY_LOCAL_MACHINE: HKEY = 0x8000_0002_u32 as i32 as isize;

    pub const KEY_QUERY_VALUE: u32 = 0x0001;
    pub const KEY_SET_VALUE: u32 = 0x0002;
    pub const KEY_CREATE_SUB_KEY: u32 = 0x0004;
    pub const KEY_READ: u32 = 0x0002_0019;
    pub const KEY_WRITE: u32 = 0x0002_0006;
    pub const KEY_WOW64_64KEY: u32 = 0x0100;
    pub const KEY_WOW64_32KEY: u32 = 0x0200;

    pub const REG_SZ: u32 = 1;
    pub const REG_EXPAND_SZ: u32 = 2;
    pub const REG_BINARY: u32 = 3;

    const REG_OPTION_NON_VOLATILE: u32 = 0;
    const ERROR_MORE_DATA: i32 = 234;

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn RegOpenKeyExW(
            h_key: HKEY,
            lp_sub_key: *const u16,
            ul_options: u32,
            sam_desired: u32,
            phk_result: *mut HKEY,
        ) -> i32;
        fn RegCreateKeyExW(
            h_key: HKEY,
            lp_sub_key: *const u16,
            reserved: u32,
            lp_class: *const u16,
            dw_options: u32,
            sam_desired: u32,
            lp_security_attributes: *const c_void,
            phk_result: *mut HKEY,
            lpdw_disposition: *mut u32,
        ) -> i32;
        fn RegQueryValueExW(
            h_key: HKEY,
            lp_value_name: *const u16,
            lp_reserved: *const u32,
            lp_type: *mut u32,
            lp_data: *mut u8,
            lpcb_data: *mut u32,
        ) -> i32;
        fn RegSetValueExW(
            h_key: HKEY,
            lp_value_name: *const u16,
            reserved: u32,
            dw_type: u32,
            lp_data: *const u8,
            cb_data: u32,
        ) -> i32;
        fn RegDeleteValueW(h_key: HKEY, lp_value_name: *const u16) -> i32;
        fn RegCloseKey(h_key: HKEY) -> i32;
    }

    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct RegValue {
        pub bytes: Vec<u8>,
        pub vtype: u32,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum RegDisposition {
        CreatedNewKey,
        OpenedExistingKey,
    }

    pub struct RegKey {
        handle: HKEY,
        owned: bool,
    }

    impl RegKey {
        pub const fn predef(hkey: HKEY) -> Self {
            Self {
                handle: hkey,
                owned: false,
            }
        }

        pub fn open_subkey_with_flags(&self, path: &str, sam: u32) -> io::Result<Self> {
            let wide_path = encode_utf16_nul(path).map_err(io::Error::other)?;
            let mut result: HKEY = 0;
            // SAFETY: `self.handle` is a valid predefined or open HKEY and `wide_path` is NUL-terminated.
            let status =
                unsafe { RegOpenKeyExW(self.handle, wide_path.as_ptr(), 0, sam, &mut result) };
            if status != 0 {
                return Err(io::Error::from_raw_os_error(status));
            }
            Ok(Self {
                handle: result,
                owned: true,
            })
        }

        pub fn create_subkey(&self, path: &str) -> io::Result<(Self, RegDisposition)> {
            let wide_path = encode_utf16_nul(path).map_err(io::Error::other)?;
            let mut result: HKEY = 0;
            let mut disp: u32 = 0;
            // SAFETY: `self.handle` is a valid HKEY and `wide_path` is NUL-terminated.
            let status = unsafe {
                RegCreateKeyExW(
                    self.handle,
                    wide_path.as_ptr(),
                    0,
                    ptr::null(),
                    REG_OPTION_NON_VOLATILE,
                    KEY_READ | KEY_WRITE,
                    ptr::null(),
                    &mut result,
                    &mut disp,
                )
            };
            if status != 0 {
                return Err(io::Error::from_raw_os_error(status));
            }
            let disposition = if disp == 1 {
                RegDisposition::CreatedNewKey
            } else {
                RegDisposition::OpenedExistingKey
            };
            Ok((
                Self {
                    handle: result,
                    owned: true,
                },
                disposition,
            ))
        }

        pub fn get_raw_value(&self, name: &str) -> io::Result<RegValue> {
            let wide_name = encode_utf16_nul(name).map_err(io::Error::other)?;
            for _attempt in 0..4 {
                let mut vtype: u32 = 0;
                let mut len: u32 = 0;
                // SAFETY: querying value length with null data buffer per Win32 spec.
                let status = unsafe {
                    RegQueryValueExW(
                        self.handle,
                        wide_name.as_ptr(),
                        ptr::null(),
                        &mut vtype,
                        ptr::null_mut(),
                        &mut len,
                    )
                };
                if status != 0 && status != ERROR_MORE_DATA {
                    return Err(io::Error::from_raw_os_error(status));
                }
                if (len as usize) > MAX_REG_VALUE_BYTES {
                    return Err(io::Error::other("registry value exceeds size limit"));
                }
                let mut buf = vec![0u8; len as usize];
                let mut read_len = len;
                // SAFETY: `buf` has capacity `read_len` bytes.
                let status = unsafe {
                    RegQueryValueExW(
                        self.handle,
                        wide_name.as_ptr(),
                        ptr::null(),
                        &mut vtype,
                        buf.as_mut_ptr(),
                        &mut read_len,
                    )
                };
                if status == 0 {
                    buf.truncate((read_len as usize).min(buf.len()));
                    return Ok(RegValue { bytes: buf, vtype });
                }
                if status != ERROR_MORE_DATA {
                    return Err(io::Error::from_raw_os_error(status));
                }
            }
            Err(io::Error::from_raw_os_error(ERROR_MORE_DATA))
        }

        pub fn get_value<T: FromRegValue, N: AsRef<str>>(&self, name: N) -> io::Result<T> {
            let raw = self.get_raw_value(name.as_ref())?;
            T::from_reg_value(raw)
        }

        pub fn set_raw_value(&self, name: &str, value: &RegValue) -> io::Result<()> {
            let wide_name = encode_utf16_nul(name).map_err(io::Error::other)?;
            let cb_data = u32::try_from(value.bytes.len())
                .map_err(|_| io::Error::other("registry value too large"))?;
            let data_ptr = if value.bytes.is_empty() {
                ptr::null()
            } else {
                value.bytes.as_ptr()
            };
            // SAFETY: `wide_name` is NUL-terminated and `data_ptr` points to `cb_data` bytes.
            let status = unsafe {
                RegSetValueExW(
                    self.handle,
                    wide_name.as_ptr(),
                    0,
                    value.vtype,
                    data_ptr,
                    cb_data,
                )
            };
            if status != 0 {
                return Err(io::Error::from_raw_os_error(status));
            }
            Ok(())
        }

        pub fn set_value<T: ToRegValue, N: AsRef<str>>(
            &self,
            name: N,
            value: &T,
        ) -> io::Result<()> {
            let raw = value.to_reg_value()?;
            self.set_raw_value(name.as_ref(), &raw)
        }

        pub fn delete_value(&self, name: &str) -> io::Result<()> {
            let wide_name = encode_utf16_nul(name).map_err(io::Error::other)?;
            // SAFETY: `self.handle` is an open HKEY and `wide_name` is NUL-terminated.
            let status = unsafe { RegDeleteValueW(self.handle, wide_name.as_ptr()) };
            if status != 0 {
                return Err(io::Error::from_raw_os_error(status));
            }
            Ok(())
        }
    }

    impl Drop for RegKey {
        fn drop(&mut self) {
            if self.owned && self.handle != 0 {
                // SAFETY: `self.handle` was allocated by `RegOpenKeyExW` or `RegCreateKeyExW`.
                unsafe {
                    RegCloseKey(self.handle);
                }
            }
        }
    }

    pub trait FromRegValue: Sized {
        fn from_reg_value(value: RegValue) -> io::Result<Self>;
    }

    impl FromRegValue for String {
        fn from_reg_value(value: RegValue) -> io::Result<Self> {
            if !matches!(value.vtype, REG_SZ | REG_EXPAND_SZ) {
                return Err(io::Error::other("unsupported registry string type"));
            }
            decode_utf16_bytes(&value.bytes).map_err(io::Error::other)
        }
    }

    pub trait ToRegValue {
        fn to_reg_value(&self) -> io::Result<RegValue>;
    }

    impl ToRegValue for String {
        fn to_reg_value(&self) -> io::Result<RegValue> {
            let words = encode_utf16_nul(self).map_err(io::Error::other)?;
            let mut bytes = Vec::with_capacity(words.len() * 2);
            for w in words {
                bytes.extend_from_slice(&w.to_le_bytes());
            }
            Ok(RegValue {
                bytes,
                vtype: REG_SZ,
            })
        }
    }
}

#[cfg(target_os = "windows")]
pub use os::*;

#[cfg(test)]
mod tests {
    use super::{decode_utf16_bytes, encode_utf16_nul, MAX_REG_VALUE_BYTES};

    #[test]
    fn utf16_codec_round_trips_and_rejects_embedded_nul_or_oversize() {
        let encoded = encode_utf16_nul(r"C:\Program Files\EasyProxy\epx.exe").unwrap();
        let bytes: Vec<u8> = encoded.iter().flat_map(|w| w.to_le_bytes()).collect();
        assert_eq!(
            decode_utf16_bytes(&bytes).unwrap(),
            r"C:\Program Files\EasyProxy\epx.exe"
        );
        assert!(encode_utf16_nul("bad\0str").is_err());
        assert!(decode_utf16_bytes(&[1, 2, 3]).is_err());
        assert!(decode_utf16_bytes(&[b'a', 0, 0, 0, b'b', 0, 0, 0]).is_err());
        let oversized = vec![0u8; MAX_REG_VALUE_BYTES + 2];
        assert!(decode_utf16_bytes(&oversized).is_err());
    }
}

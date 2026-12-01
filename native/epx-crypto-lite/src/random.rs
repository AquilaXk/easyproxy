use std::io;

#[cfg(unix)]
pub fn fill_random_bytes(dest: &mut [u8]) -> io::Result<()> {
    use std::fs::File;
    use std::io::Read;

    if dest.is_empty() {
        return Ok(());
    }
    let mut file = File::open("/dev/urandom")?;
    file.read_exact(dest)
}

#[cfg(windows)]
pub fn fill_random_bytes(dest: &mut [u8]) -> io::Result<()> {
    use std::ffi::c_void;

    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;

    #[link(name = "bcrypt")]
    unsafe extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }

    if dest.is_empty() {
        return Ok(());
    }
    for chunk in dest.chunks_mut(u32::MAX as usize) {
        // SAFETY: `chunk` is a valid writable buffer of `chunk.len()` bytes <= `u32::MAX`.
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                chunk.as_mut_ptr(),
                chunk.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status < 0 {
            return Err(io::Error::other(format!(
                "BCryptGenRandom failed with NTSTATUS 0x{status:08x}"
            )));
        }
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
pub fn fill_random_bytes(_dest: &mut [u8]) -> io::Result<()> {
    compile_error!("OS CSPRNG is unsupported on this target")
}

#[cfg(test)]
mod tests {
    use super::fill_random_bytes;

    #[test]
    fn random_bytes_produces_non_trivial_distinct_output() {
        let mut a = [0u8; 32];
        let mut b = [0u8; 32];
        fill_random_bytes(&mut a).unwrap();
        fill_random_bytes(&mut b).unwrap();
        assert_ne!(a, [0u8; 32]);
        assert_ne!(b, [0u8; 32]);
        assert_ne!(a, b);
    }
}

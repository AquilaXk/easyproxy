use std::sync::atomic::{Ordering, compiler_fence};

use crate::sha256::Sha256;

const BLOCK_SIZE: usize = 64;

pub struct HmacSha256 {
    inner: Sha256,
    opad: [u8; BLOCK_SIZE],
}

impl HmacSha256 {
    pub fn new_from_slice(key: &[u8]) -> Self {
        let mut key_block = [0u8; BLOCK_SIZE];
        if key.len() > BLOCK_SIZE {
            let hashed = Sha256::digest(key);
            key_block[..32].copy_from_slice(&hashed);
            let mut hashed_mut = hashed;
            zeroize_bytes(&mut hashed_mut);
        } else {
            key_block[..key.len()].copy_from_slice(key);
        }

        let mut ipad = [0x36u8; BLOCK_SIZE];
        let mut opad = [0x5cu8; BLOCK_SIZE];
        for i in 0..BLOCK_SIZE {
            ipad[i] ^= key_block[i];
            opad[i] ^= key_block[i];
        }
        zeroize_bytes(&mut key_block);

        let mut inner = Sha256::new();
        inner.update(&ipad);
        zeroize_bytes(&mut ipad);

        Self { inner, opad }
    }

    pub fn update(&mut self, data: &[u8]) {
        self.inner.update(data);
    }

    pub fn finalize(mut self) -> [u8; 32] {
        let mut inner_digest = self.inner.finalize_and_reset();
        let mut outer = Sha256::new();
        outer.update(&self.opad);
        outer.update(&inner_digest);
        zeroize_bytes(&mut inner_digest);
        zeroize_bytes(&mut self.opad);
        let tag = outer.finalize_and_reset();
        scrub_hasher(&mut outer);
        tag
    }

    pub fn mac(key: &[u8], data: &[u8]) -> [u8; 32] {
        let mut mac = Self::new_from_slice(key);
        mac.update(data);
        mac.finalize()
    }

    pub fn verify(key: &[u8], data: &[u8], expected_tag: &[u8]) -> bool {
        if expected_tag.len() != 32 {
            return false;
        }
        let mut actual = Self::mac(key, data);
        let matched = constant_time_eq(&actual, expected_tag);
        zeroize_bytes(&mut actual);
        matched
    }
}

impl Drop for HmacSha256 {
    fn drop(&mut self) {
        zeroize_bytes(&mut self.opad);
        scrub_hasher(&mut self.inner);
    }
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= std::hint::black_box(x ^ y);
    }
    std::hint::black_box(diff) == 0
}

pub fn zeroize_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        // SAFETY: `b` is a valid mutable reference to an initialized `u8`.
        unsafe { std::ptr::write_volatile(b, 0) };
    }
    compiler_fence(Ordering::SeqCst);
}

fn scrub_hasher(hasher: &mut Sha256) {
    let (state, buffer) = hasher.state_and_buffer_mut();
    for word in state.iter_mut() {
        // SAFETY: `word` is a valid mutable reference to an initialized `u32`.
        unsafe { std::ptr::write_volatile(word, 0) };
    }
    zeroize_bytes(buffer);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sha256::encode_hex;

    fn decode_hex(s: &str) -> Vec<u8> {
        let bytes = s.as_bytes();
        assert!(bytes.len().is_multiple_of(2));
        let mut out = Vec::with_capacity(bytes.len() / 2);
        let (pairs, _) = bytes.as_chunks::<2>();
        for pair in pairs {
            let hi = (pair[0] as char).to_digit(16).unwrap() as u8;
            let lo = (pair[1] as char).to_digit(16).unwrap() as u8;
            out.push((hi << 4) | lo);
        }
        out
    }

    #[test]
    fn rfc4231_test_cases_1_through_7() {
        // Case 1
        assert_eq!(
            encode_hex(&HmacSha256::mac(&[0x0bu8; 20], b"Hi There")),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
        // Case 2
        assert_eq!(
            encode_hex(&HmacSha256::mac(b"Jefe", b"what do ya want for nothing?")),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        // Case 3
        assert_eq!(
            encode_hex(&HmacSha256::mac(&[0xaau8; 20], &[0xddu8; 50])),
            "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe"
        );
        // Case 4
        let key4 = decode_hex("0102030405060708090a0b0c0d0e0f10111213141516171819");
        assert_eq!(
            encode_hex(&HmacSha256::mac(&key4, &[0xcdu8; 50])),
            "82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b"
        );
        // Case 5 (truncated to 128 bits in RFC, full 256-bit prefix matches)
        assert!(
            encode_hex(&HmacSha256::mac(&[0x0cu8; 20], b"Test With Truncation"))
                .starts_with("a3b6167473100ee06e0c796c2955552b")
        );
        // Case 6 (key > 64 bytes)
        assert_eq!(
            encode_hex(&HmacSha256::mac(
                &[0xaau8; 131],
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            )),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
        // Case 7 (key > 64 bytes and data > 64 bytes)
        assert_eq!(
            encode_hex(&HmacSha256::mac(
                &[0xaau8; 131],
                b"This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm."
            )),
            "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2"
        );
    }

    #[test]
    fn verify_and_constant_time_eq_reject_mismatches() {
        let tag = HmacSha256::mac(b"secret-key", b"payload");
        assert!(HmacSha256::verify(b"secret-key", b"payload", &tag));
        let mut tampered = tag;
        tampered[31] ^= 1;
        assert!(!HmacSha256::verify(b"secret-key", b"payload", &tampered));
        assert!(!HmacSha256::verify(b"secret-key", b"payload", &tag[..31]));
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"abcd"));
    }
}

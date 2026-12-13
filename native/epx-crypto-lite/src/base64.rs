use std::fmt;

const STANDARD_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_SAFE_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const INVALID: u8 = 0xff;
const PAD: u8 = 0xfe;

const fn build_decode_table(alphabet: &[u8; 64], allow_pad: bool) -> [u8; 256] {
    let mut table = [INVALID; 256];
    let mut i = 0usize;
    while i < 64 {
        table[alphabet[i] as usize] = i as u8;
        i += 1;
    }
    if allow_pad {
        table[b'=' as usize] = PAD;
    }
    table
}

const STANDARD_DECODE: [u8; 256] = build_decode_table(STANDARD_ALPHABET, true);
const URL_SAFE_DECODE: [u8; 256] = build_decode_table(URL_SAFE_ALPHABET, false);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecodeError {
    InvalidLength,
    InvalidByte { offset: usize, byte: u8 },
    InvalidPadding,
    NonCanonicalTrailingBits,
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidLength => f.write_str("invalid base64 input length"),
            Self::InvalidByte { offset, byte } => {
                write!(f, "invalid base64 byte 0x{byte:02x} at offset {offset}")
            }
            Self::InvalidPadding => f.write_str("invalid base64 padding"),
            Self::NonCanonicalTrailingBits => {
                f.write_str("non-canonical non-zero trailing bits in base64 input")
            }
        }
    }
}

impl std::error::Error for DecodeError {}

fn encode_with_alphabet(input: &[u8], alphabet: &[u8; 64], pad: bool) -> String {
    if input.is_empty() {
        return String::new();
    }
    let out_len = if pad {
        input.len().div_ceil(3).saturating_mul(4)
    } else {
        let full = (input.len() / 3).saturating_mul(4);
        let rem = match input.len() % 3 {
            0 => 0,
            1 => 2,
            _ => 3,
        };
        full.saturating_add(rem)
    };
    let mut out = Vec::with_capacity(out_len);
    let (chunks, rem) = input.as_chunks::<3>();
    for chunk in chunks {
        let n = ((chunk[0] as usize) << 16) | ((chunk[1] as usize) << 8) | (chunk[2] as usize);
        out.extend_from_slice(&[
            alphabet[(n >> 18) & 0x3f],
            alphabet[(n >> 12) & 0x3f],
            alphabet[(n >> 6) & 0x3f],
            alphabet[n & 0x3f],
        ]);
    }
    match rem.len() {
        1 => {
            let n = (rem[0] as usize) << 16;
            out.push(alphabet[(n >> 18) & 0x3f]);
            out.push(alphabet[(n >> 12) & 0x3f]);
            if pad {
                out.extend_from_slice(b"==");
            }
        }
        2 => {
            let n = ((rem[0] as usize) << 16) | ((rem[1] as usize) << 8);
            out.push(alphabet[(n >> 18) & 0x3f]);
            out.push(alphabet[(n >> 12) & 0x3f]);
            out.push(alphabet[(n >> 6) & 0x3f]);
            if pad {
                out.push(b'=');
            }
        }
        _ => {}
    }
    String::from_utf8(out).expect("base64 alphabet is ASCII")
}

pub fn encode_standard(input: &[u8]) -> String {
    encode_with_alphabet(input, STANDARD_ALPHABET, true)
}

pub fn encode_url_safe_no_pad(input: &[u8]) -> String {
    encode_with_alphabet(input, URL_SAFE_ALPHABET, false)
}

pub fn decode_standard(input: &str) -> Result<Vec<u8>, DecodeError> {
    decode_standard_bytes(input.as_bytes())
}

pub fn decode_standard_bytes(input: &[u8]) -> Result<Vec<u8>, DecodeError> {
    if input.is_empty() {
        return Ok(Vec::new());
    }
    if !input.len().is_multiple_of(4) {
        return Err(DecodeError::InvalidLength);
    }
    let max_out = (input.len() / 4).saturating_mul(3);
    let mut out = Vec::with_capacity(max_out);
    let (quartets, _) = input.as_chunks::<4>();
    let Some((last, head)) = quartets.split_last() else {
        return Ok(out);
    };
    for (qi, chunk) in head.iter().enumerate() {
        let d0 = STANDARD_DECODE[chunk[0] as usize];
        let d1 = STANDARD_DECODE[chunk[1] as usize];
        let d2 = STANDARD_DECODE[chunk[2] as usize];
        let d3 = STANDARD_DECODE[chunk[3] as usize];
        if (d0 | d1 | d2 | d3) >= 64 {
            let base_offset = qi * 4;
            decode_data_byte(chunk[0], &STANDARD_DECODE, base_offset)?;
            decode_data_byte(chunk[1], &STANDARD_DECODE, base_offset + 1)?;
            if d2 == INVALID {
                return Err(DecodeError::InvalidByte {
                    offset: base_offset + 2,
                    byte: chunk[2],
                });
            }
            if d3 == INVALID {
                return Err(DecodeError::InvalidByte {
                    offset: base_offset + 3,
                    byte: chunk[3],
                });
            }
            return Err(DecodeError::InvalidPadding);
        }
        out.extend_from_slice(&[(d0 << 2) | (d1 >> 4), (d1 << 4) | (d2 >> 2), (d2 << 6) | d3]);
    }

    let base_offset = head.len() * 4;
    let d0 = decode_data_byte(last[0], &STANDARD_DECODE, base_offset)?;
    let d1 = decode_data_byte(last[1], &STANDARD_DECODE, base_offset + 1)?;
    let d2 = STANDARD_DECODE[last[2] as usize];
    let d3 = STANDARD_DECODE[last[3] as usize];

    if d2 == INVALID {
        return Err(DecodeError::InvalidByte {
            offset: base_offset + 2,
            byte: last[2],
        });
    }
    if d3 == INVALID {
        return Err(DecodeError::InvalidByte {
            offset: base_offset + 3,
            byte: last[3],
        });
    }

    if d2 == PAD {
        if d3 != PAD {
            return Err(DecodeError::InvalidPadding);
        }
        if d1 & 0x0f != 0 {
            return Err(DecodeError::NonCanonicalTrailingBits);
        }
        out.push((d0 << 2) | (d1 >> 4));
    } else if d3 == PAD {
        if d2 & 0x03 != 0 {
            return Err(DecodeError::NonCanonicalTrailingBits);
        }
        out.push((d0 << 2) | (d1 >> 4));
        out.push((d1 << 4) | (d2 >> 2));
    } else {
        out.extend_from_slice(&[(d0 << 2) | (d1 >> 4), (d1 << 4) | (d2 >> 2), (d2 << 6) | d3]);
    }
    Ok(out)
}

pub fn decode_url_safe_no_pad(input: &str) -> Result<Vec<u8>, DecodeError> {
    decode_url_safe_no_pad_bytes(input.as_bytes())
}

pub fn decode_url_safe_no_pad_bytes(input: &[u8]) -> Result<Vec<u8>, DecodeError> {
    if input.is_empty() {
        return Ok(Vec::new());
    }
    let rem = input.len() % 4;
    if rem == 1 {
        return Err(DecodeError::InvalidLength);
    }
    let full_len = input.len() - rem;
    let out_len = (full_len / 4).saturating_mul(3)
        + match rem {
            0 => 0,
            2 => 1,
            _ => 2,
        };
    let mut out = Vec::with_capacity(out_len);
    let (quartets, _) = input[..full_len].as_chunks::<4>();
    for (qi, chunk) in quartets.iter().enumerate() {
        let d0 = URL_SAFE_DECODE[chunk[0] as usize];
        let d1 = URL_SAFE_DECODE[chunk[1] as usize];
        let d2 = URL_SAFE_DECODE[chunk[2] as usize];
        let d3 = URL_SAFE_DECODE[chunk[3] as usize];
        if (d0 | d1 | d2 | d3) >= 64 {
            let base_offset = qi * 4;
            decode_data_byte(chunk[0], &URL_SAFE_DECODE, base_offset)?;
            decode_data_byte(chunk[1], &URL_SAFE_DECODE, base_offset + 1)?;
            decode_data_byte(chunk[2], &URL_SAFE_DECODE, base_offset + 2)?;
            decode_data_byte(chunk[3], &URL_SAFE_DECODE, base_offset + 3)?;
        }
        out.extend_from_slice(&[(d0 << 2) | (d1 >> 4), (d1 << 4) | (d2 >> 2), (d2 << 6) | d3]);
    }
    match rem {
        2 => {
            let d0 = decode_data_byte(input[full_len], &URL_SAFE_DECODE, full_len)?;
            let d1 = decode_data_byte(input[full_len + 1], &URL_SAFE_DECODE, full_len + 1)?;
            if d1 & 0x0f != 0 {
                return Err(DecodeError::NonCanonicalTrailingBits);
            }
            out.push((d0 << 2) | (d1 >> 4));
        }
        3 => {
            let d0 = decode_data_byte(input[full_len], &URL_SAFE_DECODE, full_len)?;
            let d1 = decode_data_byte(input[full_len + 1], &URL_SAFE_DECODE, full_len + 1)?;
            let d2 = decode_data_byte(input[full_len + 2], &URL_SAFE_DECODE, full_len + 2)?;
            if d2 & 0x03 != 0 {
                return Err(DecodeError::NonCanonicalTrailingBits);
            }
            out.push((d0 << 2) | (d1 >> 4));
            out.push((d1 << 4) | (d2 >> 2));
        }
        _ => {}
    }
    Ok(out)
}

fn decode_data_byte(byte: u8, table: &[u8; 256], offset: usize) -> Result<u8, DecodeError> {
    let val = table[byte as usize];
    match val {
        INVALID => Err(DecodeError::InvalidByte { offset, byte }),
        PAD => Err(DecodeError::InvalidPadding),
        _ => Ok(val),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc4648_standard_test_vectors() {
        let cases = [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg=="),
            ("fooba", "Zm9vYmE="),
            ("foobar", "Zm9vYmFy"),
        ];
        for (plain, encoded) in cases {
            assert_eq!(encode_standard(plain.as_bytes()), encoded);
            assert_eq!(decode_standard(encoded).unwrap(), plain.as_bytes());
        }
    }

    #[test]
    fn url_safe_no_pad_round_trip_and_symbols() {
        let raw = [0xfb, 0xff, 0xbf, 0x00, 0x3e, 0x3f];
        let enc = encode_url_safe_no_pad(&raw);
        assert_eq!(enc, "-_-_AD4_");
        assert!(!enc.contains('+'));
        assert!(!enc.contains('/'));
        assert!(!enc.contains('='));
        assert_eq!(decode_url_safe_no_pad(&enc).unwrap(), raw);

        for sample in [b"".as_slice(), b"f", b"fo", b"foo", b"\xff\xfe\xfd\x01"] {
            let encoded = encode_url_safe_no_pad(sample);
            assert!(!encoded.contains('='));
            assert_eq!(decode_url_safe_no_pad(&encoded).unwrap(), sample);
        }
    }

    #[test]
    fn rejects_non_canonical_trailing_bits_and_bad_padding() {
        // Canonical for 0x00 is "AA==" (d1 = 0). Setting bit 0 of d1 gives "AB==".
        assert_eq!(
            decode_standard("AB=="),
            Err(DecodeError::NonCanonicalTrailingBits)
        );
        // Canonical for [0x00, 0x00] is "AAA=" (d2 = 0). Setting bit 0 of d2 gives "AAB=".
        assert_eq!(
            decode_standard("AAB="),
            Err(DecodeError::NonCanonicalTrailingBits)
        );
        assert_eq!(
            decode_url_safe_no_pad("AB"),
            Err(DecodeError::NonCanonicalTrailingBits)
        );
        assert_eq!(
            decode_url_safe_no_pad("AAB"),
            Err(DecodeError::NonCanonicalTrailingBits)
        );
        // Misplaced padding, whitespace, wrong length
        assert_eq!(decode_standard("A==="), Err(DecodeError::InvalidPadding));
        assert_eq!(decode_standard("===="), Err(DecodeError::InvalidPadding));
        assert_eq!(
            decode_standard("Zm==Zm=="),
            Err(DecodeError::InvalidPadding)
        );
        assert_eq!(decode_standard("Zm9v="), Err(DecodeError::InvalidLength));
        assert_eq!(
            decode_standard("Zm8 "),
            Err(DecodeError::InvalidByte {
                offset: 3,
                byte: b' '
            })
        );
        assert_eq!(
            decode_url_safe_no_pad("Zm8="),
            Err(DecodeError::InvalidByte {
                offset: 3,
                byte: b'='
            })
        );
        assert_eq!(decode_url_safe_no_pad("A"), Err(DecodeError::InvalidLength));
    }
}

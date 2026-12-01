use std::fmt;
use std::io;
use std::str::FromStr;

use crate::random::fill_random_bytes;

#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Uuid([u8; 16]);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UuidParseError;

impl fmt::Display for UuidParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("invalid UUID string")
    }
}

impl std::error::Error for UuidParseError {}

impl Uuid {
    pub fn try_new_v4() -> io::Result<Self> {
        let mut bytes = [0u8; 16];
        fill_random_bytes(&mut bytes)?;
        // RFC 9562 version 4 (0100xxxx) and variant 1 (10xxxxxx).
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        Ok(Self(bytes))
    }

    pub fn new_v4() -> Self {
        Self::try_new_v4().expect("OS CSPRNG unavailable for UUID v4")
    }

    pub const fn from_bytes(bytes: [u8; 16]) -> Self {
        Self(bytes)
    }

    pub const fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }

    pub fn parse_str(input: &str) -> Result<Self, UuidParseError> {
        let bytes = input.as_bytes();
        let mut out = [0u8; 16];
        match bytes.len() {
            32 => {
                for (i, slot) in out.iter_mut().enumerate() {
                    *slot = parse_hex_byte(bytes[i * 2], bytes[i * 2 + 1])?;
                }
                Ok(Self(out))
            }
            36 => {
                if bytes[8] != b'-' || bytes[13] != b'-' || bytes[18] != b'-' || bytes[23] != b'-' {
                    return Err(UuidParseError);
                }
                let mut src = 0usize;
                for (i, slot) in out.iter_mut().enumerate() {
                    if matches!(i, 4 | 6 | 8 | 10) {
                        src += 1;
                    }
                    *slot = parse_hex_byte(bytes[src], bytes[src + 1])?;
                    src += 2;
                }
                Ok(Self(out))
            }
            _ => Err(UuidParseError),
        }
    }

    pub fn simple(&self) -> Simple<'_> {
        Simple(self)
    }

    pub fn hyphenated(&self) -> Hyphenated<'_> {
        Hyphenated(self)
    }
}

pub struct Simple<'a>(&'a Uuid);
pub struct Hyphenated<'a>(&'a Uuid);

impl fmt::Display for Simple<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for &b in &self.0.0 {
            write!(f, "{b:02x}")?;
        }
        Ok(())
    }
}

impl fmt::Display for Hyphenated<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let b = &self.0.0;
        for byte in &b[0..4] {
            write!(f, "{byte:02x}")?;
        }
        f.write_str("-")?;
        for byte in &b[4..6] {
            write!(f, "{byte:02x}")?;
        }
        f.write_str("-")?;
        for byte in &b[6..8] {
            write!(f, "{byte:02x}")?;
        }
        f.write_str("-")?;
        for byte in &b[8..10] {
            write!(f, "{byte:02x}")?;
        }
        f.write_str("-")?;
        for byte in &b[10..16] {
            write!(f, "{byte:02x}")?;
        }
        Ok(())
    }
}

impl fmt::Display for Uuid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(&self.hyphenated(), f)
    }
}

impl fmt::Debug for Uuid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

impl FromStr for Uuid {
    type Err = UuidParseError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse_str(s)
    }
}

fn parse_hex_nibble(b: u8) -> Result<u8, UuidParseError> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err(UuidParseError),
    }
}

fn parse_hex_byte(hi: u8, lo: u8) -> Result<u8, UuidParseError> {
    Ok((parse_hex_nibble(hi)? << 4) | parse_hex_nibble(lo)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v4_sets_version_variant_and_formats() {
        let u = Uuid::new_v4();
        let bytes = u.as_bytes();
        assert_eq!(bytes[6] >> 4, 0x4);
        assert_eq!(bytes[8] >> 6, 0b10);

        let hyp = u.to_string();
        assert_eq!(hyp.len(), 36);
        assert_eq!(Uuid::parse_str(&hyp), Ok(u));

        let simple = u.simple().to_string();
        assert_eq!(simple.len(), 32);
        assert_eq!(Uuid::parse_str(&simple), Ok(u));
    }

    #[test]
    fn parse_str_rejects_malformed_inputs() {
        assert_eq!(Uuid::parse_str(""), Err(UuidParseError));
        assert_eq!(
            Uuid::parse_str("550e8400-e29b-41d4-a716-44665544000"),
            Err(UuidParseError)
        );
        assert_eq!(
            Uuid::parse_str("550e8400xe29b-41d4-a716-446655440000"),
            Err(UuidParseError)
        );
        assert_eq!(
            Uuid::parse_str("550e8400-e29b-41d4-a716-44665544000g"),
            Err(UuidParseError)
        );
        assert_eq!(
            Uuid::parse_str(" 550e8400-e29b-41d4-a716-446655440000"),
            Err(UuidParseError)
        );
    }
}

//! MTProto transport obfuscation ("obfuscated2"), with the optional MTProxy
//! secret, following core.telegram.org/mtproto/mtproto-transports.
//!
//! The client opens with 64 random bytes. Bytes 8..56 give the AES-256-CTR
//! key and IV for each direction (the client→server pair read forwards, the
//! server→client pair from the same bytes reversed); with an MTProxy secret
//! each key becomes `SHA-256(key ‖ secret)`. Bytes 56..60 carry the inner
//! transport tag and 60..62 the target DC (little-endian, negative for media
//! DCs). The header is then encrypted with the client→server stream and its
//! last 8 bytes replaced by the ciphertext; the same stream goes on to cover
//! every byte after it.

#[allow(deprecated)] // the cipher crate's traits, as grammers uses them
use aes::cipher::{KeyIvInit, StreamCipher};
use sha2::{Digest, Sha256};

pub type Ctr = ctr::Ctr128BE<aes::Aes256>;

/// Intermediate transport tag.
pub const TAG_INTERMEDIATE: [u8; 4] = [0xee; 4];
/// Padded intermediate transport tag.
pub const TAG_PADDED: [u8; 4] = [0xdd; 4];

const FORBIDDEN_STARTS: [[u8; 4]; 7] = [*b"HEAD", *b"POST", *b"GET ", *b"OPTI", [0x16, 0x03, 0x01, 0x02], [0xdd; 4], [0xee; 4]];

/// Header and both cipher streams for one connection.
pub struct Obfuscation {
    pub header: [u8; 64],
    /// client → server
    pub enc: Ctr,
    /// server → client
    pub dec: Ctr,
}

fn key_for(raw: &[u8], secret: Option<&[u8; 16]>) -> [u8; 32] {
    match secret {
        None => raw.try_into().unwrap(),
        Some(s) => {
            let mut h = Sha256::new();
            h.update(raw);
            h.update(s);
            h.finalize().into()
        }
    }
}

#[allow(deprecated)]
fn ctr(key: &[u8; 32], iv: &[u8]) -> Ctr {
    Ctr::new(key.into(), iv.try_into().unwrap())
}

/// Key/IV pairs from header bytes 8..56: (client→server, server→client).
fn streams(init: &[u8; 64], secret: Option<&[u8; 16]>) -> (Ctr, Ctr) {
    let fwd = &init[8..56];
    let rev: Vec<u8> = fwd.iter().rev().copied().collect();
    (ctr(&key_for(&fwd[..32], secret), &fwd[32..48]), ctr(&key_for(&rev[..32], secret), &rev[32..48]))
}

fn acceptable(init: &[u8; 64]) -> bool {
    init[0] != 0xef && init[4..8] != [0; 4] && !FORBIDDEN_STARTS.iter().any(|f| f == &init[..4])
}

/// Builds a fresh header for `tag` and `dc`.
pub fn start(tag: [u8; 4], dc: i16, secret: Option<&[u8; 16]>) -> Obfuscation {
    let mut init = [0u8; 64];
    loop {
        getrandom::fill(&mut init).expect("system random source");
        if acceptable(&init) {
            break;
        }
    }
    start_with(init, tag, dc, secret)
}

/// [`start`] with given random bytes (tests).
pub fn start_with(mut init: [u8; 64], tag: [u8; 4], dc: i16, secret: Option<&[u8; 16]>) -> Obfuscation {
    init[56..60].copy_from_slice(&tag);
    init[60..62].copy_from_slice(&dc.to_le_bytes());
    let (mut enc, dec) = streams(&init, secret);
    let mut encrypted = init;
    enc.apply_keystream(&mut encrypted);
    let mut header = init;
    header[56..64].copy_from_slice(&encrypted[56..64]);
    Obfuscation { header, enc, dec }
}

/// What a proxy or DC does with a received header: (tag, dc, client→server
/// stream, server→client stream). Used by the tests as the "server" side.
pub fn accept(header: &[u8; 64], secret: Option<&[u8; 16]>) -> ([u8; 4], i16, Ctr, Ctr) {
    let (mut c2s, s2c) = streams(header, secret);
    let mut plain = *header;
    c2s.apply_keystream(&mut plain);
    let tag = plain[56..60].try_into().unwrap();
    let dc = i16::from_le_bytes([plain[60], plain[61]]);
    (tag, dc, c2s, s2c)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_with_and_without_secret() {
        for secret in [None, Some([9u8; 16])] {
            let mut o = start(TAG_PADDED, -4, secret.as_ref());
            assert!(acceptable(&o.header), "header must not look like a known protocol");
            let (tag, dc, mut c2s, mut s2c) = accept(&o.header, secret.as_ref());
            assert_eq!(tag, TAG_PADDED);
            assert_eq!(dc, -4);
            let mut up = b"hello telegram, this is the client".to_vec();
            o.enc.apply_keystream(&mut up);
            assert_ne!(&up[..], b"hello telegram, this is the client");
            c2s.apply_keystream(&mut up);
            assert_eq!(&up[..], b"hello telegram, this is the client");
            let mut down = b"and this is the server".to_vec();
            s2c.apply_keystream(&mut down);
            o.dec.apply_keystream(&mut down);
            assert_eq!(&down[..], b"and this is the server");
        }
    }

    #[test]
    fn wrong_secret_does_not_decode() {
        let o = start(TAG_INTERMEDIATE, 2, Some(&[1; 16]));
        let (tag, dc, _, _) = accept(&o.header, Some(&[2; 16]));
        assert!(tag != TAG_INTERMEDIATE || dc != 2);
    }

    #[test]
    fn header_plain_part_is_untouched() {
        let init = [0x42u8; 64];
        let o = start_with(init, TAG_INTERMEDIATE, 1, None);
        assert_eq!(&o.header[..56], &init[..56]);
        assert_ne!(&o.header[56..60], &TAG_INTERMEDIATE);
    }

    #[test]
    fn forbidden_starts_are_rejected() {
        let mut init = [1u8; 64];
        init[..4].copy_from_slice(b"POST");
        assert!(!acceptable(&init));
        init[..4].copy_from_slice(&[0xef, 1, 1, 1]);
        assert!(!acceptable(&init));
        init[..4].copy_from_slice(&[1, 1, 1, 1]);
        init[4..8].copy_from_slice(&[0; 4]);
        assert!(!acceptable(&init));
    }
}

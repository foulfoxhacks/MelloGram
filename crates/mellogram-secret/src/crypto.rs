//! MTProto 2.0 end-to-end encryption for secret chats
//! (core.telegram.org/api/end-to-end, "Sending/receiving a message").
//!
//! Every check fails closed: a wrong fingerprint, a msg_key that does not match
//! the decrypted data, or a length/padding outside the spec rejects the whole
//! message, and nothing about the plaintext is returned.

use sha1::Sha1;
use sha2::{Digest, Sha256};
use zeroize::{Zeroize, Zeroizing};

use crate::{random_bytes, Error, Result};

/// A 256-byte shared secret, wiped on drop.
#[derive(Clone)]
pub struct SharedKey(Box<[u8; 256]>);

impl SharedKey {
    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        let arr: [u8; 256] = bytes.try_into().map_err(|_| Error::Crypto("a shared key is 256 bytes".into()))?;
        Ok(Self(Box::new(arr)))
    }
    pub fn as_bytes(&self) -> &[u8; 256] {
        &self.0
    }
    /// Last 64 bits of SHA1(key), little-endian, as Telegram computes it
    /// (SHA1 even under MTProto 2.0).
    pub fn fingerprint(&self) -> i64 {
        let d = Sha1::digest(&self.0[..]);
        i64::from_le_bytes(d[12..20].try_into().unwrap())
    }
}

impl Drop for SharedKey {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl std::fmt::Debug for SharedKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SharedKey({:016x})", self.fingerprint())
    }
}

impl serde::Serialize for SharedKey {
    fn serialize<S: serde::Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        s.serialize_bytes(&self.0[..])
    }
}

impl<'de> serde::Deserialize<'de> for SharedKey {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        let v = Zeroizing::new(<Vec<u8>>::deserialize(d)?);
        SharedKey::from_bytes(&v).map_err(serde::de::Error::custom)
    }
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// x = 0 for messages sent by the chat's originator, 8 for the other way.
pub fn x_for(sender_is_originator: bool) -> usize {
    if sender_is_originator {
        0
    } else {
        8
    }
}

pub fn msg_key_v2(key: &SharedKey, x: usize, plaintext_padded: &[u8]) -> [u8; 16] {
    let k = key.as_bytes();
    let large = Sha256::new().chain_update(&k[88 + x..120 + x]).chain_update(plaintext_padded).finalize();
    large[8..24].try_into().unwrap()
}

fn kdf_v2(key: &SharedKey, msg_key: &[u8; 16], x: usize) -> (Zeroizing<[u8; 32]>, Zeroizing<[u8; 32]>) {
    let k = key.as_bytes();
    let a = Sha256::new().chain_update(msg_key).chain_update(&k[x..x + 36]).finalize();
    let b = Sha256::new().chain_update(&k[40 + x..76 + x]).chain_update(msg_key).finalize();
    let mut aes_key = Zeroizing::new([0u8; 32]);
    let mut aes_iv = Zeroizing::new([0u8; 32]);
    aes_key[..8].copy_from_slice(&a[..8]);
    aes_key[8..24].copy_from_slice(&b[8..24]);
    aes_key[24..].copy_from_slice(&a[24..32]);
    aes_iv[..8].copy_from_slice(&b[..8]);
    aes_iv[8..24].copy_from_slice(&a[8..24]);
    aes_iv[24..].copy_from_slice(&b[24..32]);
    (aes_key, aes_iv)
}

/// MTProto 1.0 key derivation (legacy; x is 0 in secret chats).
fn kdf_v1(key: &SharedKey, msg_key: &[u8; 16]) -> (Zeroizing<[u8; 32]>, Zeroizing<[u8; 32]>) {
    let k = key.as_bytes();
    let a = Sha1::new().chain_update(msg_key).chain_update(&k[0..32]).finalize();
    let b = Sha1::new().chain_update(&k[32..48]).chain_update(msg_key).chain_update(&k[48..64]).finalize();
    let c = Sha1::new().chain_update(&k[64..96]).chain_update(msg_key).finalize();
    let d = Sha1::new().chain_update(msg_key).chain_update(&k[96..128]).finalize();
    let mut aes_key = Zeroizing::new([0u8; 32]);
    let mut aes_iv = Zeroizing::new([0u8; 32]);
    aes_key[..8].copy_from_slice(&a[..8]);
    aes_key[8..20].copy_from_slice(&b[8..20]);
    aes_key[20..].copy_from_slice(&c[4..16]);
    aes_iv[..12].copy_from_slice(&a[8..20]);
    aes_iv[12..20].copy_from_slice(&b[..8]);
    aes_iv[20..24].copy_from_slice(&c[16..20]);
    aes_iv[24..].copy_from_slice(&d[..8]);
    (aes_key, aes_iv)
}

/// Random padding length: 12..=1024 bytes, making `4 + len + pad` a multiple of 16.
fn padding_len(payload_len: usize) -> usize {
    let base = 12 + (16 - (4 + payload_len + 12) % 16) % 16;
    let extra_blocks = (1024 - base) / 16;
    let mut r = [0u8; 1];
    let _ = getrandom::fill(&mut r);
    // A little random length hiding (0..=15 extra blocks), never past 1024.
    base + 16 * (r[0] as usize % 16).min(extra_blocks)
}

/// Encrypts a serialised `decryptedMessageLayer` for sending:
/// `key_fingerprint ‖ msg_key ‖ AES-IGE(length ‖ payload ‖ padding)`.
pub fn encrypt(key: &SharedKey, sender_is_originator: bool, payload: &[u8]) -> Result<Vec<u8>> {
    let len = u32::try_from(payload.len()).map_err(|_| Error::Crypto("message too large".into()))?;
    let pad = padding_len(payload.len());
    let mut plain = Zeroizing::new(Vec::with_capacity(4 + payload.len() + pad));
    plain.extend_from_slice(&len.to_le_bytes());
    plain.extend_from_slice(payload);
    plain.extend_from_slice(&random_bytes(pad)?);
    debug_assert_eq!(plain.len() % 16, 0);
    let x = x_for(sender_is_originator);
    let msg_key = msg_key_v2(key, x, &plain);
    let (aes_key, aes_iv) = kdf_v2(key, &msg_key, x);
    let mut body = plain.to_vec();
    grammers_crypto::aes::ige_encrypt(&mut body, &aes_key, &aes_iv);
    let mut out = Vec::with_capacity(24 + body.len());
    out.extend_from_slice(&key.fingerprint().to_le_bytes());
    out.extend_from_slice(&msg_key);
    out.extend_from_slice(&body);
    Ok(out)
}

/// Fingerprint an encrypted message claims (its first 8 bytes).
pub fn message_fingerprint(data: &[u8]) -> Option<i64> {
    Some(i64::from_le_bytes(data.get(..8)?.try_into().ok()?))
}

/// Which MTProto version decrypted a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Version {
    V1,
    V2,
}

/// Decrypts a message, returning the inner payload. `allow_v1` permits the
/// legacy MTProto 1.0 scheme, which the spec allows only while the peer's
/// layer is below 73; MTProto 2.0 is always tried first.
pub fn decrypt(key: &SharedKey, sender_is_originator: bool, data: &[u8], allow_v1: bool) -> Result<(Zeroizing<Vec<u8>>, Version)> {
    if data.len() < 24 + 16 || !(data.len() - 24).is_multiple_of(16) {
        return Err(Error::Crypto("encrypted message has an invalid length".into()));
    }
    if message_fingerprint(data) != Some(key.fingerprint()) {
        return Err(Error::Crypto("message was encrypted with an unknown key".into()));
    }
    let msg_key: [u8; 16] = data[8..24].try_into().unwrap();
    let body = &data[24..];

    let x = x_for(sender_is_originator);
    let (aes_key, aes_iv) = kdf_v2(key, &msg_key, x);
    let mut plain = Zeroizing::new(body.to_vec());
    grammers_crypto::aes::ige_decrypt(&mut plain, &aes_key, &aes_iv);
    if ct_eq(&msg_key_v2(key, x, &plain), &msg_key) {
        let len = u32::from_le_bytes(plain[..4].try_into().unwrap()) as usize;
        let pad = plain.len().checked_sub(4 + len).ok_or_else(|| Error::Crypto("length field exceeds the message".into()))?;
        if !(12..=1024).contains(&pad) || !len.is_multiple_of(4) {
            return Err(Error::Crypto("padding outside 12..1024 bytes".into()));
        }
        return Ok((Zeroizing::new(plain[4..4 + len].to_vec()), Version::V2));
    }
    if allow_v1 {
        let (aes_key, aes_iv) = kdf_v1(key, &msg_key);
        let mut plain = Zeroizing::new(body.to_vec());
        grammers_crypto::aes::ige_decrypt(&mut plain, &aes_key, &aes_iv);
        let len = u32::from_le_bytes(plain[..4].try_into().unwrap()) as usize;
        if len.is_multiple_of(4) && 4 + len <= plain.len() && plain.len() - (4 + len) < 16 {
            let digest = Sha1::digest(&plain[..4 + len]);
            if ct_eq(&digest[4..20], &msg_key) {
                return Ok((Zeroizing::new(plain[4..4 + len].to_vec()), Version::V1));
            }
        }
    }
    Err(Error::Crypto("msg_key does not match: message rejected".into()))
}

/// Legacy MTProto 1.0 encryption, only for tests of the receive path.
#[cfg(test)]
pub(crate) fn encrypt_v1(key: &SharedKey, payload: &[u8]) -> Vec<u8> {
    let mut plain = Vec::new();
    plain.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    plain.extend_from_slice(payload);
    let digest = Sha1::digest(&plain);
    let msg_key: [u8; 16] = digest[4..20].try_into().unwrap();
    while plain.len() % 16 != 0 {
        plain.push(0x11);
    }
    let (aes_key, aes_iv) = kdf_v1(key, &msg_key);
    grammers_crypto::aes::ige_encrypt(&mut plain, &aes_key, &aes_iv);
    let mut out = key.fingerprint().to_le_bytes().to_vec();
    out.extend_from_slice(&msg_key);
    out.extend_from_slice(&plain);
    out
}

// ---- files ----------------------------------------------------------------------------------

/// Key material for one encrypted file (fresh random 256-bit key and IV).
pub struct FileSecret {
    pub key: Zeroizing<[u8; 32]>,
    pub iv: Zeroizing<[u8; 32]>,
}

impl FileSecret {
    pub fn generate() -> Result<Self> {
        let mut key = Zeroizing::new([0u8; 32]);
        let mut iv = Zeroizing::new([0u8; 32]);
        getrandom::fill(&mut key[..]).map_err(|e| Error::Crypto(e.to_string()))?;
        getrandom::fill(&mut iv[..]).map_err(|e| Error::Crypto(e.to_string()))?;
        Ok(Self { key, iv })
    }

    pub fn from_parts(key: &[u8], iv: &[u8]) -> Result<Self> {
        let k: [u8; 32] = key.try_into().map_err(|_| Error::Crypto("file key must be 32 bytes".into()))?;
        let i: [u8; 32] = iv.try_into().map_err(|_| Error::Crypto("file iv must be 32 bytes".into()))?;
        Ok(Self { key: Zeroizing::new(k), iv: Zeroizing::new(i) })
    }

    /// `md5(key + iv)`, first 4 bytes XOR next 4, as a little-endian int.
    pub fn fingerprint(&self) -> i32 {
        let mut ctx = md5::Context::new();
        ctx.consume(&self.key[..]);
        ctx.consume(&self.iv[..]);
        let d = ctx.finalize();
        let mut out = [0u8; 4];
        for i in 0..4 {
            out[i] = d[i] ^ d[i + 4];
        }
        i32::from_le_bytes(out)
    }

    /// Encrypts file contents, padding with random bytes to a 16-byte multiple.
    pub fn encrypt(&self, data: &[u8]) -> Result<Vec<u8>> {
        let mut buf = data.to_vec();
        let pad = (16 - buf.len() % 16) % 16;
        buf.extend_from_slice(&random_bytes(pad)?);
        grammers_crypto::aes::ige_encrypt(&mut buf, &self.key, &self.iv);
        Ok(buf)
    }

    /// Decrypts a downloaded file and cuts it to the size the message stated.
    pub fn decrypt(&self, data: &[u8], size: u64) -> Result<Vec<u8>> {
        if !data.len().is_multiple_of(16) || (data.len() as u64) < size || (data.len() as u64) >= size + 16 + 16 * 1024 {
            return Err(Error::Crypto("encrypted file has an unexpected size".into()));
        }
        let mut buf = data.to_vec();
        grammers_crypto::aes::ige_decrypt(&mut buf, &self.key, &self.iv);
        buf.truncate(size as usize);
        Ok(buf)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(seed: u8) -> SharedKey {
        let mut k = [0u8; 256];
        for (i, b) in k.iter_mut().enumerate() {
            *b = (i as u8).wrapping_mul(31).wrapping_add(seed);
        }
        SharedKey::from_bytes(&k).unwrap()
    }

    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    #[test]
    fn aes_ige_chains_forward_and_round_trips() {
        // IGE: a ciphertext block depends on every earlier plaintext block and
        // none of the later ones.
        let k: [u8; 32] = unhex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f").try_into().unwrap();
        let iv = [0x5au8; 32];
        let plain: Vec<u8> = (0..48u8).collect();
        let mut c1 = plain.clone();
        grammers_crypto::aes::ige_encrypt(&mut c1, &k, &iv);
        let mut changed = plain.clone();
        changed[20] ^= 1;
        let mut c2 = changed.clone();
        grammers_crypto::aes::ige_encrypt(&mut c2, &k, &iv);
        assert_eq!(c1[..16], c2[..16]);
        assert_ne!(c1[16..32], c2[16..32]);
        assert_ne!(c1[32..], c2[32..]);
        grammers_crypto::aes::ige_decrypt(&mut c1, &k, &iv);
        assert_eq!(c1, plain);
    }

    #[test]
    fn kdf_follows_the_spec_layout() {
        // Recompute aes_key / aes_iv from the spec formulas independently.
        let k = key(3);
        let msg_key = [0x42u8; 16];
        for x in [0usize, 8] {
            let a = Sha256::digest([&msg_key[..], &k.as_bytes()[x..x + 36]].concat());
            let b = Sha256::digest([&k.as_bytes()[40 + x..76 + x], &msg_key[..]].concat());
            let want_key = [&a[0..8], &b[8..24], &a[24..32]].concat();
            let want_iv = [&b[0..8], &a[8..24], &b[24..32]].concat();
            let (gk, gi) = kdf_v2(&k, &msg_key, x);
            assert_eq!(&gk[..], &want_key[..]);
            assert_eq!(&gi[..], &want_iv[..]);
        }
    }

    #[test]
    fn round_trip_in_both_directions_and_x_matters() {
        let k = key(1);
        let payload = b"0123456789abcdef0123".to_vec(); // 20 bytes, multiple of 4
        for originator in [true, false] {
            let ct = encrypt(&k, originator, &payload).unwrap();
            assert_eq!((ct.len() - 24) % 16, 0);
            let (pt, v) = decrypt(&k, originator, &ct, false).unwrap();
            assert_eq!(&pt[..], &payload[..]);
            assert_eq!(v, Version::V2);
            // The other direction's x must not decrypt it.
            assert!(decrypt(&k, !originator, &ct, false).is_err());
        }
    }

    #[test]
    fn padding_always_in_range() {
        for len in (0..200).step_by(4) {
            for _ in 0..8 {
                let p = padding_len(len);
                assert!((12..=1024).contains(&p), "{p}");
                assert_eq!((4 + len + p) % 16, 0);
            }
        }
    }

    #[test]
    fn tampering_fails_closed() {
        let k = key(2);
        let ct = encrypt(&k, true, &[1, 2, 3, 4]).unwrap();
        // Flip one bit in every position after the fingerprint.
        for i in 8..ct.len() {
            let mut bad = ct.clone();
            bad[i] ^= 0x01;
            assert!(decrypt(&k, true, &bad, false).is_err(), "byte {i}");
        }
        // Wrong key fingerprint.
        assert!(decrypt(&key(9), true, &ct, false).is_err());
        // Truncated / misaligned.
        assert!(decrypt(&k, true, &ct[..ct.len() - 1], false).is_err());
        assert!(decrypt(&k, true, &ct[..30], false).is_err());
    }

    #[test]
    fn crafted_length_field_is_rejected_even_with_valid_msg_key() {
        // Build a plaintext whose length field claims more than is there, and
        // give it a correct msg_key: decrypt must still refuse it.
        let k = key(4);
        let mut plain = vec![0u8; 32];
        plain[..4].copy_from_slice(&100u32.to_le_bytes());
        let x = x_for(true);
        let mk = msg_key_v2(&k, x, &plain);
        let (ak, ai) = kdf_v2(&k, &mk, x);
        grammers_crypto::aes::ige_encrypt(&mut plain, &ak, &ai);
        let mut ct = k.fingerprint().to_le_bytes().to_vec();
        ct.extend_from_slice(&mk);
        ct.extend_from_slice(&plain);
        assert!(decrypt(&k, true, &ct, false).is_err());
        // And a too-short padding (4 bytes) is refused.
        let mut plain = vec![0u8; 32];
        plain[..4].copy_from_slice(&24u32.to_le_bytes());
        let mk = msg_key_v2(&k, x, &plain);
        let (ak, ai) = kdf_v2(&k, &mk, x);
        grammers_crypto::aes::ige_encrypt(&mut plain, &ak, &ai);
        let mut ct = k.fingerprint().to_le_bytes().to_vec();
        ct.extend_from_slice(&mk);
        ct.extend_from_slice(&plain);
        assert!(decrypt(&k, true, &ct, false).is_err());
    }

    #[test]
    fn legacy_v1_only_when_allowed() {
        let k = key(5);
        let ct = encrypt_v1(&k, &[9, 9, 9, 9, 8, 8, 8, 8]);
        assert!(decrypt(&k, false, &ct, false).is_err());
        let (pt, v) = decrypt(&k, false, &ct, true).unwrap();
        assert_eq!(&pt[..], &[9, 9, 9, 9, 8, 8, 8, 8]);
        assert_eq!(v, Version::V1);
    }

    #[test]
    fn fingerprint_is_low_64_bits_of_sha1() {
        let k = key(6);
        let d = Sha1::digest(&k.as_bytes()[..]);
        assert_eq!(k.fingerprint().to_le_bytes(), d[12..20]);
    }

    #[test]
    fn file_encryption_round_trips_and_fingerprint_formula() {
        let f = FileSecret::from_parts(&[1u8; 32], &[2u8; 32]).unwrap();
        let d = md5::compute([[1u8; 32], [2u8; 32]].concat());
        let want = i32::from_le_bytes([d[0] ^ d[4], d[1] ^ d[5], d[2] ^ d[6], d[3] ^ d[7]]);
        assert_eq!(f.fingerprint(), want);
        let data: Vec<u8> = (0..1000u32).map(|i| i as u8).collect();
        let ct = f.encrypt(&data).unwrap();
        assert_eq!(ct.len() % 16, 0);
        assert_ne!(&ct[..16], &data[..16]);
        assert_eq!(f.decrypt(&ct, 1000).unwrap(), data);
        assert!(f.decrypt(&ct, 2000).is_err());
        assert!(f.decrypt(&ct[..ct.len() - 1], 999).is_err());
    }

    #[test]
    fn shared_key_serde_round_trip() {
        let k = key(7);
        let json = serde_json::to_string(&k).unwrap();
        let back: SharedKey = serde_json::from_str(&json).unwrap();
        assert_eq!(back.as_bytes(), k.as_bytes());
        assert!(serde_json::from_str::<SharedKey>("[1,2,3]").is_err());
    }
}

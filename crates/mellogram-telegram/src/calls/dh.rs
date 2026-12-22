//! Diffie-Hellman for one-to-one calls, as the public spec describes it
//! (core.telegram.org/api/end-to-end/voice-calls):
//!
//! * the caller picks `a`, sends `g_a_hash = SHA256(g_a)`;
//! * the callee picks `b`, sends `g_b`;
//! * the caller checks `g_b`, sends `g_a` with `key_fingerprint`;
//! * the callee checks `SHA256(g_a)` against the hash it got first, so neither
//!   side can choose its value after seeing the other's.
//!
//! `key = pow(g_ab) mod p` as 256 big-endian bytes; the fingerprint is the low
//! 64 bits of `SHA1(key)` (bytes 12..20, little endian), as for MTProto auth
//! keys.

use num_bigint::BigUint;
use sha1::{Digest as _, Sha1};
use sha2::Sha256;

pub const KEY_LEN: usize = 256;

/// Validated `messages.dhConfig` parameters.
#[derive(Clone, Debug)]
pub struct DhParams {
    pub g: u32,
    pub p: BigUint,
    pub version: i32,
}

#[derive(Debug, PartialEq, Eq)]
pub enum DhError {
    BadPrime,
    BadGenerator,
    BadPublicValue,
    HashMismatch,
    FingerprintMismatch,
    NoRandomness,
}

impl std::fmt::Display for DhError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::BadPrime => "Telegram sent an unsafe Diffie-Hellman prime",
            Self::BadGenerator => "Telegram sent an unsupported Diffie-Hellman generator",
            Self::BadPublicValue => "the other side's key share failed the safety checks",
            Self::HashMismatch => "the other side's key share does not match the hash it committed to",
            Self::FingerprintMismatch => "the key fingerprints do not match",
            Self::NoRandomness => "the system random number generator is unavailable",
        })
    }
}

impl DhParams {
    /// Checks the prime's size and the generator's residue class. `safe`:
    /// also run the (slow) safe-prime test; the caller caches the result by
    /// `version`, so it runs once per config.
    pub fn new(g: i32, p: &[u8], version: i32, safe: bool) -> Result<Self, DhError> {
        let prime = BigUint::from_bytes_be(p);
        if prime.bits() != 2048 {
            return Err(DhError::BadPrime);
        }
        if !(2..=7).contains(&g) {
            return Err(DhError::BadGenerator);
        }
        if safe {
            match grammers_crypto::check_dh_prime(&prime, g) {
                Ok(true) => {}
                Ok(false) => return Err(DhError::BadPrime),
                Err(_) => return Err(DhError::NoRandomness),
            }
        }
        Ok(Self { g: g as u32, p: prime, version })
    }

    /// `1 < v < p - 1`, and `2^(2048-64) < v < p - 2^(2048-64)` as the spec
    /// recommends.
    pub fn valid_public(&self, v: &[u8]) -> bool {
        if v.len() > KEY_LEN || v.is_empty() {
            return false;
        }
        let v = BigUint::from_bytes_be(v);
        let margin = BigUint::from(1u8) << (2048 - 64);
        let one = BigUint::from(1u8);
        v > one && v < &self.p - &one && v > margin && v < &self.p - &margin
    }

    /// A new secret exponent: local randomness XOR the server's `random`
    /// (the spec asks for both, so a weak local generator alone cannot leak
    /// the key), regenerated until `g^x` passes the range checks.
    pub fn new_secret(&self, server_random: &[u8]) -> Result<([u8; KEY_LEN], [u8; KEY_LEN]), DhError> {
        for _ in 0..16 {
            let mut secret = [0u8; KEY_LEN];
            getrandom::fill(&mut secret).map_err(|_| DhError::NoRandomness)?;
            if !server_random.is_empty() {
                for (i, b) in secret.iter_mut().enumerate() {
                    *b ^= server_random[i % server_random.len()];
                }
            }
            let public = self.public_value(&secret);
            if self.valid_public(&public) {
                return Ok((secret, public));
            }
        }
        Err(DhError::BadPublicValue)
    }

    pub fn public_value(&self, secret: &[u8]) -> [u8; KEY_LEN] {
        pad(&BigUint::from(self.g).modpow(&BigUint::from_bytes_be(secret), &self.p))
    }

    /// The shared key from the other side's public value and our secret.
    pub fn shared_key(&self, other: &[u8], secret: &[u8]) -> Result<[u8; KEY_LEN], DhError> {
        if !self.valid_public(other) {
            return Err(DhError::BadPublicValue);
        }
        Ok(pad(&BigUint::from_bytes_be(other).modpow(&BigUint::from_bytes_be(secret), &self.p)))
    }
}

fn pad(n: &BigUint) -> [u8; KEY_LEN] {
    let bytes = n.to_bytes_be();
    let mut out = [0u8; KEY_LEN];
    // Values are always below p (2048 bits), so this never truncates.
    out[KEY_LEN - bytes.len().min(KEY_LEN)..].copy_from_slice(&bytes[bytes.len().saturating_sub(KEY_LEN)..]);
    out
}

pub fn g_a_hash(g_a: &[u8]) -> [u8; 32] {
    Sha256::digest(g_a).into()
}

/// Low 64 bits of SHA1(key), as Telegram's `key_fingerprint`.
pub fn key_fingerprint(key: &[u8]) -> i64 {
    let sha: [u8; 20] = Sha1::digest(key).into();
    i64::from_le_bytes(sha[12..20].try_into().unwrap())
}

/// Callee side, once the caller revealed `g_a`: the hash must match the one
/// committed to in `phoneCallRequested`, and the fingerprint the caller sent
/// must match the key we derive.
pub fn finish_callee(params: &DhParams, g_a: &[u8], committed_hash: &[u8], secret_b: &[u8], fingerprint: i64) -> Result<[u8; KEY_LEN], DhError> {
    if g_a_hash(g_a).as_slice() != committed_hash {
        return Err(DhError::HashMismatch);
    }
    let key = params.shared_key(g_a, secret_b)?;
    if key_fingerprint(&key) != fingerprint {
        return Err(DhError::FingerprintMismatch);
    }
    Ok(key)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// The 2048-bit safe prime Telegram serves in `messages.dhConfig` (g = 3),
    /// published in the MTProto documentation.
    pub(crate) const TELEGRAM_PRIME: &str = "c71caeb9c6b1c9048e6c522f70f13f73980d40238e3e21c14934d037563d930f48198a0aa7c14058229493d22530f4dbfa336f6e0ac925139543aed44cce7c3720fd51f69458705ac68cd4fe6b6b13abdc9746512969328454f18faf8c595f642477fe96bb2a941d5bcd1d4ac8cc49880708fa9b378e3c4f3a9060bee67cf9a4a4a695811051907e162753b56b0f6b410dba74d8a84b2a14b3144e0ef1284754fd17ed950d5965b4b9dd46582db1178d169c6bc465b0d6ff9ca3928fef5b9ae4e418fc15e83ebea0f87fa9ff5eed70050ded2849f47bf959d956850ce929851f0d8115f635b105ee2e4e15d04b2454bf6f4fadf034b10403119cd8e3b92fcc5b";

    pub(crate) fn unhex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    pub(crate) fn params() -> DhParams {
        DhParams::new(3, &unhex(TELEGRAM_PRIME), 1, false).unwrap()
    }

    #[test]
    fn both_sides_derive_the_same_key_and_fingerprint() {
        let p = params();
        let (a, g_a) = p.new_secret(&[7u8; 256]).unwrap();
        let (b, g_b) = p.new_secret(&[]).unwrap();
        let caller_key = p.shared_key(&g_b, &a).unwrap();
        let fp = key_fingerprint(&caller_key);
        let callee_key = finish_callee(&p, &g_a, &g_a_hash(&g_a), &b, fp).unwrap();
        assert_eq!(caller_key, callee_key);
        assert_ne!(a, b);
    }

    #[test]
    fn callee_rejects_a_changed_g_a_or_fingerprint() {
        let p = params();
        let (a, g_a) = p.new_secret(&[]).unwrap();
        let (b, g_b) = p.new_secret(&[]).unwrap();
        let fp = key_fingerprint(&p.shared_key(&g_b, &a).unwrap());
        let (_, other) = p.new_secret(&[]).unwrap();
        assert_eq!(finish_callee(&p, &other, &g_a_hash(&g_a), &b, fp), Err(DhError::HashMismatch));
        assert_eq!(finish_callee(&p, &g_a, &g_a_hash(&g_a), &b, fp ^ 1), Err(DhError::FingerprintMismatch));
    }

    #[test]
    fn small_and_large_public_values_are_refused() {
        let p = params();
        assert!(!p.valid_public(&[]));
        assert!(!p.valid_public(&[1]));
        assert!(!p.valid_public(&[2]));
        let mut near_p = unhex(TELEGRAM_PRIME);
        *near_p.last_mut().unwrap() -= 1; // p - 1
        assert!(!p.valid_public(&near_p));
        assert!(!p.valid_public(&[0xff; 257]));
        assert!(p.shared_key(&[2], &[1; 256]).is_err());
        let mut mid = vec![0u8; 256];
        mid[0] = 0x40;
        assert!(p.valid_public(&mid));
    }

    #[test]
    fn rejects_wrong_sized_primes_and_generators() {
        assert_eq!(DhParams::new(3, &[0xff; 128], 1, false).unwrap_err(), DhError::BadPrime);
        assert_eq!(DhParams::new(9, &unhex(TELEGRAM_PRIME), 1, false).unwrap_err(), DhError::BadGenerator);
    }

    #[test]
    fn the_published_prime_passes_the_safe_prime_test() {
        assert!(DhParams::new(3, &unhex(TELEGRAM_PRIME), 1, true).is_ok());
    }

    #[test]
    fn fingerprint_is_low_64_bits_of_sha1_little_endian() {
        // SHA1 of 256 zero bytes is b376885ac8452b6cbf9ced81b1080bfd570d9b91,
        // so bytes 12..20 are b1 08 0b fd 57 0d 9b 91.
        assert_eq!(key_fingerprint(&[0u8; 256]), i64::from_le_bytes([0xb1, 0x08, 0x0b, 0xfd, 0x57, 0x0d, 0x9b, 0x91]));
    }

    #[test]
    fn keys_are_left_padded_to_256_bytes() {
        let p = params();
        let k = p.public_value(&[0, 0, 1]); // 3^1
        assert_eq!(k[255], 3);
        assert!(k[..255].iter().all(|b| *b == 0));
    }
}

//! Diffie-Hellman for secret chats (core.telegram.org/api/end-to-end,
//! "Key generation" and "Sending a request"): checks on Telegram's `p`/`g`,
//! the range checks on `g_a`/`g_b`, key computation and key visualisation.

use num_bigint::BigUint;
use sha1::Sha1;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::crypto::SharedKey;
use crate::{random_bytes, Error, Result};

/// A `messages.dhConfig` whose prime and generator passed every check.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DhConfig {
    pub g: i32,
    pub p: Vec<u8>,
    pub version: i32,
}

impl DhConfig {
    /// Validates `p` (a safe 2048-bit prime) and `g` (generating the
    /// subgroup of order (p-1)/2). The safe-prime test is expensive: callers
    /// cache the validated config by `version`.
    pub fn validate(g: i32, p: &[u8], version: i32) -> Result<Self> {
        if p.len() != 256 || p[0] & 0x80 == 0 {
            return Err(Error::Dh("prime is not 2048 bits".into()));
        }
        let prime = BigUint::from_bytes_be(p);
        match grammers_crypto::check_dh_prime(&prime, g) {
            Ok(true) => Ok(Self { g, p: p.to_vec(), version }),
            Ok(false) => Err(Error::Dh("Telegram's DH prime or generator failed validation".into())),
            Err(e) => Err(Error::Dh(format!("could not test the DH prime: {e}"))),
        }
    }

    fn prime(&self) -> BigUint {
        BigUint::from_bytes_be(&self.p)
    }
}

/// `1 < v < p-1` and `2^{2048-64} <= v <= p - 2^{2048-64}`.
pub fn check_public(value: &[u8], p: &[u8]) -> Result<()> {
    let p = BigUint::from_bytes_be(p);
    let v = BigUint::from_bytes_be(value);
    let one = BigUint::from(1u8);
    if v <= one || v >= &p - &one {
        return Err(Error::Dh("public value outside 1 < v < p-1".into()));
    }
    let bound = BigUint::from(1u8) << (2048 - 64);
    if v < bound || v > &p - &bound {
        return Err(Error::Dh("public value outside the safe range".into()));
    }
    Ok(())
}

fn to_256(v: &BigUint) -> Result<Zeroizing<Vec<u8>>> {
    let b = Zeroizing::new(v.to_bytes_be());
    if b.len() > 256 {
        return Err(Error::Dh("value longer than 256 bytes".into()));
    }
    let mut out = Zeroizing::new(vec![0u8; 256 - b.len()]);
    out.extend_from_slice(&b);
    Ok(out)
}

/// Our half of an exchange: the secret exponent (wiped on drop) and `g^a`.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct KeyPair {
    secret: SharedKey,
    pub public: Vec<u8>,
}

impl std::fmt::Debug for KeyPair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("KeyPair(..)")
    }
}

impl KeyPair {
    /// `a` = 256 local random bytes XOR the server's `random` (as the spec
    /// suggests, so a weak local RNG alone cannot weaken the key); retried
    /// until `g^a` passes the range checks.
    pub fn generate(cfg: &DhConfig, server_random: &[u8]) -> Result<Self> {
        let p = cfg.prime();
        let g = BigUint::from(u32::try_from(cfg.g).map_err(|_| Error::Dh("bad generator".into()))?);
        for _ in 0..8 {
            let mut a = Zeroizing::new(random_bytes(256)?);
            for (i, b) in a.iter_mut().enumerate() {
                *b ^= server_random.get(i).copied().unwrap_or(0);
            }
            let exp = BigUint::from_bytes_be(&a);
            let public = to_256(&g.modpow(&exp, &p))?;
            if check_public(&public, &cfg.p).is_ok() {
                return Ok(Self { secret: SharedKey::from_bytes(&a)?, public: public.to_vec() });
            }
        }
        Err(Error::Dh("could not generate a valid key".into()))
    }

    /// `key = other^a mod p`, padded to 256 bytes, after checking `other`.
    pub fn compute(&self, other: &[u8], cfg: &DhConfig) -> Result<SharedKey> {
        check_public(other, &cfg.p)?;
        let exp = BigUint::from_bytes_be(self.secret.as_bytes());
        let shared = BigUint::from_bytes_be(other).modpow(&exp, &cfg.prime());
        SharedKey::from_bytes(&to_256(&shared)?)
    }

    #[cfg(test)]
    pub(crate) fn from_secret(secret: &[u8], cfg: &DhConfig) -> Self {
        let p = cfg.prime();
        let public = to_256(&BigUint::from(cfg.g as u32).modpow(&BigUint::from_bytes_be(secret), &p)).unwrap();
        Self { secret: SharedKey::from_bytes(secret).unwrap(), public: public.to_vec() }
    }
}

/// The key visualisation: first 128 bits of SHA1(initial key) followed by
/// the first 160 bits of SHA256(key in use when the chat reached layer 46).
pub fn visualization(initial: &SharedKey, layer46: &SharedKey) -> [u8; 36] {
    let mut out = [0u8; 36];
    out[..16].copy_from_slice(&Sha1::digest(&initial.as_bytes()[..])[..16]);
    out[16..].copy_from_slice(&Sha256::digest(&layer46.as_bytes()[..])[..20]);
    out
}

/// The visualisation as a 12×12 grid of 2-bit colour indices (row-major),
/// read most significant bits first, the way official apps draw it.
pub fn visualization_grid(vis: &[u8; 36]) -> Vec<u8> {
    let mut cells = Vec::with_capacity(144);
    for byte in vis {
        for shift in [6, 4, 2, 0] {
            cells.push((byte >> shift) & 3);
        }
    }
    cells
}

/// The visualisation as hex, in groups of 4 characters, for reading aloud.
pub fn visualization_hex(vis: &[u8; 36]) -> String {
    let hex: String = vis.iter().map(|b| format!("{b:02x}")).collect();
    hex.as_bytes().chunks(8).map(|c| std::str::from_utf8(c).unwrap()).collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// RFC 3526 group 14 (2048-bit MODP): a known safe prime with g = 2
    /// (p ≡ 7 mod 8 holds for it).
    pub(crate) const RFC3526_2048: &str = "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3BE39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA051015728E5A8AACAA68FFFFFFFFFFFFFFFF";

    pub(crate) fn test_config() -> DhConfig {
        let p: Vec<u8> = (0..RFC3526_2048.len()).step_by(2).map(|i| u8::from_str_radix(&RFC3526_2048[i..i + 2], 16).unwrap()).collect();
        // Skip the safe-prime test here (it is exercised once in its own test).
        DhConfig { g: 2, p, version: 1 }
    }

    #[test]
    fn known_safe_prime_validates_and_bad_ones_do_not() {
        let cfg = test_config();
        assert!(DhConfig::validate(2, &cfg.p, 1).is_ok());
        // p mod 3 == 2 does not hold for group 14 with g = 3? Either way, g=9 is never allowed.
        assert!(DhConfig::validate(9, &cfg.p, 1).is_err());
        let mut bad = cfg.p.clone();
        bad[255] ^= 2; // no longer prime
        assert!(DhConfig::validate(2, &bad, 1).is_err());
        assert!(DhConfig::validate(2, &cfg.p[1..], 1).is_err());
    }

    #[test]
    fn public_value_range_checks() {
        let cfg = test_config();
        let p = BigUint::from_bytes_be(&cfg.p);
        let enc = |v: &BigUint| to_256(v).unwrap().to_vec();
        assert!(check_public(&enc(&BigUint::from(1u8)), &cfg.p).is_err());
        assert!(check_public(&enc(&BigUint::from(2u8)), &cfg.p).is_err()); // > 1 but below 2^1984
        assert!(check_public(&enc(&(&p - 1u8)), &cfg.p).is_err());
        assert!(check_public(&enc(&p), &cfg.p).is_err());
        let low = BigUint::from(1u8) << 1984;
        assert!(check_public(&enc(&low), &cfg.p).is_ok());
        assert!(check_public(&enc(&(&low - 1u8)), &cfg.p).is_err());
        assert!(check_public(&enc(&(&p - &low)), &cfg.p).is_ok());
        assert!(check_public(&enc(&(&p - &low + 1u8)), &cfg.p).is_err());
    }

    #[test]
    fn both_sides_derive_the_same_key() {
        let cfg = test_config();
        let a = KeyPair::generate(&cfg, &[0x55; 256]).unwrap();
        let b = KeyPair::generate(&cfg, &[0x66; 256]).unwrap();
        let ka = a.compute(&b.public, &cfg).unwrap();
        let kb = b.compute(&a.public, &cfg).unwrap();
        assert_eq!(ka.as_bytes(), kb.as_bytes());
        assert_eq!(ka.fingerprint(), kb.fingerprint());
        assert!(a.compute(&[0u8; 256], &cfg).is_err());
    }

    #[test]
    fn small_exponent_vector() {
        // a = 3 → g^a = 8; b = 5 → g^b = 32; both are below 2^1984 so the range
        // check refuses them — exactly the weak values the check exists for.
        let cfg = test_config();
        let mut s = vec![0u8; 256];
        s[255] = 3;
        let a = KeyPair::from_secret(&s, &cfg);
        assert_eq!(a.public[255], 8);
        let mut other = vec![0u8; 256];
        other[255] = 32;
        assert!(a.compute(&other, &cfg).is_err());
    }

    #[test]
    fn visualization_layout() {
        let mut raw = [0u8; 256];
        raw[0] = 1;
        let k = SharedKey::from_bytes(&raw).unwrap();
        let v = visualization(&k, &k);
        assert_eq!(&v[..16], &Sha1::digest(raw)[..16]);
        assert_eq!(&v[16..], &Sha256::digest(raw)[..20]);
        let grid = visualization_grid(&v);
        assert_eq!(grid.len(), 144);
        assert!(grid.iter().all(|c| *c < 4));
        assert_eq!(grid[0], v[0] >> 6);
        let hex = visualization_hex(&v);
        assert_eq!(hex.split(' ').count(), 9);
    }
}

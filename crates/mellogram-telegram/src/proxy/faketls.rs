//! Fake-TLS wrapping for MTProto proxies with `ee` secrets.
//!
//! The connection starts like a browser's TLS 1.3 session with the domain
//! from the secret in the SNI. The ClientHello's `random` field is an
//! HMAC-SHA256 (keyed with the 16-byte proxy key) over the whole hello with
//! `random` zeroed, its last four bytes XORed with the Unix time; the proxy
//! answers with ServerHello, ChangeCipherSpec and one application-data record,
//! whose `random` is an HMAC over the client's random followed by that reply
//! (with its own random zeroed). After that both sides exchange the obfuscated
//! MTProto stream inside TLS application-data records; the client sends one
//! ChangeCipherSpec record first. The hello layout here is MelloGram's own,
//! modelled on what current browsers send.

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

/// Largest payload of one TLS record.
pub const MAX_RECORD: usize = 16384;
/// The ChangeCipherSpec record the client sends before its first data.
pub const CHANGE_CIPHER_SPEC: [u8; 6] = [0x14, 0x03, 0x03, 0x00, 0x01, 0x01];
/// Offset of `random` in a hello record: 5 (record) + 4 (handshake) + 2 (version).
pub const RANDOM_AT: usize = 11;
/// Total size the ClientHello record is padded to, like browsers do.
const HELLO_RECORD_SIZE: usize = 517;

fn hmac(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut m = <Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("HMAC takes any key length");
    for p in parts {
        m.update(p);
    }
    m.finalize().into_bytes().into()
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).expect("system random source");
    b
}

/// Four distinct GREASE values (RFC 8701: 0x0a0a, 0x1a1a … 0xfafa).
fn grease() -> [u16; 4] {
    let mut picks = [0u16; 4];
    let mut n = 0;
    while n < 4 {
        let b = random_bytes::<1>()[0] >> 4;
        let v = u16::from(b) << 12 | 0x0a00 | u16::from(b) << 4 | 0x0a;
        if !picks[..n].contains(&v) {
            picks[n] = v;
            n += 1;
        }
    }
    picks
}

fn be16(out: &mut Vec<u8>, v: u16) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn ext(out: &mut Vec<u8>, kind: u16, body: &[u8]) {
    be16(out, kind);
    be16(out, body.len() as u16);
    out.extend_from_slice(body);
}

fn list16(items: &[u16]) -> Vec<u8> {
    let mut v = Vec::new();
    be16(&mut v, (items.len() * 2) as u16);
    for i in items {
        be16(&mut v, *i);
    }
    v
}

/// The ClientHello record with `random` still zeroed.
fn hello_template(domain: &str) -> Vec<u8> {
    let g = grease();
    let mut exts = Vec::new();
    ext(&mut exts, g[2], &[]);
    let name = domain.as_bytes();
    let mut sni = Vec::new();
    be16(&mut sni, (name.len() + 3) as u16);
    sni.push(0);
    be16(&mut sni, name.len() as u16);
    sni.extend_from_slice(name);
    ext(&mut exts, 0x0000, &sni);
    ext(&mut exts, 0x0017, &[]);
    ext(&mut exts, 0xff01, &[0]);
    ext(&mut exts, 0x000a, &list16(&[g[1], 0x001d, 0x0017, 0x0018]));
    ext(&mut exts, 0x000b, &[1, 0]);
    ext(&mut exts, 0x0023, &[]);
    ext(&mut exts, 0x0010, b"\x00\x0c\x02h2\x08http/1.1");
    ext(&mut exts, 0x0005, &[1, 0, 0, 0, 0]);
    ext(&mut exts, 0x000d, &list16(&[0x0403, 0x0804, 0x0401, 0x0503, 0x0805, 0x0501, 0x0806, 0x0601]));
    ext(&mut exts, 0x0012, &[]);
    let mut key = random_bytes::<32>();
    key[31] &= 0x7f;
    let mut share = Vec::new();
    be16(&mut share, 4 + 1 + 4 + 32);
    be16(&mut share, g[1]);
    be16(&mut share, 1);
    share.push(0);
    be16(&mut share, 0x001d);
    be16(&mut share, 32);
    share.extend_from_slice(&key);
    ext(&mut exts, 0x0033, &share);
    ext(&mut exts, 0x002d, &[1, 1]);
    let mut versions = vec![6];
    for v in [g[3], 0x0304, 0x0303] {
        be16(&mut versions, v);
    }
    ext(&mut exts, 0x002b, &versions);
    ext(&mut exts, 0x001b, &[2, 0, 2]);
    ext(&mut exts, g[0], &[0]);

    let mut body = vec![0x03, 0x03];
    body.extend_from_slice(&[0; 32]);
    body.push(32);
    body.extend_from_slice(&random_bytes::<32>());
    let suites = [g[0], 0x1301, 0x1302, 0x1303, 0xc02b, 0xc02f, 0xc02c, 0xc030, 0xcca9, 0xcca8, 0xc013, 0xc014, 0x009c, 0x009d, 0x002f, 0x0035];
    body.extend_from_slice(&list16(&suites));
    body.extend_from_slice(&[1, 0]);
    // Padding extension (RFC 7685) brings the record to the browser size.
    let fixed = 5 + 4 + body.len() + 2 + exts.len();
    if fixed + 4 <= HELLO_RECORD_SIZE {
        ext(&mut exts, 0x0015, &vec![0; HELLO_RECORD_SIZE - fixed - 4]);
    }
    be16(&mut body, exts.len() as u16);
    body.extend_from_slice(&exts);

    let mut rec = vec![0x16, 0x03, 0x01];
    be16(&mut rec, (body.len() + 4) as u16);
    rec.push(0x01);
    rec.extend_from_slice(&(body.len() as u32).to_be_bytes()[1..]);
    rec.extend_from_slice(&body);
    rec
}

/// A complete ClientHello record for `domain`, signed for `key` at `now`.
pub fn client_hello(key: &[u8; 16], domain: &str, now: u32) -> Vec<u8> {
    let mut rec = hello_template(domain);
    let mut random = hmac(key, &[&rec]);
    for (r, t) in random[28..].iter_mut().zip(now.to_le_bytes()) {
        *r ^= t;
    }
    rec[RANDOM_AT..RANDOM_AT + 32].copy_from_slice(&random);
    rec
}

/// Checks the proxy's reply (all records up to and including the first
/// application-data record) against the hello we sent.
pub fn verify_server_hello(key: &[u8; 16], client_random: &[u8], reply: &[u8]) -> bool {
    if reply.len() < RANDOM_AT + 32 || reply[0] != 0x16 {
        return false;
    }
    let mut zeroed = reply.to_vec();
    zeroed[RANDOM_AT..RANDOM_AT + 32].fill(0);
    let expected = hmac(key, &[client_random, &zeroed]);
    // Not secret-dependent timing in any way that matters here, but compare
    // in full anyway.
    expected.iter().zip(&reply[RANDOM_AT..RANDOM_AT + 32]).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

/// Server side of the hello check (tests): Some(timestamp) when valid.
pub fn check_client_hello(key: &[u8; 16], hello: &[u8]) -> Option<u32> {
    if hello.len() < RANDOM_AT + 32 {
        return None;
    }
    let mut zeroed = hello.to_vec();
    zeroed[RANDOM_AT..RANDOM_AT + 32].fill(0);
    let expected = hmac(key, &[&zeroed]);
    let got = &hello[RANDOM_AT..RANDOM_AT + 32];
    if expected[..28] != got[..28] {
        return None;
    }
    let mut ts = [0u8; 4];
    for i in 0..4 {
        ts[i] = expected[28 + i] ^ got[28 + i];
    }
    Some(u32::from_le_bytes(ts))
}

/// The SNI host name in a ClientHello (tests and diagnostics).
pub fn sni_of(hello: &[u8]) -> Option<String> {
    let mut at = 5 + 4 + 2 + 32;
    let sid = *hello.get(at)? as usize;
    at += 1 + sid;
    let suites = u16::from_be_bytes([*hello.get(at)?, *hello.get(at + 1)?]) as usize;
    at += 2 + suites;
    let comp = *hello.get(at)? as usize;
    at += 1 + comp + 2;
    while at + 4 <= hello.len() {
        let kind = u16::from_be_bytes([hello[at], hello[at + 1]]);
        let len = u16::from_be_bytes([hello[at + 2], hello[at + 3]]) as usize;
        let body = hello.get(at + 4..at + 4 + len)?;
        if kind == 0 {
            let n = u16::from_be_bytes([*body.get(3)?, *body.get(4)?]) as usize;
            return String::from_utf8(body.get(5..5 + n)?.to_vec()).ok();
        }
        at += 4 + len;
    }
    None
}

/// Wraps `data` in application-data records.
pub fn wrap(data: &[u8], out: &mut Vec<u8>) {
    for chunk in data.chunks(MAX_RECORD) {
        out.extend_from_slice(&[0x17, 0x03, 0x03]);
        be16(out, chunk.len() as u16);
        out.extend_from_slice(chunk);
    }
}

/// Builds a server reply for `client_random` (tests).
pub fn server_reply(key: &[u8; 16], client_random: &[u8]) -> Vec<u8> {
    let mut reply = vec![0x16, 0x03, 0x03, 0x00, 0x2c, 0x02, 0x00, 0x00, 0x28, 0x03, 0x03];
    reply.extend_from_slice(&[0; 32]);
    reply.extend_from_slice(&[0x00, 0x13, 0x01, 0x00, 0x00, 0x00]);
    reply.extend_from_slice(&CHANGE_CIPHER_SPEC);
    reply.extend_from_slice(&[0x17, 0x03, 0x03, 0x00, 0x08, 1, 2, 3, 4, 5, 6, 7, 8]);
    let digest = hmac(key, &[client_random, &reply]);
    reply[RANDOM_AT..RANDOM_AT + 32].copy_from_slice(&digest);
    reply
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hello_is_browser_sized_and_signed() {
        let key = [3u8; 16];
        let hello = client_hello(&key, "www.example.com", 1_700_000_000);
        assert_eq!(hello.len(), HELLO_RECORD_SIZE);
        assert_eq!(&hello[..3], &[0x16, 0x03, 0x01]);
        assert_eq!(u16::from_be_bytes([hello[3], hello[4]]) as usize, hello.len() - 5);
        assert_eq!(check_client_hello(&key, &hello), Some(1_700_000_000));
        assert_eq!(check_client_hello(&[4u8; 16], &hello), None);
        assert_eq!(sni_of(&hello).as_deref(), Some("www.example.com"));
    }

    #[test]
    fn long_domains_still_fit() {
        let domain = format!("{}.example.com", "a".repeat(60));
        let hello = client_hello(&[1; 16], &domain, 5);
        assert!(hello.len() >= HELLO_RECORD_SIZE);
        assert_eq!(sni_of(&hello).as_deref(), Some(domain.as_str()));
    }

    #[test]
    fn server_reply_is_verified() {
        let key = [8u8; 16];
        let hello = client_hello(&key, "example.org", 1);
        let random = &hello[RANDOM_AT..RANDOM_AT + 32];
        let reply = server_reply(&key, random);
        assert!(verify_server_hello(&key, random, &reply));
        let mut bad = reply.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert!(!verify_server_hello(&key, random, &bad));
        assert!(!verify_server_hello(&[9u8; 16], random, &reply));
    }

    #[test]
    fn wrapping_splits_large_writes() {
        let mut out = Vec::new();
        wrap(&vec![7u8; MAX_RECORD + 10], &mut out);
        assert_eq!(out.len(), MAX_RECORD + 10 + 10);
        assert_eq!(&out[..5], &[0x17, 0x03, 0x03, 0x40, 0x00]);
        assert_eq!(&out[5 + MAX_RECORD..5 + MAX_RECORD + 5], &[0x17, 0x03, 0x03, 0x00, 10]);
    }

    #[test]
    fn grease_values_are_valid() {
        for v in grease() {
            assert_eq!(v & 0x0f0f, 0x0a0a);
            assert_eq!(v >> 12, (v >> 4) & 0xf);
        }
    }
}

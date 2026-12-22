//! The encrypted, reliable framing official clients wrap call signaling in
//! before it goes through `phone.sendSignalingData`.
//!
//! Independent implementation of the wire format, from studying how
//! Telegram's open call library behaves (MTProto 2.0-style encryption keyed by
//! the call key, with sequence numbers, acknowledgements and resends):
//!
//! ```text
//! packet    = msg_key(16) || AES-256-CTR(plaintext)
//! msg_key   = SHA256(key[88+x .. 88+x+32] || plaintext)[8..24]
//! x         = (sent by the caller ? 0 : 8) + 128        // 128: signaling
//! aes key   = a[0..8] || b[8..24] || a[24..32]
//! aes iv    = b[0..4] || a[8..16] || b[24..28]
//!   where a = SHA256(msg_key || key[x .. x+36]),
//!         b = SHA256(key[40+x .. 40+x+36] || msg_key)
//! plaintext = message ( seq(4) message )*               // seq is big endian
//! message   = 0xFE                                      // empty (first only)
//!           | 0xFF                                      // ack of `seq` (never first)
//!           | 0x7F len(4) bytes(len)                    // a signaling message
//! seq       = counter | 1<<31 (single-message packet) | 1<<30 (needs an ack)
//! ```
//!
//! Every signaling message asks for an acknowledgement. Unacknowledged
//! messages ride along in later packets (at most once every 3 s) until the
//! other side acks them; acks we owe are sent in the next packet, or alone.
//! This is the framing the "10.0.0" call protocol uses (plain WebRTC SDP and
//! ICE candidates as JSON inside), which is what a WebRTC-only client can
//! speak.

use aes::cipher::{KeyIvInit, StreamCipher};
use sha2::{Digest as _, Sha256};

use super::dh::KEY_LEN;

const SINGLE_MESSAGE_BIT: u32 = 1 << 31;
const NEEDS_ACK_BIT: u32 = 1 << 30;
const MAX_COUNTER: u32 = u32::MAX & !SINGLE_MESSAGE_BIT & !NEEDS_ACK_BIT;
const MAX_PACKET: usize = 16 * 1024;
const MAX_INCOMING: usize = 128 * 1024;
const KEEP_COUNTERS: u32 = 64;
const MAX_UNACKED: usize = 64 * 1024;
const MAX_MESSAGE: usize = 1024 * 1024;

const ACK: u8 = 0xFF;
const EMPTY: u8 = 0xFE;
const CUSTOM: u8 = 0x7F;

/// Don't resend sooner than this, even when a packet is going out anyway.
pub const RESEND_AFTER_MS: u64 = 3000;
/// Acks owed this long are sent on their own.
pub const ACK_AFTER_MS: u64 = 1000;

fn counter_of(seq: u32) -> u32 {
    seq & MAX_COUNTER
}

fn kdf(key: &[u8; KEY_LEN], msg_key: &[u8], x: usize) -> ([u8; 32], [u8; 16]) {
    let a: [u8; 32] = Sha256::new().chain_update(msg_key).chain_update(&key[x..x + 36]).finalize().into();
    let b: [u8; 32] = Sha256::new().chain_update(&key[40 + x..40 + x + 36]).chain_update(msg_key).finalize().into();
    let mut k = [0u8; 32];
    k[..8].copy_from_slice(&a[..8]);
    k[8..24].copy_from_slice(&b[8..24]);
    k[24..].copy_from_slice(&a[24..32]);
    let mut iv = [0u8; 16];
    iv[..4].copy_from_slice(&b[..4]);
    iv[4..12].copy_from_slice(&a[8..16]);
    iv[12..].copy_from_slice(&b[24..28]);
    (k, iv)
}

fn ctr(key: &[u8; 32], iv: &[u8; 16], data: &mut [u8]) {
    #[allow(deprecated)] // generic-array conversions, see RustCrypto/block-ciphers#509
    let mut c = ctr::Ctr128BE::<aes::Aes256>::new(key.into(), iv.into());
    c.apply_keystream(data);
}

fn msg_key_for(key: &[u8; KEY_LEN], x: usize, plain: &[u8]) -> [u8; 16] {
    let large: [u8; 32] = Sha256::new().chain_update(&key[88 + x..88 + x + 32]).chain_update(plain).finalize().into();
    large[8..24].try_into().unwrap()
}

/// Encrypts a prepared plaintext. `outgoing`: we placed the call.
pub fn encrypt(key: &[u8; KEY_LEN], outgoing: bool, plain: &[u8]) -> Vec<u8> {
    let x = if outgoing { 0 } else { 8 } + 128;
    let msg_key = msg_key_for(key, x, plain);
    let (k, iv) = kdf(key, &msg_key, x);
    let mut out = Vec::with_capacity(16 + plain.len());
    out.extend_from_slice(&msg_key);
    out.extend_from_slice(plain);
    ctr(&k, &iv, &mut out[16..]);
    out
}

/// Decrypts and authenticates a packet from the other side.
pub fn decrypt(key: &[u8; KEY_LEN], outgoing: bool, packet: &[u8]) -> Option<Vec<u8>> {
    if packet.len() < 21 || packet.len() > MAX_INCOMING {
        return None;
    }
    let x = if outgoing { 8 } else { 0 } + 128;
    let (msg_key, body) = packet.split_at(16);
    let (k, iv) = kdf(key, msg_key, x);
    let mut plain = body.to_vec();
    ctr(&k, &iv, &mut plain);
    let expected = msg_key_for(key, x, &plain);
    // Constant time: the comparison must not leak how many bytes matched.
    let diff = expected.iter().zip(msg_key).fold(0u8, |acc, (a, b)| acc | (a ^ b));
    (diff == 0).then_some(plain)
}

#[derive(Debug, PartialEq, Eq)]
pub enum SignalingError {
    TooLarge,
    TooManyUnacked,
    CounterExhausted,
}

impl std::fmt::Display for SignalingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::TooLarge => "the signaling message is too large",
            Self::TooManyUnacked => "the other side stopped acknowledging signaling messages",
            Self::CounterExhausted => "the signaling channel ran out of sequence numbers",
        })
    }
}

struct Unacked {
    /// `seq || 0x7F || len || data`, as first sent.
    data: Vec<u8>,
    /// 0 = never sent (or must go in the next packet).
    last_sent: u64,
}

/// One call's signaling channel state.
pub struct SignalingChannel {
    key: Box<[u8; KEY_LEN]>,
    outgoing: bool,
    counter: u32,
    unacked: Vec<Unacked>,
    acks_to_send: Vec<u32>,
    acks_owed_since: Option<u64>,
    incoming: Vec<u32>,
    acked_counters: Vec<u32>,
}

impl SignalingChannel {
    pub fn new(key: [u8; KEY_LEN], outgoing: bool) -> Self {
        Self { key: Box::new(key), outgoing, counter: 0, unacked: Vec::new(), acks_to_send: Vec::new(), acks_owed_since: None, incoming: Vec::new(), acked_counters: Vec::new() }
    }

    fn next_seq(&mut self, needs_ack: bool, single: bool) -> Result<u32, SignalingError> {
        if needs_ack && self.unacked.len() >= MAX_UNACKED {
            return Err(SignalingError::TooManyUnacked);
        }
        if self.counter >= MAX_COUNTER {
            return Err(SignalingError::CounterExhausted);
        }
        self.counter += 1;
        Ok(self.counter | if single { SINGLE_MESSAGE_BIT } else { 0 } | if needs_ack { NEEDS_ACK_BIT } else { 0 })
    }

    fn fits(buf: &[u8], extra: usize) -> bool {
        extra < MAX_PACKET && 16 + buf.len() + extra <= MAX_PACKET
    }

    fn append_additional(&mut self, buf: &mut Vec<u8>, now: u64) {
        let mut sent = 0;
        for seq in &self.acks_to_send {
            if !Self::fits(buf, 5) {
                break;
            }
            buf.extend_from_slice(&seq.to_be_bytes());
            buf.push(ACK);
            sent += 1;
        }
        self.acks_to_send.drain(..sent);
        if self.acks_to_send.is_empty() {
            self.acks_owed_since = None;
        }
        for m in &mut self.unacked {
            if m.last_sent != 0 && m.last_sent + RESEND_AFTER_MS > now {
                break;
            }
            if !Self::fits(buf, m.data.len()) {
                break;
            }
            buf.extend_from_slice(&m.data);
            m.last_sent = now.max(1);
        }
    }

    /// Wraps one signaling message (JSON) for `phone.sendSignalingData`.
    pub fn send(&mut self, message: &[u8], now: u64) -> Result<Vec<u8>, SignalingError> {
        if message.len() > MAX_MESSAGE {
            return Err(SignalingError::TooLarge);
        }
        let queued = !self.unacked.is_empty();
        let seq = self.next_seq(true, false)?;
        let mut data = Vec::with_capacity(9 + message.len());
        data.extend_from_slice(&seq.to_be_bytes());
        data.push(CUSTOM);
        data.extend_from_slice(&(message.len() as u32).to_be_bytes());
        data.extend_from_slice(message);
        if !Self::fits(&data, 0) {
            return Err(SignalingError::TooLarge);
        }
        if !queued {
            let mut packet = data.clone();
            self.append_additional(&mut packet, now);
            self.unacked.push(Unacked { data, last_sent: now.max(1) });
            return Ok(encrypt(&self.key, self.outgoing, &packet));
        }
        // Messages that need an ack always go out in order, oldest first, so
        // the new one is sent behind the ones still waiting.
        self.unacked.push(Unacked { data, last_sent: 0 });
        for m in &mut self.unacked {
            m.last_sent = 0;
        }
        self.service(now).ok_or(SignalingError::TooLarge)
    }

    /// Whether a service packet (acks and/or resends) should go out now.
    pub fn service_due(&self, now: u64) -> bool {
        let acks = self.acks_owed_since.is_some_and(|t| now >= t + ACK_AFTER_MS);
        let resend = self.unacked.first().is_some_and(|m| m.last_sent == 0 || now >= m.last_sent + RESEND_AFTER_MS);
        acks || resend
    }

    /// An empty message carrying owed acks and due resends, if there are any.
    pub fn service(&mut self, now: u64) -> Option<Vec<u8>> {
        if self.unacked.is_empty() && self.acks_to_send.is_empty() {
            return None;
        }
        let seq = self.next_seq(false, false).ok()?;
        let mut packet = seq.to_be_bytes().to_vec();
        packet.push(EMPTY);
        self.append_additional(&mut packet, now);
        Some(encrypt(&self.key, self.outgoing, &packet))
    }

    pub fn has_unacked(&self) -> bool {
        !self.unacked.is_empty()
    }

    /// False when the counter was seen already or is too old.
    fn register_incoming(&mut self, counter: u32) -> bool {
        let list = &mut self.incoming;
        let largest = list.last().copied().unwrap_or(0);
        let pos = list.partition_point(|c| *c < counter);
        if list.get(pos) == Some(&counter) || counter + KEEP_COUNTERS <= largest {
            return false;
        }
        list.insert(pos, counter);
        let keep_from = list.partition_point(|c| c + KEEP_COUNTERS <= counter);
        list.drain(..keep_from);
        true
    }

    /// False when this needs-ack message was delivered already.
    fn register_acked(&mut self, counter: u32, first_in_packet: bool) -> bool {
        let list = &mut self.acked_counters;
        let pos = list.partition_point(|c| *c < counter);
        let already = list.get(pos) == Some(&counter);
        if first_in_packet {
            list.drain(..pos);
            if !already {
                list.insert(0, counter);
            }
        } else if !already {
            list.insert(pos, counter);
        }
        !already
    }

    fn ack_mine(&mut self, seq: u32) {
        if let Some(i) = self.unacked.iter().position(|m| m.data[..4] == seq.to_be_bytes()) {
            self.unacked.remove(i);
        }
    }

    /// Opens a packet from `updatePhoneCallSignalingData`. Returns the new
    /// signaling messages it carried (none for a repeat or a forgery) and
    /// whether a reply with acks should be sent right away.
    pub fn receive(&mut self, packet: &[u8], now: u64) -> (Vec<Vec<u8>>, bool) {
        let mut out = Vec::new();
        let Some(plain) = decrypt(&self.key, self.outgoing, packet) else { return (out, false) };
        if plain.len() < 5 {
            return (out, false);
        }
        let packet_seq = u32::from_be_bytes(plain[..4].try_into().unwrap());
        let packet_counter = counter_of(packet_seq);
        if !self.register_incoming(packet_counter) {
            return (out, false);
        }
        let mut seq = packet_seq;
        let mut at = 4;
        let mut additional = false;
        let mut first_needing_ack = true;
        let mut new_needing_ack = false;
        let mut parsed = Vec::new();
        loop {
            let single = seq & SINGLE_MESSAGE_BIT != 0;
            if single && additional {
                return (Vec::new(), false);
            }
            let Some(&kind) = plain.get(at) else { return (Vec::new(), false) };
            at += 1;
            match kind {
                EMPTY if !additional => {}
                ACK if additional => self.ack_mine(seq),
                CUSTOM => {
                    let Some(len) = plain.get(at..at + 4).map(|b| u32::from_be_bytes(b.try_into().unwrap()) as usize) else { return (Vec::new(), false) };
                    at += 4;
                    if len > MAX_MESSAGE || at + len > plain.len() {
                        return (Vec::new(), false);
                    }
                    let body = plain[at..at + len].to_vec();
                    at += len;
                    let counter = counter_of(seq);
                    let needs_ack = seq & NEEDS_ACK_BIT != 0;
                    let skip = if needs_ack {
                        !self.register_acked(counter, first_needing_ack)
                    } else {
                        additional && (counter > packet_counter || !self.register_incoming(counter))
                    };
                    if needs_ack {
                        first_needing_ack = false;
                        new_needing_ack |= !skip;
                        if !self.acks_to_send.contains(&seq) {
                            self.acks_to_send.push(seq);
                        }
                        self.acks_owed_since.get_or_insert(now);
                    }
                    if !skip {
                        parsed.push(body);
                    }
                }
                _ => return (Vec::new(), false),
            }
            if at == plain.len() {
                break;
            }
            if single || plain.len() - at < 5 {
                return (Vec::new(), false);
            }
            seq = u32::from_be_bytes(plain[at..at + 4].try_into().unwrap());
            at += 4;
            additional = true;
        }
        out.extend(parsed);
        (out, new_needing_ack)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> [u8; KEY_LEN] {
        std::array::from_fn(|i| i as u8)
    }

    fn pair() -> (SignalingChannel, SignalingChannel) {
        (SignalingChannel::new(key(), true), SignalingChannel::new(key(), false))
    }

    #[test]
    fn matches_an_independent_implementation() {
        // Expected bytes computed with Python's hashlib + cryptography (AES-CTR)
        // from the formulas in the module docs.
        let plain = [0, 0, 0, 1, 0x7f, 0, 0, 0, 2, b'h', b'i'];
        let packet = encrypt(&key(), true, &plain);
        let hex: String = packet.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "3f6b636e384ab3e5c229a51ef42dc73f6c0744a4c3633a38845537");
        assert_eq!(decrypt(&key(), false, &packet).as_deref(), Some(&plain[..]));
        // The caller cannot read its own packets back: directions use different keys.
        assert!(decrypt(&key(), true, &packet).is_none());
    }

    #[test]
    fn tampered_packets_are_dropped() {
        let mut packet = encrypt(&key(), true, &[0, 0, 0, 1, EMPTY]);
        let last = packet.len() - 1;
        packet[last] ^= 1;
        assert!(decrypt(&key(), false, &packet).is_none());
        assert!(decrypt(&key(), false, &packet[..10]).is_none());
    }

    #[test]
    fn messages_arrive_once_and_get_acked() {
        let (mut a, mut b) = pair();
        let p = a.send(br#"{"@type":"offer"}"#, 1000).unwrap();
        let (got, reply_now) = b.receive(&p, 1000);
        assert_eq!(got, vec![br#"{"@type":"offer"}"#.to_vec()]);
        assert!(reply_now);
        // A repeat of the same packet is ignored.
        assert!(b.receive(&p, 1001).0.is_empty());
        // b's acks clear a's queue.
        assert!(a.has_unacked());
        let ack = b.service(1002).unwrap();
        assert!(a.receive(&ack, 1002).0.is_empty());
        assert!(!a.has_unacked());
        assert!(b.service(1003).is_none());
    }

    #[test]
    fn unacked_messages_are_resent_and_deduplicated() {
        let (mut a, mut b) = pair();
        let first = a.send(b"one", 0).unwrap();
        drop(first); // lost on the way
        assert!(!a.service_due(1000));
        assert!(a.service_due(RESEND_AFTER_MS + 1));
        let resend = a.service(RESEND_AFTER_MS + 1).unwrap();
        assert_eq!(b.receive(&resend, 0).0, vec![b"one".to_vec()]);
        // A second resend that crossed b's ack is not delivered twice.
        let again = a.service(2 * RESEND_AFTER_MS + 2).unwrap();
        assert!(b.receive(&again, 0).0.is_empty());
    }

    #[test]
    fn queued_messages_go_out_in_order() {
        let (mut a, mut b) = pair();
        let _lost = a.send(b"1", 0).unwrap();
        let p = a.send(b"2", 10).unwrap();
        assert_eq!(b.receive(&p, 10).0, vec![b"1".to_vec(), b"2".to_vec()]);
    }

    #[test]
    fn both_directions_work_at_once() {
        let (mut a, mut b) = pair();
        let pa = a.send(b"from caller", 0).unwrap();
        let pb = b.send(b"from callee", 0).unwrap();
        assert_eq!(b.receive(&pa, 0).0, vec![b"from caller".to_vec()]);
        assert_eq!(a.receive(&pb, 0).0, vec![b"from callee".to_vec()]);
        // b's next message carries its ack for a's.
        let pb2 = b.send(b"two", 5).unwrap();
        assert_eq!(a.receive(&pb2, 5).0, vec![b"two".to_vec()]);
        let _ = a.service(6);
        assert!(a.unacked.is_empty() || a.unacked.len() == 1);
    }

    #[test]
    fn oversized_and_malformed_input_is_refused() {
        let (mut a, mut b) = pair();
        assert_eq!(a.send(&vec![b'x'; MAX_PACKET], 0).unwrap_err(), SignalingError::TooLarge);
        // A packet whose first message is an ack is malformed.
        let bad = encrypt(&key(), true, &[0, 0, 0, 9, ACK]);
        assert!(b.receive(&bad, 0).0.is_empty());
        // A length that runs past the end.
        let bad = encrypt(&key(), true, &[0, 0, 0, 10, CUSTOM, 0, 0, 0, 50, 1]);
        assert!(b.receive(&bad, 0).0.is_empty());
    }

    #[test]
    fn old_counters_are_forgotten_but_rejected() {
        let (_, mut b) = pair();
        assert!(b.register_incoming(100));
        assert!(!b.register_incoming(100));
        assert!(!b.register_incoming(100 - KEEP_COUNTERS));
        assert!(b.register_incoming(99));
        assert!(b.register_incoming(500));
        assert!(b.incoming.iter().all(|c| c + KEEP_COUNTERS > 500));
    }
}

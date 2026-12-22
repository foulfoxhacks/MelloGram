//! One secret chat's protocol state: key exchange, sending, receiving with
//! sequence numbers and layers, and re-keying (PFS). Network-free: callers
//! hand in what Telegram delivered and send what comes back.

use std::collections::{HashSet, VecDeque};

use crate::crypto::{self, SharedKey};
use crate::dh::{self, DhConfig, KeyPair};
use crate::seq::{SeqState, Verdict};
use crate::tl::{self, Action, DecryptedMessage, LayerHeader, Payload};
use crate::{random_bytes, random_i64, Error, Result};

/// The layer this client speaks.
pub const MY_LAYER: i32 = 144;
/// Below this the peer cannot use MTProto 2.0 and is refused.
pub const MIN_LAYER: i32 = 73;
/// Layer assumed for a peer until it says otherwise (per the spec).
pub const DEFAULT_PEER_LAYER: i32 = 46;
/// Re-key after this many messages under one key…
pub const REKEY_AFTER_MESSAGES: u32 = 100;
/// …or after a week, if the key encrypted at least one message.
pub const REKEY_AFTER_SECS: i64 = 7 * 24 * 3600;
/// Sent messages kept for answering resend requests.
pub const SENT_LOG: usize = 1000;
/// random_ids remembered for replay rejection.
pub const SEEN_IDS: usize = 5000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    /// We asked; waiting for the other person to accept.
    Waiting,
    /// They asked; waiting for us to accept.
    Incoming,
    Ready,
    /// Closed (by either side, or aborted on a protocol error).
    Closed,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
enum Rekey {
    None,
    /// We sent requestKey.
    Requested { exchange_id: i64, pair: KeyPair },
    /// We sent acceptKey; switch on commitKey or a message under the new key.
    Accepted { exchange_id: i64, key: SharedKey },
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct SentEntry {
    out_seq_no: i32,
    in_seq_no: i32,
    layer: i32,
    message: DecryptedMessage,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct SecretChat {
    pub id: i32,
    pub access_hash: i64,
    pub peer_user_id: i64,
    /// We created the chat (x = 0 for our messages).
    pub originator: bool,
    pub created: i64,
    pub status: Status,
    pub close_reason: Option<String>,
    pub dh: DhConfig,
    pair: Option<KeyPair>,
    /// The peer's g_a for an incoming request.
    incoming_g_a: Option<Vec<u8>>,
    key: Option<SharedKey>,
    prev_key: Option<SharedKey>,
    /// Re-key initiator: keep `prev_key` until a message under the new key.
    #[serde(default)]
    drop_prev_on_new_key: bool,
    /// Key visualisation (fixed at creation; key changes do not alter it).
    visualization: Option<Vec<u8>>,
    pub peer_layer: i32,
    /// The layer we advertise in every wrapper (MY_LAYER; settable in tests).
    #[serde(default = "my_layer")]
    my_layer: i32,
    layer_notified: bool,
    pub seq: SeqState,
    /// Default self-destruct timer for new messages (seconds, 0 = off).
    pub ttl: i32,
    key_uses: u32,
    key_since: i64,
    rekey: Rekey,
    seen: VecDeque<i64>,
    #[serde(skip)]
    seen_set: HashSet<i64>,
    sent: VecDeque<SentEntry>,
}

impl std::fmt::Debug for SecretChat {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SecretChat").field("id", &self.id).field("status", &self.status).field("peer_layer", &self.peer_layer).finish_non_exhaustive()
    }
}

/// An encrypted message ready for `messages.sendEncrypted*`.
#[derive(Debug, Clone)]
pub struct Outgoing {
    pub random_id: i64,
    pub data: Vec<u8>,
    /// Service messages go through `sendEncryptedService`.
    pub service: bool,
}

/// Something the app should show or act on after a receive.
#[derive(Debug, Clone, PartialEq)]
#[allow(clippy::large_enum_variant)] // short-lived values; boxing buys nothing
pub enum Event {
    Message(tl::TextMessage),
    /// A message whose body this client could not read (newer layer).
    Unsupported { reason: String },
    SetTtl(i32),
    Read(Vec<i64>),
    Delete(Vec<i64>),
    Screenshot(Vec<i64>),
    Flush,
    Typing(tl::Typing),
    /// The peer's layer changed (useful for UI hints).
    PeerLayer(i32),
    /// The key changed (re-keying completed).
    Rekeyed,
}

#[derive(Debug, Default)]
pub struct Received {
    pub events: Vec<Event>,
    /// Replies to send right away (resends, key exchange steps, layer notes).
    pub replies: Vec<Outgoing>,
    /// Set when the chat was aborted for a protocol violation: the caller
    /// should `discardEncryption` it.
    pub aborted: Option<String>,
}

impl SecretChat {
    /// We start a chat: keep `a`, send `g_a` with `messages.requestEncryption`.
    pub fn outgoing(id: i32, access_hash: i64, peer_user_id: i64, dh: DhConfig, pair: KeyPair, now: i64) -> Self {
        let mut chat = Self::blank(id, access_hash, peer_user_id, true, dh, now);
        chat.pair = Some(pair);
        chat.status = Status::Waiting;
        chat
    }

    /// Someone asked us (`encryptedChatRequested`).
    pub fn incoming(id: i32, access_hash: i64, peer_user_id: i64, g_a: Vec<u8>, dh: DhConfig, now: i64) -> Self {
        let mut chat = Self::blank(id, access_hash, peer_user_id, false, dh, now);
        chat.incoming_g_a = Some(g_a);
        chat.status = Status::Incoming;
        chat
    }

    fn blank(id: i32, access_hash: i64, peer_user_id: i64, originator: bool, dh: DhConfig, now: i64) -> Self {
        Self {
            id,
            access_hash,
            peer_user_id,
            originator,
            created: now,
            status: Status::Waiting,
            close_reason: None,
            dh,
            pair: None,
            incoming_g_a: None,
            key: None,
            prev_key: None,
            drop_prev_on_new_key: false,
            visualization: None,
            peer_layer: DEFAULT_PEER_LAYER,
            my_layer: MY_LAYER,
            layer_notified: false,
            seq: SeqState::new(originator),
            ttl: 0,
            key_uses: 0,
            key_since: now,
            rekey: Rekey::None,
            seen: VecDeque::new(),
            seen_set: HashSet::new(),
            sent: VecDeque::new(),
        }
    }

    /// Rebuilds derived state after loading from storage.
    pub fn restore(mut self) -> Self {
        self.seen_set = self.seen.iter().copied().collect();
        self
    }

    pub fn is_ready(&self) -> bool {
        self.status == Status::Ready
    }

    pub fn key_fingerprint(&self) -> Option<i64> {
        self.key.as_ref().map(SharedKey::fingerprint)
    }

    pub fn visualization(&self) -> Option<[u8; 36]> {
        self.visualization.as_deref().and_then(|v| v.try_into().ok())
    }

    /// The layer messages are written in: what both sides understand.
    pub fn effective_layer(&self) -> i32 {
        self.peer_layer.clamp(MIN_LAYER, MY_LAYER)
    }

    fn install_first_key(&mut self, key: SharedKey, now: i64) {
        // New chats start on the current layer, so the "layer 46" key and the
        // initial key are the same one.
        self.visualization = Some(dh::visualization(&key, &key).to_vec());
        self.key = Some(key);
        self.key_since = now;
        self.key_uses = 0;
        self.status = Status::Ready;
        self.pair = None;
        self.incoming_g_a = None;
    }

    /// We accept an incoming request: returns `(g_b, key_fingerprint)` for
    /// `messages.acceptEncryption`, and the first message (our layer).
    pub fn accept(&mut self, server_random: &[u8], now: i64) -> Result<(Vec<u8>, i64, Vec<Outgoing>)> {
        if self.status != Status::Incoming {
            return Err(Error::State("this chat is not waiting to be accepted".into()));
        }
        let g_a = self.incoming_g_a.clone().ok_or_else(|| Error::State("missing g_a".into()))?;
        let pair = KeyPair::generate(&self.dh, server_random)?;
        let key = pair.compute(&g_a, &self.dh)?;
        let fp = key.fingerprint();
        let g_b = pair.public.clone();
        self.install_first_key(key, now);
        let notify = self.notify_layer()?;
        Ok((g_b, fp, notify))
    }

    /// The other side accepted ours (`encryptedChat` with `g_b`). The key
    /// fingerprint Telegram relays must match the key we compute.
    pub fn complete(&mut self, g_b: &[u8], key_fingerprint: i64, now: i64) -> Result<Vec<Outgoing>> {
        if self.status != Status::Waiting {
            return Ok(Vec::new()); // already done (update seen twice)
        }
        let pair = self.pair.as_ref().ok_or_else(|| Error::State("missing our key".into()))?;
        let key = pair.compute(g_b, &self.dh)?;
        if key.fingerprint() != key_fingerprint {
            return Err(Error::Dh("key fingerprint mismatch: the exchange was tampered with".into()));
        }
        self.install_first_key(key, now);
        self.notify_layer()
    }

    fn notify_layer(&mut self) -> Result<Vec<Outgoing>> {
        if self.layer_notified {
            return Ok(Vec::new());
        }
        self.layer_notified = true;
        Ok(vec![self.encrypt(DecryptedMessage::Service { random_id: random_i64()?, action: Action::NotifyLayer { layer: MY_LAYER } })?])
    }

    pub fn close(&mut self, reason: Option<String>) {
        self.status = Status::Closed;
        self.close_reason = reason;
        self.key = None;
        self.prev_key = None;
        self.drop_prev_on_new_key = false;
        self.pair = None;
        self.rekey = Rekey::None;
        self.sent.clear();
        self.seq.pending.clear();
    }

    // ---- sending ----

    /// Wraps a message in `decryptedMessageLayer` with the next sequence
    /// numbers, remembers it for resends, and encrypts it with the current key.
    pub fn encrypt(&mut self, message: DecryptedMessage) -> Result<Outgoing> {
        if self.status != Status::Ready {
            return Err(Error::State("the secret chat is not ready".into()));
        }
        if self.peer_layer < MIN_LAYER && self.peer_layer != DEFAULT_PEER_LAYER {
            return Err(Error::State("the other person's app is too old for secret chats".into()));
        }
        let (in_seq_no, out_seq_no) = self.seq.next_outgoing();
        let layer = self.effective_layer();
        let entry = SentEntry { out_seq_no, in_seq_no, layer, message };
        let out = self.seal(&entry)?;
        self.sent.push_back(entry);
        while self.sent.len() > SENT_LOG {
            self.sent.pop_front();
        }
        self.key_uses = self.key_uses.saturating_add(1);
        Ok(out)
    }

    fn seal(&self, entry: &SentEntry) -> Result<Outgoing> {
        let key = self.key.as_ref().ok_or_else(|| Error::State("no key".into()))?;
        // The wrapper advertises our layer; the body is written in the layer
        // both sides understand.
        let header = LayerHeader { layer: self.my_layer, in_seq_no: entry.in_seq_no, out_seq_no: entry.out_seq_no };
        let payload = zeroize::Zeroizing::new(tl::write_layer(&header, entry.layer, &entry.message, &random_bytes(tl::LAYER_RANDOM_BYTES)?)?);
        let data = crypto::encrypt(key, self.originator, &payload)?;
        Ok(Outgoing { random_id: entry.message.random_id(), data, service: matches!(entry.message, DecryptedMessage::Service { .. }) })
    }

    /// Starts re-keying if the key is due (100 messages or a week with use)
    /// and nothing is in progress. Returns the requestKey message.
    pub fn maybe_rekey(&mut self, now: i64, server_random: &[u8]) -> Result<Option<Outgoing>> {
        if self.status != Status::Ready || !matches!(self.rekey, Rekey::None) || self.prev_key.is_some() {
            return Ok(None);
        }
        let due = self.key_uses > REKEY_AFTER_MESSAGES || (self.key_uses > 0 && now - self.key_since > REKEY_AFTER_SECS);
        if !due {
            return Ok(None);
        }
        self.start_rekey(server_random).map(Some)
    }

    /// Starts re-keying now (manual "refresh key").
    pub fn start_rekey(&mut self, server_random: &[u8]) -> Result<Outgoing> {
        if !matches!(self.rekey, Rekey::None) {
            return Err(Error::State("a key change is already in progress".into()));
        }
        let pair = KeyPair::generate(&self.dh, server_random)?;
        let exchange_id = random_i64()?;
        let g_a = pair.public.clone();
        self.rekey = Rekey::Requested { exchange_id, pair };
        self.encrypt(DecryptedMessage::Service { random_id: random_i64()?, action: Action::RequestKey { exchange_id, g_a } })
    }

    // ---- receiving ----

    fn remember(&mut self, random_id: i64) -> bool {
        if !self.seen_set.insert(random_id) {
            return false;
        }
        self.seen.push_back(random_id);
        while self.seen.len() > SEEN_IDS {
            if let Some(old) = self.seen.pop_front() {
                self.seen_set.remove(&old);
            }
        }
        true
    }

    /// Picks the key by the message's fingerprint and decrypts. A message
    /// under the key we accepted during re-keying completes the switch.
    fn open(&mut self, data: &[u8], events: &mut Vec<Event>) -> Result<zeroize::Zeroizing<Vec<u8>>> {
        let fp = crypto::message_fingerprint(data).ok_or_else(|| Error::Crypto("message too short".into()))?;
        let peer_is_originator = !self.originator;
        let allow_v1 = self.peer_layer < MIN_LAYER;
        if let Some(k) = self.key.as_ref().filter(|k| k.fingerprint() == fp) {
            let plain = crypto::decrypt(k, peer_is_originator, data, allow_v1)?.0;
            if self.drop_prev_on_new_key {
                // The peer has switched too: the old key can go.
                self.drop_prev_on_new_key = false;
                self.prev_key = None;
            }
            return Ok(plain);
        }
        if let Some(k) = self.prev_key.as_ref().filter(|k| k.fingerprint() == fp) {
            return crypto::decrypt(k, peer_is_originator, data, false).map(|(p, _)| p);
        }
        if let Rekey::Accepted { key, .. } = &self.rekey {
            if key.fingerprint() == fp {
                let plain = crypto::decrypt(key, peer_is_originator, data, false)?.0;
                // Only switch once it verified (commitKey may have been lost).
                self.switch_to_accepted(events);
                return Ok(plain);
            }
        }
        Err(Error::Crypto("message was encrypted with an unknown key".into()))
    }

    fn switch_to_accepted(&mut self, events: &mut Vec<Event>) {
        if let Rekey::Accepted { key, .. } = std::mem::replace(&mut self.rekey, Rekey::None) {
            self.prev_key = self.key.replace(key);
            self.key_uses = 0;
            events.push(Event::Rekeyed);
            if self.seq.gapless() {
                self.prev_key = None;
            }
        }
    }

    /// Handles one `encryptedMessage`/`encryptedMessageService`. Decryption
    /// failures are returned as `Err` and change nothing (fail closed);
    /// protocol violations abort the chat and are reported in `aborted`.
    pub fn receive(&mut self, data: &[u8], now: i64) -> Result<Received> {
        if self.status != Status::Ready {
            return Err(Error::State("the secret chat is not ready".into()));
        }
        let mut out = Received::default();
        let plain = self.open(data, &mut out.events)?;
        match self.receive_plain(&plain, now, &mut out) {
            Ok(()) => {}
            Err(Error::Protocol(reason)) => {
                self.close(Some(reason.clone()));
                out.aborted = Some(reason);
                out.replies.clear();
            }
            Err(e) => return Err(e),
        }
        Ok(out)
    }

    fn receive_plain(&mut self, plain: &[u8], now: i64, out: &mut Received) -> Result<()> {
        match tl::read_payload(plain)? {
            Payload::Bare(DecryptedMessage::Service { action: Action::NotifyLayer { layer }, random_id }) => {
                // Legacy (layer 8) wrapper: no sequence numbers.
                if self.remember(random_id) {
                    self.set_peer_layer(layer, out);
                }
                Ok(())
            }
            Payload::Bare(_) => Err(Error::Protocol("message without sequence numbers".into())),
            Payload::Layered { header, message } => {
                // A resend request is acted on at once, even out of order.
                if let Ok(DecryptedMessage::Service { action: Action::Resend { start_seq_no, end_seq_no }, .. }) = &message {
                    if header.out_seq_no > self.seq.current_in_seq_no() {
                        self.answer_resend(*start_seq_no, *end_seq_no, out)?;
                    }
                }
                match self.seq.classify(header.in_seq_no, header.out_seq_no, plain)? {
                    Verdict::Duplicate => return Ok(()),
                    Verdict::Queued { resend } => {
                        if let Some((start, end)) = resend {
                            let req = self.encrypt(DecryptedMessage::Service { random_id: random_i64()?, action: Action::Resend { start_seq_no: start, end_seq_no: end } })?;
                            out.replies.push(req);
                        }
                        return Ok(());
                    }
                    Verdict::InOrder => {}
                }
                self.process(header, message, now, out, true)?;
                while let Some(next) = self.seq.take_ready() {
                    if let Payload::Layered { header, message } = tl::read_payload(&next)? {
                        self.process(header, message, now, out, false)?;
                    }
                }
                // A later hole that was waiting behind the filled one.
                if let Some((start, end)) = self.seq.next_hole() {
                    let req = self.encrypt(DecryptedMessage::Service { random_id: random_i64()?, action: Action::Resend { start_seq_no: start, end_seq_no: end } })?;
                    out.replies.push(req);
                }
                // The re-key acceptor drops the old key once nothing is missing.
                if self.seq.gapless() && matches!(self.rekey, Rekey::None) && !self.drop_prev_on_new_key {
                    self.prev_key = None;
                }
                Ok(())
            }
        }
    }

    fn set_peer_layer(&mut self, layer: i32, out: &mut Received) {
        if layer >= DEFAULT_PEER_LAYER && layer != self.peer_layer {
            self.peer_layer = layer;
            out.events.push(Event::PeerLayer(layer));
        }
    }

    fn answer_resend(&mut self, start: i32, end: i32, out: &mut Received) -> Result<()> {
        self.seq.check_resend(start, end)?;
        let wanted: Vec<SentEntry> = self.sent.iter().filter(|e| e.out_seq_no >= start && e.out_seq_no <= end).cloned().collect();
        if wanted.len() as i32 != (end - start) / 2 + 1 {
            return Err(Error::Protocol("asked to resend messages no longer kept".into()));
        }
        for entry in &wanted {
            // Same sequence numbers as originally assigned, current key.
            out.replies.push(self.seal(entry)?);
        }
        Ok(())
    }

    fn process(&mut self, header: LayerHeader, message: std::result::Result<DecryptedMessage, String>, now: i64, out: &mut Received, fresh: bool) -> Result<()> {
        self.set_peer_layer(header.layer, out);
        self.key_uses = self.key_uses.saturating_add(1);
        let message = match message {
            Ok(m) => m,
            Err(reason) => {
                out.events.push(Event::Unsupported { reason });
                return Ok(());
            }
        };
        // Replay protection on top of seq_no: a random_id is used once.
        if !self.remember(message.random_id()) {
            return Ok(());
        }
        match message {
            DecryptedMessage::Message(m) => out.events.push(Event::Message(m)),
            DecryptedMessage::Service { action, .. } => match action {
                Action::SetTtl { seconds } => {
                    self.ttl = seconds.clamp(0, 365 * 24 * 3600);
                    out.events.push(Event::SetTtl(self.ttl));
                }
                Action::ReadMessages { random_ids } => out.events.push(Event::Read(random_ids)),
                Action::DeleteMessages { random_ids } => out.events.push(Event::Delete(random_ids)),
                Action::Screenshot { random_ids } => out.events.push(Event::Screenshot(random_ids)),
                Action::FlushHistory => out.events.push(Event::Flush),
                Action::Typing { action } => out.events.push(Event::Typing(action)),
                Action::NotifyLayer { layer } => self.set_peer_layer(layer, out),
                Action::Noop => {}
                Action::Resend { start_seq_no, end_seq_no } => {
                    // Already answered on arrival if it came out of order.
                    if fresh {
                        self.answer_resend(start_seq_no, end_seq_no, out)?;
                    }
                }
                Action::RequestKey { exchange_id, g_a } => self.on_request_key(exchange_id, &g_a, out)?,
                Action::AcceptKey { exchange_id, g_b, key_fingerprint } => self.on_accept_key(exchange_id, &g_b, key_fingerprint, now, out)?,
                Action::CommitKey { exchange_id, key_fingerprint } => self.on_commit_key(exchange_id, key_fingerprint, now, out)?,
                Action::AbortKey { exchange_id } => {
                    if let Rekey::Requested { exchange_id: ours, .. } = &self.rekey {
                        if *ours == exchange_id {
                            self.rekey = Rekey::None;
                        }
                    }
                }
            },
        }
        Ok(())
    }

    fn on_request_key(&mut self, exchange_id: i64, g_a: &[u8], out: &mut Received) -> Result<()> {
        match &self.rekey {
            Rekey::Requested { exchange_id: ours, .. } => {
                // Simultaneous requests: the smaller exchange_id is abandoned.
                if *ours > exchange_id {
                    return Ok(()); // ours wins; ignore theirs
                }
                if *ours == exchange_id {
                    self.rekey = Rekey::None; // both abandoned silently
                    return Ok(());
                }
                self.rekey = Rekey::None; // theirs wins; drop ours silently
            }
            Rekey::Accepted { .. } => return Ok(()), // one exchange at a time
            Rekey::None => {}
        }
        // A bad g_a means someone is tampering: abort the whole chat.
        dh::check_public(g_a, &self.dh.p).map_err(|e| Error::Protocol(format!("re-key: {e}")))?;
        let pair = KeyPair::generate(&self.dh, &[])?;
        let key = pair.compute(g_a, &self.dh).map_err(|e| Error::Protocol(format!("re-key: {e}")))?;
        let key_fingerprint = key.fingerprint();
        let g_b = pair.public.clone();
        // Encrypted with the old key; switching waits for commitKey.
        let reply = self.encrypt(DecryptedMessage::Service { random_id: random_i64()?, action: Action::AcceptKey { exchange_id, g_b, key_fingerprint } })?;
        self.rekey = Rekey::Accepted { exchange_id, key };
        out.replies.push(reply);
        Ok(())
    }

    fn on_accept_key(&mut self, exchange_id: i64, g_b: &[u8], key_fingerprint: i64, now: i64, out: &mut Received) -> Result<()> {
        let Rekey::Requested { exchange_id: ours, pair } = &self.rekey else { return Ok(()) };
        if *ours != exchange_id {
            return Ok(());
        }
        let key = match pair.compute(g_b, &self.dh) {
            Ok(k) if k.fingerprint() == key_fingerprint => k,
            Ok(_) => {
                // The fingerprints disagree: abort this exchange, keep the chat.
                self.rekey = Rekey::None;
                let abort = self.encrypt(DecryptedMessage::Service { random_id: random_i64()?, action: Action::AbortKey { exchange_id } })?;
                out.replies.push(abort);
                return Ok(());
            }
            Err(e) => return Err(Error::Protocol(format!("re-key: {e}"))),
        };
        // commitKey is the last message under the old key.
        let commit = self.encrypt(DecryptedMessage::Service { random_id: random_i64()?, action: Action::CommitKey { exchange_id, key_fingerprint } })?;
        out.replies.push(commit);
        self.rekey = Rekey::None;
        self.prev_key = self.key.replace(key);
        self.drop_prev_on_new_key = true;
        self.key_uses = 0;
        self.key_since = now;
        out.events.push(Event::Rekeyed);
        Ok(())
    }

    fn on_commit_key(&mut self, exchange_id: i64, key_fingerprint: i64, now: i64, out: &mut Received) -> Result<()> {
        let Rekey::Accepted { exchange_id: ours, key } = &self.rekey else { return Ok(()) };
        if *ours != exchange_id {
            return Ok(());
        }
        if key.fingerprint() != key_fingerprint {
            return Err(Error::Protocol("re-key fingerprint mismatch after acceptKey".into()));
        }
        self.switch_to_accepted(&mut out.events);
        self.key_since = now;
        // Tell the initiator we switched, so it can drop the old key.
        let noop = self.encrypt(DecryptedMessage::Service { random_id: random_i64()?, action: Action::Noop })?;
        out.replies.push(noop);
        Ok(())
    }

    /// The previous key is dropped once a message under the new key arrived
    /// and nothing is missing.
    pub fn has_previous_key(&self) -> bool {
        self.prev_key.is_some()
    }

    pub fn rekey_in_progress(&self) -> bool {
        !matches!(self.rekey, Rekey::None)
    }
}

fn my_layer() -> i32 {
    MY_LAYER
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dh::tests::test_config;
    use crate::tl::TextMessage;

    /// A ready pair of chats (creator, participant) sharing a key.
    fn pair() -> (SecretChat, SecretChat) {
        let cfg = test_config();
        let a_pair = KeyPair::generate(&cfg, &[1; 256]).unwrap();
        let g_a = a_pair.public.clone();
        let mut a = SecretChat::outgoing(7, 70, 2, cfg.clone(), a_pair, 1000);
        let mut b = SecretChat::incoming(7, 70, 1, g_a, cfg, 1000);
        let (g_b, fp, b_notes) = b.accept(&[2; 256], 1000).unwrap();
        let a_notes = a.complete(&g_b, fp, 1000).unwrap();
        assert!(a.is_ready() && b.is_ready());
        assert_eq!(a.visualization(), b.visualization());
        for n in b_notes {
            let r = a.receive(&n.data, 1001).unwrap();
            assert!(r.events.contains(&Event::PeerLayer(MY_LAYER)));
        }
        for n in a_notes {
            b.receive(&n.data, 1001).unwrap();
        }
        assert_eq!(a.peer_layer, MY_LAYER);
        assert_eq!(b.peer_layer, MY_LAYER);
        (a, b)
    }

    fn text(s: &str) -> DecryptedMessage {
        DecryptedMessage::Message(TextMessage { random_id: random_i64().unwrap(), message: s.into(), ..Default::default() })
    }

    fn texts(r: &Received) -> Vec<String> {
        r.events.iter().filter_map(|e| if let Event::Message(m) = e { Some(m.message.clone()) } else { None }).collect()
    }

    #[test]
    fn key_exchange_and_messages_both_ways() {
        let (mut a, mut b) = pair();
        let m = a.encrypt(text("hi b")).unwrap();
        assert_eq!(texts(&b.receive(&m.data, 2000).unwrap()), vec!["hi b"]);
        let m = b.encrypt(text("hi a")).unwrap();
        assert_eq!(texts(&a.receive(&m.data, 2000).unwrap()), vec!["hi a"]);
    }

    #[test]
    fn fingerprint_mismatch_on_completion_is_refused() {
        let cfg = test_config();
        let a_pair = KeyPair::generate(&cfg, &[1; 256]).unwrap();
        let mut a = SecretChat::outgoing(1, 1, 2, cfg.clone(), a_pair.clone(), 0);
        let mut b = SecretChat::incoming(1, 1, 1, a_pair.public.clone(), cfg, 0);
        let (g_b, fp, _) = b.accept(&[], 0).unwrap();
        assert!(a.complete(&g_b, fp ^ 1, 0).is_err());
        assert!(!a.is_ready());
    }

    #[test]
    fn replayed_ciphertext_is_dropped() {
        let (mut a, mut b) = pair();
        let m = a.encrypt(text("once")).unwrap();
        assert_eq!(texts(&b.receive(&m.data, 0).unwrap()), vec!["once"]);
        let again = b.receive(&m.data, 0).unwrap();
        assert!(again.events.is_empty());
        assert!(again.aborted.is_none());
    }

    #[test]
    fn tampered_ciphertext_fails_closed_without_state_change() {
        let (mut a, mut b) = pair();
        let m = a.encrypt(text("secret")).unwrap();
        let before = b.seq.clone();
        let mut bad = m.data.clone();
        let n = bad.len();
        bad[n - 1] ^= 0x80;
        assert!(b.receive(&bad, 0).is_err());
        assert_eq!(b.seq, before);
        assert_eq!(texts(&b.receive(&m.data, 0).unwrap()), vec!["secret"]);
    }

    #[test]
    fn lost_messages_trigger_one_resend_and_are_recovered() {
        let (mut a, mut b) = pair();
        let m1 = a.encrypt(text("1")).unwrap();
        let _lost2 = a.encrypt(text("2")).unwrap();
        let _lost3 = a.encrypt(text("3")).unwrap();
        let m4 = a.encrypt(text("4")).unwrap();
        let m5 = a.encrypt(text("5")).unwrap();
        assert_eq!(texts(&b.receive(&m1.data, 0).unwrap()), vec!["1"]);
        let r = b.receive(&m4.data, 0).unwrap();
        assert!(texts(&r).is_empty());
        assert_eq!(r.replies.len(), 1, "one resend request");
        let r5 = b.receive(&m5.data, 0).unwrap();
        assert!(r5.replies.is_empty(), "no second request for the same hole");
        // a answers the resend request with 2 and 3.
        let answer = a.receive(&r.replies[0].data, 0).unwrap();
        assert_eq!(answer.replies.len(), 2);
        let first = b.receive(&answer.replies[0].data, 0).unwrap();
        assert_eq!(texts(&first), vec!["2"]);
        let rest = b.receive(&answer.replies[1].data, 0).unwrap();
        assert_eq!(texts(&rest), vec!["3", "4", "5"]);
        assert!(b.seq.gapless());
    }

    #[test]
    fn unsatisfiable_resend_aborts() {
        let (mut a, mut b) = pair();
        // b asks a to resend messages a never sent.
        let req = b.encrypt(DecryptedMessage::Service { random_id: 1, action: Action::Resend { start_seq_no: 101, end_seq_no: 201 } }).unwrap();
        let r = a.receive(&req.data, 0).unwrap();
        assert!(r.aborted.is_some());
        assert_eq!(a.status, Status::Closed);
        assert!(a.key_fingerprint().is_none(), "key wiped on abort");
    }

    #[test]
    fn ttl_typing_delete_screenshot_events() {
        let (mut a, mut b) = pair();
        for (action, want) in [
            (Action::SetTtl { seconds: 30 }, Event::SetTtl(30)),
            (Action::Typing { action: tl::Typing::Typing }, Event::Typing(tl::Typing::Typing)),
            (Action::DeleteMessages { random_ids: vec![5] }, Event::Delete(vec![5])),
            (Action::Screenshot { random_ids: vec![] }, Event::Screenshot(vec![])),
            (Action::ReadMessages { random_ids: vec![9] }, Event::Read(vec![9])),
            (Action::FlushHistory, Event::Flush),
        ] {
            let m = a.encrypt(DecryptedMessage::Service { random_id: random_i64().unwrap(), action }).unwrap();
            assert!(m.service);
            assert_eq!(b.receive(&m.data, 0).unwrap().events, vec![want]);
        }
        assert_eq!(b.ttl, 30);
    }

    #[test]
    fn layer_negotiation_uses_the_lower_layer() {
        let (mut a, mut b) = pair();
        // b pretends to be a layer-101 client.
        let note = {
            b.my_layer = 101;
            let (in_seq_no, out_seq_no) = b.seq.next_outgoing();
            let entry = SentEntry { out_seq_no, in_seq_no, layer: 101, message: DecryptedMessage::Service { random_id: 77, action: Action::NotifyLayer { layer: 101 } } };
            let o = b.seal(&entry).unwrap();
            b.sent.push_back(entry);
            o
        };
        let r = a.receive(&note.data, 0).unwrap();
        assert!(r.events.contains(&Event::PeerLayer(101)));
        assert_eq!(a.effective_layer(), 101);
        // a now writes spoilers away for b.
        let m = a
            .encrypt(DecryptedMessage::Message(TextMessage {
                random_id: 1234,
                message: "ab".into(),
                entities: vec![tl::Entity { offset: 0, length: 1, kind: tl::EntityKind::Spoiler }, tl::Entity { offset: 1, length: 1, kind: tl::EntityKind::Bold }],
                ..Default::default()
            }))
            .unwrap();
        let r = b.receive(&m.data, 0).unwrap();
        let Event::Message(got) = &r.events[0] else { panic!() };
        assert_eq!(got.entities.len(), 1);
    }

    #[test]
    fn unknown_body_from_newer_layer_still_advances_seq() {
        let (mut a, mut b) = pair();
        let (in_seq_no, out_seq_no) = a.seq.next_outgoing();
        let mut w = tl::Writer::new();
        w.u32(tl::id::LAYER);
        w.bytes(&[0; 15]);
        w.i32(200);
        w.i32(in_seq_no);
        w.i32(out_seq_no);
        w.u32(0x1234_5678);
        let data = crypto::encrypt(a.key.as_ref().unwrap(), true, &w.buf).unwrap();
        let r = b.receive(&data, 0).unwrap();
        assert!(matches!(r.events.last(), Some(Event::Unsupported { .. })));
        let next = a.encrypt(text("after")).unwrap();
        assert_eq!(texts(&b.receive(&next.data, 0).unwrap()), vec!["after"]);
    }

    #[test]
    fn rekey_full_flow_switches_both_sides() {
        let (mut a, mut b) = pair();
        let old_fp = a.key_fingerprint();
        let vis = a.visualization();
        let req = a.start_rekey(&[]).unwrap();
        let r = b.receive(&req.data, 0).unwrap();
        assert_eq!(r.replies.len(), 1); // acceptKey
        assert!(b.rekey_in_progress());
        let r = a.receive(&r.replies[0].data, 0).unwrap();
        assert_eq!(r.replies.len(), 1); // commitKey (old key)
        assert!(r.events.contains(&Event::Rekeyed));
        assert_ne!(a.key_fingerprint(), old_fp);
        assert!(a.has_previous_key());
        let r = b.receive(&r.replies[0].data, 0).unwrap();
        assert!(r.events.contains(&Event::Rekeyed));
        assert_eq!(a.key_fingerprint(), b.key_fingerprint());
        assert_eq!(r.replies.len(), 1); // noop under the new key
        let r = a.receive(&r.replies[0].data, 0).unwrap();
        assert!(r.events.is_empty());
        assert!(!a.has_previous_key(), "initiator drops the old key after a message under the new one");
        assert_eq!(a.visualization(), vis, "visualisation does not change with re-keying");
        // Messages still flow.
        let m = b.encrypt(text("new key")).unwrap();
        assert_eq!(texts(&a.receive(&m.data, 0).unwrap()), vec!["new key"]);
    }

    #[test]
    fn lost_commit_is_recovered_by_a_message_under_the_new_key() {
        let (mut a, mut b) = pair();
        let req = a.start_rekey(&[]).unwrap();
        let accept = b.receive(&req.data, 0).unwrap().replies.remove(0);
        let _lost_commit = a.receive(&accept.data, 0).unwrap();
        // commitKey is lost, but a's next message uses the new key: b switches.
        let m = a.encrypt(text("under new key")).unwrap();
        let r = b.receive(&m.data, 0).unwrap();
        // The commit's seq slot is missing, so the message waits for a resend.
        assert!(r.events.contains(&Event::Rekeyed));
        assert_eq!(a.key_fingerprint(), b.key_fingerprint());
    }

    #[test]
    fn simultaneous_rekey_smaller_exchange_id_loses() {
        let (mut a, mut b) = pair();
        let ra = a.start_rekey(&[]).unwrap();
        let rb = b.start_rekey(&[]).unwrap();
        let ida = match &a.rekey { Rekey::Requested { exchange_id, .. } => *exchange_id, _ => unreachable!() };
        let idb = match &b.rekey { Rekey::Requested { exchange_id, .. } => *exchange_id, _ => unreachable!() };
        let to_b = b.receive(&ra.data, 0).unwrap();
        let to_a = a.receive(&rb.data, 0).unwrap();
        if ida > idb {
            assert_eq!(to_b.replies.len(), 1, "b accepts a's larger id");
            assert!(to_a.replies.is_empty(), "a ignores b's smaller id");
        } else {
            assert_eq!(to_a.replies.len(), 1);
            assert!(to_b.replies.is_empty());
        }
    }

    #[test]
    fn bad_g_a_in_rekey_aborts_the_chat() {
        let (mut a, mut b) = pair();
        let m = a.encrypt(DecryptedMessage::Service { random_id: 5, action: Action::RequestKey { exchange_id: 1, g_a: vec![0; 255].into_iter().chain([2]).collect() } }).unwrap();
        let r = b.receive(&m.data, 0).unwrap();
        assert!(r.aborted.is_some());
        assert_eq!(b.status, Status::Closed);
    }

    #[test]
    fn rekey_is_due_after_100_messages_or_a_week() {
        let (mut a, _b) = pair();
        assert!(a.maybe_rekey(2000, &[]).unwrap().is_none());
        a.key_uses = REKEY_AFTER_MESSAGES + 1;
        assert!(a.maybe_rekey(2000, &[]).unwrap().is_some());
        let (mut a, _b) = pair();
        a.key_uses = 1;
        assert!(a.maybe_rekey(1000 + REKEY_AFTER_SECS - 10, &[]).unwrap().is_none());
        assert!(a.maybe_rekey(1001 + REKEY_AFTER_SECS + 10, &[]).unwrap().is_some());
        // Never two at once.
        assert!(a.start_rekey(&[]).is_err());
    }

    #[test]
    fn state_survives_serialisation() {
        let (mut a, mut b) = pair();
        let m = a.encrypt(text("before")).unwrap();
        b.receive(&m.data, 0).unwrap();
        let json = serde_json::to_vec(&b).unwrap();
        let mut b2: SecretChat = serde_json::from_slice::<SecretChat>(&json).unwrap().restore();
        // Replays are still rejected after a restart.
        assert!(b2.receive(&m.data, 0).unwrap().events.is_empty());
        let m = a.encrypt(text("after")).unwrap();
        assert_eq!(texts(&b2.receive(&m.data, 0).unwrap()), vec!["after"]);
    }

    #[test]
    fn closed_chats_refuse_everything() {
        let (mut a, mut b) = pair();
        let m = a.encrypt(text("x")).unwrap();
        b.close(None);
        assert!(b.receive(&m.data, 0).is_err());
        assert!(b.encrypt(text("y")).is_err());
    }
}

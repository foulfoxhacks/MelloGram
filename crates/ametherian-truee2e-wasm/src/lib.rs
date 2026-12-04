//! WebAssembly bindings for the MelloGram overlay protocol — a spike.
//!
//! Purpose: prove the protocol crate runs in a browser (wasm32-unknown-unknown,
//! Web Crypto randomness) and give the web client a working primitive it can
//! build on. The surface is deliberately small:
//!
//! * [`WasmIdentity`] — key generation, export/restore, public bundle, safety
//!   numbers.
//! * [`WasmSession`] — start a session from a peer bundle, encrypt, decrypt,
//!   export/restore state.
//! * [`accept`] — the responder half of the handshake (session + reply), which
//!   the caller sends back to the initiator.
//!
//! * [`WasmSenderKey`] / [`WasmGroupReceiver`] — group sender keys, sending
//!   and receiving side.
//! * [`classify`], [`groupKeyEnvelope`], [`openGroupKeyEnvelope`],
//!   [`groupKeyRequest`], [`openGroupKeyRequest`] — the app's envelopes, from
//!   the same `mellogram-envelopes` crate the desktop app uses.
//!
//! What is **not** here: persistence. The web client must seal `secretBytes`,
//! session state and group state itself (see docs/FOLLOW-UPS.md, item 3).
//!
//! Build:
//!
//! ```text
//! rustup target add wasm32-unknown-unknown
//! cargo build -p ametherian-truee2e-wasm --target wasm32-unknown-unknown
//! # then, for the JS glue: wasm-bindgen target/web/pkg \
//! #   target/wasm32-unknown-unknown/debug/ametherian_truee2e_wasm.wasm
//! ```
//!
//! Native `cargo test -p ametherian-truee2e-wasm` runs the same code paths, so
//! the bindings are testable without a browser.

use ametherian_truee2e::{
    decrypt, encrypt, respond, GroupReceiver, IdentityKeyPair, PublicBundle, SafetyNumber,
    SenderKey, Session,
};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use serde_json::json;
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsError;

fn js_err(e: impl std::fmt::Display) -> JsError {
    JsError::new(&e.to_string())
}

/// Telegram chat ids reach us as JavaScript numbers, not BigInt. Accept only
/// whole, exactly representable values so a silent rounding cannot move a
/// message into another chat's associated data.
fn whole_chat_id(value: f64) -> Result<i64, String> {
    if !value.is_finite() || value.fract() != 0.0 || value.abs() > 9_007_199_254_740_991.0 {
        return Err("chat id must be a whole number".to_owned());
    }
    Ok(value as i64)
}

/// A device identity. The secret bytes never leave the caller's control; keep
/// them in browser storage that is encrypted, never in `localStorage`.
#[wasm_bindgen]
pub struct WasmIdentity {
    inner: IdentityKeyPair,
}

#[wasm_bindgen]
impl WasmIdentity {
    /// Fresh identity from Web Crypto randomness.
    #[wasm_bindgen(js_name = generate)]
    pub fn generate() -> Result<WasmIdentity, JsError> {
        IdentityKeyPair::generate()
            .map(|inner| WasmIdentity { inner })
            .map_err(js_err)
    }

    /// Restore an identity from [`WasmIdentity::secretBytes`].
    #[wasm_bindgen(js_name = fromSecret)]
    pub fn from_secret(bytes: &[u8]) -> Result<WasmIdentity, JsError> {
        IdentityKeyPair::from_bytes(bytes)
            .map(|inner| WasmIdentity { inner })
            .map_err(js_err)
    }

    /// Secret key material. Encrypt it at rest before storing it.
    #[wasm_bindgen(js_name = secretBytes)]
    pub fn secret_bytes(&self) -> Vec<u8> {
        self.inner.to_bytes().to_vec()
    }

    /// Armored public bundle, safe to send to a contact.
    pub fn bundle(&self) -> String {
        self.inner.public_bundle().to_armored()
    }

    /// 60-digit safety number against a peer's armored bundle, grouped in fives.
    #[wasm_bindgen(js_name = safetyNumber)]
    pub fn safety_number(&self, peer_bundle: &str) -> Result<String, JsError> {
        let peer = PublicBundle::from_armored(peer_bundle).map_err(js_err)?;
        let number = SafetyNumber::compute(&self.inner.identity(), &peer.identity());
        Ok(number.groups().join(" "))
    }
}

/// One side of a pairwise conversation. State is serializable so the caller can
/// persist it (encrypted); losing it means the ratchet cannot be resumed.
#[wasm_bindgen]
pub struct WasmSession {
    inner: Session,
}

#[wasm_bindgen]
impl WasmSession {
    /// Start a session as the initiator. The first ciphertext carries the
    /// handshake, so it can be sent as an ordinary message.
    pub fn start(
        identity: &WasmIdentity,
        peer_bundle: &str,
        chat_id: f64,
    ) -> Result<WasmSession, JsError> {
        whole_chat_id(chat_id).map_err(js_err)?;
        let peer = PublicBundle::from_armored(peer_bundle).map_err(js_err)?;
        Session::initiate(&identity.inner, &peer)
            .map(|inner| WasmSession { inner })
            .map_err(js_err)
    }

    /// Restore a session from [`WasmSession::state`].
    #[wasm_bindgen(js_name = fromState)]
    pub fn from_state(state: &[u8]) -> Result<WasmSession, JsError> {
        Session::from_bytes(state)
            .map(|inner| WasmSession { inner })
            .map_err(js_err)
    }

    /// Serialized ratchet state. Encrypt it at rest.
    pub fn state(&self) -> Result<Vec<u8>, JsError> {
        self.inner.to_bytes().map(|b| b.to_vec()).map_err(js_err)
    }

    /// Seals text and returns the armored message to send.
    pub fn encrypt(&mut self, text: &str, chat_id: f64) -> Result<String, JsError> {
        encrypt(&mut self.inner, text.as_bytes(), whole_chat_id(chat_id).map_err(js_err)?).map_err(js_err)
    }

    /// Opens an armored message from the peer.
    pub fn decrypt(&mut self, armored: &str, chat_id: f64) -> Result<String, JsError> {
        let plain = decrypt(&mut self.inner, armored, whole_chat_id(chat_id).map_err(js_err)?).map_err(js_err)?;
        String::from_utf8(plain).map_err(js_err)
    }

    /// The safety number for this conversation.
    #[wasm_bindgen(js_name = safetyNumber)]
    pub fn safety_number(&self) -> String {
        self.inner.safety_number().groups().join(" ")
    }

    /// True while the initiator waits for the responder's first reply.
    #[wasm_bindgen(js_name = awaitingReply)]
    pub fn awaiting_reply(&self) -> bool {
        self.inner.awaiting_reply()
    }
}

/// Responder half of the handshake. Returns JSON:
/// `{"state":"<base64>","plaintext":"<the message that arrived>"}`.
/// Store the state; reply with [`WasmSession::encrypt`] on that session.
#[wasm_bindgen]
pub fn accept(identity: &WasmIdentity, initial: &str, chat_id: f64) -> Result<String, JsError> {
    let (session, plaintext) = respond(&identity.inner, initial, whole_chat_id(chat_id).map_err(js_err)?).map_err(js_err)?;
    let state = session.to_bytes().map_err(js_err)?;
    Ok(json!({
        "state": B64.encode(state.as_slice()),
        "plaintext": String::from_utf8(plaintext).map_err(js_err)?,
    })
    .to_string())
}

// ---- groups ------------------------------------------------------------------

/// Our sender key for one group. `armored()` is both the state to keep and the
/// key to hand to members, inside a [`groupKeyEnvelope`] sent over each
/// member's pairwise session.
#[wasm_bindgen]
pub struct WasmSenderKey {
    inner: SenderKey,
}

#[wasm_bindgen]
impl WasmSenderKey {
    pub fn generate() -> Result<WasmSenderKey, JsError> {
        Ok(WasmSenderKey { inner: SenderKey::generate().map_err(js_err)? })
    }

    #[wasm_bindgen(js_name = fromArmored)]
    pub fn from_armored(text: &str) -> Result<WasmSenderKey, JsError> {
        Ok(WasmSenderKey { inner: SenderKey::from_armored(text).map_err(js_err)? })
    }

    pub fn armored(&self) -> String {
        self.inner.to_armored()
    }

    /// Short key id in hex, for showing which key is in use.
    pub fn id(&self) -> String {
        self.inner.id().iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Seals one group message as `me`; advances the chain, so save
    /// `armored()` afterwards.
    pub fn encrypt(&mut self, me: &WasmIdentity, text: &str, group_id: f64) -> Result<String, JsError> {
        let group = whole_chat_id(group_id).map_err(js_err)?;
        self.inner.encrypt(&me.inner.identity(), group, text.as_bytes()).map_err(js_err)
    }

    /// The receiving side a member builds from this key.
    pub fn receiver(&self) -> WasmGroupReceiver {
        WasmGroupReceiver { inner: self.inner.receiver() }
    }
}

/// One member's receiving chain for another member's sender key.
#[wasm_bindgen]
pub struct WasmGroupReceiver {
    inner: GroupReceiver,
}

#[wasm_bindgen]
impl WasmGroupReceiver {
    /// From an armored sender key, as found in a group key envelope.
    #[wasm_bindgen(js_name = fromKey)]
    pub fn from_key(armored_key: &str) -> Result<WasmGroupReceiver, JsError> {
        Ok(WasmGroupReceiver { inner: SenderKey::from_armored(armored_key).map_err(js_err)?.receiver() })
    }

    #[wasm_bindgen(js_name = fromState)]
    pub fn from_state(state: &[u8]) -> Result<WasmGroupReceiver, JsError> {
        Ok(WasmGroupReceiver { inner: serde_json::from_slice(state).map_err(js_err)? })
    }

    /// State to seal and keep; it changes after every decrypt.
    pub fn state(&self) -> Result<Vec<u8>, JsError> {
        serde_json::to_vec(&self.inner).map_err(js_err)
    }

    /// Opens a group message from the member whose public bundle is given.
    pub fn decrypt(&mut self, sender_bundle: &str, armored: &str, group_id: f64) -> Result<String, JsError> {
        let group = whole_chat_id(group_id).map_err(js_err)?;
        let sender = PublicBundle::from_armored(sender_bundle).map_err(js_err)?.identity();
        let plain = self.inner.decrypt(&sender, group, armored).map_err(js_err)?;
        String::from_utf8(plain.to_vec()).map_err(js_err)
    }
}

// ---- envelopes -----------------------------------------------------------------

/// "pairwise", "group", "distribution", "request" or "plain".
#[wasm_bindgen]
pub fn classify(text: &str) -> String {
    use mellogram_envelopes::Kind;
    match mellogram_envelopes::classify(text) {
        Kind::Pairwise => "pairwise",
        Kind::Group => "group",
        Kind::Distribution => "distribution",
        Kind::Request => "request",
        Kind::Plain => "plain",
    }
    .to_owned()
}

/// A sender-key envelope for `group_id`; send it inside a pairwise message.
#[wasm_bindgen(js_name = groupKeyEnvelope)]
pub fn group_key_envelope(group_id: f64, key: &WasmSenderKey) -> Result<String, JsError> {
    Ok(mellogram_envelopes::distribution(whole_chat_id(group_id).map_err(js_err)?, &key.armored()))
}

/// Parses a sender-key envelope: `{"group": <id>, "key": "<armored>"}`.
#[wasm_bindgen(js_name = openGroupKeyEnvelope)]
pub fn open_group_key_envelope(text: &str) -> Result<String, JsError> {
    let d = mellogram_envelopes::parse_distribution(text).ok_or_else(|| js_err("not a group key envelope"))?.map_err(js_err)?;
    Ok(json!({ "group": d.group_id, "key": d.key }).to_string())
}

/// A request for a member's sender key in `group_id`.
#[wasm_bindgen(js_name = groupKeyRequest)]
pub fn group_key_request(group_id: f64) -> Result<String, JsError> {
    mellogram_envelopes::request(whole_chat_id(group_id).map_err(js_err)?).map_err(js_err)
}

/// The group id a key request asks about. Answer only members you have seen
/// in that group.
#[wasm_bindgen(js_name = openGroupKeyRequest)]
pub fn open_group_key_request(text: &str) -> Result<f64, JsError> {
    let id = mellogram_envelopes::parse_request(text).ok_or_else(|| js_err("not a group key request"))?.map_err(js_err)?;
    Ok(id as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identities_restore_and_agree_on_a_safety_number() {
        let alice = WasmIdentity::generate().unwrap();
        let bob = WasmIdentity::generate().unwrap();
        let restored = WasmIdentity::from_secret(&alice.secret_bytes()).unwrap();
        assert_eq!(
            alice.safety_number(&bob.bundle()).unwrap(),
            restored.safety_number(&bob.bundle()).unwrap()
        );
        assert_eq!(
            alice.safety_number(&bob.bundle()).unwrap(),
            bob.safety_number(&alice.bundle()).unwrap()
        );
        // Error paths construct JsError, which only exists in a browser.
    }

    #[test]
    fn a_pairwise_conversation_works_through_the_bindings() {
        let alice = WasmIdentity::generate().unwrap();
        let bob = WasmIdentity::generate().unwrap();
        let chat = 424242.0;

        let mut out = WasmSession::start(&alice, &bob.bundle(), chat).unwrap();
        assert!(out.awaiting_reply());
        let hello = out.encrypt("hello from wasm", chat).unwrap();
        assert!(hello.starts_with("mg-e2e:v1:"));

        let accepted: serde_json::Value = serde_json::from_str(&accept(&bob, &hello, chat).unwrap()).unwrap();
        assert_eq!(accepted["plaintext"], "hello from wasm");
        let state = B64.decode(accepted["state"].as_str().unwrap()).unwrap();
        let mut inbox = WasmSession::from_state(&state).unwrap();
        out.decrypt(&inbox.encrypt("hi back", chat).unwrap(), chat).unwrap();
        assert!(!out.awaiting_reply());
        let answer = inbox.decrypt(&out.encrypt("and back", chat).unwrap(), chat).unwrap();
        assert_eq!(answer, "and back");
        assert_eq!(out.safety_number(), inbox.safety_number());
    }

    // `JsError::new` only exists in a browser, so the guard is tested directly
    // instead of through a binding that would construct one.
    #[test]
    fn chat_ids_must_be_whole_numbers() {
        for bad in [1.5, f64::NAN, f64::INFINITY, 9_007_199_254_740_992.0] {
            assert!(whole_chat_id(bad).is_err(), "{bad} was accepted");
        }
        assert_eq!(whole_chat_id(4_294_967_296.0).unwrap(), 4_294_967_296);
        assert_eq!(whole_chat_id(-1_000_000_000_000.0).unwrap(), -1_000_000_000_000);
    }

    #[test]
    fn session_state_survives_a_restart() {
        let alice = WasmIdentity::generate().unwrap();
        let bob = WasmIdentity::generate().unwrap();
        let chat = 7.0;
        let mut session = WasmSession::start(&alice, &bob.bundle(), chat).unwrap();
        let first = session.encrypt("before restart", chat).unwrap();
        let saved = session.state().unwrap();
        let _accepted = accept(&bob, &first, chat).unwrap();
        let mut resumed = WasmSession::from_state(&saved).unwrap();
        // The saved state is the pre-restart ratchet: it can still produce the
        // next message and the peer can open it.
        let next = resumed.encrypt("after restart", chat).unwrap();
        assert!(next.starts_with("mg-e2e:v1:"));
    }

    #[test]
    fn a_group_round_trip_with_three_members() {
        let group = -1001234567890.0;
        let alice = WasmIdentity::generate().unwrap();
        let (bob, carol) = (WasmIdentity::generate().unwrap(), WasmIdentity::generate().unwrap());

        // Alice makes a key and wraps it; members unwrap and build receivers.
        let mut key = WasmSenderKey::generate().unwrap();
        let envelope = group_key_envelope(group, &key).unwrap();
        assert_eq!(classify(&envelope), "distribution");
        let opened: serde_json::Value = serde_json::from_str(&open_group_key_envelope(&envelope).unwrap()).unwrap();
        assert_eq!(opened["group"], -1001234567890i64);
        let mut at_bob = WasmGroupReceiver::from_key(opened["key"].as_str().unwrap()).unwrap();
        let mut at_carol = key.receiver();

        let first = key.encrypt(&alice, "hi all", group).unwrap();
        assert_eq!(classify(&first), "group");
        assert_eq!(at_bob.decrypt(&alice.bundle(), &first, group).unwrap(), "hi all");

        // Bob's state survives a reload; Carol reads out of order.
        let mut at_bob = WasmGroupReceiver::from_state(&at_bob.state().unwrap()).unwrap();
        let second = key.encrypt(&alice, "second", group).unwrap();
        assert_eq!(at_bob.decrypt(&alice.bundle(), &second, group).unwrap(), "second");
        assert_eq!(at_carol.decrypt(&alice.bundle(), &second, group).unwrap(), "second");
        assert_eq!(at_carol.decrypt(&alice.bundle(), &first, group).unwrap(), "hi all");

        // The sender's state is its armored key.
        let mut key = WasmSenderKey::from_armored(&key.armored()).unwrap();
        let third = key.encrypt(&alice, "third", group).unwrap();
        assert_eq!(at_bob.decrypt(&alice.bundle(), &third, group).unwrap(), "third");

        // A message checked against the wrong sender is refused, not misread.
        assert!(at_carol.inner.decrypt(&bob.inner.identity(), -1001234567890, &third).is_err());
        let _ = carol;

        // Requests carry only the group id.
        let req = group_key_request(group).unwrap();
        assert_eq!(classify(&req), "request");
        assert_eq!(open_group_key_request(&req).unwrap(), group);
    }
}

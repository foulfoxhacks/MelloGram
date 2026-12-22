//! Telegram secret chats for MelloGram.
//!
//! This is Telegram's own end-to-end protocol (core.telegram.org/api/end-to-end),
//! interoperable with official apps that support secret chats. It is separate
//! from MelloGram's in-app privacy overlay (`mellogram-e2e`), which encrypts
//! inside ordinary cloud chats and only works between MelloGram users.
//!
//! The crate is network-free: [`chat::SecretChat`] takes bytes Telegram
//! delivered and returns bytes to send, so every rule (DH checks, msg_key
//! verification, seq_no, layers, re-keying) is unit-tested without a server.
//!
//! Independent implementation from the public specification; no code from
//! Telegram's apps was used. **Needs an external security review before it
//! is enabled by default.**

pub mod chat;
pub mod crypto;
pub mod dh;
pub mod seq;
pub mod tl;

pub use chat::{Event, Outgoing, Received, SecretChat, Status, MY_LAYER};
pub use crypto::{FileSecret, SharedKey};
pub use dh::{DhConfig, KeyPair};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// Telegram's DH parameters or a peer's public value failed a check.
    #[error("key exchange: {0}")]
    Dh(String),
    /// A message could not be decrypted or verified (dropped, nothing changes).
    #[error("decryption: {0}")]
    Crypto(String),
    /// The peer broke the protocol (seq_no, resend…): the chat must be aborted.
    #[error("protocol violation: {0}")]
    Protocol(String),
    #[error("malformed message: {0}")]
    Decode(String),
    #[error("cannot encode: {0}")]
    Encode(String),
    #[error("{0}")]
    State(String),
}

pub type Result<T> = std::result::Result<T, Error>;

pub(crate) fn random_bytes(n: usize) -> Result<Vec<u8>> {
    let mut v = vec![0u8; n];
    getrandom::fill(&mut v).map_err(|e| Error::Crypto(format!("no randomness: {e}")))?;
    Ok(v)
}

/// A random non-zero 64-bit id (random_id, exchange_id).
pub fn random_i64() -> Result<i64> {
    loop {
        let b = random_bytes(8)?;
        let v = i64::from_le_bytes(b.try_into().unwrap());
        if v != 0 {
            return Ok(v);
        }
    }
}

/// A random 32-bit id for `messages.requestEncryption`.
pub fn random_i32() -> Result<i32> {
    let b = random_bytes(4)?;
    Ok(i32::from_le_bytes(b.try_into().unwrap()))
}

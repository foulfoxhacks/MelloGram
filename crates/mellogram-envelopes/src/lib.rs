//! The overlay's app-layer envelopes, shared by the desktop app
//! (`mellogram-e2e`) and the browser build (`ametherian-truee2e-wasm`).
//!
//! Every overlay text on Telegram starts with a versioned prefix:
//!
//! | Prefix | What it is | Travels |
//! | --- | --- | --- |
//! | `mg-e2e:v1:` | a pairwise Double Ratchet message | in a one-to-one chat |
//! | `mg-e2e-g:v1:` | a group message under a sender key | in a group |
//! | `mg-e2e-groupkey:v1:` | a sender key for one group | *inside* a pairwise message |
//! | `mg-e2e-groupkeyreq:v1:` | a request for that key | *inside* a pairwise message |
//!
//! The first two are produced by the protocol crate (`ametherian-truee2e`);
//! this crate only classifies them. The key envelopes are built and parsed
//! here. Their body is base64 JSON so new fields can be added without a new
//! version; a reader ignores fields it does not know.
//!
//! The safety rule for requests lives with the caller: answer one only for a
//! member in the remembered member list, and never compare a truncated roster.
#![forbid(unsafe_code)]

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;

/// Pairwise ratchet message (from `ametherian-truee2e`).
pub const PAIRWISE_PREFIX: &str = "mg-e2e:v1:";
/// Group message sealed with a sender key (from `ametherian-truee2e`).
pub const GROUP_PREFIX: &str = "mg-e2e-g:v1:";
/// A sender key for one group, sent inside a pairwise message.
pub const DISTRIBUTION_PREFIX: &str = "mg-e2e-groupkey:v1:";
/// A request for a member's sender key, sent inside a pairwise message.
pub const REQUEST_PREFIX: &str = "mg-e2e-groupkeyreq:v1:";

/// Envelope bodies are tiny; anything larger is refused before decoding.
const MAX_BODY: usize = 8 * 1024;

/// What an overlay text is, by its prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Pairwise,
    Group,
    Distribution,
    Request,
    /// Not an overlay text.
    Plain,
}

/// Classifies `text` by prefix. Leading whitespace is ignored, as Telegram
/// clients sometimes add it.
pub fn classify(text: &str) -> Kind {
    let t = text.trim_start();
    // Longest prefixes first: they share the "mg-e2e" stem.
    if t.starts_with(REQUEST_PREFIX) {
        Kind::Request
    } else if t.starts_with(DISTRIBUTION_PREFIX) {
        Kind::Distribution
    } else if t.starts_with(GROUP_PREFIX) {
        Kind::Group
    } else if t.starts_with(PAIRWISE_PREFIX) {
        Kind::Pairwise
    } else {
        Kind::Plain
    }
}

/// Why an envelope could not be read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnvelopeError {
    Malformed,
    MissingGroup,
    NotAGroup,
    MissingKey,
}

impl std::fmt::Display for EnvelopeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            EnvelopeError::Malformed => "the envelope is malformed",
            EnvelopeError::MissingGroup => "the envelope has no group id",
            EnvelopeError::NotAGroup => "the envelope names a chat that is not a group",
            EnvelopeError::MissingKey => "the envelope has no key",
        })
    }
}

impl std::error::Error for EnvelopeError {}

/// A parsed sender-key envelope. `key` is the armored `mg-e2e-sk:v1:` key,
/// still to be checked by the protocol crate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Distribution {
    pub group_id: i64,
    pub key: String,
}

fn body(prefix: &str, value: serde_json::Value) -> String {
    let mut text = String::from(prefix);
    text.push_str(&STANDARD.encode(value.to_string()));
    text
}

fn open(prefix: &str, text: &str) -> Option<Result<serde_json::Value, EnvelopeError>> {
    let rest = text.trim().strip_prefix(prefix)?;
    if rest.len() > MAX_BODY {
        return Some(Err(EnvelopeError::Malformed));
    }
    Some(
        STANDARD
            .decode(rest)
            .ok()
            .and_then(|json| serde_json::from_slice(&json).ok())
            .ok_or(EnvelopeError::Malformed),
    )
}

fn group_of(value: &serde_json::Value) -> Result<i64, EnvelopeError> {
    let id = value.get("group").and_then(|v| v.as_i64()).ok_or(EnvelopeError::MissingGroup)?;
    // Telegram groups and supergroups have negative ids in MelloGram.
    if id >= 0 {
        return Err(EnvelopeError::NotAGroup);
    }
    Ok(id)
}

/// Builds a sender-key envelope for `group_id` carrying `armored_key`.
pub fn distribution(group_id: i64, armored_key: &str) -> String {
    body(DISTRIBUTION_PREFIX, serde_json::json!({ "group": group_id, "key": armored_key }))
}

/// Parses a sender-key envelope. `None` when `text` is not one.
pub fn parse_distribution(text: &str) -> Option<Result<Distribution, EnvelopeError>> {
    Some(open(DISTRIBUTION_PREFIX, text)?.and_then(|v| {
        let group_id = group_of(&v)?;
        let key = v.get("key").and_then(|k| k.as_str()).ok_or(EnvelopeError::MissingKey)?;
        Ok(Distribution { group_id, key: key.to_owned() })
    }))
}

/// Builds a request for a member's sender key in `group_id`.
pub fn request(group_id: i64) -> Result<String, EnvelopeError> {
    if group_id >= 0 {
        return Err(EnvelopeError::NotAGroup);
    }
    Ok(body(REQUEST_PREFIX, serde_json::json!({ "group": group_id })))
}

/// Parses a key request and returns its group id. `None` when `text` is not one.
pub fn parse_request(text: &str) -> Option<Result<i64, EnvelopeError>> {
    Some(open(REQUEST_PREFIX, text)?.and_then(|v| group_of(&v)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const GROUP: i64 = -1001234567890;

    #[test]
    fn classify_by_prefix() {
        assert_eq!(classify("mg-e2e:v1:abc"), Kind::Pairwise);
        assert_eq!(classify("  mg-e2e-g:v1:abc"), Kind::Group);
        assert_eq!(classify(&distribution(GROUP, "k")), Kind::Distribution);
        assert_eq!(classify(&request(GROUP).unwrap()), Kind::Request);
        assert_eq!(classify("hello"), Kind::Plain);
        assert_eq!(classify("mg-e2e-x:v1:"), Kind::Plain);
    }

    #[test]
    fn distributions_round_trip() {
        let text = distribution(GROUP, "mg-e2e-sk:v1:KEY");
        // The wire format the desktop app has always sent.
        assert!(text.starts_with("mg-e2e-groupkey:v1:eyJ"));
        let d = parse_distribution(&text).unwrap().unwrap();
        assert_eq!(d, Distribution { group_id: GROUP, key: "mg-e2e-sk:v1:KEY".into() });
        assert!(parse_distribution("hello").is_none());
        assert!(parse_distribution(&request(GROUP).unwrap()).is_none());
    }

    #[test]
    fn requests_round_trip() {
        assert_eq!(parse_request(&request(GROUP).unwrap()), Some(Ok(GROUP)));
        assert_eq!(request(42), Err(EnvelopeError::NotAGroup));
    }

    #[test]
    fn bad_envelopes_are_errors_not_panics() {
        let enc = |s: &str| STANDARD.encode(s);
        assert_eq!(parse_request("mg-e2e-groupkeyreq:v1:@@@"), Some(Err(EnvelopeError::Malformed)));
        assert_eq!(parse_request(&format!("{REQUEST_PREFIX}{}", enc("{}"))), Some(Err(EnvelopeError::MissingGroup)));
        assert_eq!(parse_request(&format!("{REQUEST_PREFIX}{}", enc(r#"{"group":7}"#))), Some(Err(EnvelopeError::NotAGroup)));
        assert_eq!(parse_distribution(&format!("{DISTRIBUTION_PREFIX}{}", enc(r#"{"group":-5}"#))), Some(Err(EnvelopeError::MissingKey)));
        let huge = format!("{DISTRIBUTION_PREFIX}{}", "A".repeat(MAX_BODY + 4));
        assert_eq!(parse_distribution(&huge), Some(Err(EnvelopeError::Malformed)));
        // Unknown fields are ignored, so the format can grow.
        let extra = format!("{REQUEST_PREFIX}{}", enc(r#"{"group":-9,"since":3}"#));
        assert_eq!(parse_request(&extra), Some(Ok(-9)));
    }
}

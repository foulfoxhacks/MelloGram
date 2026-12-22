//! WEB proxy (Telegram Desktop 7.1, "Add new WEB proxy type to connection
//! settings"), from the public wire contract in
//! github.com/telegramdesktop/tproxy-server (PROTOCOL.md, protocol v1).
//!
//! A WEB proxy is a hostname on HTTPS port 443 plus an MTProxy secret. The
//! app opens `https://<host>/?bridge=<capability>` in a hidden webview; the
//! page the relay serves exchanges a one-time bootstrap token for a session
//! and then carries the app's ordinary MTProxy connections as multiplexed
//! frames (OPEN / DATA / WINDOW / CLOSE) over HTTPS long polling or
//! WebSockets. Without a valid capability the host answers like an ordinary
//! website, which is what makes it hard to probe.
//!
//! Implemented here: secret decoding, the bridge capability, the bridge URL
//! and the shared frame codec, all with tests. **Not implemented yet:** the
//! webview hand-off (the `TelegramWebProxy` bridge object the page talks to)
//! and the carrier loop, so WEB proxies can be saved and shared but MelloGram
//! does not connect through them yet. [`super::ProxySpec::connectable`] is
//! false for them and the UI says so.

use base64::Engine as _;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

/// Context label for root deployments.
const CONTEXT_V1: &str = "tdesktop-web-proxy-bridge-v1";

/// Decodes a WEB proxy secret: hex, or base64url where a leading `0x70`
/// marks the base-path form. Returns the MTProxy secret bytes.
pub fn decode_secret(text: &str) -> Result<Vec<u8>, String> {
    let text = text.trim();
    let bytes = match super::unhex(text) {
        Some(b) => b,
        None => {
            let b = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(text.trim_end_matches('='))
                .map_err(|_| "the WEB proxy secret is neither hex nor base64url".to_owned())?;
            if b.len() >= 17 && b[0] == 0x70 {
                b[1..].to_vec()
            } else {
                b
            }
        }
    };
    let ok = bytes.len() == 16 || (bytes.len() == 17 && bytes[0] == 0xdd) || (bytes.len() >= 21 && bytes[0] == 0xee);
    if ok {
        Ok(bytes)
    } else {
        Err("this is not a WEB proxy secret (16 bytes, dd + 16 bytes, or ee + 16 bytes + domain)".into())
    }
}

/// HMAC-SHA256(secret, "tdesktop-web-proxy-bridge-v1\n" + host), base64url
/// without padding (43 characters). `host` must be the canonical lowercase
/// ASCII form.
pub fn bridge_capability(host: &str, secret: &[u8]) -> String {
    let mut m = <Hmac<Sha256> as KeyInit>::new_from_slice(secret).expect("HMAC takes any key length");
    m.update(CONTEXT_V1.as_bytes());
    m.update(b"\n");
    m.update(host.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(m.finalize().into_bytes())
}

/// The page a webview would load for a root deployment.
pub fn bridge_url(host: &str, secret: &[u8]) -> String {
    format!("https://{host}/?bridge={}", bridge_capability(host, secret))
}

/// Frame types of the shared layout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameType {
    Open = 0x01,
    Data = 0x02,
    Close = 0x03,
    Window = 0x04,
    Ping = 0x05,
    Pong = 0x06,
    Hello = 0x10,
    Welcome = 0x11,
    Bye = 0x1f,
}

impl FrameType {
    fn from_u8(v: u8) -> Option<Self> {
        Some(match v {
            0x01 => Self::Open,
            0x02 => Self::Data,
            0x03 => Self::Close,
            0x04 => Self::Window,
            0x05 => Self::Ping,
            0x06 => Self::Pong,
            0x10 => Self::Hello,
            0x11 => Self::Welcome,
            0x1f => Self::Bye,
            _ => return None,
        })
    }
}

/// Largest payload of one frame.
pub const MAX_PAYLOAD: usize = 1 << 20;
/// Credit each stream starts with, per direction.
pub const INITIAL_WINDOW: u32 = 4 << 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub kind: FrameType,
    /// 24-bit stream id (0 for session frames).
    pub stream: u32,
    pub payload: Vec<u8>,
}

impl Frame {
    /// `type:u8 | stream_id:u24 | payload_length:u32 | payload`, big-endian.
    pub fn encode(&self, out: &mut Vec<u8>) {
        out.push(self.kind as u8);
        out.extend_from_slice(&self.stream.to_be_bytes()[1..]);
        out.extend_from_slice(&(self.payload.len() as u32).to_be_bytes());
        out.extend_from_slice(&self.payload);
    }

    /// Decodes one frame from the front of `buf`: Ok(None) when more bytes
    /// are needed, otherwise the frame and the bytes it used.
    pub fn decode(buf: &[u8]) -> Result<Option<(Frame, usize)>, String> {
        if buf.len() < 8 {
            return Ok(None);
        }
        let kind = FrameType::from_u8(buf[0]).ok_or_else(|| format!("unknown WEB proxy frame type {:#04x}", buf[0]))?;
        let stream = u32::from_be_bytes([0, buf[1], buf[2], buf[3]]);
        let len = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]) as usize;
        if len > MAX_PAYLOAD {
            return Err("WEB proxy frame too large".into());
        }
        if buf.len() < 8 + len {
            return Ok(None);
        }
        let session = matches!(kind, FrameType::Ping | FrameType::Pong | FrameType::Hello | FrameType::Welcome | FrameType::Bye);
        if session != (stream == 0) {
            return Err("WEB proxy frame on the wrong stream".into());
        }
        if kind == FrameType::Window && (len != 4 || buf[8..12] == [0; 4]) {
            return Err("WEB proxy WINDOW frame must carry a non-zero 32-bit delta".into());
        }
        Ok(Some((Frame { kind, stream, payload: buf[8..8 + len].to_vec() }, 8 + len)))
    }

    pub fn hello() -> Self {
        Frame { kind: FrameType::Hello, stream: 0, payload: vec![1] }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets() {
        assert_eq!(decode_secret("00112233445566778899aabbccddeeff").unwrap().len(), 16);
        assert_eq!(decode_secret("dd00112233445566778899aabbccddeeff").unwrap()[0], 0xdd);
        let mut marked = vec![0x70];
        marked.extend_from_slice(&[5u8; 16]);
        let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&marked);
        assert_eq!(decode_secret(&b64).unwrap(), vec![5u8; 16]);
        assert!(decode_secret("0011").is_err());
        assert!(decode_secret("ee00112233445566778899aabbccddeeff61").is_err(), "ee needs a real domain");
    }

    #[test]
    fn capability_shape() {
        let secret = [0x11u8; 16];
        let cap = bridge_capability("proxy.example.com", &secret);
        assert_eq!(cap.len(), 43);
        assert!(cap.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        assert_ne!(cap, bridge_capability("proxy.example.org", &secret));
        let mut dd = vec![0xdd];
        dd.extend_from_slice(&secret);
        assert_ne!(cap, bridge_capability("proxy.example.com", &dd), "the dd byte is part of the key");
        assert!(bridge_url("proxy.example.com", &secret).starts_with("https://proxy.example.com/?bridge="));
    }

    #[test]
    fn frames_round_trip() {
        let mut buf = Vec::new();
        Frame::hello().encode(&mut buf);
        Frame { kind: FrameType::Data, stream: 0x01_0203, payload: b"abc".to_vec() }.encode(&mut buf);
        Frame { kind: FrameType::Window, stream: 7, payload: 4096u32.to_be_bytes().to_vec() }.encode(&mut buf);
        assert_eq!(&buf[..9], &[0x10, 0, 0, 0, 0, 0, 0, 1, 1]);
        let (a, n) = Frame::decode(&buf).unwrap().unwrap();
        assert_eq!(a, Frame::hello());
        let (b, m) = Frame::decode(&buf[n..]).unwrap().unwrap();
        assert_eq!(b.stream, 0x01_0203);
        assert_eq!(b.payload, b"abc");
        let (c, _) = Frame::decode(&buf[n + m..]).unwrap().unwrap();
        assert_eq!(c.kind, FrameType::Window);
        assert_eq!(Frame::decode(&buf[..5]).unwrap(), None);
        assert!(Frame::decode(&[0x02, 0, 0, 0, 0, 0, 0, 0]).is_err(), "DATA on stream 0");
        assert!(Frame::decode(&[0x04, 0, 0, 1, 0, 0, 0, 4, 0, 0, 0, 0]).is_err(), "zero WINDOW");
        assert!(Frame::decode(&[0x7f, 0, 0, 1, 0, 0, 0, 0]).is_err());
    }
}

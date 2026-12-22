//! Proxies for the Telegram connection, with the same types Telegram's own
//! apps offer: SOCKS5 (optionally with a username and password), HTTP
//! (CONNECT), MTProto proxies (plain, `dd` random-padding and `ee` fake-TLS
//! secrets) and the WEB proxy type that Telegram Desktop added in 7.1.
//!
//! grammers 0.12 can only dial Telegram through a SOCKS5 proxy (and only the
//! `socks5` scheme), so every proxy goes through a small loopback SOCKS5
//! [`relay`] in this process. The relay opens the real upstream connection
//! (SOCKS5, HTTP CONNECT, MTProto proxy or direct), applies the MTProto
//! transport obfuscation itself and can switch to another proxy for every new
//! connection without restarting the client.
//!
//! Everything here follows the public specifications
//! (core.telegram.org/mtproto/mtproto-transports, the MTProxy docs and the
//! tproxy-server PROTOCOL.md for WEB proxies); no Telegram client code was
//! copied.

pub mod faketls;
pub mod obfs;
pub mod relay;
pub mod webproxy;

use serde::{Deserialize, Serialize};

/// One proxy, with its credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ProxySpec {
    Socks5 {
        host: String,
        port: u16,
        #[serde(default)]
        username: Option<String>,
        #[serde(default)]
        password: Option<String>,
    },
    Http {
        host: String,
        port: u16,
        #[serde(default)]
        username: Option<String>,
        #[serde(default)]
        password: Option<String>,
    },
    Mtproto {
        host: String,
        port: u16,
        /// Hex form of the secret (16 bytes, `dd` + 16, or `ee` + 16 + domain).
        secret: String,
    },
    /// WEB proxy (Telegram Desktop 7.1): a hostname on HTTPS port 443 and an
    /// MTProxy secret. See [`webproxy`] for what is and is not supported.
    Web { host: String, secret: String },
}

impl ProxySpec {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Socks5 { .. } => "socks5",
            Self::Http { .. } => "http",
            Self::Mtproto { .. } => "mtproto",
            Self::Web { .. } => "web",
        }
    }

    pub fn host(&self) -> &str {
        match self {
            Self::Socks5 { host, .. } | Self::Http { host, .. } | Self::Mtproto { host, .. } | Self::Web { host, .. } => host,
        }
    }

    pub fn port(&self) -> u16 {
        match self {
            Self::Socks5 { port, .. } | Self::Http { port, .. } | Self::Mtproto { port, .. } => *port,
            Self::Web { .. } => 443,
        }
    }

    /// The secret part (password or MTProxy secret), if any.
    pub fn secret(&self) -> Option<&str> {
        match self {
            Self::Socks5 { password, .. } | Self::Http { password, .. } => password.as_deref(),
            Self::Mtproto { secret, .. } | Self::Web { secret, .. } => Some(secret),
        }
    }

    /// Same proxy with the secret replaced (for storing it elsewhere).
    pub fn with_secret(&self, value: Option<String>) -> Self {
        let mut out = self.clone();
        match &mut out {
            Self::Socks5 { password, .. } | Self::Http { password, .. } => *password = value,
            Self::Mtproto { secret, .. } | Self::Web { secret, .. } => *secret = value.unwrap_or_default(),
        }
        out
    }

    /// Whether the relay can carry this proxy today.
    pub fn connectable(&self) -> bool {
        !matches!(self, Self::Web { .. })
    }

    /// Checks host, port and secret.
    pub fn validate(&self) -> Result<(), String> {
        validate_host(self.host())?;
        if self.port() == 0 {
            return Err("the port must be between 1 and 65535".into());
        }
        match self {
            Self::Mtproto { secret, .. } => MtSecret::parse(secret).map(|_| ()),
            Self::Web { secret, .. } => webproxy::decode_secret(secret).map(|_| ()),
            Self::Socks5 { username, password, .. } | Self::Http { username, password, .. } => {
                if username.as_deref().is_some_and(|u| u.len() > 255) || password.as_deref().is_some_and(|p| p.len() > 255) {
                    return Err("username and password can be at most 255 bytes".into());
                }
                Ok(())
            }
        }
    }

    /// A shareable link, in the format Telegram's apps use. It contains the
    /// secret or password: only build it when the user asks to share.
    pub fn to_link(&self) -> String {
        let q = |s: &str| url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>();
        match self {
            Self::Mtproto { host, port, secret } => format!("https://t.me/proxy?server={}&port={port}&secret={}", q(host), q(secret)),
            Self::Socks5 { host, port, username, password } => {
                let mut s = format!("https://t.me/socks?server={}&port={port}", q(host));
                if let Some(u) = username.as_deref().filter(|u| !u.is_empty()) {
                    s.push_str(&format!("&user={}", q(u)));
                }
                if let Some(p) = password.as_deref().filter(|p| !p.is_empty()) {
                    s.push_str(&format!("&pass={}", q(p)));
                }
                s
            }
            Self::Http { host, port, username, password } => {
                let auth = match (username.as_deref().filter(|u| !u.is_empty()), password.as_deref()) {
                    (Some(u), Some(p)) if !p.is_empty() => format!("{}:{}@", q(u), q(p)),
                    (Some(u), _) => format!("{}@", q(u)),
                    _ => String::new(),
                };
                format!("http://{auth}{host}:{port}")
            }
            Self::Web { host, secret } => format!("https://t.me/webproxy?server={}&secret={}", q(host), q(secret)),
        }
    }

    /// `host:port` (with brackets for IPv6), for display.
    pub fn address(&self) -> String {
        let host = self.host();
        if host.contains(':') {
            format!("[{host}]:{}", self.port())
        } else {
            format!("{host}:{}", self.port())
        }
    }
}

/// Accepts DNS names, IPv4 and IPv6 literals (without brackets).
pub fn validate_host(host: &str) -> Result<(), String> {
    let ok = !host.is_empty()
        && host.len() <= 253
        && (host.parse::<std::net::IpAddr>().is_ok()
            || host.split('.').all(|label| !label.is_empty() && label.len() <= 63 && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')));
    if ok {
        Ok(())
    } else {
        Err(format!("“{host}” is not a valid proxy host"))
    }
}

/// How an MTProto proxy wants its traffic wrapped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MtMode {
    /// 16-byte secret: obfuscated intermediate transport.
    Plain,
    /// `dd` secret: obfuscated padded-intermediate transport.
    Padded,
    /// `ee` secret: padded intermediate inside a fake TLS 1.3 session whose
    /// ClientHello names `domain`.
    FakeTls { domain: String },
}

/// A decoded MTProxy secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MtSecret {
    pub key: [u8; 16],
    pub mode: MtMode,
}

impl MtSecret {
    /// Parses a secret given as hex (`0123…`, `dd0123…`, `ee0123…<hex domain>`)
    /// or as base64 / base64url (the form some proxy bots hand out).
    pub fn parse(text: &str) -> Result<Self, String> {
        let bytes = decode_secret_bytes(text.trim())?;
        Self::from_bytes(&bytes)
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self, String> {
        let key = |b: &[u8]| -> [u8; 16] { b[..16].try_into().unwrap() };
        match bytes {
            b if b.len() == 16 => Ok(Self { key: key(b), mode: MtMode::Plain }),
            [0xdd, rest @ ..] if rest.len() == 16 => Ok(Self { key: key(rest), mode: MtMode::Padded }),
            [0xee, rest @ ..] if rest.len() > 16 => {
                let domain = std::str::from_utf8(&rest[16..]).map_err(|_| "the fake-TLS domain in this secret is not text".to_owned())?;
                validate_host(domain).map_err(|_| format!("the fake-TLS domain “{domain}” in this secret is not valid"))?;
                Ok(Self { key: key(rest), mode: MtMode::FakeTls { domain: domain.to_owned() } })
            }
            _ => Err("this is not an MTProxy secret (expected 16 bytes, dd + 16 bytes, or ee + 16 bytes + domain)".into()),
        }
    }

    /// Canonical lowercase hex form.
    pub fn to_hex(&self) -> String {
        let mut out = match &self.mode {
            MtMode::Plain => String::new(),
            MtMode::Padded => "dd".into(),
            MtMode::FakeTls { .. } => "ee".into(),
        };
        out.push_str(&hex(&self.key));
        if let MtMode::FakeTls { domain } = &self.mode {
            out.push_str(&hex(domain.as_bytes()));
        }
        out
    }

    /// Padded-intermediate framing (`dd` and `ee` secrets).
    pub fn padded(&self) -> bool {
        !matches!(self.mode, MtMode::Plain)
    }
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok()).collect()
}

/// Hex first (that is what links normally carry), then base64url / base64.
pub(crate) fn decode_secret_bytes(text: &str) -> Result<Vec<u8>, String> {
    use base64::Engine as _;
    if text.is_empty() {
        return Err("the secret is empty".into());
    }
    if let Some(bytes) = unhex(text) {
        return Ok(bytes);
    }
    let cleaned = text.trim_end_matches('=');
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(cleaned)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(cleaned))
        .map_err(|_| "the secret is neither hex nor base64".to_owned())
}

/// Parses a proxy link or URL:
///
/// * `tg://proxy?server=…&port=…&secret=…`, `https://t.me/proxy?…`
/// * `tg://socks?server=…&port=…&user=…&pass=…`, `https://t.me/socks?…`
/// * `tg://webproxy?server=…&secret=…`, `https://t.me/webproxy?…`
/// * `socks5://user:pass@host:port`, `socks5h://…`, `http://user:pass@host:port`
pub fn parse_link(link: &str) -> Result<ProxySpec, String> {
    let text = link.trim();
    let text = if !text.contains("://") && (text.starts_with("t.me/") || text.starts_with("telegram.me/") || text.starts_with("telegram.dog/")) {
        format!("https://{text}")
    } else {
        text.to_owned()
    };
    let url = url::Url::parse(&text).map_err(|_| "this is not a proxy link".to_owned())?;
    let params: std::collections::HashMap<String, String> = url.query_pairs().map(|(k, v)| (k.to_ascii_lowercase(), v.into_owned())).collect();
    let get = |k: &str| params.get(k).map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
    let port = |v: Option<String>| -> Result<u16, String> {
        v.ok_or("the link has no port")?.parse::<u16>().ok().filter(|p| *p > 0).ok_or_else(|| "the link's port is not valid".into())
    };
    let host_of = |v: Option<String>| -> Result<String, String> {
        let h = v.ok_or("the link has no server")?;
        let h = h.trim_start_matches('[').trim_end_matches(']').to_owned();
        validate_host(&h)?;
        Ok(h)
    };
    let scheme = url.scheme().to_ascii_lowercase();
    let action = match scheme.as_str() {
        "tg" => url.host_str().unwrap_or("").to_ascii_lowercase(),
        "http" | "https" if matches!(url.host_str().map(|h| h.to_ascii_lowercase()).as_deref(), Some("t.me" | "telegram.me" | "telegram.dog" | "www.t.me")) => {
            url.path().trim_matches('/').to_ascii_lowercase()
        }
        "socks5" | "socks5h" | "socks" | "http" => {
            let host = host_of(url.host_str().map(str::to_owned))?;
            let port = url.port().ok_or("the proxy URL has no port")?;
            let dec = |s: &str| url::form_urlencoded::parse(format!("x={s}").as_bytes()).next().map(|(_, v)| v.into_owned()).unwrap_or_default();
            let username = Some(dec(url.username())).filter(|u| !u.is_empty());
            let password = url.password().map(dec).filter(|p| !p.is_empty());
            let spec = if scheme == "http" { ProxySpec::Http { host, port, username, password } } else { ProxySpec::Socks5 { host, port, username, password } };
            spec.validate()?;
            return Ok(spec);
        }
        _ => return Err("this is not a proxy link".into()),
    };
    let spec = match action.as_str() {
        "proxy" => {
            let secret = get("secret").ok_or("the link has no secret")?;
            let parsed = MtSecret::parse(&secret)?;
            ProxySpec::Mtproto { host: host_of(get("server"))?, port: port(get("port"))?, secret: parsed.to_hex() }
        }
        "socks" => ProxySpec::Socks5 { host: host_of(get("server"))?, port: port(get("port"))?, username: get("user"), password: get("pass") },
        "webproxy" => {
            let secret = get("secret").ok_or("the link has no secret")?;
            webproxy::decode_secret(&secret)?;
            let server = get("server").ok_or("the link has no server")?;
            // A base-path deployment puts "host/path" in `server`.
            let host = server.split('/').next().unwrap_or("").to_ascii_lowercase();
            validate_host(&host)?;
            ProxySpec::Web { host: server.to_ascii_lowercase(), secret }
        }
        _ => return Err("this is not a proxy link".into()),
    };
    if !matches!(spec, ProxySpec::Web { .. }) {
        spec.validate()?;
    }
    Ok(spec)
}

// ---- sponsored proxy channel (help.getPromoData) ------------------------------------

/// What `help.getPromoData` returned: the channel an MTProxy owner sponsors
/// (Telegram requires clients to show it pinned at the top of the chat list
/// while that proxy is in use) or a public service announcement.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct PromoInfo {
    /// The promoted chat comes from the proxy in use.
    pub proxy: bool,
    pub chat_id: Option<i64>,
    pub title: Option<String>,
    pub username: Option<String>,
    pub psa_type: Option<String>,
    pub psa_message: Option<String>,
    /// Unix time after which to ask again.
    pub expires: i32,
}

pub(crate) fn promo_from_tl(data: grammers_client::tl::enums::help::PromoData) -> PromoInfo {
    use grammers_client::tl::enums;
    match data {
        enums::help::PromoData::Empty(e) => PromoInfo { expires: e.expires, ..Default::default() },
        enums::help::PromoData::Data(d) => {
            let chat_id = d.peer.as_ref().map(crate::actions::peer_chat_id);
            let mut info = PromoInfo { proxy: d.proxy, chat_id, psa_type: d.psa_type, psa_message: d.psa_message, expires: d.expires, ..Default::default() };
            if let Some(enums::Peer::Channel(p)) = &d.peer {
                for chat in &d.chats {
                    if let enums::Chat::Channel(c) = chat {
                        if c.id == p.channel_id {
                            info.title = Some(c.title.clone());
                            info.username = c.username.clone();
                        }
                    }
                }
            }
            info
        }
    }
}

impl crate::Telegram {
    /// `help.getPromoData`.
    pub async fn promo_data(&self) -> crate::Result<PromoInfo> {
        let data = self.client().invoke(&grammers_client::tl::functions::help::GetPromoData {}).await?;
        Ok(promo_from_tl(data))
    }

    /// `help.hidePromoData` — only for announcements; a proxy sponsor cannot be hidden.
    pub async fn hide_promo(&self, chat_id: i64) -> crate::Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        self.client().invoke(&grammers_client::tl::functions::help::HidePromoData { peer: peer.into() }).await?;
        Ok(())
    }

    /// Telegram's data-centre addresses from `help.getConfig`, as
    /// (address, DC id) pairs for the relay. Media-only DCs get a negative id,
    /// which is what MTProto proxies expect.
    pub async fn dc_addresses(&self) -> crate::Result<Vec<(std::net::IpAddr, i16)>> {
        use grammers_client::tl::enums;
        let enums::Config::Config(cfg) = self.client().invoke(&grammers_client::tl::functions::help::GetConfig {}).await?;
        Ok(cfg
            .dc_options
            .iter()
            .filter_map(|o| {
                let enums::DcOption::Option(o) = o;
                if o.cdn || o.tcpo_only {
                    return None;
                }
                let ip = o.ip_address.parse().ok()?;
                let id = i16::try_from(o.id).ok()?;
                Some((ip, if o.media_only { -id } else { id }))
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mtproto_links() {
        let s = parse_link("tg://proxy?server=proxy.example.org&port=443&secret=00112233445566778899aabbccddeeff").unwrap();
        assert_eq!(s, ProxySpec::Mtproto { host: "proxy.example.org".into(), port: 443, secret: "00112233445566778899aabbccddeeff".into() });
        let s = parse_link("https://t.me/proxy?server=1.2.3.4&port=8443&secret=DD00112233445566778899AABBCCDDEEFF").unwrap();
        let ProxySpec::Mtproto { secret, .. } = &s else { panic!() };
        assert_eq!(MtSecret::parse(secret).unwrap().mode, MtMode::Padded);
        // ee + key + hex("example.com")
        let ee = format!("ee00112233445566778899aabbccddeeff{}", hex(b"example.com"));
        let s = parse_link(&format!("t.me/proxy?server=h.example&port=443&secret={ee}")).unwrap();
        let ProxySpec::Mtproto { secret, .. } = &s else { panic!() };
        assert_eq!(MtSecret::parse(secret).unwrap().mode, MtMode::FakeTls { domain: "example.com".into() });
        assert_eq!(&MtSecret::parse(secret).unwrap().to_hex(), secret);
        assert!(parse_link("tg://proxy?server=h&port=0&secret=00112233445566778899aabbccddeeff").is_err());
        assert!(parse_link("tg://proxy?server=h&port=443&secret=0011").is_err());
        assert!(parse_link("tg://proxy?server=bad host&port=443&secret=00112233445566778899aabbccddeeff").is_err());
    }

    #[test]
    fn base64_secrets() {
        use base64::Engine as _;
        let mut raw = vec![0xee];
        raw.extend_from_slice(&[7u8; 16]);
        raw.extend_from_slice(b"cdn.example.net");
        let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&raw);
        let s = MtSecret::parse(&b64).unwrap();
        assert_eq!(s.key, [7u8; 16]);
        assert_eq!(s.mode, MtMode::FakeTls { domain: "cdn.example.net".into() });
    }

    #[test]
    fn socks_and_http_links() {
        let s = parse_link("tg://socks?server=10.0.0.1&port=1080&user=al%20ice&pass=p%40ss").unwrap();
        assert_eq!(s, ProxySpec::Socks5 { host: "10.0.0.1".into(), port: 1080, username: Some("al ice".into()), password: Some("p@ss".into()) });
        let again = parse_link(&s.to_link()).unwrap();
        assert_eq!(again, s);
        let s = parse_link("socks5h://bob:pw@127.0.0.1:9050").unwrap();
        assert_eq!(s, ProxySpec::Socks5 { host: "127.0.0.1".into(), port: 9050, username: Some("bob".into()), password: Some("pw".into()) });
        let s = parse_link("http://u:p%3Aq@proxy.local:3128").unwrap();
        assert_eq!(s, ProxySpec::Http { host: "proxy.local".into(), port: 3128, username: Some("u".into()), password: Some("p:q".into()) });
        assert_eq!(parse_link(&s.to_link()).unwrap(), s);
        assert!(parse_link("https://example.com/proxy?server=a&port=1").is_err());
        assert!(parse_link("socks5://host").is_err());
    }

    #[test]
    fn web_proxy_links() {
        let s = parse_link("https://t.me/webproxy?server=Proxy.Example.com&secret=00112233445566778899aabbccddeeff").unwrap();
        assert_eq!(s, ProxySpec::Web { host: "proxy.example.com".into(), secret: "00112233445566778899aabbccddeeff".into() });
        assert!(!s.connectable());
        assert_eq!(s.port(), 443);
        assert!(parse_link("tg://webproxy?server=proxy.example.com").is_err());
    }

    #[test]
    fn secrets_are_split_and_restored() {
        let s = ProxySpec::Socks5 { host: "h".into(), port: 1, username: Some("u".into()), password: Some("p".into()) };
        let bare = s.with_secret(None);
        assert_eq!(bare.secret(), None);
        assert_eq!(bare.with_secret(Some("p".into())), s);
        assert_eq!(ProxySpec::Mtproto { host: "h".into(), port: 1, secret: "x".into() }.address(), "h:1");
        assert_eq!(ProxySpec::Http { host: "::1".into(), port: 8, username: None, password: None }.address(), "[::1]:8");
    }
}

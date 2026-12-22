//! Loopback SOCKS5 relay between grammers and the real proxy.
//!
//! grammers dials `socks5://<random user>:<random pass>@127.0.0.1:<port>`
//! with the plain intermediate transport. For every connection the relay:
//!
//! 1. accepts the SOCKS5 CONNECT to a Telegram DC address (only with the
//!    per-run credentials, so other local programs cannot use it);
//! 2. maps that address to its DC id (learned from `help.getConfig`, with a
//!    built-in table as a fallback);
//! 3. opens the upstream: direct, through a SOCKS5 or HTTP CONNECT proxy, or
//!    to an MTProto proxy (with fake-TLS for `ee` secrets), trying the
//!    selected proxy first and, with auto-switch on, the others by latency;
//! 4. re-frames grammers' intermediate packets for the upstream (obfuscated2,
//!    padded intermediate for `dd`/`ee`) and back.
//!
//! Changing the configuration closes the open connections, so grammers
//! reconnects through the new route at once.

use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[allow(deprecated)]
use aes::cipher::StreamCipher;
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

use super::faketls;
use super::obfs::{self, Ctr};
use super::{MtMode, MtSecret, ProxySpec};

/// How long opening one upstream (TCP, proxy handshake, TLS) may take.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Largest intermediate packet accepted from either side.
const MAX_PACKET: usize = 0x0100_0000;
/// DC 2, the usual home DC, for latency checks.
const PING_TARGET: (Ipv4Addr, u16, i16) = (Ipv4Addr::new(149, 154, 167, 51), 443, 2);

/// One route the relay may use.
#[derive(Debug, Clone, PartialEq)]
pub struct Upstream {
    pub id: String,
    /// `None`: connect to Telegram directly.
    pub spec: Option<ProxySpec>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct RelayConfig {
    /// Selected route first.
    pub upstreams: Vec<Upstream>,
    /// On failure, try the other routes (fastest first).
    pub auto_switch: bool,
    /// Obfuscate direct / SOCKS5 / HTTP connections (MTProto proxies always are).
    pub obfuscate: bool,
}

/// Result of the latest check or connection through one route.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Health {
    pub ok: bool,
    pub latency_ms: Option<u32>,
    pub error: Option<String>,
    /// Unix seconds.
    pub checked_at: u64,
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

#[derive(Default)]
struct Shared {
    config: RwLock<RelayConfig>,
    health: Mutex<HashMap<String, Health>>,
    dcs: RwLock<HashMap<IpAddr, i16>>,
    active: Mutex<Option<String>>,
    open: std::sync::atomic::AtomicUsize,
}

pub struct Relay {
    addr: SocketAddr,
    user: String,
    pass: String,
    shared: Arc<Shared>,
    /// Bumped on every configuration change; open pipes close when it moves.
    generation: watch::Sender<u64>,
}

fn token() -> String {
    let mut b = [0u8; 12];
    getrandom::fill(&mut b).expect("system random source");
    super::hex(&b)
}

impl Relay {
    /// Binds 127.0.0.1 on a free port and starts accepting. Must run inside a
    /// Tokio runtime.
    pub async fn start() -> io::Result<Arc<Relay>> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let addr = listener.local_addr()?;
        let (generation, _) = watch::channel(0);
        let relay = Arc::new(Relay { addr, user: token(), pass: token(), shared: Arc::default(), generation });
        let weak = Arc::downgrade(&relay);
        tokio::spawn(async move {
            loop {
                let Ok((sock, peer)) = listener.accept().await else { continue };
                let Some(relay) = weak.upgrade() else { break };
                if !peer.ip().is_loopback() {
                    continue;
                }
                tokio::spawn(async move {
                    if let Err(e) = relay.serve(sock).await {
                        tracing::debug!("proxy relay connection ended: {e}");
                    }
                });
            }
        });
        Ok(relay)
    }

    /// The URL to give grammers.
    pub fn socks_url(&self) -> String {
        format!("socks5://{}:{}@{}", self.user, self.pass, self.addr)
    }

    pub fn set_config(&self, config: RelayConfig) {
        let changed = {
            let mut c = self.shared.config.write().unwrap();
            let changed = *c != config;
            *c = config;
            changed
        };
        if changed {
            self.generation.send_modify(|g| *g += 1);
        }
    }

    pub fn config(&self) -> RelayConfig {
        self.shared.config.read().unwrap().clone()
    }

    /// Adds DC addresses from `help.getConfig`.
    pub fn learn_dcs(&self, list: &[(IpAddr, i16)]) {
        let mut dcs = self.shared.dcs.write().unwrap();
        for (ip, id) in list {
            // A primary DC wins over its media twin on the same address.
            match dcs.get(ip) {
                Some(old) if *old > 0 && *id < 0 => {}
                _ => {
                    dcs.insert(*ip, *id);
                }
            }
        }
    }

    pub fn health(&self) -> HashMap<String, Health> {
        self.shared.health.lock().unwrap().clone()
    }

    /// The route of the most recent successful connection.
    pub fn active(&self) -> Option<String> {
        self.shared.active.lock().unwrap().clone()
    }

    /// Connections currently carried.
    pub fn open_connections(&self) -> usize {
        self.shared.open.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn record(&self, id: &str, result: &Result<u32, String>) {
        record(&self.shared, id, result);
    }

    /// Checks every configured route concurrently and stores the results.
    pub async fn check_all(&self) -> HashMap<String, Health> {
        let cfg = self.config();
        let tasks: Vec<_> = cfg
            .upstreams
            .into_iter()
            .map(|u| {
                let obfuscate = cfg.obfuscate;
                tokio::spawn(async move {
                    let r = match &u.spec {
                        Some(spec) => ping(spec, obfuscate).await,
                        None => ping_direct(obfuscate).await,
                    };
                    (u.id, r)
                })
            })
            .collect();
        for t in tasks {
            if let Ok((id, r)) = t.await {
                record(&self.shared, &id, &r);
            }
        }
        self.health()
    }

    async fn serve(self: Arc<Self>, mut client: TcpStream) -> io::Result<()> {
        client.set_nodelay(true).ok();
        let target = socks_accept(&mut client, &self.user, &self.pass).await?;
        let dc = dc_for(&self.shared.dcs.read().unwrap(), target.ip());
        let mut generation = self.generation.subscribe();
        let cfg = self.config();
        let order = candidates(&cfg, &self.shared.health.lock().unwrap());
        let mut last_err = io::Error::other("no proxy is configured");
        let mut link = None;
        for up in order {
            let started = Instant::now();
            match tokio::time::timeout(CONNECT_TIMEOUT, open(up.spec.as_ref(), target, dc, cfg.obfuscate)).await {
                Ok(Ok(l)) => {
                    let ms = started.elapsed().as_millis().min(u128::from(u32::MAX)) as u32;
                    // A connection is not a full latency check; only refresh
                    // the status when no check has run yet.
                    let fresh = !self.shared.health.lock().unwrap().contains_key(&up.id);
                    if fresh {
                        record(&self.shared, &up.id, &Ok(ms));
                    }
                    *self.shared.active.lock().unwrap() = Some(up.id.clone());
                    link = Some(l);
                    break;
                }
                Ok(Err(e)) => {
                    record(&self.shared, &up.id, &Err(e.to_string()));
                    last_err = e;
                }
                Err(_) => {
                    record(&self.shared, &up.id, &Err("timed out".into()));
                    last_err = io::Error::new(io::ErrorKind::TimedOut, "the proxy did not answer in time");
                }
            }
        }
        let Some((up, down)) = link else {
            let _ = client.write_all(&[5, 1, 0, 1, 0, 0, 0, 0, 0, 0]).await;
            return Err(last_err);
        };
        client.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
        // grammers' intermediate transport opens with its tag.
        let mut tag = [0u8; 4];
        client.read_exact(&mut tag).await?;
        if tag != obfs::TAG_INTERMEDIATE {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "the client did not use the intermediate transport"));
        }
        self.shared.open.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (cr, cw) = client.into_split();
        let result = tokio::select! {
            r = pipe(cr, cw, up, down) => r,
            _ = generation.changed() => Ok(()),
        };
        self.shared.open.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
        result
    }
}

fn record(shared: &Shared, id: &str, result: &Result<u32, String>) {
    let h = match result {
        Ok(ms) => Health { ok: true, latency_ms: Some(*ms), error: None, checked_at: now_secs() },
        Err(e) => Health { ok: false, latency_ms: None, error: Some(e.clone()), checked_at: now_secs() },
    };
    shared.health.lock().unwrap().insert(id.to_owned(), h);
}

/// Routes to try, in order: the selected one, then (with auto-switch) the
/// others that work, fastest first, then the ones that failed or were never
/// checked. WEB proxies are skipped (not carried yet).
pub fn candidates(cfg: &RelayConfig, health: &HashMap<String, Health>) -> Vec<Upstream> {
    let usable = |u: &&Upstream| u.spec.as_ref().is_none_or(ProxySpec::connectable);
    let mut it = cfg.upstreams.iter().filter(usable);
    let Some(first) = it.next() else { return Vec::new() };
    if !cfg.auto_switch {
        return vec![first.clone()];
    }
    let mut rest: Vec<&Upstream> = it.collect();
    rest.sort_by_key(|u| match health.get(&u.id) {
        Some(Health { ok: true, latency_ms: Some(ms), .. }) => (0, *ms),
        None => (1, 0),
        Some(_) => (2, 0),
    });
    // The selected route failed a moment ago: try the working ones first
    // instead of waiting for it to time out again on every reconnect.
    let failed_recently = health.get(&first.id).is_some_and(|h| !h.ok && now_secs().saturating_sub(h.checked_at) < RETRY_FAILED_AFTER);
    let mut out = Vec::with_capacity(rest.len() + 1);
    if failed_recently {
        let working = rest.iter().take_while(|u| matches!(health.get(&u.id), Some(Health { ok: true, .. }))).count();
        out.extend(rest[..working].iter().map(|u| (*u).clone()));
        out.push(first.clone());
        out.extend(rest[working..].iter().map(|u| (*u).clone()));
    } else {
        out.push(first.clone());
        out.extend(rest.into_iter().cloned());
    }
    out
}

/// With auto-switch, a selected route that failed is tried after the working
/// ones for this long (seconds).
pub const RETRY_FAILED_AFTER: u64 = 120;

/// DC id for a Telegram address: learned table, then the well-known
/// production ranges, then DC 2.
pub fn dc_for(learned: &HashMap<IpAddr, i16>, ip: IpAddr) -> i16 {
    if let Some(id) = learned.get(&ip) {
        return *id;
    }
    match ip {
        IpAddr::V4(v4) => match v4.octets() {
            [149, 154, 175, x] => {
                if x >= 100 {
                    3
                } else {
                    1
                }
            }
            [149, 154, 167, x] => {
                let base = if (90..100).contains(&x) { 4 } else { 2 };
                if x >= 150 { -base } else { base }
            }
            [149, 154, 164, _] | [149, 154, 165, _] | [91, 108, 4, _] => 4,
            [149, 154, 166, _] | [91, 108, 8, _] => 2,
            [91, 108, 56, _] | [91, 108, 16, _] => 5,
            [91, 105, 192, _] => 1,
            _ => 2,
        },
        IpAddr::V6(v6) => {
            // 2001:b28:f23d:f001::a style: the fourth group ends in the DC id.
            let seg = v6.segments()[3];
            if seg & 0xfff0 == 0xf000 && (1..=5).contains(&(seg & 0xf)) {
                (seg & 0xf) as i16
            } else {
                2
            }
        }
    }
}

// ---- SOCKS5 server side -------------------------------------------------------------

async fn socks_accept(s: &mut TcpStream, user: &str, pass: &str) -> io::Result<SocketAddr> {
    let bad = |m: &str| io::Error::new(io::ErrorKind::InvalidData, m.to_owned());
    let mut head = [0u8; 2];
    s.read_exact(&mut head).await?;
    if head[0] != 5 {
        return Err(bad("not SOCKS5"));
    }
    let mut methods = vec![0u8; head[1] as usize];
    s.read_exact(&mut methods).await?;
    if !methods.contains(&2) {
        s.write_all(&[5, 0xff]).await?;
        return Err(bad("the client offered no password authentication"));
    }
    s.write_all(&[5, 2]).await?;
    let mut ver = [0u8; 2];
    s.read_exact(&mut ver).await?;
    let mut u = vec![0u8; ver[1] as usize];
    s.read_exact(&mut u).await?;
    let mut plen = [0u8; 1];
    s.read_exact(&mut plen).await?;
    let mut p = vec![0u8; plen[0] as usize];
    s.read_exact(&mut p).await?;
    let ok = ver[0] == 1 && u == user.as_bytes() && p == pass.as_bytes();
    s.write_all(&[1, if ok { 0 } else { 1 }]).await?;
    if !ok {
        return Err(bad("wrong relay credentials"));
    }
    let mut req = [0u8; 4];
    s.read_exact(&mut req).await?;
    if req[0] != 5 || req[1] != 1 {
        s.write_all(&[5, 7, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
        return Err(bad("only CONNECT is supported"));
    }
    let ip: IpAddr = match req[3] {
        1 => {
            let mut b = [0u8; 4];
            s.read_exact(&mut b).await?;
            IpAddr::from(b)
        }
        4 => {
            let mut b = [0u8; 16];
            s.read_exact(&mut b).await?;
            IpAddr::from(b)
        }
        _ => {
            s.write_all(&[5, 8, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
            return Err(bad("only IP addresses are supported"));
        }
    };
    let mut port = [0u8; 2];
    s.read_exact(&mut port).await?;
    Ok(SocketAddr::new(ip, u16::from_be_bytes(port)))
}

// ---- upstream -----------------------------------------------------------------------

/// Sending half of an upstream connection.
pub struct Up {
    w: Box<dyn AsyncWrite + Unpin + Send>,
    enc: Option<Ctr>,
    /// Sent before the first packet (obfuscation header or plain tag).
    prefix: Option<Vec<u8>>,
    padded: bool,
    tls: bool,
}

/// Receiving half of an upstream connection.
pub struct Down {
    r: Box<dyn AsyncRead + Unpin + Send>,
    dec: Option<Ctr>,
    padded: bool,
    tls: bool,
    buf: Vec<u8>,
}

impl Up {
    /// Sends one MTProto packet.
    pub async fn send(&mut self, payload: &[u8]) -> io::Result<()> {
        let mut pad = 0usize;
        if self.padded {
            let mut b = [0u8; 1];
            getrandom::fill(&mut b).expect("system random source");
            pad = (b[0] & 0x0f) as usize;
        }
        let mut frame = Vec::with_capacity(4 + payload.len() + pad);
        frame.extend_from_slice(&((payload.len() + pad) as u32).to_le_bytes());
        frame.extend_from_slice(payload);
        if pad > 0 {
            let mut p = vec![0u8; pad];
            getrandom::fill(&mut p).expect("system random source");
            frame.extend_from_slice(&p);
        }
        if let Some(c) = self.enc.as_mut() {
            #[allow(deprecated)]
            c.apply_keystream(&mut frame);
        }
        let mut bytes = self.prefix.take().unwrap_or_default();
        let first = !bytes.is_empty();
        bytes.extend_from_slice(&frame);
        let out = if self.tls {
            let mut out = Vec::with_capacity(bytes.len() + 16);
            if first {
                out.extend_from_slice(&faketls::CHANGE_CIPHER_SPEC);
            }
            faketls::wrap(&bytes, &mut out);
            out
        } else {
            bytes
        };
        self.w.write_all(&out).await?;
        self.w.flush().await
    }
}

/// Removes padded-intermediate padding from a server packet: an unencrypted
/// message says its own length, an encrypted one is 24 + 16n bytes long.
pub fn strip_padding(p: &[u8]) -> &[u8] {
    if p.len() < 8 {
        return p;
    }
    if p[..8] == [0; 8] {
        if p.len() >= 20 {
            let n = u32::from_le_bytes([p[16], p[17], p[18], p[19]]) as usize;
            if 20 + n <= p.len() {
                return &p[..20 + n];
            }
        }
        return p;
    }
    if p.len() >= 24 {
        return &p[..p.len() - (p.len() - 24) % 16];
    }
    p
}

impl Down {
    async fn fill(&mut self) -> io::Result<()> {
        let mut chunk = if self.tls {
            let mut head = [0u8; 5];
            self.r.read_exact(&mut head).await?;
            let len = u16::from_be_bytes([head[3], head[4]]) as usize;
            if len > faketls::MAX_RECORD + 256 {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "TLS record too large"));
            }
            let mut body = vec![0u8; len];
            self.r.read_exact(&mut body).await?;
            match head[0] {
                0x17 => body,
                0x14 => return Ok(()),
                0x15 => return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "the proxy sent a TLS alert")),
                _ => return Err(io::Error::new(io::ErrorKind::InvalidData, "unexpected TLS record")),
            }
        } else {
            let mut b = vec![0u8; 16 * 1024];
            let n = self.r.read(&mut b).await?;
            if n == 0 {
                return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "the upstream closed the connection"));
            }
            b.truncate(n);
            b
        };
        if let Some(c) = self.dec.as_mut() {
            #[allow(deprecated)]
            c.apply_keystream(&mut chunk);
        }
        self.buf.extend_from_slice(&chunk);
        Ok(())
    }

    /// Receives one MTProto packet (or a 4-byte transport error).
    pub async fn recv(&mut self) -> io::Result<Vec<u8>> {
        loop {
            if self.buf.len() >= 4 {
                let len = (u32::from_le_bytes([self.buf[0], self.buf[1], self.buf[2], self.buf[3]]) & 0x7fff_ffff) as usize;
                if len > MAX_PACKET {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "packet too large"));
                }
                if self.buf.len() >= 4 + len {
                    let packet: Vec<u8> = self.buf[4..4 + len].to_vec();
                    self.buf.drain(..4 + len);
                    return Ok(if self.padded { strip_padding(&packet).to_vec() } else { packet });
                }
            }
            self.fill().await?;
        }
    }
}

async fn tcp(host: &str, port: u16) -> io::Result<TcpStream> {
    let s = TcpStream::connect((host, port)).await?;
    s.set_nodelay(true).ok();
    Ok(s)
}

async fn http_connect(s: &mut TcpStream, target: SocketAddr, user: Option<&str>, pass: Option<&str>) -> io::Result<()> {
    use base64::Engine as _;
    let mut req = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n");
    if let Some(u) = user.filter(|u| !u.is_empty()) {
        let cred = base64::engine::general_purpose::STANDARD.encode(format!("{u}:{}", pass.unwrap_or("")));
        req.push_str(&format!("Proxy-Authorization: Basic {cred}\r\n"));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).await?;
    // Byte by byte, so nothing after the header is swallowed.
    let mut head = Vec::new();
    let mut b = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 8192 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "the HTTP proxy sent an oversized reply"));
        }
        s.read_exact(&mut b).await?;
        head.push(b[0]);
    }
    let status = String::from_utf8_lossy(&head);
    let code = status.split_whitespace().nth(1).unwrap_or("");
    match code {
        "200" => Ok(()),
        "407" => Err(io::Error::new(io::ErrorKind::PermissionDenied, "the HTTP proxy wants a (different) username and password")),
        other => Err(io::Error::new(io::ErrorKind::ConnectionRefused, format!("the HTTP proxy refused the connection ({other})"))),
    }
}

async fn fake_tls_handshake(s: &mut TcpStream, key: &[u8; 16], domain: &str) -> io::Result<()> {
    let now = now_secs() as u32;
    let hello = faketls::client_hello(key, domain, now);
    s.write_all(&hello).await?;
    let mut reply = Vec::new();
    for _ in 0..4 {
        let mut head = [0u8; 5];
        s.read_exact(&mut head).await?;
        let len = u16::from_be_bytes([head[3], head[4]]) as usize;
        if len > faketls::MAX_RECORD + 256 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "TLS record too large"));
        }
        let mut body = vec![0u8; len];
        s.read_exact(&mut body).await?;
        reply.extend_from_slice(&head);
        reply.extend_from_slice(&body);
        if head[0] == 0x17 {
            break;
        }
        if head[0] == 0x15 {
            return Err(io::Error::new(io::ErrorKind::ConnectionRefused, "the proxy rejected the fake-TLS handshake (check the secret)"));
        }
    }
    if !faketls::verify_server_hello(key, &hello[faketls::RANDOM_AT..faketls::RANDOM_AT + 32], &reply) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "the proxy's TLS reply does not match the secret"));
    }
    Ok(())
}

fn halves(s: TcpStream) -> (Box<dyn AsyncRead + Unpin + Send>, Box<dyn AsyncWrite + Unpin + Send>) {
    let (r, w) = s.into_split();
    (Box::new(r), Box::new(w))
}

/// Opens one upstream connection to `target` (DC `dc`).
pub async fn open(spec: Option<&ProxySpec>, target: SocketAddr, dc: i16, obfuscate: bool) -> io::Result<(Up, Down)> {
    let (stream, secret) = match spec {
        None => (TcpStream::connect(target).await?, None),
        Some(ProxySpec::Socks5 { host, port, username, password }) => {
            let proxy = format!("{}:{port}", if host.contains(':') { format!("[{host}]") } else { host.clone() });
            let r = match username.as_deref().filter(|u| !u.is_empty()) {
                Some(u) => tokio_socks::tcp::Socks5Stream::connect_with_password(proxy.as_str(), target, u, password.as_deref().unwrap_or("")).await,
                None => tokio_socks::tcp::Socks5Stream::connect(proxy.as_str(), target).await,
            };
            (r.map_err(|e| io::Error::new(io::ErrorKind::ConnectionRefused, format!("SOCKS5 proxy: {e}")))?.into_inner(), None)
        }
        Some(ProxySpec::Http { host, port, username, password }) => {
            let mut s = tcp(host, *port).await?;
            http_connect(&mut s, target, username.as_deref(), password.as_deref()).await?;
            (s, None)
        }
        Some(ProxySpec::Mtproto { host, port, secret }) => {
            let secret = MtSecret::parse(secret).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
            (tcp(host, *port).await?, Some(secret))
        }
        Some(ProxySpec::Web { .. }) => return Err(io::Error::new(io::ErrorKind::Unsupported, "WEB proxies are not supported by MelloGram yet")),
    };
    stream.set_nodelay(true).ok();
    let mut stream = stream;
    let (prefix, enc, dec, padded, tls) = match &secret {
        Some(s) => {
            let tls = if let MtMode::FakeTls { domain } = &s.mode {
                fake_tls_handshake(&mut stream, &s.key, domain).await?;
                true
            } else {
                false
            };
            let tag = if s.padded() { obfs::TAG_PADDED } else { obfs::TAG_INTERMEDIATE };
            let o = obfs::start(tag, dc, Some(&s.key));
            (o.header.to_vec(), Some(o.enc), Some(o.dec), s.padded(), tls)
        }
        None if obfuscate => {
            let o = obfs::start(obfs::TAG_INTERMEDIATE, dc, None);
            (o.header.to_vec(), Some(o.enc), Some(o.dec), false, false)
        }
        None => (obfs::TAG_INTERMEDIATE.to_vec(), None, None, false, false),
    };
    let (r, w) = halves(stream);
    Ok((Up { w, enc, prefix: Some(prefix), padded, tls }, Down { r, dec, padded, tls, buf: Vec::new() }))
}

/// Copies packets between grammers (plain intermediate) and the upstream.
async fn pipe<R, W>(mut cr: R, mut cw: W, mut up: Up, mut down: Down) -> io::Result<()>
where
    R: AsyncRead + Unpin + Send,
    W: AsyncWrite + Unpin + Send,
{
    let uplink = async {
        loop {
            let mut len = [0u8; 4];
            cr.read_exact(&mut len).await?;
            let n = (u32::from_le_bytes(len) & 0x7fff_ffff) as usize;
            if n > MAX_PACKET {
                return Err::<(), io::Error>(io::Error::new(io::ErrorKind::InvalidData, "packet too large"));
            }
            let mut payload = vec![0u8; n];
            cr.read_exact(&mut payload).await?;
            up.send(&payload).await?;
        }
    };
    let downlink = async {
        loop {
            let p = down.recv().await?;
            let mut out = Vec::with_capacity(p.len() + 4);
            out.extend_from_slice(&(p.len() as u32).to_le_bytes());
            out.extend_from_slice(&p);
            cw.write_all(&out).await?;
            cw.flush().await?;
        }
    };
    tokio::select! {
        r = uplink => r,
        r = downlink => r,
    }
}

// ---- latency check ------------------------------------------------------------------

/// An unencrypted `req_pq_multi` with a random nonce, as a packet payload.
pub fn req_pq_multi() -> (Vec<u8>, [u8; 16]) {
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).expect("system random source");
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let msg_id = ((now.as_secs() << 32) | (u64::from(now.subsec_nanos()) << 2)) & !3;
    let mut p = Vec::with_capacity(40);
    p.extend_from_slice(&[0; 8]);
    p.extend_from_slice(&msg_id.to_le_bytes());
    p.extend_from_slice(&20u32.to_le_bytes());
    p.extend_from_slice(&0xbe7e_8ef1u32.to_le_bytes());
    p.extend_from_slice(&nonce);
    (p, nonce)
}

/// True when `packet` is a `resPQ` for `nonce`.
pub fn is_res_pq(packet: &[u8], nonce: &[u8; 16]) -> bool {
    packet.len() >= 40 && packet[..8] == [0; 8] && packet[20..24] == 0x0516_2463u32.to_le_bytes() && packet[24..40] == nonce[..]
}

async fn ping_via(spec: Option<&ProxySpec>, obfuscate: bool) -> Result<u32, String> {
    let started = Instant::now();
    let (ip, port, dc) = PING_TARGET;
    let attempt = async {
        let (mut up, mut down) = open(spec, SocketAddr::new(IpAddr::V4(ip), port), dc, obfuscate).await?;
        let (req, nonce) = req_pq_multi();
        up.send(&req).await?;
        let reply = down.recv().await?;
        if reply.len() == 4 {
            let code = i32::from_le_bytes([reply[0], reply[1], reply[2], reply[3]]);
            return Err(io::Error::other(format!("Telegram answered with transport error {code}")));
        }
        if !is_res_pq(&reply, &nonce) {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "the reply was not from Telegram (wrong secret?)"));
        }
        Ok(())
    };
    match tokio::time::timeout(CONNECT_TIMEOUT, attempt).await {
        Ok(Ok(())) => Ok(started.elapsed().as_millis().min(u128::from(u32::MAX)) as u32),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("timed out".into()),
    }
}

/// Round trip of `req_pq_multi` → `resPQ` to DC 2 through `spec`, in ms.
/// This is what Telegram's apps show as a proxy's ping.
pub async fn ping(spec: &ProxySpec, obfuscate: bool) -> Result<u32, String> {
    if !spec.connectable() {
        return Err("WEB proxies cannot be checked yet".into());
    }
    ping_via(Some(spec), obfuscate).await
}

/// The same check without a proxy.
pub async fn ping_direct(obfuscate: bool) -> Result<u32, String> {
    ping_via(None, obfuscate).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn up(id: &str) -> Upstream {
        Upstream { id: id.into(), spec: Some(ProxySpec::Socks5 { host: "h".into(), port: 1, username: None, password: None }) }
    }
    fn h(ok: bool, ms: u32) -> Health {
        Health { ok, latency_ms: ok.then_some(ms), error: None, checked_at: 0 }
    }

    #[test]
    fn candidate_order() {
        let mut web = up("w");
        web.spec = Some(ProxySpec::Web { host: "x.example".into(), secret: "00".repeat(16) });
        let cfg = RelayConfig { upstreams: vec![up("a"), up("b"), web, up("c"), up("d")], auto_switch: false, obfuscate: true };
        let health: HashMap<String, Health> = [("b".to_string(), h(true, 300)), ("c".to_string(), h(true, 50)), ("d".to_string(), h(false, 0))].into();
        let ids = |v: Vec<Upstream>| v.into_iter().map(|u| u.id).collect::<Vec<_>>();
        assert_eq!(ids(candidates(&cfg, &health)), ["a"]);
        let auto = RelayConfig { auto_switch: true, ..cfg.clone() };
        assert_eq!(ids(candidates(&auto, &health)), ["a", "c", "b", "d"]);
        assert!(candidates(&RelayConfig::default(), &health).is_empty());
        // The selected route just failed: working routes go first.
        let mut health = health;
        health.insert("a".into(), Health { ok: false, latency_ms: None, error: Some("timed out".into()), checked_at: now_secs() });
        assert_eq!(ids(candidates(&auto, &health)), ["c", "b", "a", "d"]);
        assert_eq!(ids(candidates(&cfg, &health)), ["a"], "without auto-switch the choice is kept");
        // An old failure no longer demotes it.
        health.get_mut("a").unwrap().checked_at = now_secs() - RETRY_FAILED_AFTER - 1;
        assert_eq!(ids(candidates(&auto, &health)), ["a", "c", "b", "d"]);
    }

    #[test]
    fn dc_mapping() {
        let mut learned = HashMap::new();
        assert_eq!(dc_for(&learned, "149.154.175.53".parse().unwrap()), 1);
        assert_eq!(dc_for(&learned, "149.154.167.51".parse().unwrap()), 2);
        assert_eq!(dc_for(&learned, "149.154.175.100".parse().unwrap()), 3);
        assert_eq!(dc_for(&learned, "149.154.167.91".parse().unwrap()), 4);
        assert_eq!(dc_for(&learned, "91.108.56.130".parse().unwrap()), 5);
        assert_eq!(dc_for(&learned, "149.154.167.151".parse().unwrap()), -2);
        assert_eq!(dc_for(&learned, "2001:b28:f23f:f005::a".parse().unwrap()), 5);
        learned.insert("10.1.2.3".parse().unwrap(), 4);
        assert_eq!(dc_for(&learned, "10.1.2.3".parse().unwrap()), 4);
    }

    #[test]
    fn padding_is_stripped() {
        let mut plain = vec![0u8; 8];
        plain.extend_from_slice(&[1; 8]);
        plain.extend_from_slice(&8u32.to_le_bytes());
        plain.extend_from_slice(&[2; 8]);
        let mut padded = plain.clone();
        padded.extend_from_slice(&[9; 7]);
        assert_eq!(strip_padding(&padded), &plain[..]);
        let enc = vec![5u8; 24 + 32];
        let mut padded = enc.clone();
        padded.extend_from_slice(&[9; 12]);
        assert_eq!(strip_padding(&padded), &enc[..]);
        assert_eq!(strip_padding(&[1, 2, 3, 4]), &[1, 2, 3, 4]);
    }

    #[test]
    fn res_pq_check() {
        let (req, nonce) = req_pq_multi();
        assert_eq!(req.len(), 40);
        assert_eq!(&req[16..20], &20u32.to_le_bytes());
        let mut reply = vec![0u8; 8];
        reply.extend_from_slice(&[1; 8]);
        reply.extend_from_slice(&64u32.to_le_bytes());
        reply.extend_from_slice(&0x0516_2463u32.to_le_bytes());
        reply.extend_from_slice(&nonce);
        reply.extend_from_slice(&[0; 48]);
        assert!(is_res_pq(&reply, &nonce));
        assert!(!is_res_pq(&reply, &[0; 16]));
    }

    /// A tiny fake MTProto proxy: checks the (fake-TLS) handshake and the
    /// obfuscation header, then answers every packet with its reverse.
    async fn fake_mtproxy(secret: MtSecret) -> SocketAddr {
        let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let tls = matches!(secret.mode, MtMode::FakeTls { .. });
            // Reads `n` stream bytes, unwrapping TLS records if needed.
            let mut pending: Vec<u8> = Vec::new();
            async fn more(s: &mut TcpStream, tls: bool, pending: &mut Vec<u8>) {
                if tls {
                    let mut head = [0u8; 5];
                    s.read_exact(&mut head).await.unwrap();
                    let mut body = vec![0u8; u16::from_be_bytes([head[3], head[4]]) as usize];
                    s.read_exact(&mut body).await.unwrap();
                    if head[0] == 0x17 {
                        pending.extend_from_slice(&body);
                    }
                } else {
                    let mut b = [0u8; 4096];
                    let n = s.read(&mut b).await.unwrap();
                    pending.extend_from_slice(&b[..n]);
                }
            }
            if tls {
                let mut head = [0u8; 5];
                s.read_exact(&mut head).await.unwrap();
                let mut body = vec![0u8; u16::from_be_bytes([head[3], head[4]]) as usize];
                s.read_exact(&mut body).await.unwrap();
                let mut hello = head.to_vec();
                hello.extend_from_slice(&body);
                assert!(faketls::check_client_hello(&secret.key, &hello).is_some());
                let reply = faketls::server_reply(&secret.key, &hello[faketls::RANDOM_AT..faketls::RANDOM_AT + 32]);
                s.write_all(&reply).await.unwrap();
            }
            while pending.len() < 64 {
                more(&mut s, tls, &mut pending).await;
            }
            let header: [u8; 64] = pending[..64].try_into().unwrap();
            pending.drain(..64);
            let (tag, dc, mut c2s, mut s2c) = obfs::accept(&header, Some(&secret.key));
            assert_eq!(tag, if secret.padded() { obfs::TAG_PADDED } else { obfs::TAG_INTERMEDIATE });
            assert_eq!(dc, 2);
            #[allow(deprecated)]
            c2s.apply_keystream(&mut pending);
            let mut plain = pending;
            loop {
                while plain.len() < 4 || plain.len() < 4 + u32::from_le_bytes(plain[..4].try_into().unwrap()) as usize {
                    let mut fresh = Vec::new();
                    more(&mut s, tls, &mut fresh).await;
                    #[allow(deprecated)]
                    c2s.apply_keystream(&mut fresh);
                    plain.extend_from_slice(&fresh);
                }
                let n = u32::from_le_bytes(plain[..4].try_into().unwrap()) as usize;
                let raw = &plain[4..4 + n];
                let mut packet: Vec<u8> = if secret.padded() { strip_padding(raw).to_vec() } else { raw.to_vec() };
                plain.drain(..4 + n);
                // Reply: the real 20-byte header + reversed body, plus padding.
                let mut body = packet.split_off(20.min(packet.len()));
                body.reverse();
                let mut reply = packet;
                reply.extend_from_slice(&body);
                if secret.padded() {
                    reply.extend_from_slice(&[0xaa; 3]);
                }
                let mut out = (reply.len() as u32).to_le_bytes().to_vec();
                out.extend_from_slice(&reply);
                #[allow(deprecated)]
                s2c.apply_keystream(&mut out);
                let wire = if tls {
                    let mut w = Vec::new();
                    faketls::wrap(&out, &mut w);
                    w
                } else {
                    out
                };
                s.write_all(&wire).await.unwrap();
            }
        });
        addr
    }

    async fn round_trip(secret_hex: &str) {
        let secret = MtSecret::parse(secret_hex).unwrap();
        let addr = fake_mtproxy(secret).await;
        let spec = ProxySpec::Mtproto { host: "127.0.0.1".into(), port: addr.port(), secret: secret_hex.into() };
        let (mut up, mut down) = open(Some(&spec), "149.154.167.51:443".parse().unwrap(), 2, true).await.unwrap();
        for size in [20usize, 44, 20 + 400] {
            // An unencrypted-message shaped packet (auth key 0, length field).
            let mut packet = vec![0u8; 16];
            packet.extend_from_slice(&((size - 20) as u32).to_le_bytes());
            packet.extend((0..size - 20).map(|i| i as u8));
            up.send(&packet).await.unwrap();
            let reply = down.recv().await.unwrap();
            assert_eq!(&reply[..20], &packet[..20]);
            let mut body = packet[20..].to_vec();
            body.reverse();
            assert_eq!(&reply[20..], &body[..]);
        }
    }

    #[tokio::test]
    async fn mtproxy_plain_padded_and_fake_tls() {
        round_trip("00112233445566778899aabbccddeeff").await;
        round_trip("dd00112233445566778899aabbccddeeff").await;
        round_trip(&format!("ee00112233445566778899aabbccddeeff{}", super::super::hex(b"www.example.com"))).await;
    }

    #[tokio::test]
    async fn relay_requires_credentials_and_carries_traffic() {
        // Upstream: a plain TCP echo standing in for Telegram (direct route,
        // no obfuscation, so the bytes are the intermediate stream itself).
        let echo = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let echo_addr = echo.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut s, _) = echo.accept().await.unwrap();
            let mut tag = [0u8; 4];
            s.read_exact(&mut tag).await.unwrap();
            assert_eq!(tag, obfs::TAG_INTERMEDIATE);
            let mut buf = [0u8; 4096];
            loop {
                let n = s.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                s.write_all(&buf[..n]).await.unwrap();
            }
        });
        let relay = Relay::start().await.unwrap();
        relay.set_config(RelayConfig { upstreams: vec![Upstream { id: "direct".into(), spec: None }], auto_switch: false, obfuscate: false });

        // Wrong password is refused.
        let mut bad = tokio_socks::tcp::Socks5Stream::connect_with_password(relay.addr, echo_addr, &relay.user, "nope").await;
        assert!(bad.is_err());
        bad = tokio_socks::tcp::Socks5Stream::connect_with_password(relay.addr, echo_addr, &relay.user, &relay.pass).await;
        let mut s = bad.unwrap();
        let mut msg = obfs::TAG_INTERMEDIATE.to_vec();
        msg.extend_from_slice(&8u32.to_le_bytes());
        msg.extend_from_slice(b"12345678");
        s.write_all(&msg).await.unwrap();
        let mut back = [0u8; 12];
        s.read_exact(&mut back).await.unwrap();
        assert_eq!(&back[4..], b"12345678");
        assert_eq!(relay.active().as_deref(), Some("direct"));
        assert!(relay.socks_url().starts_with("socks5://"));

        // A configuration change closes open pipes.
        relay.set_config(RelayConfig::default());
        let mut one = [0u8; 1];
        let closed = tokio::time::timeout(Duration::from_secs(5), s.read(&mut one)).await.unwrap();
        assert!(matches!(closed, Ok(0) | Err(_)));
    }

    #[tokio::test]
    async fn http_connect_handshake() {
        let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut head = Vec::new();
            let mut b = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") {
                s.read_exact(&mut b).await.unwrap();
                head.push(b[0]);
            }
            let text = String::from_utf8(head).unwrap();
            assert!(text.starts_with("CONNECT 149.154.167.51:443 HTTP/1.1\r\n"));
            assert!(text.contains("Proxy-Authorization: Basic dTpw\r\n"));
            s.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").await.unwrap();
            let mut tag = [0u8; 4];
            s.read_exact(&mut tag).await.unwrap();
            assert_eq!(tag, obfs::TAG_INTERMEDIATE);
        });
        let spec = ProxySpec::Http { host: "127.0.0.1".into(), port: addr.port(), username: Some("u".into()), password: Some("p".into()) };
        let (mut up, _down) = open(Some(&spec), "149.154.167.51:443".parse().unwrap(), 2, false).await.unwrap();
        up.send(&[0; 20]).await.unwrap();
    }
}

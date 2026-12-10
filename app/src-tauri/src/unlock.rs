//! Extra factors for the app lock, beyond what Telegram itself offers:
//!
//! - **Authenticator codes (TOTP, RFC 6238).** After the PIN, a 6-digit code
//!   from any authenticator app. The shared secret is sealed with the device
//!   key (never in settings, logs or IPC after enrolment); a code that was
//!   already accepted is refused, so a shoulder-surfed code cannot be reused.
//! - **Recovery codes.** Ten one-time codes shown once, stored only as salted
//!   SHA-256 hashes; each replaces the authenticator code once.
//! - **Duress PIN.** A second PIN that looks like a normal unlock but signs
//!   this device out of Telegram, wipes local sessions, history, encryption
//!   keys and cached media, and restarts to the sign-in screen.
//!
//! Wrong PINs and codes share the app lock's back-off.

use std::sync::{Arc, Mutex};

use hmac::{Hmac, KeyInit, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::extras::{ensure_not_locked_out, hash_pin, pin_matches, record_attempt, verify_pin};
use crate::state::AppState;

type S<'a> = tauri::State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

const TOTP_SECRET: &str = "lock-totp";
const STEP: u64 = 30;
const RECOVERY_CODES: usize = 10;

// ---- TOTP ------------------------------------------------------------------------------

const B32: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

pub(crate) fn base32(bytes: &[u8]) -> String {
    let mut out = String::new();
    let (mut buf, mut bits) = (0u32, 0u32);
    for &b in bytes {
        buf = (buf << 8) | u32::from(b);
        bits += 8;
        while bits >= 5 {
            out.push(B32[((buf >> (bits - 5)) & 31) as usize] as char);
            bits -= 5;
        }
    }
    if bits > 0 {
        out.push(B32[((buf << (5 - bits)) & 31) as usize] as char);
    }
    out
}

pub(crate) fn unbase32(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let (mut buf, mut bits) = (0u32, 0u32);
    for c in text.bytes().filter(|c| !matches!(c, b' ' | b'=' | b'-')) {
        let v = B32.iter().position(|&x| x == c.to_ascii_uppercase())? as u32;
        buf = (buf << 5) | v;
        bits += 5;
        if bits >= 8 {
            out.push((buf >> (bits - 8)) as u8);
            bits -= 8;
        }
    }
    Some(out)
}

/// HOTP (RFC 4226) with HMAC-SHA1 and 6 digits: what every authenticator app
/// uses for the default `otpauth://totp` profile.
pub(crate) fn hotp(secret: &[u8], counter: u64) -> u32 {
    let mut mac = <Hmac<sha1::Sha1> as KeyInit>::new_from_slice(secret).expect("HMAC takes any key length");
    mac.update(&counter.to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let offset = (digest[19] & 0x0f) as usize;
    let bin = u32::from_be_bytes([digest[offset] & 0x7f, digest[offset + 1], digest[offset + 2], digest[offset + 3]]);
    bin % 1_000_000
}

/// The accepted time step for `code` at `now`, allowing one step of clock
/// drift either way, or `None`. Steps at or before `last_used` are refused.
pub(crate) fn totp_match(secret: &[u8], code: &str, now: u64, last_used: u64) -> Option<u64> {
    let code = code.trim().replace(' ', "");
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let want: u32 = code.parse().ok()?;
    let step = now / STEP;
    [step.saturating_sub(1), step, step + 1]
        .into_iter()
        .filter(|&s| s > last_used)
        .find(|&s| constant_eq(&hotp(secret, s).to_be_bytes(), &want.to_be_bytes()))
}

fn constant_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

// ---- recovery codes ------------------------------------------------------------------

fn random<const N: usize>() -> R<[u8; N]> {
    let mut b = [0u8; N];
    getrandom::getrandom(&mut b).map_err(|e| e.to_string())?;
    Ok(b)
}

/// `xxxx-xxxx-xx`: 50 random bits, base32 without look-alike ambiguity
/// (input is case-insensitive and dashes are optional).
fn new_recovery_code() -> R<String> {
    let raw = base32(&random::<7>()?);
    Ok(format!("{}-{}-{}", &raw[0..4], &raw[4..8], &raw[8..10]))
}

fn normalise_code(code: &str) -> String {
    code.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect()
}

pub(crate) fn recovery_hash(salt: &str, code: &str) -> String {
    let digest = Sha256::new().chain_update(salt.as_bytes()).chain_update(normalise_code(code).as_bytes()).finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

// ---- enrolment state ---------------------------------------------------------------

/// The secret shown during enrolment, kept in memory until confirmed.
static PENDING: Mutex<Option<Zeroizing<Vec<u8>>>> = Mutex::new(None);

fn otpauth_qr(uri: &str) -> R<String> {
    // Unlike the link QR helper, this one deliberately encodes a secret: it is
    // shown once, on this device, so an authenticator app can scan it.
    let qr = qrcodegen::QrCode::encode_text(uri, qrcodegen::QrCodeEcc::Medium).map_err(|_| "could not draw the QR code".to_string())?;
    let (size, border) = (qr.size(), 4);
    let mut path = String::new();
    for y in 0..size {
        for x in 0..size {
            if qr.get_module(x, y) {
                path.push_str(&format!("M{},{}h1v1h-1z", x + border, y + border));
            }
        }
    }
    let dim = size + border * 2;
    Ok(format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {dim} {dim}\" shape-rendering=\"crispEdges\" role=\"img\" aria-label=\"Authenticator QR code\"><rect width=\"100%\" height=\"100%\" fill=\"#fff\"/><path d=\"{path}\" fill=\"#000\"/></svg>"
    ))
}

/// Requires the current PIN (and a lock-out not running). Counts the attempt.
fn require_pin(state: &AppState, pin: &str) -> R<()> {
    if state.store.lock().unwrap().settings.privacy.lock_pin_hash.is_none() {
        return Err("Set an app-lock PIN first.".into());
    }
    ensure_not_locked_out(state)?;
    let ok = pin_matches(state, pin)?;
    record_attempt(state, ok);
    if ok {
        Ok(())
    } else {
        Err("Wrong PIN.".into())
    }
}

/// Checks an authenticator or recovery code; consumes a recovery code or
/// advances the replay guard on success. Does not count the attempt.
fn second_factor_ok(state: &AppState, code: &str) -> R<bool> {
    let (last, salt, hashes) = {
        let p = &state.store.lock().unwrap().settings.privacy;
        (p.lock_totp_last_step, p.lock_recovery_salt.clone(), p.lock_recovery.clone())
    };
    if let Some(secret) = state.secrets.get(TOTP_SECRET) {
        let secret = unbase32(&secret).ok_or("the authenticator secret is damaged")?;
        if let Some(step) = totp_match(&secret, code, now(), last) {
            state.store.lock().unwrap().settings.privacy.lock_totp_last_step = step;
            state.save()?;
            return Ok(true);
        }
    }
    if let Some(salt) = salt {
        let h = recovery_hash(&salt, code);
        if let Some(i) = hashes.iter().position(|x| constant_eq(x.as_bytes(), h.as_bytes())) {
            state.store.lock().unwrap().settings.privacy.lock_recovery.remove(i);
            state.save()?;
            return Ok(true);
        }
    }
    Ok(false)
}

fn fresh_recovery_codes(state: &AppState) -> R<Vec<String>> {
    let salt = base32(&random::<16>()?);
    let codes = (0..RECOVERY_CODES).map(|_| new_recovery_code()).collect::<R<Vec<_>>>()?;
    {
        let mut store = state.store.lock().unwrap();
        store.settings.privacy.lock_recovery = codes.iter().map(|c| recovery_hash(&salt, c)).collect();
        store.settings.privacy.lock_recovery_salt = Some(salt);
    }
    state.save()?;
    Ok(codes)
}

fn totp_enabled(state: &AppState) -> bool {
    state.store.lock().unwrap().settings.privacy.lock_totp && state.secrets.has(TOTP_SECRET)
}

// ---- duress ------------------------------------------------------------------------

/// Kept through a duress wipe: appearance only, so the app looks untouched.
const KEEP: &[&str] = &["settings.json", "themes", "wallpapers", "secrets", "running.lock", "safe-mode"];

async fn duress_wipe(state: &Arc<AppState>) {
    tracing::warn!("app lock: duress PIN entered");
    // Sign this device out on Telegram's side too, if it answers quickly; the
    // future-auth tokens are not kept, so the next sign-in needs a code.
    if let Ok(tg) = state.telegram().await {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(4), tg.logout()).await;
    }
    *state.tg.lock().await = None;
    state.stop_updates().await;
    state.secrets.delete(crate::state::LOGOUT_TOKENS_SECRET);
    if let Ok(entries) = std::fs::read_dir(&state.dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if KEEP.contains(&name.as_str()) {
                continue;
            }
            let path = entry.path();
            let _ = if path.is_dir() { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) };
        }
    }
    use tauri::Manager as _;
    if let Ok(cache) = state.app.path().app_cache_dir() {
        let _ = std::fs::remove_dir_all(cache);
    }
}

// ---- commands -----------------------------------------------------------------------

#[tauri::command]
pub fn unlock_status(state: S<'_>) -> Value {
    let p = &state.store.lock().unwrap().settings.privacy;
    json!({
        "has_pin": p.lock_pin_hash.is_some(),
        "totp": p.lock_totp && state.secrets.has(TOTP_SECRET),
        "recovery_left": p.lock_recovery.len(),
        "duress": p.lock_duress_hash.is_some(),
    })
}

/// The lock screen's single entry point. Returns `{"result": "ok" | "code" |
/// "wrong"}`; "code" means the PIN was right and a second factor is needed.
#[tauri::command]
pub async fn unlock(state: S<'_>, pin: String, code: Option<String>) -> R<Value> {
    let state = Arc::clone(&state);
    let worker = Arc::clone(&state);
    let outcome = tauri::async_runtime::spawn_blocking(move || -> R<&'static str> {
        let state = worker;
        ensure_not_locked_out(&state)?;
        // Both hashes are always computed, so timing does not reveal whether
        // a duress PIN is set.
        let duress_hash = state.store.lock().unwrap().settings.privacy.lock_duress_hash.clone();
        let is_duress = duress_hash.as_deref().is_some_and(|h| verify_pin(&pin, h, None));
        let pin_ok = pin_matches(&state, &pin)?;
        if is_duress && !pin_ok {
            record_attempt(&state, true);
            return Ok("duress");
        }
        if !pin_ok {
            record_attempt(&state, false);
            return Ok("wrong");
        }
        if !totp_enabled(&state) {
            record_attempt(&state, true);
            return Ok("ok");
        }
        let Some(code) = code.filter(|c| !c.trim().is_empty()) else { return Ok("code") };
        let ok = second_factor_ok(&state, &code)?;
        record_attempt(&state, ok);
        Ok(if ok { "ok" } else { "wrong-code" })
    })
    .await
    .map_err(|e| e.to_string())??;
    match outcome {
        "duress" => {
            duress_wipe(&state).await;
            state.shutdown();
            #[cfg(desktop)]
            state.app.restart();
            #[cfg(mobile)]
            {
                state.app.exit(0);
                Ok(json!({ "result": "ok" }))
            }
        }
        other => Ok(json!({ "result": other })),
    }
}

/// Starts authenticator enrolment: returns the secret (for manual entry), the
/// `otpauth://` link and its QR code. Nothing is saved until confirmed.
#[tauri::command]
pub async fn totp_begin(state: S<'_>, pin: String) -> R<Value> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        require_pin(&state, &pin)?;
        let secret = random::<20>()?;
        let b32 = base32(&secret);
        let uri = format!("otpauth://totp/MelloGram:App%20lock?secret={b32}&issuer=MelloGram&algorithm=SHA1&digits=6&period={STEP}");
        let qr = otpauth_qr(&uri)?;
        *PENDING.lock().unwrap() = Some(Zeroizing::new(secret.to_vec()));
        Ok(json!({ "secret": b32, "uri": uri, "qr_svg": qr }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Finishes enrolment with a code from the app. Returns ten recovery codes,
/// shown once.
#[tauri::command]
pub async fn totp_confirm(state: S<'_>, code: String) -> R<Vec<String>> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let secret = PENDING.lock().unwrap().clone().ok_or("Start again: no authenticator setup is in progress.")?;
        let step = totp_match(&secret, &code, now(), 0).ok_or("That code doesn't match. Check the time on both devices and try the next code.")?;
        state.secrets.set(TOTP_SECRET, &base32(&secret))?;
        *PENDING.lock().unwrap() = None;
        {
            let mut store = state.store.lock().unwrap();
            store.settings.privacy.lock_totp = true;
            store.settings.privacy.lock_totp_last_step = step;
        }
        state.save()?;
        fresh_recovery_codes(&state)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Turns the authenticator off. Needs the PIN and a current code (or a
/// recovery code).
#[tauri::command]
pub async fn totp_disable(state: S<'_>, pin: String, code: String) -> R<()> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        require_pin(&state, &pin)?;
        let ok = second_factor_ok(&state, &code)?;
        record_attempt(&state, ok);
        if !ok {
            return Err("That code doesn't match.".into());
        }
        state.secrets.delete(TOTP_SECRET);
        {
            let mut store = state.store.lock().unwrap();
            let p = &mut store.settings.privacy;
            p.lock_totp = false;
            p.lock_totp_last_step = 0;
            p.lock_recovery.clear();
            p.lock_recovery_salt = None;
        }
        state.save()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Replaces all recovery codes. Needs the PIN and a current code.
#[tauri::command]
pub async fn recovery_codes_regenerate(state: S<'_>, pin: String, code: String) -> R<Vec<String>> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        require_pin(&state, &pin)?;
        if !totp_enabled(&state) {
            return Err("Turn on authenticator codes first.".into());
        }
        let ok = second_factor_ok(&state, &code)?;
        record_attempt(&state, ok);
        if !ok {
            return Err("That code doesn't match.".into());
        }
        fresh_recovery_codes(&state)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Sets (or, with an empty `duress`, removes) the duress PIN.
#[tauri::command]
pub async fn set_duress_pin(state: S<'_>, pin: String, duress: String) -> R<()> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        require_pin(&state, &pin)?;
        let hash = if duress.is_empty() {
            None
        } else {
            if duress.chars().count() < 4 || duress.len() > 64 {
                return Err("Use 4–64 characters.".into());
            }
            if duress == pin {
                return Err("The duress PIN must be different from your PIN.".into());
            }
            Some(hash_pin(&duress)?)
        };
        state.store.lock().unwrap().settings.privacy.lock_duress_hash = hash;
        state.save()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Removing the PIN removes every factor that depends on it.
pub(crate) fn clear_extra_factors(state: &AppState) {
    state.secrets.delete(TOTP_SECRET);
    let mut store = state.store.lock().unwrap();
    let p = &mut store.settings.privacy;
    p.lock_totp = false;
    p.lock_totp_last_step = 0;
    p.lock_recovery.clear();
    p.lock_recovery_salt = None;
    p.lock_duress_hash = None;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base32_round_trips() {
        for len in 0..25 {
            let bytes: Vec<u8> = (0..len as u8).map(|i| i.wrapping_mul(37)).collect();
            assert_eq!(unbase32(&base32(&bytes)).unwrap(), bytes);
        }
        assert_eq!(base32(b"foobar"), "MZXW6YTBOI");
        assert!(unbase32("1!").is_none());
    }

    // RFC 6238 appendix B, SHA-1 seed, truncated to 6 digits.
    #[test]
    fn rfc6238_vectors() {
        let seed = b"12345678901234567890";
        for (t, want) in [(59u64, 287082u32), (1111111109, 81804), (1111111111, 50471), (1234567890, 5924), (2000000000, 279037)] {
            assert_eq!(hotp(seed, t / STEP), want, "t={t}");
        }
    }

    #[test]
    fn totp_accepts_drift_and_refuses_replay() {
        let seed = b"12345678901234567890";
        let t = 1111111109;
        let code = format!("{:06}", hotp(seed, t / STEP));
        let step = totp_match(seed, &code, t, 0).expect("current code");
        assert_eq!(step, t / STEP);
        assert!(totp_match(seed, &code, t + STEP, 0).is_some(), "one step of drift");
        assert!(totp_match(seed, &code, t + 3 * STEP, 0).is_none(), "too old");
        assert!(totp_match(seed, &code, t, step).is_none(), "already used");
        assert!(totp_match(seed, "12345", t, 0).is_none());
        assert!(totp_match(seed, "abcdef", t, 0).is_none());
    }

    #[test]
    fn recovery_codes_normalise() {
        let code = new_recovery_code().unwrap();
        assert_eq!(code.len(), 12);
        let h = recovery_hash("salt", &code);
        assert_eq!(recovery_hash("salt", &code.to_lowercase().replace('-', " ")), h);
        assert_ne!(recovery_hash("other", &code), h);
    }

    #[test]
    fn otpauth_qr_renders() {
        assert!(otpauth_qr("otpauth://totp/MelloGram:App%20lock?secret=MZXW6YTBOI&issuer=MelloGram").unwrap().starts_with("<svg"));
    }
}

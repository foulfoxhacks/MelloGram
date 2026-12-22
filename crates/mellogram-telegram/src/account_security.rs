//! Account security: two-step verification (set, change, hint, remove,
//! recovery email, recovery and the 7-day reset), changing the phone number
//! and the login email, and passkeys.
//!
//! Written from Telegram's documented API (<https://core.telegram.org/api/srp>
//! and the method pages), not from any Telegram client's code.
//!
//! Safety rules this module keeps:
//! - Every change that needs the current password builds a fresh SRP proof
//!   from a fresh `account.getPassword` (SRP parameters are single-use).
//! - A new password is hashed with Telegram's `new_algo`, with 32 random bytes
//!   appended to `salt1` as the spec requires, and only after the prime and
//!   generator pass the same checks used at sign-in.
//! - A change is a single server call, so it either happens or it does not;
//!   after any call the app reloads the state from Telegram rather than
//!   assuming what happened.

use grammers_client::tl;
use hmac::Hmac;
use num_bigint::BigUint;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256, Sha512};

use crate::actions::bad;
use crate::{CodeDelivery, LoginState, Me, Pending, Result, Telegram, TgError};

type ModPow = tl::types::PasswordKdfAlgoSha256Sha256Pbkdf2Hmacsha512iter100000Sha256ModPow;

/// Longest password accepted (bytes). Telegram sets no documented limit; this
/// only stops absurd input from being hashed.
pub const MAX_PASSWORD_BYTES: usize = 1024;
/// Longest hint accepted (characters).
pub const MAX_HINT_CHARS: usize = 128;

// ---- SRP: hashing a new password -------------------------------------------------

fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}

/// SH(data, salt) = H(salt | data | salt)
fn sh(data: &[u8], salt: &[u8]) -> [u8; 32] {
    sha256(&[salt, data, salt])
}

/// PH2(password, salt1, salt2) =
///   SH(pbkdf2(sha512, SH(SH(password, salt1), salt2), salt1, 100000), salt2)
fn ph2(password: &[u8], salt1: &[u8], salt2: &[u8]) -> [u8; 32] {
    let ph1 = sh(&sh(password, salt1), salt2);
    let mut dk = [0u8; 64];
    // Only fails for an output length the HMAC cannot produce; 64 is valid.
    pbkdf2::pbkdf2::<Hmac<Sha512>>(&ph1, salt1, 100_000, &mut dk).expect("64-byte PBKDF2 output");
    sh(&dk, salt2)
}

fn pad_256(bytes: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; 256usize.saturating_sub(bytes.len())];
    out.extend_from_slice(bytes);
    out
}

/// The 2048-bit prime and generator checks from the spec. `check_p_and_g`
/// panics on a generator outside 2..=7, so that is refused first. The prime
/// must be a full 2048-bit number (a small prime padded with zeros would pass
/// the length check alone).
fn safe_group(p: &[u8], g: i32) -> bool {
    (2..=7).contains(&g) && p.len() == 256 && p[0] & 0x80 != 0 && grammers_crypto::two_factor_auth::check_p_and_g(p, &g)
}

/// The algorithm a new password is hashed with: Telegram's `new_algo` with
/// 32 bytes of client randomness appended to `salt1` (required by the spec, so
/// the server alone does not choose the salt).
pub(crate) fn new_password_algo(new_algo: &tl::enums::PasswordKdfAlgo, random: &[u8; 32]) -> Result<ModPow> {
    let tl::enums::PasswordKdfAlgo::Sha256Sha256Pbkdf2Hmacsha512iter100000Sha256ModPow(a) = new_algo else {
        return Err(bad("Telegram asked for a password algorithm this version does not know. Update MelloGram first; nothing was changed."));
    };
    if !safe_group(&a.p, a.g) {
        return Err(bad("Telegram sent password parameters that failed the safety check; nothing was changed. Try again later."));
    }
    let mut salt1 = a.salt1.clone();
    salt1.extend_from_slice(random);
    Ok(ModPow { salt1, salt2: a.salt2.clone(), g: a.g, p: a.p.clone() })
}

/// `new_password_hash` = g ^ PH2(password, salt1, salt2) mod p, as 256 bytes.
pub(crate) fn password_verifier(algo: &ModPow, password: &str) -> Vec<u8> {
    let x = BigUint::from_bytes_be(&ph2(password.as_bytes(), &algo.salt1, &algo.salt2));
    let p = BigUint::from_bytes_be(&algo.p);
    let g = BigUint::from(algo.g.unsigned_abs());
    pad_256(&g.modpow(&x, &p).to_bytes_be())
}

fn fresh_random() -> Result<[u8; 32]> {
    let mut r = [0u8; 32];
    getrandom::fill(&mut r).map_err(|_| bad("this device could not produce random bytes; nothing was changed"))?;
    Ok(r)
}

// ---- validation ------------------------------------------------------------------

/// Checks a new password and hint before anything is sent.
pub fn validate_new_password(password: &str, hint: &str) -> Result<()> {
    if password.is_empty() {
        return Err(bad("enter a new password"));
    }
    if password.len() > MAX_PASSWORD_BYTES {
        return Err(bad(format!("the password can be at most {MAX_PASSWORD_BYTES} bytes")));
    }
    if hint.chars().count() > MAX_HINT_CHARS {
        return Err(bad(format!("the hint can be at most {MAX_HINT_CHARS} characters")));
    }
    if !hint.is_empty() && hint.trim().eq_ignore_ascii_case(password.trim()) {
        return Err(bad("the hint must not be the password itself"));
    }
    Ok(())
}

/// A plausible email address (Telegram does the real check).
pub fn valid_email(email: &str) -> bool {
    let e = email.trim();
    let Some((user, domain)) = e.rsplit_once('@') else { return false };
    e.len() <= 254
        && !user.is_empty()
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && !e.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Digits only, 1–8 of them, as Telegram's email and SMS codes are.
pub fn clean_code(code: &str) -> Result<String> {
    let c: String = code.chars().filter(|c| !c.is_whitespace() && *c != '-').collect();
    if c.is_empty() || c.len() > 12 || !c.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(bad("enter the code you received"));
    }
    Ok(c)
}

/// `+`, digits, spaces and dashes; returns digits only (with no `+`).
pub fn clean_phone(phone: &str) -> Result<String> {
    let digits: String = phone.chars().filter(char::is_ascii_digit).collect();
    let allowed = phone.chars().all(|c| c.is_ascii_digit() || matches!(c, '+' | ' ' | '-' | '(' | ')'));
    if !allowed || !(5..=15).contains(&digits.len()) {
        return Err(bad("enter the number in international format, for example +1 555 123 4567"));
    }
    Ok(digits)
}

// ---- state -----------------------------------------------------------------------

/// Where a "reset password" request stands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum ResetState {
    None,
    /// Telegram will allow the reset at `until` (Unix time).
    Waiting { until: i64 },
    /// The wait is over: resetting now removes the password.
    Ready,
}

/// Two-step verification as Telegram reports it.
#[derive(Debug, Clone, Serialize)]
pub struct TwoStepStatus {
    pub has_password: bool,
    pub has_recovery: bool,
    pub hint: Option<String>,
    /// A recovery email is waiting for its confirmation code.
    pub email_unconfirmed_pattern: Option<String>,
    /// The account signs in with an email code (masked address).
    pub login_email_pattern: Option<String>,
    pub reset: ResetState,
    /// Telegram Passport data exists (removed by a reset).
    pub has_secure_values: bool,
    /// This version can hash passwords the way Telegram asked.
    pub supported: bool,
}

pub(crate) fn status_of(p: &tl::types::account::Password, now: i64) -> TwoStepStatus {
    let reset = match p.pending_reset_date {
        Some(d) if i64::from(d) > now => ResetState::Waiting { until: i64::from(d) },
        Some(_) => ResetState::Ready,
        None => ResetState::None,
    };
    let new_ok = matches!(p.new_algo, tl::enums::PasswordKdfAlgo::Sha256Sha256Pbkdf2Hmacsha512iter100000Sha256ModPow(_));
    let current_ok = !p.has_password || crate::srp_algo(p).is_some();
    TwoStepStatus {
        has_password: p.has_password,
        has_recovery: p.has_recovery,
        hint: p.hint.clone().filter(|h| !h.is_empty()),
        email_unconfirmed_pattern: p.email_unconfirmed_pattern.clone().filter(|e| !e.is_empty()),
        login_email_pattern: p.login_email_pattern.clone().filter(|e| !e.is_empty()),
        reset,
        has_secure_values: p.has_secure_values,
        supported: new_ok && current_ok,
    }
}

/// What happened after a password or email change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "result", rename_all = "kebab-case")]
pub enum PasswordOutcome {
    Done,
    /// Telegram sent a code to the recovery email; the change finishes with
    /// [`Telegram::confirm_password_email`].
    EmailCodeSent { length: Option<i32> },
}

/// Answer to "reset my password".
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "result", rename_all = "kebab-case")]
pub enum ResetOutcome {
    /// The password was removed.
    Done,
    /// A reset was requested; Telegram allows it at `until`.
    Requested { until: i64 },
    /// A reset was refused recently; try again at `retry`.
    TooSoon { retry: i64 },
}

fn reset_outcome(r: tl::enums::account::ResetPasswordResult) -> ResetOutcome {
    match r {
        tl::enums::account::ResetPasswordResult::ResetPasswordOk => ResetOutcome::Done,
        tl::enums::account::ResetPasswordResult::ResetPasswordRequestedWait(w) => ResetOutcome::Requested { until: i64::from(w.until_date) },
        tl::enums::account::ResetPasswordResult::ResetPasswordFailedWait(w) => ResetOutcome::TooSoon { retry: i64::from(w.retry_date) },
    }
}

/// A new password with its hint and optional recovery email.
#[derive(Debug, Clone, Deserialize)]
pub struct NewPassword {
    pub password: String,
    #[serde(default)]
    pub hint: String,
    #[serde(default)]
    pub email: Option<String>,
}

impl NewPassword {
    fn email(&self) -> Result<Option<String>> {
        match self.email.as_deref().map(str::trim).filter(|e| !e.is_empty()) {
            None => Ok(None),
            Some(e) if valid_email(e) => Ok(Some(e.to_owned())),
            Some(_) => Err(bad("that email address does not look right")),
        }
    }
}

/// The `PasswordInputSettings` that set `new` (validated, hashed).
pub(crate) fn new_settings(new_algo: &tl::enums::PasswordKdfAlgo, new: &NewPassword, random: &[u8; 32]) -> Result<tl::enums::account::PasswordInputSettings> {
    validate_new_password(&new.password, &new.hint)?;
    let email = new.email()?;
    let algo = new_password_algo(new_algo, random)?;
    let hash = password_verifier(&algo, &new.password);
    Ok(tl::types::account::PasswordInputSettings {
        new_algo: Some(algo.into()),
        new_password_hash: Some(hash),
        hint: Some(new.hint.trim().to_owned()),
        email,
        new_secure_settings: None,
    }
    .into())
}

/// The settings that remove the password (and its recovery email).
pub(crate) fn removal_settings() -> tl::enums::account::PasswordInputSettings {
    tl::types::account::PasswordInputSettings {
        new_algo: Some(tl::enums::PasswordKdfAlgo::Unknown),
        new_password_hash: Some(Vec::new()),
        hint: Some(String::new()),
        email: Some(String::new()),
        new_secure_settings: None,
    }
    .into()
}

/// Telegram's errors for these calls, as a next step. Returns `Ok(length)`
/// for `EMAIL_UNCONFIRMED_<length>`, which is not a failure.
fn security_rpc(error: grammers_client::InvocationError) -> TgError {
    let grammers_client::InvocationError::Rpc(rpc) = &error else {
        return TgError::Rpc(error);
    };
    let wait = rpc.value.map(|v| format!(" Telegram asks you to wait {v} seconds.")).unwrap_or_default();
    let msg = match rpc.name.as_str() {
        "PASSWORD_HASH_INVALID" => "Wrong password. Nothing was changed.".to_owned(),
        "SRP_ID_INVALID" | "SRP_PASSWORD_CHANGED" => "The password check expired or the password was just changed elsewhere. Reload and try again.".to_owned(),
        "NEW_SALT_INVALID" | "NEW_SETTINGS_INVALID" | "NEW_SETTINGS_EMPTY" => "Telegram rejected the new settings. Nothing was changed.".to_owned(),
        "PASSWORD_HINT_INVALID" => "Telegram rejected that hint. Choose another one.".to_owned(),
        "EMAIL_INVALID" => "Telegram says that email address is not valid.".to_owned(),
        "EMAIL_NOT_ALLOWED" => "Telegram does not allow that email address here.".to_owned(),
        "EMAIL_HASH_EXPIRED" | "CODE_INVALID" | "EMAIL_CODE_INVALID" | "CODE_EMPTY" => "That code is not valid or has expired.".to_owned(),
        "PASSWORD_RECOVERY_NA" => "This account has no confirmed recovery email.".to_owned(),
        "PASSWORD_RECOVERY_EXPIRED" => "The recovery code expired. Request a new one.".to_owned(),
        "PASSWORD_EMPTY" => "This account has no two-step password.".to_owned(),
        "PASSWORD_MISSING" => "Set up two-step verification first.".to_owned(),
        "PASSWORD_TOO_FRESH" | "SESSION_TOO_FRESH" => format!("Telegram does not allow this so soon after the password or sign-in changed.{wait}"),
        "RESET_REQUEST_MISSING" => "No password reset is pending.".to_owned(),
        "PHONE_NUMBER_OCCUPIED" => "That number already belongs to another Telegram account.".to_owned(),
        "PHONE_NUMBER_INVALID" => "Telegram says that phone number is not valid.".to_owned(),
        "PHONE_NUMBER_BANNED" => "Telegram has banned that phone number.".to_owned(),
        "PHONE_CODE_INVALID" | "PHONE_CODE_EMPTY" | "PHONE_CODE_EXPIRED" => "That code is not valid or has expired.".to_owned(),
        "FLOOD_WAIT" | "FLOOD_PREMIUM_WAIT" => format!("Too many attempts.{wait}"),
        _ => return TgError::Rpc(error),
    };
    TgError::Login(msg)
}

fn unconfirmed_length(error: &grammers_client::InvocationError) -> Option<Option<i32>> {
    match error {
        grammers_client::InvocationError::Rpc(rpc) if rpc.name == "EMAIL_UNCONFIRMED" => {
            Some(rpc.value.and_then(|v| i32::try_from(v).ok()))
        }
        _ => None,
    }
}

fn change_outcome(r: std::result::Result<bool, grammers_client::InvocationError>) -> Result<PasswordOutcome> {
    match r {
        Ok(_) => Ok(PasswordOutcome::Done),
        Err(e) => match unconfirmed_length(&e) {
            Some(length) => Ok(PasswordOutcome::EmailCodeSent { length }),
            None => Err(security_rpc(e)),
        },
    }
}

// ---- passkeys --------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct PasskeyInfo {
    pub id: String,
    pub name: String,
    pub date: i64,
    pub last_used: Option<i64>,
}

/// Result of starting a phone number change.
#[derive(Debug, Clone, Serialize)]
pub struct PhoneChange {
    pub phone: String,
    /// Opaque handle for [`Telegram::change_phone`].
    pub hash: String,
    pub delivery: CodeDelivery,
}

impl Telegram {
    async fn password_info(&self) -> Result<tl::types::account::Password> {
        let p: tl::types::account::Password = self.client.invoke(&tl::functions::account::GetPassword {}).await.map_err(security_rpc)?.into();
        Ok(p)
    }

    /// Fresh parameters and a proof of the current password (`Empty` when the
    /// account has none).
    pub(crate) async fn password_proof(&self, current: Option<&str>) -> Result<(tl::types::account::Password, tl::enums::InputCheckPasswordSrp)> {
        let mut info = self.password_info().await?;
        if !info.has_password {
            return Ok((info, tl::enums::InputCheckPasswordSrp::InputCheckPasswordEmpty));
        }
        let current = current.filter(|c| !c.is_empty()).ok_or_else(|| bad("enter your current two-step password"))?;
        if !crate::srp_params_ok(&info) {
            info = self.password_info().await?;
        }
        let check = crate::srp_check(&info, current).ok_or_else(|| {
            bad("Telegram asked for a password check this version cannot perform. Update MelloGram; nothing was changed.")
        })?;
        Ok((info, check))
    }

    pub async fn two_step_status(&self) -> Result<TwoStepStatus> {
        Ok(status_of(&self.password_info().await?, crate::unix_now()))
    }

    /// Checks the current password without changing anything; returns the
    /// confirmed recovery email, if any.
    pub async fn password_settings(&self, current: &str) -> Result<Option<String>> {
        let (info, check) = self.password_proof(Some(current)).await?;
        if !info.has_password {
            return Err(bad("this account has no two-step password"));
        }
        let tl::enums::account::PasswordSettings::Settings(s) =
            self.client.invoke(&tl::functions::account::GetPasswordSettings { password: check }).await.map_err(security_rpc)?;
        Ok(s.email.filter(|e| !e.is_empty()))
    }

    /// Turns two-step verification on, or changes the password (and hint).
    /// `current` is required when a password is already set.
    pub async fn set_password(&self, current: Option<&str>, new: &NewPassword) -> Result<PasswordOutcome> {
        validate_new_password(&new.password, &new.hint)?;
        let (info, check) = self.password_proof(current).await?;
        if info.has_password && new.email.as_deref().is_some_and(|e| !e.trim().is_empty()) {
            // Changing the email is its own step, so a typo there cannot hold
            // a password change hostage.
            return Err(bad("change the recovery email separately"));
        }
        let settings = new_settings(&info.new_algo, new, &fresh_random()?)?;
        change_outcome(self.client.invoke(&tl::functions::account::UpdatePasswordSettings { password: check, new_settings: settings }).await)
    }

    /// Changes only the hint (the password is re-sent with a fresh salt, as
    /// Telegram sets hint and password together).
    pub async fn set_password_hint(&self, current: &str, hint: &str) -> Result<PasswordOutcome> {
        self.set_password(Some(current), &NewPassword { password: current.to_owned(), hint: hint.to_owned(), email: None }).await
    }

    /// Removes two-step verification and its recovery email.
    pub async fn remove_password(&self, current: &str) -> Result<()> {
        let (info, check) = self.password_proof(Some(current)).await?;
        if !info.has_password {
            return Err(bad("this account has no two-step password"));
        }
        self.client
            .invoke(&tl::functions::account::UpdatePasswordSettings { password: check, new_settings: removal_settings() })
            .await
            .map_err(security_rpc)?;
        Ok(())
    }

    /// Sets or changes the recovery email. An empty address removes it.
    pub async fn set_recovery_email(&self, current: &str, email: &str) -> Result<PasswordOutcome> {
        let email = email.trim();
        if !email.is_empty() && !valid_email(email) {
            return Err(bad("that email address does not look right"));
        }
        let (info, check) = self.password_proof(Some(current)).await?;
        if !info.has_password {
            return Err(bad("set a password first; the recovery email belongs to it"));
        }
        let settings = tl::types::account::PasswordInputSettings {
            new_algo: None,
            new_password_hash: None,
            hint: None,
            email: Some(email.to_owned()),
            new_secure_settings: None,
        };
        change_outcome(self.client.invoke(&tl::functions::account::UpdatePasswordSettings { password: check, new_settings: settings.into() }).await)
    }

    pub async fn confirm_password_email(&self, code: &str) -> Result<()> {
        let code = clean_code(code)?;
        self.client.invoke(&tl::functions::account::ConfirmPasswordEmail { code }).await.map_err(security_rpc)?;
        Ok(())
    }

    pub async fn resend_password_email(&self) -> Result<()> {
        self.client.invoke(&tl::functions::account::ResendPasswordEmail {}).await.map_err(security_rpc)?;
        Ok(())
    }

    pub async fn cancel_password_email(&self) -> Result<()> {
        self.client.invoke(&tl::functions::account::CancelPasswordEmail {}).await.map_err(security_rpc)?;
        Ok(())
    }

    // ---- recovery and reset (signed in) ----

    /// Sends a recovery code to the recovery email; returns its masked address.
    pub async fn request_password_recovery(&self) -> Result<String> {
        let tl::enums::auth::PasswordRecovery::Recovery(r) =
            self.client.invoke(&tl::functions::auth::RequestPasswordRecovery {}).await.map_err(security_rpc)?;
        Ok(r.email_pattern)
    }

    pub async fn check_recovery_code(&self, code: &str) -> Result<bool> {
        let code = clean_code(code)?;
        match self.client.invoke(&tl::functions::auth::CheckRecoveryPassword { code }).await {
            Ok(ok) => Ok(ok),
            Err(e) if e.is("CODE_INVALID") || e.is("PASSWORD_RECOVERY_EXPIRED") => Ok(false),
            Err(e) => Err(security_rpc(e)),
        }
    }

    /// Uses a recovery code: sets `new` as the password, or removes the
    /// password when `new` is `None`.
    pub async fn recover_password(&self, code: &str, new: Option<&NewPassword>) -> Result<()> {
        let code = clean_code(code)?;
        let new_settings = match new {
            Some(n) => Some(new_settings(&self.password_info().await?.new_algo, n, &fresh_random()?)?),
            None => None,
        };
        self.client.invoke(&tl::functions::auth::RecoverPassword { code, new_settings }).await.map_err(security_rpc)?;
        Ok(())
    }

    /// Asks to reset a forgotten password (no recovery email): Telegram
    /// removes it after a waiting period, unless declined from a device.
    pub async fn reset_password(&self) -> Result<ResetOutcome> {
        Ok(reset_outcome(self.client.invoke(&tl::functions::account::ResetPassword {}).await.map_err(security_rpc)?))
    }

    pub async fn decline_password_reset(&self) -> Result<()> {
        self.client.invoke(&tl::functions::account::DeclinePasswordReset {}).await.map_err(security_rpc)?;
        Ok(())
    }

    // ---- recovery and reset while signing in ----

    fn pending_password(pending: &Pending) -> Result<&tl::types::account::Password> {
        match pending {
            Pending::Password(p) => Ok(p),
            _ => Err(bad("no password was requested")),
        }
    }

    /// "Forgot password?" on the sign-in screen: sends a recovery code.
    pub async fn login_request_recovery(&self) -> Result<String> {
        let pending = self.pending.lock().await;
        let info = Self::pending_password(&pending)?;
        if !info.has_recovery {
            return Err(bad("this account has no recovery email; you can ask Telegram to reset the password instead"));
        }
        drop(pending);
        self.request_password_recovery().await
    }

    /// Finishes sign-in with a recovery code, optionally setting a new password.
    pub async fn login_recover(&self, code: &str, new: Option<&NewPassword>) -> Result<LoginState> {
        let code = clean_code(code)?;
        let mut pending = self.pending.lock().await;
        let info = Self::pending_password(&pending)?;
        let new_settings = match new {
            Some(n) => Some(new_settings(&info.new_algo, n, &fresh_random()?)?),
            None => None,
        };
        match self.client.invoke(&tl::functions::auth::RecoverPassword { code, new_settings }).await {
            Ok(tl::enums::auth::Authorization::Authorization(auth)) => {
                *pending = Pending::None;
                drop(pending);
                Ok(LoginState::Ready { me: self.finish_login(auth).await? })
            }
            Ok(tl::enums::auth::Authorization::SignUpRequired(_)) => Err(bad("this number has no Telegram account")),
            Err(e) => Err(security_rpc(e)),
        }
    }

    /// Asks for a password reset from the sign-in screen.
    pub async fn login_reset_password(&self) -> Result<ResetOutcome> {
        let pending = self.pending.lock().await;
        Self::pending_password(&pending)?;
        drop(pending);
        self.reset_password().await
    }

    // ---- phone number ----

    pub async fn send_change_phone_code(&self, phone: &str) -> Result<PhoneChange> {
        let phone = clean_phone(phone)?;
        let settings = tl::types::CodeSettings {
            allow_flashcall: false,
            current_number: false,
            allow_app_hash: false,
            allow_missed_call: false,
            allow_firebase: false,
            unknown_number: false,
            logout_tokens: None,
            token: None,
            app_sandbox: None,
        };
        let sent = self
            .client
            .invoke(&tl::functions::account::SendChangePhoneCode { phone_number: phone.clone(), settings: settings.into() })
            .await
            .map_err(security_rpc)?;
        match sent {
            tl::enums::auth::SentCode::Code(c) => Ok(PhoneChange { phone, hash: c.phone_code_hash.clone(), delivery: crate::delivery_from(&c) }),
            _ => Err(bad("Telegram answered in a way this version does not handle; nothing was changed")),
        }
    }

    pub async fn change_phone(&self, phone: &str, hash: &str, code: &str) -> Result<Me> {
        let phone = clean_phone(phone)?;
        let code = clean_code(code)?;
        if hash.is_empty() || hash.len() > 256 {
            return Err(bad("request a new code first"));
        }
        self.client
            .invoke(&tl::functions::account::ChangePhone { phone_number: phone, phone_code_hash: hash.to_owned(), phone_code: code })
            .await
            .map_err(security_rpc)?;
        self.me().await
    }

    // ---- login email ----

    /// Sends a code to a new login email; returns the masked address and code length.
    pub async fn send_login_email_code(&self, email: &str) -> Result<(String, i32)> {
        let email = email.trim();
        if !valid_email(email) {
            return Err(bad("that email address does not look right"));
        }
        let tl::enums::account::SentEmailCode::Code(c) = self
            .client
            .invoke(&tl::functions::account::SendVerifyEmailCode {
                purpose: tl::enums::EmailVerifyPurpose::LoginChange,
                email: email.to_owned(),
            })
            .await
            .map_err(security_rpc)?;
        Ok((c.email_pattern, c.length))
    }

    /// Confirms the new login email; returns the address now in use.
    pub async fn verify_login_email(&self, code: &str) -> Result<String> {
        let code = clean_code(code)?;
        let r = self
            .client
            .invoke(&tl::functions::account::VerifyEmail {
                purpose: tl::enums::EmailVerifyPurpose::LoginChange,
                verification: tl::types::EmailVerificationCode { code }.into(),
            })
            .await
            .map_err(security_rpc)?;
        Ok(match r {
            tl::enums::account::EmailVerified::Verified(v) => v.email,
            tl::enums::account::EmailVerified::Login(v) => v.email,
        })
    }

    // ---- passkeys ----

    pub async fn passkeys(&self) -> Result<Vec<PasskeyInfo>> {
        let tl::enums::account::Passkeys::Passkeys(list) = self.client.invoke(&tl::functions::account::GetPasskeys {}).await.map_err(security_rpc)?;
        Ok(list
            .passkeys
            .into_iter()
            .map(|tl::enums::Passkey::Passkey(p)| PasskeyInfo { id: p.id, name: p.name, date: i64::from(p.date), last_used: p.last_usage_date.map(i64::from) })
            .collect())
    }

    pub async fn delete_passkey(&self, id: &str) -> Result<()> {
        if id.is_empty() || id.len() > 512 {
            return Err(bad("unknown passkey"));
        }
        self.client.invoke(&tl::functions::account::DeletePasskey { id: id.to_owned() }).await.map_err(security_rpc)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use num_bigint::BigUint;

    /// Telegram's published 2048-bit SRP prime (g = 3), from core.telegram.org.
    const TG_P: &str = "c71caeb9c6b1c9048e6c522f70f13f73980d40238e3e21c14934d037563d930f48198a0aa7c14058229493d22530f4dbfa336f6e0ac925139543aed44cce7c3720fd51f69458705ac68cd4fe6b6b13abdc9746512969328454f18faf8c595f642477fe96bb2a941d5bcd1d4ac8cc49880708fa9b378e3c4f3a9060bee67cf9a4a4a695811051907e162753b56b0f6b410dba74d8a84b2a14b3144e0ef1284754fd17ed950d5965b4b9dd46582db1178d169c6bc465b0d6ff9ca3928fef5b9ae4e418fc15e83ebea0f87fa9ff5eed70050ded2849f47bf959d956850ce929851f0d8115f635b105ee2e4e15d04b2454bf6f4fadf034b10403119cd8e3b92fcc5b";

    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    fn tg_algo() -> tl::enums::PasswordKdfAlgo {
        ModPow { salt1: vec![0x11; 8], salt2: vec![0x22; 16], g: 3, p: unhex(TG_P) }.into()
    }

    fn info(has_password: bool) -> tl::types::account::Password {
        tl::types::account::Password {
            has_recovery: false,
            has_secure_values: false,
            has_password,
            current_algo: has_password.then(tg_algo),
            srp_b: None,
            srp_id: None,
            hint: Some(String::new()),
            email_unconfirmed_pattern: None,
            new_algo: tg_algo(),
            new_secure_algo: tl::enums::SecurePasswordKdfAlgo::Unknown,
            secure_random: vec![0; 256],
            pending_reset_date: None,
            login_email_pattern: None,
        }
    }

    #[test]
    fn telegram_prime_passes_the_group_check() {
        assert!(safe_group(&unhex(TG_P), 3));
        assert!(!safe_group(&unhex(TG_P), 9), "generator outside 2..=7 is refused, not a panic");
        assert!(!safe_group(&unhex(TG_P), 0));
        assert!(!safe_group(&[23], 5), "short prime");
    }

    #[test]
    fn new_salt_appends_client_randomness() {
        let a = new_password_algo(&tg_algo(), &[0xAB; 32]).unwrap();
        assert_eq!(a.salt1.len(), 8 + 32);
        assert_eq!(&a.salt1[..8], &[0x11; 8], "server salt is kept as the prefix");
        assert_eq!(&a.salt1[8..], &[0xAB; 32]);
        assert_eq!(a.salt2, vec![0x22; 16], "salt2 is used unchanged");
        assert_eq!(a.g, 3);
        let b = new_password_algo(&tg_algo(), &[0xCD; 32]).unwrap();
        assert_ne!(a.salt1, b.salt1);
    }

    #[test]
    fn unknown_or_unsafe_new_algo_is_refused() {
        assert!(new_password_algo(&tl::enums::PasswordKdfAlgo::Unknown, &[0; 32]).is_err());
        let weak: tl::enums::PasswordKdfAlgo = ModPow { salt1: vec![1], salt2: vec![2], g: 3, p: pad_256(&[47]) }.into();
        assert!(new_password_algo(&weak, &[0; 32]).is_err());
        let bad_g: tl::enums::PasswordKdfAlgo = ModPow { salt1: vec![1], salt2: vec![2], g: 11, p: unhex(TG_P) }.into();
        assert!(new_password_algo(&bad_g, &[0; 32]).is_err());
    }

    /// The verifier we register must be the one grammers' sign-in proof uses:
    /// play the server's side of SRP with our `v` and check that the M1 the
    /// client computes is the M1 the server expects.
    #[test]
    fn verifier_matches_the_sign_in_proof() {
        let ModPow { salt1, salt2, g, p } = new_password_algo(&tg_algo(), &[7; 32]).unwrap();
        let algo = ModPow { salt1: salt1.clone(), salt2: salt2.clone(), g, p: p.clone() };
        let password = "correct horse battery staple";
        let v = BigUint::from_bytes_be(&password_verifier(&algo, password));
        let big_p = BigUint::from_bytes_be(&p);
        let big_g = BigUint::from(3u32);
        let g256 = pad_256(&[3]);
        let k = BigUint::from_bytes_be(&sha256(&[&p, &g256]));
        let b = BigUint::from_bytes_be(&[0x5a; 256]) % &big_p;
        let g_b = (&k * &v + big_g.modpow(&b, &big_p)) % &big_p;
        let g_b_bytes = pad_256(&g_b.to_bytes_be());
        let a = vec![0x33; 256];

        let (m1, g_a) = grammers_crypto::two_factor_auth::calculate_2fa(&salt1, &salt2, &p, &3, g_b_bytes.clone(), a, password);

        // Server: u = H(g_a | g_b); S = (g_a * v^u) ^ b mod p; K = H(S).
        let u = BigUint::from_bytes_be(&sha256(&[&g_a, &g_b_bytes]));
        let s = (BigUint::from_bytes_be(&g_a) * v.modpow(&u, &big_p)).modpow(&b, &big_p);
        let k_a = sha256(&[&pad_256(&s.to_bytes_be())]);
        let hp = sha256(&[&p]);
        let hg = sha256(&[&g256]);
        let xor: Vec<u8> = hp.iter().zip(hg.iter()).map(|(x, y)| x ^ y).collect();
        let expected = sha256(&[&xor, &sha256(&[&salt1]), &sha256(&[&salt2]), &g_a, &g_b_bytes, &k_a]);
        assert_eq!(m1, expected);

        // A different password gives a different verifier (and fails).
        let v2 = password_verifier(&algo, "Correct horse battery staple");
        assert_ne!(pad_256(&v.to_bytes_be()), v2);
    }

    #[test]
    fn verifier_is_256_bytes() {
        let algo = new_password_algo(&tg_algo(), &[1; 32]).unwrap();
        assert_eq!(password_verifier(&algo, "x").len(), 256);
    }

    #[test]
    fn new_settings_are_complete_and_hashed() {
        let n = NewPassword { password: "hunter2-but-longer".into(), hint: " cat ".into(), email: Some(" a@b.co ".into()) };
        let tl::enums::account::PasswordInputSettings::Settings(s) = new_settings(&tg_algo(), &n, &[9; 32]).unwrap();
        let Some(tl::enums::PasswordKdfAlgo::Sha256Sha256Pbkdf2Hmacsha512iter100000Sha256ModPow(a)) = &s.new_algo else { panic!() };
        assert_eq!(a.salt1.len(), 40);
        assert_eq!(s.new_password_hash.as_ref().unwrap().len(), 256);
        assert_eq!(s.new_password_hash.as_ref().unwrap(), &password_verifier(a, "hunter2-but-longer"));
        assert_eq!(s.hint.as_deref(), Some("cat"));
        assert_eq!(s.email.as_deref(), Some("a@b.co"));
        assert!(s.new_secure_settings.is_none());
        // The plain password never appears in what is sent.
        let hash = s.new_password_hash.unwrap();
        assert!(!hash.windows(7).any(|w| w == b"hunter2"));
    }

    #[test]
    fn bad_input_never_reaches_the_server() {
        let algo = tg_algo();
        let mk = |p: &str, h: &str, e: Option<&str>| NewPassword { password: p.into(), hint: h.into(), email: e.map(Into::into) };
        assert!(new_settings(&algo, &mk("", "", None), &[0; 32]).is_err());
        assert!(new_settings(&algo, &mk("secret", "secret", None), &[0; 32]).is_err(), "hint equal to password");
        assert!(new_settings(&algo, &mk("secret", " SECRET ", None), &[0; 32]).is_err());
        assert!(new_settings(&algo, &mk("secret", &"h".repeat(129), None), &[0; 32]).is_err());
        assert!(new_settings(&algo, &mk(&"p".repeat(1025), "", None), &[0; 32]).is_err());
        assert!(new_settings(&algo, &mk("secret", "", Some("not-an-email")), &[0; 32]).is_err());
        assert!(new_settings(&algo, &mk("secret", "", Some("")), &[0; 32]).is_ok(), "blank email = none");
        assert!(new_settings(&tl::enums::PasswordKdfAlgo::Unknown, &mk("secret", "", None), &[0; 32]).is_err());
    }

    #[test]
    fn removal_clears_everything() {
        let tl::enums::account::PasswordInputSettings::Settings(s) = removal_settings();
        assert!(matches!(s.new_algo, Some(tl::enums::PasswordKdfAlgo::Unknown)));
        assert_eq!(s.new_password_hash, Some(Vec::new()));
        assert_eq!(s.hint.as_deref(), Some(""));
        assert_eq!(s.email.as_deref(), Some(""));
    }

    #[test]
    fn status_reflects_the_reset_timer() {
        let mut p = info(true);
        assert_eq!(status_of(&p, 1000).reset, ResetState::None);
        p.pending_reset_date = Some(2000);
        assert_eq!(status_of(&p, 1000).reset, ResetState::Waiting { until: 2000 });
        assert_eq!(status_of(&p, 2000).reset, ResetState::Ready);
        assert_eq!(status_of(&p, 3000).reset, ResetState::Ready);
    }

    #[test]
    fn status_fields() {
        let mut p = info(true);
        p.hint = Some(String::new());
        p.email_unconfirmed_pattern = Some("a***@b.co".into());
        let s = status_of(&p, 0);
        assert!(s.has_password && s.supported);
        assert_eq!(s.hint, None, "empty hint is no hint");
        assert_eq!(s.email_unconfirmed_pattern.as_deref(), Some("a***@b.co"));
        let mut q = info(false);
        assert!(status_of(&q, 0).supported, "no password: only new_algo matters");
        q.new_algo = tl::enums::PasswordKdfAlgo::Unknown;
        assert!(!status_of(&q, 0).supported);
        let mut r = info(true);
        r.current_algo = Some(tl::enums::PasswordKdfAlgo::Unknown);
        assert!(!status_of(&r, 0).supported);
    }

    #[test]
    fn reset_results() {
        use tl::enums::account::ResetPasswordResult as R;
        assert_eq!(reset_outcome(R::ResetPasswordOk), ResetOutcome::Done);
        assert_eq!(reset_outcome(R::ResetPasswordRequestedWait(tl::types::account::ResetPasswordRequestedWait { until_date: 5 })), ResetOutcome::Requested { until: 5 });
        assert_eq!(reset_outcome(R::ResetPasswordFailedWait(tl::types::account::ResetPasswordFailedWait { retry_date: 9 })), ResetOutcome::TooSoon { retry: 9 });
    }

    fn rpc(name: &str, value: Option<u32>) -> grammers_client::InvocationError {
        grammers_client::InvocationError::Rpc(grammers_client::sender::RpcError { code: 400, name: name.into(), value, caused_by: None })
    }

    #[test]
    fn email_unconfirmed_is_a_next_step_not_an_error() {
        assert_eq!(change_outcome(Ok(true)).unwrap(), PasswordOutcome::Done);
        assert_eq!(change_outcome(Err(rpc("EMAIL_UNCONFIRMED", Some(6)))).unwrap(), PasswordOutcome::EmailCodeSent { length: Some(6) });
        assert_eq!(change_outcome(Err(rpc("EMAIL_UNCONFIRMED", None))).unwrap(), PasswordOutcome::EmailCodeSent { length: None });
        let e = change_outcome(Err(rpc("PASSWORD_HASH_INVALID", None))).unwrap_err().to_string();
        assert!(e.contains("Wrong password"), "{e}");
        let e = change_outcome(Err(rpc("PASSWORD_TOO_FRESH", Some(3600)))).unwrap_err().to_string();
        assert!(e.contains("3600"), "{e}");
    }

    #[test]
    fn inputs_are_cleaned() {
        assert!(valid_email("me@example.org"));
        assert!(!valid_email("me@example"));
        assert!(!valid_email("@example.org"));
        assert!(!valid_email("me @example.org"));
        assert!(!valid_email("me@.org"));
        assert_eq!(clean_code(" 12 34-5 ").unwrap(), "12345");
        assert!(clean_code("").is_err());
        assert!(clean_code("12;34").is_err());
        assert_eq!(clean_phone("+1 (555) 123-4567").unwrap(), "15551234567");
        assert!(clean_phone("+1 555 abc").is_err());
        assert!(clean_phone("123").is_err());
    }
}

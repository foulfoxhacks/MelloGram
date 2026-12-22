//! Commands for two-step verification, password recovery and reset, phone
//! number and login email changes, and passkeys. Every password received here
//! is wiped from memory once used.

use std::sync::Arc;

use mellogram_telegram::account_security::{NewPassword, PasskeyInfo, PasswordOutcome, PhoneChange, ResetOutcome, TwoStepStatus};
use mellogram_telegram::{LoginState, Me};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::State;
use zeroize::Zeroizing;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// A new password as the page sends it; wiped when dropped.
#[derive(Deserialize)]
pub struct NewPasswordArg {
    password: String,
    #[serde(default)]
    hint: String,
    #[serde(default)]
    email: Option<String>,
}

impl NewPasswordArg {
    fn to_new(&self) -> Zeroizing<NewPasswordBox> {
        Zeroizing::new(NewPasswordBox(NewPassword { password: self.password.clone(), hint: self.hint.clone(), email: self.email.clone() }))
    }
}

impl Drop for NewPasswordArg {
    fn drop(&mut self) {
        zeroize::Zeroize::zeroize(&mut self.password);
    }
}

/// `NewPassword` with a wipe on drop.
pub struct NewPasswordBox(NewPassword);

impl zeroize::Zeroize for NewPasswordBox {
    fn zeroize(&mut self) {
        self.0.password.zeroize();
    }
}

/// zxcvbn's score (0–4) and advice for a two-step password, with the
/// account's own details as extra dictionary words.
#[tauri::command]
pub fn password_strength(password: String) -> Value {
    let password = Zeroizing::new(password);
    let estimate = zxcvbn::zxcvbn(&password, &["mellogram", "telegram", "password"]);
    let advice = estimate
        .feedback()
        .and_then(|f| f.warning().map(|w| w.to_string()).or_else(|| f.suggestions().first().map(|s| s.to_string())));
    json!({ "score": u8::from(estimate.score()), "advice": advice })
}

#[tauri::command]
pub async fn two_step_status(state: S<'_>) -> R<TwoStepStatus> {
    state.telegram().await?.two_step_status().await.map_err(err)
}

/// Checks the current password; returns the confirmed recovery email.
#[tauri::command]
pub async fn check_two_step_password(state: S<'_>, current: String) -> R<Option<String>> {
    let current = Zeroizing::new(current);
    state.telegram().await?.password_settings(&current).await.map_err(err)
}

/// Turns two-step verification on (no `current`) or changes the password.
#[tauri::command]
pub async fn set_two_step_password(state: S<'_>, current: Option<String>, new: NewPasswordArg) -> R<PasswordOutcome> {
    let current = current.map(Zeroizing::new);
    let n = new.to_new();
    state.telegram().await?.set_password(current.as_deref().map(String::as_str), &n.0).await.map_err(err)
}

#[tauri::command]
pub async fn set_two_step_hint(state: S<'_>, current: String, hint: String) -> R<PasswordOutcome> {
    let current = Zeroizing::new(current);
    state.telegram().await?.set_password_hint(&current, &hint).await.map_err(err)
}

#[tauri::command]
pub async fn remove_two_step_password(state: S<'_>, current: String) -> R<()> {
    let current = Zeroizing::new(current);
    state.telegram().await?.remove_password(&current).await.map_err(err)
}

#[tauri::command]
pub async fn set_recovery_email(state: S<'_>, current: String, email: String) -> R<PasswordOutcome> {
    let current = Zeroizing::new(current);
    state.telegram().await?.set_recovery_email(&current, &email).await.map_err(err)
}

#[tauri::command]
pub async fn confirm_recovery_email(state: S<'_>, code: String) -> R<()> {
    state.telegram().await?.confirm_password_email(&code).await.map_err(err)
}

#[tauri::command]
pub async fn resend_recovery_email(state: S<'_>) -> R<()> {
    state.telegram().await?.resend_password_email().await.map_err(err)
}

#[tauri::command]
pub async fn cancel_recovery_email(state: S<'_>) -> R<()> {
    state.telegram().await?.cancel_password_email().await.map_err(err)
}

#[tauri::command]
pub async fn request_password_recovery(state: S<'_>) -> R<String> {
    state.telegram().await?.request_password_recovery().await.map_err(err)
}

#[tauri::command]
pub async fn check_recovery_code(state: S<'_>, code: String) -> R<bool> {
    state.telegram().await?.check_recovery_code(&code).await.map_err(err)
}

/// Uses a recovery code; `new` sets a new password, none removes it.
#[tauri::command]
pub async fn recover_two_step_password(state: S<'_>, code: String, new: Option<NewPasswordArg>) -> R<()> {
    let n = new.as_ref().map(NewPasswordArg::to_new);
    state.telegram().await?.recover_password(&code, n.as_ref().map(|b| &b.0)).await.map_err(err)
}

#[tauri::command]
pub async fn reset_two_step_password(state: S<'_>) -> R<ResetOutcome> {
    state.telegram().await?.reset_password().await.map_err(err)
}

#[tauri::command]
pub async fn decline_password_reset(state: S<'_>) -> R<()> {
    state.telegram().await?.decline_password_reset().await.map_err(err)
}

// ---- while signing in ----

#[tauri::command]
pub async fn login_request_recovery(state: S<'_>) -> R<String> {
    state.telegram().await?.login_request_recovery().await.map_err(err)
}

#[tauri::command]
pub async fn login_recover(state: S<'_>, code: String, new: Option<NewPasswordArg>) -> R<LoginState> {
    let n = new.as_ref().map(NewPasswordArg::to_new);
    let login = state.telegram().await?.login_recover(&code, n.as_ref().map(|b| &b.0)).await.map_err(err)?;
    crate::commands::after_login(&state, login).await
}

#[tauri::command]
pub async fn login_reset_password(state: S<'_>) -> R<ResetOutcome> {
    state.telegram().await?.login_reset_password().await.map_err(err)
}

// ---- phone number and login email ----

#[tauri::command]
pub async fn send_change_phone_code(state: S<'_>, phone: String) -> R<PhoneChange> {
    state.telegram().await?.send_change_phone_code(&phone).await.map_err(err)
}

#[tauri::command]
pub async fn change_phone(state: S<'_>, phone: String, hash: String, code: String) -> R<Me> {
    let me = state.telegram().await?.change_phone(&phone, &hash, &code).await.map_err(err)?;
    state.record_me(&me);
    Ok(me)
}

#[tauri::command]
pub async fn send_login_email_code(state: S<'_>, email: String) -> R<Value> {
    let (pattern, length) = state.telegram().await?.send_login_email_code(&email).await.map_err(err)?;
    Ok(json!({ "pattern": pattern, "length": length }))
}

#[tauri::command]
pub async fn verify_login_email(state: S<'_>, code: String) -> R<String> {
    state.telegram().await?.verify_login_email(&code).await.map_err(err)
}

// ---- passkeys ----

#[tauri::command]
pub async fn list_passkeys(state: S<'_>) -> R<Vec<PasskeyInfo>> {
    state.telegram().await?.passkeys().await.map_err(err)
}

#[tauri::command]
pub async fn delete_passkey(state: S<'_>, id: String) -> R<()> {
    state.telegram().await?.delete_passkey(&id).await.map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strength_scores_common_passwords_low() {
        assert!(password_strength("password".into())["score"].as_u64().unwrap() <= 1);
        assert!(password_strength("violet-tram-quietly-91-orbit".into())["score"].as_u64().unwrap() >= 3);
    }

    #[test]
    fn new_password_arg_parses() {
        let a: NewPasswordArg = serde_json::from_value(json!({ "password": "x1", "hint": "h" })).unwrap();
        let n = a.to_new();
        assert_eq!(n.0.password, "x1");
        assert_eq!(n.0.email, None);
    }
}

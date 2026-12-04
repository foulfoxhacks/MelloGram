//! Several Telegram accounts on one install. One is active at a time; each
//! has its own session file and its own encrypted media cache. Slot 0 keeps
//! the original `telegram.session` so existing installs need no migration.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{Manager, State};

use crate::state::AppState;

pub const MAX_ACCOUNTS: usize = 5;
const FILE: &str = "accounts.json";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Account {
    pub slot: u32,
    #[serde(default)]
    pub user_id: Option<i64>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub username: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Accounts {
    pub active: u32,
    pub list: Vec<Account>,
}

impl Default for Accounts {
    fn default() -> Self {
        Accounts { active: 0, list: vec![Account::default()] }
    }
}

impl Accounts {
    pub fn load(dir: &Path) -> Self {
        let mut a: Accounts = std::fs::read(dir.join(FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        a.list.retain(|x| x.slot < 1000);
        a.list.sort_by_key(|x| x.slot);
        a.list.dedup_by_key(|x| x.slot);
        a.list.truncate(MAX_ACCOUNTS);
        if a.list.is_empty() {
            a = Accounts::default();
        }
        if !a.list.iter().any(|x| x.slot == a.active) {
            a.active = a.list[0].slot;
        }
        a
    }

    pub fn save(&self, dir: &Path) -> Result<(), String> {
        let tmp = dir.join(format!("{FILE}.tmp"));
        std::fs::write(&tmp, serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, dir.join(FILE)).map_err(|e| e.to_string())
    }

    pub fn session_path(dir: &Path, slot: u32) -> PathBuf {
        if slot == 0 {
            dir.join("telegram.session")
        } else {
            dir.join("accounts").join(format!("{slot}.session"))
        }
    }

    /// Media cache folder for a slot (inside the app cache dir).
    pub fn media_dir(cache: &Path, slot: u32) -> PathBuf {
        let base = cache.join("media");
        if slot == 0 {
            base
        } else {
            base.join(format!("a{slot}"))
        }
    }

    /// Adds an empty slot and makes it active. Returns the new slot.
    pub fn add(&mut self) -> Result<u32, String> {
        if self.list.len() >= MAX_ACCOUNTS {
            return Err(format!("MelloGram holds up to {MAX_ACCOUNTS} accounts."));
        }
        // An unused slot that never signed in is reused instead of piling up.
        if let Some(empty) = self.list.iter().find(|x| x.user_id.is_none() && x.slot != self.active) {
            self.active = empty.slot;
            return Ok(self.active);
        }
        let slot = (1..1000).find(|s| !self.list.iter().any(|x| x.slot == *s)).ok_or("no free account slot")?;
        self.list.push(Account { slot, ..Default::default() });
        self.active = slot;
        Ok(slot)
    }

    pub fn switch(&mut self, slot: u32) -> Result<(), String> {
        if !self.list.iter().any(|x| x.slot == slot) {
            return Err("That account isn't on this device.".into());
        }
        self.active = slot;
        Ok(())
    }

    /// Forgets a slot. The active one moves to the first remaining account;
    /// the last account can't be removed (sign out instead).
    pub fn remove(&mut self, slot: u32) -> Result<(), String> {
        if self.list.len() <= 1 {
            return Err("This is the only account. Use Sign out instead.".into());
        }
        self.list.retain(|x| x.slot != slot);
        if self.active == slot {
            self.active = self.list[0].slot;
        }
        Ok(())
    }

    /// Records who is signed in on the active slot. Returns true if it changed.
    pub fn set_me(&mut self, user_id: i64, name: &str, username: Option<&str>) -> bool {
        let active = self.active;
        let Some(a) = self.list.iter_mut().find(|x| x.slot == active) else { return false };
        let next = Account { slot: active, user_id: Some(user_id), name: name.to_owned(), username: username.map(str::to_owned) };
        if *a == next {
            return false;
        }
        *a = next;
        true
    }

    /// Another slot already signed in as `user_id`?
    pub fn duplicate_of(&self, user_id: i64) -> Option<u32> {
        self.list.iter().find(|x| x.slot != self.active && x.user_id == Some(user_id)).map(|x| x.slot)
    }
}

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

#[derive(Serialize)]
pub struct AccountList {
    active: u32,
    max: usize,
    accounts: Vec<Account>,
}

#[tauri::command]
pub fn list_accounts(state: S<'_>) -> AccountList {
    let a = state.accounts.lock().unwrap();
    AccountList { active: a.active, max: MAX_ACCOUNTS, accounts: a.list.clone() }
}

/// Opens a fresh slot; the UI reloads and shows the sign-in screen.
#[tauri::command]
pub async fn add_account(state: S<'_>) -> R<u32> {
    let slot = {
        let mut a = state.accounts.lock().unwrap();
        let slot = a.add()?;
        a.save(&state.dir)?;
        slot
    };
    state.reopen_account().await;
    Ok(slot)
}

#[tauri::command]
pub async fn switch_account(state: S<'_>, slot: u32) -> R<()> {
    {
        let mut a = state.accounts.lock().unwrap();
        if a.active == slot {
            return Ok(());
        }
        a.switch(slot)?;
        a.save(&state.dir)?;
    }
    state.reopen_account().await;
    Ok(())
}

/// Signs a non-active account out of Telegram and removes it from this device.
#[tauri::command]
pub async fn remove_account(state: S<'_>, slot: u32) -> R<()> {
    let (active, path) = {
        let a = state.accounts.lock().unwrap();
        if !a.list.iter().any(|x| x.slot == slot) {
            return Err("That account isn't on this device.".into());
        }
        (a.active, Accounts::session_path(&state.dir, slot))
    };
    if active == slot {
        return Err("Switch to another account first, or use Sign out.".into());
    }
    {
        let mut a = state.accounts.lock().unwrap();
        a.remove(slot)?;
        a.save(&state.dir)?;
    }
    // The server-side session stays listed in Telegram's Active sessions until
    // it expires or is terminated there; removing the file here makes it
    // unusable from this device.
    let _ = std::fs::remove_file(&path);
    if let Ok(cache) = state.app.path().app_cache_dir() {
        let _ = std::fs::remove_dir_all(Accounts::media_dir(&cache, slot));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slots_and_paths() {
        let mut a = Accounts::default();
        assert_eq!(Accounts::session_path(Path::new("/c"), 0), PathBuf::from("/c/telegram.session"));
        assert_eq!(Accounts::session_path(Path::new("/c"), 2), PathBuf::from("/c/accounts/2.session"));
        assert_eq!(Accounts::media_dir(Path::new("/k"), 0), PathBuf::from("/k/media"));
        assert_eq!(Accounts::media_dir(Path::new("/k"), 3), PathBuf::from("/k/media/a3"));
        assert!(a.set_me(10, "Pat", Some("pat")));
        assert!(!a.set_me(10, "Pat", Some("pat")));
        assert_eq!(a.add().unwrap(), 1);
        assert_eq!(a.active, 1);
        // An unused slot is reused rather than adding another.
        a.switch(0).unwrap();
        assert_eq!(a.add().unwrap(), 1);
        assert_eq!(a.list.len(), 2);
        assert!(a.set_me(10, "Pat", None));
        assert_eq!(a.duplicate_of(10), Some(0));
        a.remove(1).unwrap();
        assert_eq!(a.active, 0);
        assert!(a.remove(0).is_err(), "the last account stays");
    }

    #[test]
    fn limit_and_load() {
        let mut a = Accounts::default();
        a.set_me(1, "A", None);
        for i in 0..(MAX_ACCOUNTS - 1) {
            a.add().unwrap();
            a.set_me(100 + i as i64, "x", None);
        }
        assert!(a.add().is_err());
        let dir = std::env::temp_dir().join(format!("mg-accounts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        a.save(&dir).unwrap();
        assert_eq!(Accounts::load(&dir), a);
        std::fs::write(dir.join(FILE), b"{not json").unwrap();
        assert_eq!(Accounts::load(&dir), Accounts::default());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

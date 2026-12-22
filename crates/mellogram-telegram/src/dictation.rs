//! Dictation (Telegram Desktop 7.5: speak, then send the words as text).
//!
//! Telegram's server-side recogniser is reached with
//! `messages.transcribeAudioFile`, which takes an uploaded Ogg/Opus file
//! without sending any message. The answer is either final or `pending`; a
//! pending transcription is finished later by `updateTranscribedAudioFile`
//! with the same `transcription_id`, which the update loop hands to
//! [`observe_raw`]. Telegram gates this on Premium (or trial uses); its error
//! is passed through so the UI can explain it.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use grammers_client::tl;
use serde::Serialize;
use tokio::sync::oneshot;

use crate::{Result, Telegram, TgError};

/// How long a pending transcription is waited for.
pub const WAIT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Transcription {
    pub text: String,
    /// Free uses left for a non-Premium account, when Telegram says.
    pub trial_remaining: Option<i32>,
    /// When the free uses are restored (Unix time).
    pub trial_until: Option<i32>,
}

#[derive(Default)]
struct Waiters {
    waiting: HashMap<i64, oneshot::Sender<String>>,
    /// Final texts that arrived before anyone waited for them.
    early: HashMap<i64, (String, Instant)>,
}

static WAITERS: Mutex<Option<Waiters>> = Mutex::new(None);

fn with<T>(f: impl FnOnce(&mut Waiters) -> T) -> T {
    let mut guard = WAITERS.lock().unwrap();
    f(guard.get_or_insert_with(Waiters::default))
}

/// Called by the update loop for every raw update.
pub fn observe_raw(update: &tl::enums::Update) {
    if let tl::enums::Update::TranscribedAudioFile(u) = update {
        if !u.pending {
            deliver(u.transcription_id, u.text.clone());
        }
    }
}

fn deliver(id: i64, text: String) {
    with(|w| {
        match w.waiting.remove(&id) {
            Some(tx) => {
                let _ = tx.send(text);
            }
            None => {
                w.early.retain(|_, (_, at)| at.elapsed() < WAIT);
                w.early.insert(id, (text, Instant::now()));
            }
        }
    });
}

/// Waits for the final text of a pending transcription.
async fn wait_for(id: i64) -> Option<String> {
    let rx = with(|w| {
        if let Some((text, _)) = w.early.remove(&id) {
            return Err(text);
        }
        let (tx, rx) = oneshot::channel();
        w.waiting.insert(id, tx);
        Ok(rx)
    });
    match rx {
        Err(text) => Some(text),
        Ok(rx) => {
            let r = tokio::time::timeout(WAIT, rx).await.ok().and_then(|r| r.ok());
            with(|w| w.waiting.remove(&id));
            r
        }
    }
}

impl Telegram {
    /// Uploads an Ogg/Opus recording and returns Telegram's transcription.
    pub async fn transcribe_file(&self, path: &std::path::Path) -> Result<Transcription> {
        let file = self.upload_path(path, "dictation.ogg").await?;
        let tl::enums::messages::TranscribedAudio::Audio(r) =
            self.client().invoke(&tl::functions::messages::TranscribeAudioFile { file }).await?;
        let text = if r.pending {
            match wait_for(r.transcription_id).await {
                Some(t) => t,
                None if !r.text.is_empty() => r.text,
                None => return Err(TgError::Login("Telegram did not finish the transcription in time. Try a shorter recording.".into())),
            }
        } else {
            r.text
        };
        Ok(Transcription { text, trial_remaining: r.trial_remains_num, trial_until: r.trial_remains_until_date })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn early_and_late_updates_both_arrive() {
        // Update before the wait.
        observe_raw(&tl::enums::Update::TranscribedAudioFile(tl::types::UpdateTranscribedAudioFile { pending: false, transcription_id: 11, text: "early".into() }));
        assert_eq!(wait_for(11).await.as_deref(), Some("early"));
        // Pending updates are ignored, the final one is delivered.
        let waiter = tokio::spawn(wait_for(12));
        tokio::time::sleep(Duration::from_millis(20)).await;
        observe_raw(&tl::enums::Update::TranscribedAudioFile(tl::types::UpdateTranscribedAudioFile { pending: true, transcription_id: 12, text: "par".into() }));
        observe_raw(&tl::enums::Update::TranscribedAudioFile(tl::types::UpdateTranscribedAudioFile { pending: false, transcription_id: 12, text: "partial no more".into() }));
        assert_eq!(waiter.await.unwrap().as_deref(), Some("partial no more"));
    }
}

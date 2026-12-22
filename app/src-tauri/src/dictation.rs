//! Dictation (Telegram Desktop 7.5): the UI records the microphone, the
//! recording is transcribed and the text goes into the composer for review.
//! The webview's own speech recognition is tried first in the UI; this
//! command is the Telegram path (`messages.transcribeAudioFile`, Premium or
//! trial uses). Nothing is sent as a message.

use std::path::PathBuf;
use std::sync::Arc;

use mellogram_telegram::dictation::Transcription;
use tauri::State;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

/// Explains Telegram's refusals in words.
pub fn describe(error: &str) -> String {
    if error.contains("PREMIUM_ACCOUNT_REQUIRED") || error.contains("PREMIUM") {
        "Telegram's speech recognition needs Telegram Premium (or a free trial use) on this account.".into()
    } else if error.contains("TRANSCRIPTION_FAILED") {
        "Telegram could not recognise any speech in that recording.".into()
    } else if error.contains("MSG_VOICE_TOO_LONG") || error.contains("TOO_LONG") {
        "That recording is too long to transcribe. Keep dictation under a few minutes.".into()
    } else {
        error.to_owned()
    }
}

/// Transcribes a staged WebM/Opus recording (from `begin_upload` …
/// `finish_upload`) and deletes it.
#[tauri::command]
pub async fn dictation_transcribe(state: S<'_>, path: String) -> R<Transcription> {
    let webm = PathBuf::from(&path);
    if !crate::uploads::is_staged(&state.app, &webm) {
        return Err("that recording is not a staged upload".into());
    }
    let result = async {
        let bytes = std::fs::read(&webm).map_err(|e| e.to_string())?;
        let note = mellogram_voice::webm_to_ogg(&bytes).map_err(|e| format!("could not read the recording: {e}"))?;
        let ogg = webm.with_extension("dictation.ogg");
        std::fs::write(&ogg, &note.ogg).map_err(|e| e.to_string())?;
        let tg = state.telegram().await;
        let r = match tg {
            Ok(tg) => tg.transcribe_file(&ogg).await.map_err(|e| describe(&e.to_string())),
            Err(e) => Err(e),
        };
        let _ = std::fs::remove_file(&ogg);
        if r.is_ok() {
            state.traffic.record("out", "telegram", "messages.transcribeAudioFile", note.ogg.len() as u64, "dictation");
        }
        r
    }
    .await;
    let _ = std::fs::remove_file(&webm);
    result
}

#[cfg(test)]
mod tests {
    #[test]
    fn errors_are_explained() {
        assert!(super::describe("Telegram error: rpc error 400: PREMIUM_ACCOUNT_REQUIRED").contains("Premium"));
        assert_eq!(super::describe("other"), "other");
    }
}

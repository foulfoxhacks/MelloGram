//! Transport for Telegram secret chats: the `messages.*Encryption`,
//! `messages.sendEncrypted*` and encrypted-file calls, and conversion of the
//! encrypted-chat updates into plain events. The protocol itself (keys,
//! encryption, seq_no) lives in the network-free `mellogram-secret` crate.

use grammers_client::tl;
use serde::Serialize;

use crate::actions::bad;
use crate::{Result, Telegram, TgEvent};

/// An `EncryptedChat` as plain data.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct EncChat {
    /// "empty" | "waiting" | "requested" | "ready" | "discarded"
    pub kind: &'static str,
    pub id: i32,
    pub access_hash: i64,
    pub date: i32,
    pub admin_id: i64,
    pub participant_id: i64,
    /// `g_a` for a request, `g_b` (or `g_a`) once ready.
    #[serde(skip)]
    pub g_a_or_b: Vec<u8>,
    pub key_fingerprint: i64,
    pub history_deleted: bool,
}

impl EncChat {
    pub fn from_tl(chat: &tl::enums::EncryptedChat) -> Self {
        use tl::enums::EncryptedChat as C;
        let blank = |kind, id| EncChat { kind, id, access_hash: 0, date: 0, admin_id: 0, participant_id: 0, g_a_or_b: Vec::new(), key_fingerprint: 0, history_deleted: false };
        match chat {
            C::Empty(c) => blank("empty", c.id),
            C::Discarded(c) => EncChat { history_deleted: c.history_deleted, ..blank("discarded", c.id) },
            C::Waiting(c) => EncChat { access_hash: c.access_hash, date: c.date, admin_id: c.admin_id, participant_id: c.participant_id, ..blank("waiting", c.id) },
            C::Requested(c) => EncChat { access_hash: c.access_hash, date: c.date, admin_id: c.admin_id, participant_id: c.participant_id, g_a_or_b: c.g_a.clone(), ..blank("requested", c.id) },
            C::Chat(c) => EncChat {
                access_hash: c.access_hash,
                date: c.date,
                admin_id: c.admin_id,
                participant_id: c.participant_id,
                g_a_or_b: c.g_a_or_b.clone(),
                key_fingerprint: c.key_fingerprint,
                ..blank("ready", c.id)
            },
        }
    }
}

/// An encrypted file attached to a message (still encrypted on Telegram).
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
pub struct EncFile {
    pub id: i64,
    pub access_hash: i64,
    pub size: i64,
    pub dc_id: i32,
    pub key_fingerprint: i32,
}

fn enc_file(f: &tl::enums::EncryptedFile) -> Option<EncFile> {
    match f {
        tl::enums::EncryptedFile::File(f) => Some(EncFile { id: f.id, access_hash: f.access_hash, size: f.size, dc_id: f.dc_id, key_fingerprint: f.key_fingerprint }),
        tl::enums::EncryptedFile::Empty => None,
    }
}

/// Encrypted-chat updates, before decryption.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum SecretUpdate {
    Chat { chat: EncChat, date: i32 },
    Message {
        chat_id: i32,
        random_id: i64,
        date: i32,
        #[serde(skip)]
        bytes: Vec<u8>,
        file: Option<EncFile>,
        service: bool,
        qts: i32,
    },
    Typing { chat_id: i32 },
    Read { chat_id: i32, max_date: i32 },
}

/// `updateEncryption` & co. → events (others → `None`).
pub fn event_from_raw(update: &tl::enums::Update) -> Option<TgEvent> {
    use tl::enums::Update as U;
    let u = match update {
        U::Encryption(u) => SecretUpdate::Chat { chat: EncChat::from_tl(&u.chat), date: u.date },
        U::NewEncryptedMessage(u) => match &u.message {
            tl::enums::EncryptedMessage::Message(m) => {
                SecretUpdate::Message { chat_id: m.chat_id, random_id: m.random_id, date: m.date, bytes: m.bytes.clone(), file: enc_file(&m.file), service: false, qts: u.qts }
            }
            tl::enums::EncryptedMessage::Service(m) => SecretUpdate::Message { chat_id: m.chat_id, random_id: m.random_id, date: m.date, bytes: m.bytes.clone(), file: None, service: true, qts: u.qts },
        },
        U::EncryptedChatTyping(u) => SecretUpdate::Typing { chat_id: u.chat_id },
        U::EncryptedMessagesRead(u) => SecretUpdate::Read { chat_id: u.chat_id, max_date: u.max_date },
        _ => return None,
    };
    Some(TgEvent::Secret(u))
}

/// `messages.dhConfig`; `config` is `None` when the cached version is current.
#[derive(Debug, Clone)]
pub struct DhReply {
    pub config: Option<(i32, Vec<u8>, i32)>,
    pub random: Vec<u8>,
}

/// A cloud sticker usable in a secret chat.
#[derive(Debug, Clone)]
pub struct StickerRef {
    pub id: i64,
    pub access_hash: i64,
    pub date: i32,
    pub mime: String,
    pub size: i32,
    pub dc_id: i32,
    pub alt: String,
    pub w: i32,
    pub h: i32,
}

/// A file being sent: where it was uploaded (already encrypted).
pub struct UploadedEnc {
    pub file: tl::enums::InputEncryptedFile,
}

impl UploadedEnc {
    /// A file already on Telegram (resending a message that carried it).
    pub fn existing(file: &EncFile) -> Self {
        Self { file: tl::types::InputEncryptedFile { id: file.id, access_hash: file.access_hash }.into() }
    }
}

struct Location(EncFile);

impl grammers_client::media::Downloadable for Location {
    fn to_raw_input_location(&self) -> Option<tl::enums::InputFileLocation> {
        Some(tl::types::InputEncryptedFileLocation { id: self.0.id, access_hash: self.0.access_hash }.into())
    }
    fn size(&self) -> Option<usize> {
        usize::try_from(self.0.size).ok()
    }
    fn dc_id(&self) -> Option<i32> {
        Some(self.0.dc_id)
    }
}

fn input_chat(chat_id: i32, access_hash: i64) -> tl::enums::InputEncryptedChat {
    tl::types::InputEncryptedChat { chat_id, access_hash }.into()
}

fn sent_date(r: tl::enums::messages::SentEncryptedMessage) -> (i32, Option<EncFile>) {
    match r {
        tl::enums::messages::SentEncryptedMessage::Message(m) => (m.date, None),
        tl::enums::messages::SentEncryptedMessage::SentEncryptedFile(f) => (f.date, enc_file(&f.file)),
    }
}

impl Telegram {
    pub async fn secret_dh_config(&self, version: i32) -> Result<DhReply> {
        let r = self.client.invoke(&tl::functions::messages::GetDhConfig { version, random_length: 256 }).await?;
        Ok(match r {
            tl::enums::messages::DhConfig::Config(c) => DhReply { config: Some((c.g, c.p, c.version)), random: c.random },
            tl::enums::messages::DhConfig::NotModified(c) => DhReply { config: None, random: c.random },
        })
    }

    pub async fn secret_request(&self, user_id: i64, random_id: i32, g_a: Vec<u8>) -> Result<EncChat> {
        let user = self.input_user_pub(user_id).await?;
        let chat = self.client.invoke(&tl::functions::messages::RequestEncryption { user_id: user, random_id, g_a }).await?;
        Ok(EncChat::from_tl(&chat))
    }

    pub async fn secret_accept(&self, chat_id: i32, access_hash: i64, g_b: Vec<u8>, key_fingerprint: i64) -> Result<EncChat> {
        let chat = self.client.invoke(&tl::functions::messages::AcceptEncryption { peer: input_chat(chat_id, access_hash), g_b, key_fingerprint }).await?;
        Ok(EncChat::from_tl(&chat))
    }

    pub async fn secret_discard(&self, chat_id: i32, delete_history: bool) -> Result<()> {
        match self.client.invoke(&tl::functions::messages::DiscardEncryption { delete_history, chat_id }).await {
            Ok(_) => Ok(()),
            // Already closed on Telegram's side: nothing left to do.
            Err(e) if e.to_string().contains("ENCRYPTION_ALREADY_DECLINED") || e.to_string().contains("CHAT_ID_INVALID") => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    /// Sends an encrypted message; returns Telegram's date for it.
    pub async fn secret_send(&self, chat_id: i32, access_hash: i64, random_id: i64, data: Vec<u8>, service: bool, silent: bool) -> Result<i32> {
        let peer = input_chat(chat_id, access_hash);
        let r = if service {
            self.client.invoke(&tl::functions::messages::SendEncryptedService { peer, random_id, data }).await?
        } else {
            self.client.invoke(&tl::functions::messages::SendEncrypted { silent, peer, random_id, data }).await?
        };
        Ok(sent_date(r).0)
    }

    /// Uploads already-encrypted file bytes.
    pub async fn secret_upload(&self, encrypted: Vec<u8>, key_fingerprint: i32) -> Result<UploadedEnc> {
        let size = encrypted.len();
        let mut cursor = std::io::Cursor::new(encrypted);
        let up = self.client.upload_stream(&mut cursor, size, "secret".to_owned()).await?;
        let file = match up.raw {
            tl::enums::InputFile::File(f) => tl::types::InputEncryptedFileUploaded { id: f.id, parts: f.parts, md5_checksum: f.md5_checksum, key_fingerprint }.into(),
            tl::enums::InputFile::Big(f) => tl::types::InputEncryptedFileBigUploaded { id: f.id, parts: f.parts, key_fingerprint }.into(),
            _ => return Err(bad("unexpected upload result")),
        };
        Ok(UploadedEnc { file })
    }

    pub async fn secret_send_file(&self, chat_id: i32, access_hash: i64, random_id: i64, data: Vec<u8>, file: UploadedEnc, silent: bool) -> Result<(i32, Option<EncFile>)> {
        let r = self.client.invoke(&tl::functions::messages::SendEncryptedFile { silent, peer: input_chat(chat_id, access_hash), random_id, data, file: file.file }).await?;
        Ok(sent_date(r))
    }

    /// Downloads an encrypted file (still encrypted), refusing over `max` bytes.
    pub async fn secret_download(&self, file: &EncFile, max: u64) -> Result<Vec<u8>> {
        if file.size < 0 || file.size as u64 > max {
            return Err(bad(format!("file is larger than the {} MB limit", max / 1024 / 1024)));
        }
        let mut it = self.client.iter_download(&Location(file.clone()));
        let mut out = Vec::with_capacity(file.size as usize + 16);
        while let Some(chunk) = it.next().await? {
            out.extend_from_slice(&chunk);
            if out.len() as u64 > max + 16 {
                return Err(bad("downloaded file exceeded the size limit"));
            }
        }
        Ok(out)
    }

    pub async fn secret_read(&self, chat_id: i32, access_hash: i64, max_date: i32) -> Result<()> {
        self.client.invoke(&tl::functions::messages::ReadEncryptedHistory { peer: input_chat(chat_id, access_hash), max_date }).await?;
        Ok(())
    }

    pub async fn secret_typing(&self, chat_id: i32, access_hash: i64, typing: bool) -> Result<()> {
        self.client.invoke(&tl::functions::messages::SetEncryptedTyping { peer: input_chat(chat_id, access_hash), typing }).await?;
        Ok(())
    }

    /// Acknowledges encrypted updates up to `max_qts`, so Telegram stops
    /// re-sending them.
    pub async fn secret_received_queue(&self, max_qts: i32) -> Result<()> {
        self.client.invoke(&tl::functions::messages::ReceivedQueue { max_qts }).await?;
        Ok(())
    }

    /// A sticker from the picker, as a reference for
    /// `decryptedMessageMediaExternalDocument` (stickers are not re-uploaded).
    pub fn secret_sticker(&self, doc_id: i64) -> Result<StickerRef> {
        let doc = self.docs.lock().unwrap().get(&doc_id).cloned().ok_or_else(|| bad("open the sticker picker again to refresh stickers"))?;
        let mut alt = String::new();
        let (mut w, mut h) = (512, 512);
        for a in &doc.attributes {
            match a {
                tl::enums::DocumentAttribute::Sticker(s) => alt = s.alt.clone(),
                tl::enums::DocumentAttribute::ImageSize(s) => (w, h) = (s.w, s.h),
                _ => {}
            }
        }
        Ok(StickerRef { id: doc.id, access_hash: doc.access_hash, date: doc.date, mime: doc.mime_type, size: i32::try_from(doc.size).unwrap_or(i32::MAX), dc_id: doc.dc_id, alt, w, h })
    }

    pub async fn secret_report_spam(&self, chat_id: i32, access_hash: i64) -> Result<()> {
        self.client.invoke(&tl::functions::messages::ReportEncryptedSpam { peer: input_chat(chat_id, access_hash) }).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypted_updates_become_events() {
        let u: tl::enums::Update = tl::types::UpdateEncryptedChatTyping { chat_id: 5 }.into();
        assert!(matches!(event_from_raw(&u), Some(TgEvent::Secret(SecretUpdate::Typing { chat_id: 5 }))));
        let u: tl::enums::Update = tl::types::UpdateEncryptedMessagesRead { chat_id: 5, max_date: 10, date: 11 }.into();
        assert!(matches!(event_from_raw(&u), Some(TgEvent::Secret(SecretUpdate::Read { chat_id: 5, max_date: 10 }))));
        let msg = tl::types::EncryptedMessage { random_id: 9, chat_id: 5, date: 1, bytes: vec![1, 2], file: tl::enums::EncryptedFile::Empty };
        let u: tl::enums::Update = tl::types::UpdateNewEncryptedMessage { message: msg.into(), qts: 44 }.into();
        match event_from_raw(&u) {
            Some(TgEvent::Secret(SecretUpdate::Message { chat_id: 5, random_id: 9, qts: 44, service: false, file: None, bytes, .. })) => assert_eq!(bytes, vec![1, 2]),
            other => panic!("{other:?}"),
        }
        let chat = tl::types::EncryptedChatRequested { folder_id: None, id: 3, access_hash: 4, date: 5, admin_id: 6, participant_id: 7, g_a: vec![8] };
        let u: tl::enums::Update = tl::types::UpdateEncryption { chat: chat.into(), date: 9 }.into();
        match event_from_raw(&u) {
            Some(TgEvent::Secret(SecretUpdate::Chat { chat, date: 9 })) => {
                assert_eq!(chat.kind, "requested");
                assert_eq!(chat.g_a_or_b, vec![8]);
                assert_eq!(chat.admin_id, 6);
            }
            other => panic!("{other:?}"),
        }
        let u: tl::enums::Update = tl::types::UpdateChannel { channel_id: 1 }.into();
        assert!(event_from_raw(&u).is_none());
    }

    #[test]
    fn discarded_chat_keeps_history_flag() {
        let c: tl::enums::EncryptedChat = tl::types::EncryptedChatDiscarded { history_deleted: true, id: 2 }.into();
        let e = EncChat::from_tl(&c);
        assert_eq!((e.kind, e.id, e.history_deleted), ("discarded", 2, true));
    }
}

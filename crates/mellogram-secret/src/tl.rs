//! The end-to-end ("secret chat") TL schema, serialised by hand.
//!
//! grammers ships only the cloud API schema, so the `decryptedMessage*` family
//! (core.telegram.org/schema/end-to-end) is implemented here: a bounded reader
//! and writer plus the constructors from layers 8–144 that a client still meets.
//! Constructor ids come from the published schema; legacy forms are parsed so a
//! peer on an older layer is understood, while writing always uses the newest
//! form the negotiated layer allows.

use crate::{Error, Result};

// ---- constructor ids -----------------------------------------------------------------

pub(crate) mod id {
    pub const VECTOR: u32 = 0x1cb5_c415;
    pub const BOOL_TRUE: u32 = 0x9972_75b5;
    pub const BOOL_FALSE: u32 = 0xbc79_9737;

    pub const LAYER: u32 = 0x1be3_1789;
    pub const MESSAGE_8: u32 = 0x1f81_4f1f;
    pub const MESSAGE_17: u32 = 0x204d_3878;
    pub const MESSAGE_45: u32 = 0x36b0_91de;
    pub const MESSAGE_73: u32 = 0x91cc_4674;
    pub const SERVICE_8: u32 = 0xaa48_327d;
    pub const SERVICE_17: u32 = 0x7316_4160;

    pub const MEDIA_EMPTY: u32 = 0x089f_5c4a;
    pub const MEDIA_PHOTO_8: u32 = 0x3279_8a8c;
    pub const MEDIA_PHOTO_45: u32 = 0xf1fa_8d78;
    pub const MEDIA_VIDEO_8: u32 = 0x4cee_6ef3;
    pub const MEDIA_VIDEO_17: u32 = 0x524a_415d;
    pub const MEDIA_VIDEO_45: u32 = 0x970c_8c0e;
    pub const MEDIA_GEO: u32 = 0x3548_0a59;
    pub const MEDIA_CONTACT: u32 = 0x588a_0a97;
    pub const MEDIA_DOCUMENT_8: u32 = 0xb095_434b;
    pub const MEDIA_DOCUMENT_45: u32 = 0x7afe_8ae2;
    pub const MEDIA_DOCUMENT_143: u32 = 0x6abd_9782;
    pub const MEDIA_AUDIO_8: u32 = 0x6080_758f;
    pub const MEDIA_AUDIO_17: u32 = 0x57e0_a9cb;
    pub const MEDIA_EXTERNAL_DOCUMENT: u32 = 0xfa95_b0dd;
    pub const MEDIA_VENUE: u32 = 0x8a0d_f56f;
    pub const MEDIA_WEBPAGE: u32 = 0xe505_11d8;

    pub const ACTION_SET_TTL: u32 = 0xa173_3aec;
    pub const ACTION_READ: u32 = 0x0c4f_40be;
    pub const ACTION_DELETE: u32 = 0x6561_4304;
    pub const ACTION_SCREENSHOT: u32 = 0x8ac1_f475;
    pub const ACTION_FLUSH: u32 = 0x6719_e45c;
    pub const ACTION_RESEND: u32 = 0x5111_10b0;
    pub const ACTION_NOTIFY_LAYER: u32 = 0xf304_8883;
    pub const ACTION_TYPING: u32 = 0xccb2_7641;
    pub const ACTION_REQUEST_KEY: u32 = 0xf3c9_611b;
    pub const ACTION_ACCEPT_KEY: u32 = 0x6fe1_735b;
    pub const ACTION_ABORT_KEY: u32 = 0xdd05_ec6b;
    pub const ACTION_COMMIT_KEY: u32 = 0xec2e_0b9b;
    pub const ACTION_NOOP: u32 = 0xa82f_dd63;

    pub const ATTR_IMAGE_SIZE: u32 = 0x6c37_c15c;
    pub const ATTR_ANIMATED: u32 = 0x11b5_8939;
    pub const ATTR_STICKER_23: u32 = 0xfb0a_5727;
    pub const ATTR_STICKER_45: u32 = 0x3a55_6302;
    pub const ATTR_VIDEO_23: u32 = 0x5910_cccb;
    pub const ATTR_VIDEO_66: u32 = 0x0ef0_2ce6;
    pub const ATTR_AUDIO_23: u32 = 0x0514_48e5;
    pub const ATTR_AUDIO_45: u32 = 0xded2_18e0;
    pub const ATTR_AUDIO_46: u32 = 0x9852_f9c6;
    pub const ATTR_FILENAME: u32 = 0x1559_0068;

    pub const STICKERSET_SHORT_NAME: u32 = 0x861c_c8a0;
    pub const STICKERSET_EMPTY: u32 = 0xffb6_2b95;

    pub const PHOTO_SIZE_EMPTY: u32 = 0x0e17_e23c;
    pub const PHOTO_SIZE: u32 = 0x77bf_b61b;
    pub const PHOTO_CACHED_SIZE: u32 = 0xe9a7_34fa;
    pub const FILE_LOCATION_UNAVAILABLE: u32 = 0x7c59_6b46;
    pub const FILE_LOCATION: u32 = 0x53d6_9076;

    pub const ENTITY_UNKNOWN: u32 = 0xbb92_ba95;
    pub const ENTITY_MENTION: u32 = 0xfa04_579d;
    pub const ENTITY_HASHTAG: u32 = 0x6f63_5b0d;
    pub const ENTITY_BOT_COMMAND: u32 = 0x6cef_8ac7;
    pub const ENTITY_URL: u32 = 0x6ed0_2538;
    pub const ENTITY_EMAIL: u32 = 0x64e4_75c2;
    pub const ENTITY_BOLD: u32 = 0xbd61_0bc9;
    pub const ENTITY_ITALIC: u32 = 0x826f_8b60;
    pub const ENTITY_CODE: u32 = 0x28a2_0571;
    pub const ENTITY_PRE: u32 = 0x7392_4be0;
    pub const ENTITY_TEXT_URL: u32 = 0x76a6_d327;
    pub const ENTITY_UNDERLINE: u32 = 0x9c4e_7e8b;
    pub const ENTITY_STRIKE: u32 = 0xbf06_93d4;
    pub const ENTITY_BLOCKQUOTE: u32 = 0x020d_f5d0;
    pub const ENTITY_SPOILER: u32 = 0x32ca_960f;
    pub const ENTITY_CUSTOM_EMOJI: u32 = 0xc8cf_05f8;

    pub const TYPING: u32 = 0x16bf_744e;
    pub const CANCEL: u32 = 0xfd5e_c8f5;
    pub const RECORD_VIDEO: u32 = 0xa187_d66f;
    pub const UPLOAD_VIDEO: u32 = 0x9204_2ff7;
    pub const RECORD_AUDIO: u32 = 0xd52f_73f7;
    pub const UPLOAD_AUDIO: u32 = 0xe6ac_8a6f;
    pub const UPLOAD_PHOTO: u32 = 0x990a_3c1a;
    pub const UPLOAD_DOCUMENT: u32 = 0x8fae_e98e;
    pub const GEO_LOCATION: u32 = 0x176f_8ba1;
    pub const CHOOSE_CONTACT: u32 = 0x628c_bc6f;
    pub const RECORD_ROUND: u32 = 0x88f2_7fbc;
    pub const UPLOAD_ROUND: u32 = 0xbb71_8624;
}

/// Most a vector may hold, whatever its length prefix claims.
const MAX_VECTOR: usize = 4096;
/// Deepest nesting accepted (layer → message → media → attributes …).
const MAX_DEPTH: u32 = 8;

// ---- reader / writer ------------------------------------------------------------------

pub struct Writer {
    pub buf: Vec<u8>,
}

impl Writer {
    pub fn new() -> Self {
        Self { buf: Vec::with_capacity(256) }
    }
    pub fn u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }
    pub fn i32(&mut self, v: i32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }
    pub fn i64(&mut self, v: i64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }
    pub fn f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }
    pub fn bytes(&mut self, b: &[u8]) {
        let start = self.buf.len();
        if b.len() < 254 {
            self.buf.push(b.len() as u8);
        } else {
            self.buf.push(254);
            let n = b.len() as u32;
            self.buf.extend_from_slice(&n.to_le_bytes()[..3]);
        }
        self.buf.extend_from_slice(b);
        while !(self.buf.len() - start).is_multiple_of(4) {
            self.buf.push(0);
        }
    }
    pub fn string(&mut self, s: &str) {
        self.bytes(s.as_bytes());
    }
    pub fn vec_i64(&mut self, v: &[i64]) {
        self.u32(id::VECTOR);
        self.i32(v.len() as i32);
        for x in v {
            self.i64(*x);
        }
    }
}

impl Default for Writer {
    fn default() -> Self {
        Self::new()
    }
}

pub struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
    depth: u32,
}

fn short() -> Error {
    Error::Decode("message ended early".into())
}

impl<'a> Reader<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0, depth: 0 }
    }
    pub fn remaining(&self) -> usize {
        self.data.len() - self.pos
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        if self.remaining() < n {
            return Err(short());
        }
        let s = &self.data[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
    pub fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    pub fn i32(&mut self) -> Result<i32> {
        Ok(i32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    pub fn i64(&mut self) -> Result<i64> {
        Ok(i64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    pub fn f64(&mut self) -> Result<f64> {
        Ok(f64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    pub fn bytes(&mut self) -> Result<Vec<u8>> {
        let first = self.take(1)?[0];
        let (len, header) = if first < 254 {
            (first as usize, 1)
        } else if first == 254 {
            let b = self.take(3)?;
            (b[0] as usize | (b[1] as usize) << 8 | (b[2] as usize) << 16, 4)
        } else {
            return Err(Error::Decode("bad byte string length".into()));
        };
        let out = self.take(len)?.to_vec();
        let pad = (4 - (header + len) % 4) % 4;
        self.take(pad)?;
        Ok(out)
    }
    pub fn string(&mut self) -> Result<String> {
        // Telegram strings are UTF-8; a broken one is shown with replacements
        // rather than dropping the whole message.
        Ok(String::from_utf8_lossy(&self.bytes()?).into_owned())
    }
    pub fn bool(&mut self) -> Result<bool> {
        match self.u32()? {
            id::BOOL_TRUE => Ok(true),
            id::BOOL_FALSE => Ok(false),
            _ => Err(Error::Decode("bad Bool".into())),
        }
    }
    fn vec_len(&mut self, min_item: usize) -> Result<usize> {
        if self.u32()? != id::VECTOR {
            return Err(Error::Decode("expected a vector".into()));
        }
        let n = self.i32()?;
        if n < 0 || n as usize > MAX_VECTOR || (n as usize).saturating_mul(min_item) > self.remaining() {
            return Err(Error::Decode("vector length out of range".into()));
        }
        Ok(n as usize)
    }
    pub fn vec_i64(&mut self) -> Result<Vec<i64>> {
        let n = self.vec_len(8)?;
        (0..n).map(|_| self.i64()).collect()
    }
    fn enter(&mut self) -> Result<()> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err(Error::Decode("nested too deeply".into()));
        }
        Ok(())
    }
    fn leave(&mut self) {
        self.depth -= 1;
    }
}

// ---- schema types ------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum EntityKind {
    Unknown,
    Mention,
    Hashtag,
    BotCommand,
    Url,
    Email,
    Bold,
    Italic,
    Code,
    Pre { language: String },
    TextUrl { url: String },
    Underline,
    Strike,
    Blockquote,
    Spoiler,
    CustomEmoji { document_id: i64 },
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Entity {
    pub offset: i32,
    pub length: i32,
    pub kind: EntityKind,
}

/// The layer each entity first appeared in; older peers do not get them.
fn entity_min_layer(kind: &EntityKind) -> i32 {
    match kind {
        EntityKind::Underline | EntityKind::Strike | EntityKind::Blockquote => 101,
        EntityKind::Spoiler | EntityKind::CustomEmoji { .. } => 144,
        _ => 45,
    }
}

impl Entity {
    fn write(&self, w: &mut Writer) {
        let (o, l) = (self.offset, self.length);
        let simple = |w: &mut Writer, cid: u32| {
            w.u32(cid);
            w.i32(o);
            w.i32(l);
        };
        match &self.kind {
            EntityKind::Unknown => simple(w, id::ENTITY_UNKNOWN),
            EntityKind::Mention => simple(w, id::ENTITY_MENTION),
            EntityKind::Hashtag => simple(w, id::ENTITY_HASHTAG),
            EntityKind::BotCommand => simple(w, id::ENTITY_BOT_COMMAND),
            EntityKind::Url => simple(w, id::ENTITY_URL),
            EntityKind::Email => simple(w, id::ENTITY_EMAIL),
            EntityKind::Bold => simple(w, id::ENTITY_BOLD),
            EntityKind::Italic => simple(w, id::ENTITY_ITALIC),
            EntityKind::Code => simple(w, id::ENTITY_CODE),
            EntityKind::Underline => simple(w, id::ENTITY_UNDERLINE),
            EntityKind::Strike => simple(w, id::ENTITY_STRIKE),
            EntityKind::Blockquote => simple(w, id::ENTITY_BLOCKQUOTE),
            EntityKind::Spoiler => simple(w, id::ENTITY_SPOILER),
            EntityKind::Pre { language } => {
                simple(w, id::ENTITY_PRE);
                w.string(language);
            }
            EntityKind::TextUrl { url } => {
                simple(w, id::ENTITY_TEXT_URL);
                w.string(url);
            }
            EntityKind::CustomEmoji { document_id } => {
                simple(w, id::ENTITY_CUSTOM_EMOJI);
                w.i64(*document_id);
            }
        }
    }

    fn read(r: &mut Reader) -> Result<Self> {
        let cid = r.u32()?;
        let offset = r.i32()?;
        let length = r.i32()?;
        let kind = match cid {
            id::ENTITY_UNKNOWN => EntityKind::Unknown,
            id::ENTITY_MENTION => EntityKind::Mention,
            id::ENTITY_HASHTAG => EntityKind::Hashtag,
            id::ENTITY_BOT_COMMAND => EntityKind::BotCommand,
            id::ENTITY_URL => EntityKind::Url,
            id::ENTITY_EMAIL => EntityKind::Email,
            id::ENTITY_BOLD => EntityKind::Bold,
            id::ENTITY_ITALIC => EntityKind::Italic,
            id::ENTITY_CODE => EntityKind::Code,
            id::ENTITY_UNDERLINE => EntityKind::Underline,
            id::ENTITY_STRIKE => EntityKind::Strike,
            id::ENTITY_BLOCKQUOTE => EntityKind::Blockquote,
            id::ENTITY_SPOILER => EntityKind::Spoiler,
            id::ENTITY_PRE => EntityKind::Pre { language: r.string()? },
            id::ENTITY_TEXT_URL => EntityKind::TextUrl { url: r.string()? },
            id::ENTITY_CUSTOM_EMOJI => EntityKind::CustomEmoji { document_id: r.i64()? },
            other => return Err(Error::Decode(format!("unknown entity {other:#010x}"))),
        };
        Ok(Self { offset, length, kind })
    }
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum DocAttr {
    ImageSize { w: i32, h: i32 },
    Animated,
    Sticker { alt: String, set_short_name: Option<String> },
    Video { round: bool, duration: i32, w: i32, h: i32 },
    Audio { voice: bool, duration: i32, title: Option<String>, performer: Option<String>, waveform: Option<Vec<u8>> },
    Filename { name: String },
}

impl DocAttr {
    fn write(&self, w: &mut Writer) {
        match self {
            DocAttr::ImageSize { w: width, h } => {
                w.u32(id::ATTR_IMAGE_SIZE);
                w.i32(*width);
                w.i32(*h);
            }
            DocAttr::Animated => w.u32(id::ATTR_ANIMATED),
            DocAttr::Sticker { alt, set_short_name } => {
                w.u32(id::ATTR_STICKER_45);
                w.string(alt);
                match set_short_name {
                    Some(name) => {
                        w.u32(id::STICKERSET_SHORT_NAME);
                        w.string(name);
                    }
                    None => w.u32(id::STICKERSET_EMPTY),
                }
            }
            DocAttr::Video { round, duration, w: width, h } => {
                w.u32(id::ATTR_VIDEO_66);
                w.u32(u32::from(*round));
                w.i32(*duration);
                w.i32(*width);
                w.i32(*h);
            }
            DocAttr::Audio { voice, duration, title, performer, waveform } => {
                w.u32(id::ATTR_AUDIO_46);
                let mut flags = 0u32;
                if *voice {
                    flags |= 1 << 10;
                }
                if title.is_some() {
                    flags |= 1;
                }
                if performer.is_some() {
                    flags |= 1 << 1;
                }
                if waveform.is_some() {
                    flags |= 1 << 2;
                }
                w.u32(flags);
                w.i32(*duration);
                if let Some(t) = title {
                    w.string(t);
                }
                if let Some(p) = performer {
                    w.string(p);
                }
                if let Some(wf) = waveform {
                    w.bytes(wf);
                }
            }
            DocAttr::Filename { name } => {
                w.u32(id::ATTR_FILENAME);
                w.string(name);
            }
        }
    }

    fn read(r: &mut Reader) -> Result<Self> {
        Ok(match r.u32()? {
            id::ATTR_IMAGE_SIZE => DocAttr::ImageSize { w: r.i32()?, h: r.i32()? },
            id::ATTR_ANIMATED => DocAttr::Animated,
            id::ATTR_STICKER_23 => DocAttr::Sticker { alt: String::new(), set_short_name: None },
            id::ATTR_STICKER_45 => {
                let alt = r.string()?;
                let set_short_name = match r.u32()? {
                    id::STICKERSET_SHORT_NAME => Some(r.string()?),
                    id::STICKERSET_EMPTY => None,
                    other => return Err(Error::Decode(format!("unknown sticker set {other:#010x}"))),
                };
                DocAttr::Sticker { alt, set_short_name }
            }
            id::ATTR_VIDEO_23 => DocAttr::Video { round: false, duration: r.i32()?, w: r.i32()?, h: r.i32()? },
            id::ATTR_VIDEO_66 => {
                let flags = r.u32()?;
                DocAttr::Video { round: flags & 1 != 0, duration: r.i32()?, w: r.i32()?, h: r.i32()? }
            }
            id::ATTR_AUDIO_23 => DocAttr::Audio { voice: false, duration: r.i32()?, title: None, performer: None, waveform: None },
            id::ATTR_AUDIO_45 => DocAttr::Audio { voice: false, duration: r.i32()?, title: Some(r.string()?), performer: Some(r.string()?), waveform: None },
            id::ATTR_AUDIO_46 => {
                let flags = r.u32()?;
                let duration = r.i32()?;
                let title = if flags & 1 != 0 { Some(r.string()?) } else { None };
                let performer = if flags & 2 != 0 { Some(r.string()?) } else { None };
                let waveform = if flags & 4 != 0 { Some(r.bytes()?) } else { None };
                DocAttr::Audio { voice: flags & (1 << 10) != 0, duration, title, performer, waveform }
            }
            id::ATTR_FILENAME => DocAttr::Filename { name: r.string()? },
            other => return Err(Error::Decode(format!("unknown document attribute {other:#010x}"))),
        })
    }
}

/// A sticker's thumbnail as sent in `decryptedMessageMediaExternalDocument`.
/// Only the inline bytes of a cached size are kept; locations are legacy.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PhotoSize {
    pub kind: String,
    pub w: i32,
    pub h: i32,
    pub bytes: Option<Vec<u8>>,
}

impl PhotoSize {
    pub fn empty() -> Self {
        Self { kind: String::new(), w: 0, h: 0, bytes: None }
    }

    fn write(&self, w: &mut Writer) {
        match &self.bytes {
            Some(b) if self.w > 0 => {
                w.u32(id::PHOTO_CACHED_SIZE);
                w.string(&self.kind);
                w.u32(id::FILE_LOCATION_UNAVAILABLE);
                w.i64(0);
                w.i32(0);
                w.i64(0);
                w.i32(self.w);
                w.i32(self.h);
                w.bytes(b);
            }
            _ => {
                w.u32(id::PHOTO_SIZE_EMPTY);
                w.string(&self.kind);
            }
        }
    }

    fn read(r: &mut Reader) -> Result<Self> {
        let cid = r.u32()?;
        let kind = r.string()?;
        if cid == id::PHOTO_SIZE_EMPTY {
            return Ok(Self { kind, w: 0, h: 0, bytes: None });
        }
        match r.u32()? {
            id::FILE_LOCATION_UNAVAILABLE => {
                r.i64()?;
                r.i32()?;
                r.i64()?;
            }
            id::FILE_LOCATION => {
                r.i32()?;
                r.i64()?;
                r.i32()?;
                r.i64()?;
            }
            other => return Err(Error::Decode(format!("unknown file location {other:#010x}"))),
        }
        let (w, h) = (r.i32()?, r.i32()?);
        match cid {
            id::PHOTO_SIZE => {
                r.i32()?;
                Ok(Self { kind, w, h, bytes: None })
            }
            id::PHOTO_CACHED_SIZE => Ok(Self { kind, w, h, bytes: Some(r.bytes()?) }),
            other => Err(Error::Decode(format!("unknown photo size {other:#010x}"))),
        }
    }
}

/// An encrypted file's description inside a message: the AES key and IV it
/// was encrypted with travel end-to-end; the file itself lives on Telegram.
#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct FileKey {
    pub key: Vec<u8>,
    pub iv: Vec<u8>,
}

impl std::fmt::Debug for FileKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("FileKey(..)")
    }
}

impl Drop for FileKey {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.key.zeroize();
        self.iv.zeroize();
    }
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Media {
    Empty,
    Photo { thumb: Vec<u8>, thumb_w: i32, thumb_h: i32, w: i32, h: i32, size: i64, file: FileKey, caption: String },
    Video { thumb: Vec<u8>, thumb_w: i32, thumb_h: i32, duration: i32, mime: String, w: i32, h: i32, size: i64, file: FileKey, caption: String },
    Document { thumb: Vec<u8>, thumb_w: i32, thumb_h: i32, mime: String, size: i64, file: FileKey, attributes: Vec<DocAttr>, caption: String },
    Audio { duration: i32, mime: String, size: i64, file: FileKey },
    Geo { lat: f64, long: f64 },
    Contact { phone: String, first_name: String, last_name: String, user_id: i32 },
    /// A cloud document (stickers): referenced, not re-uploaded.
    ExternalDocument { id: i64, access_hash: i64, date: i32, mime: String, size: i32, thumb: PhotoSize, dc_id: i32, attributes: Vec<DocAttr> },
    Venue { lat: f64, long: f64, title: String, address: String, provider: String, venue_id: String },
    WebPage { url: String },
}

fn read_attrs(r: &mut Reader) -> Result<Vec<DocAttr>> {
    let n = r.vec_len(4)?;
    (0..n).map(|_| DocAttr::read(r)).collect()
}

fn write_attrs(w: &mut Writer, attrs: &[DocAttr]) {
    w.u32(id::VECTOR);
    w.i32(attrs.len() as i32);
    for a in attrs {
        a.write(w);
    }
}

fn file_key(r: &mut Reader) -> Result<FileKey> {
    Ok(FileKey { key: r.bytes()?, iv: r.bytes()? })
}

impl Media {
    fn write(&self, w: &mut Writer, layer: i32) -> Result<()> {
        match self {
            Media::Empty => w.u32(id::MEDIA_EMPTY),
            Media::Photo { thumb, thumb_w, thumb_h, w: width, h, size, file, caption } => {
                w.u32(id::MEDIA_PHOTO_45);
                w.bytes(thumb);
                w.i32(*thumb_w);
                w.i32(*thumb_h);
                w.i32(*width);
                w.i32(*h);
                w.i32(i32::try_from(*size).map_err(|_| Error::Encode("photo too large".into()))?);
                w.bytes(&file.key);
                w.bytes(&file.iv);
                w.string(caption);
            }
            Media::Video { thumb, thumb_w, thumb_h, duration, mime, w: width, h, size, file, caption } => {
                w.u32(id::MEDIA_VIDEO_45);
                w.bytes(thumb);
                w.i32(*thumb_w);
                w.i32(*thumb_h);
                w.i32(*duration);
                w.string(mime);
                w.i32(*width);
                w.i32(*h);
                w.i32(i32::try_from(*size).map_err(|_| Error::Encode("video too large".into()))?);
                w.bytes(&file.key);
                w.bytes(&file.iv);
                w.string(caption);
            }
            Media::Document { thumb, thumb_w, thumb_h, mime, size, file, attributes, caption } => {
                let big = layer >= 143;
                w.u32(if big { id::MEDIA_DOCUMENT_143 } else { id::MEDIA_DOCUMENT_45 });
                w.bytes(thumb);
                w.i32(*thumb_w);
                w.i32(*thumb_h);
                w.string(mime);
                if big {
                    w.i64(*size);
                } else {
                    w.i32(i32::try_from(*size).map_err(|_| Error::Encode("the other side's app cannot receive files over 2 GB".into()))?);
                }
                w.bytes(&file.key);
                w.bytes(&file.iv);
                write_attrs(w, attributes);
                w.string(caption);
            }
            Media::Audio { duration, mime, size, file } => {
                w.u32(id::MEDIA_AUDIO_17);
                w.i32(*duration);
                w.string(mime);
                w.i32(i32::try_from(*size).map_err(|_| Error::Encode("audio too large".into()))?);
                w.bytes(&file.key);
                w.bytes(&file.iv);
            }
            Media::Geo { lat, long } => {
                w.u32(id::MEDIA_GEO);
                w.f64(*lat);
                w.f64(*long);
            }
            Media::Contact { phone, first_name, last_name, user_id } => {
                w.u32(id::MEDIA_CONTACT);
                w.string(phone);
                w.string(first_name);
                w.string(last_name);
                w.i32(*user_id);
            }
            Media::ExternalDocument { id: doc_id, access_hash, date, mime, size, thumb, dc_id, attributes } => {
                w.u32(id::MEDIA_EXTERNAL_DOCUMENT);
                w.i64(*doc_id);
                w.i64(*access_hash);
                w.i32(*date);
                w.string(mime);
                w.i32(*size);
                thumb.write(w);
                w.i32(*dc_id);
                write_attrs(w, attributes);
            }
            Media::Venue { lat, long, title, address, provider, venue_id } => {
                w.u32(id::MEDIA_VENUE);
                w.f64(*lat);
                w.f64(*long);
                w.string(title);
                w.string(address);
                w.string(provider);
                w.string(venue_id);
            }
            Media::WebPage { url } => {
                w.u32(id::MEDIA_WEBPAGE);
                w.string(url);
            }
        }
        Ok(())
    }

    fn read(r: &mut Reader) -> Result<Self> {
        r.enter()?;
        let out = Self::read_inner(r);
        r.leave();
        out
    }

    fn read_inner(r: &mut Reader) -> Result<Self> {
        Ok(match r.u32()? {
            id::MEDIA_EMPTY => Media::Empty,
            cid @ (id::MEDIA_PHOTO_8 | id::MEDIA_PHOTO_45) => {
                let (thumb, thumb_w, thumb_h, w, h, size) = (r.bytes()?, r.i32()?, r.i32()?, r.i32()?, r.i32()?, r.i32()?);
                let file = file_key(r)?;
                let caption = if cid == id::MEDIA_PHOTO_45 { r.string()? } else { String::new() };
                Media::Photo { thumb, thumb_w, thumb_h, w, h, size: size.into(), file, caption }
            }
            cid @ (id::MEDIA_VIDEO_8 | id::MEDIA_VIDEO_17 | id::MEDIA_VIDEO_45) => {
                let (thumb, thumb_w, thumb_h, duration) = (r.bytes()?, r.i32()?, r.i32()?, r.i32()?);
                let mime = if cid == id::MEDIA_VIDEO_8 { "video/mp4".to_owned() } else { r.string()? };
                let (w, h, size) = (r.i32()?, r.i32()?, r.i32()?);
                let file = file_key(r)?;
                let caption = if cid == id::MEDIA_VIDEO_45 { r.string()? } else { String::new() };
                Media::Video { thumb, thumb_w, thumb_h, duration, mime, w, h, size: size.into(), file, caption }
            }
            id::MEDIA_GEO => Media::Geo { lat: r.f64()?, long: r.f64()? },
            id::MEDIA_CONTACT => Media::Contact { phone: r.string()?, first_name: r.string()?, last_name: r.string()?, user_id: r.i32()? },
            id::MEDIA_DOCUMENT_8 => {
                let (thumb, thumb_w, thumb_h) = (r.bytes()?, r.i32()?, r.i32()?);
                let name = r.string()?;
                let mime = r.string()?;
                let size = r.i32()?;
                let file = file_key(r)?;
                Media::Document { thumb, thumb_w, thumb_h, mime, size: size.into(), file, attributes: vec![DocAttr::Filename { name }], caption: String::new() }
            }
            cid @ (id::MEDIA_DOCUMENT_45 | id::MEDIA_DOCUMENT_143) => {
                let (thumb, thumb_w, thumb_h) = (r.bytes()?, r.i32()?, r.i32()?);
                let mime = r.string()?;
                let size = if cid == id::MEDIA_DOCUMENT_143 { r.i64()? } else { r.i32()?.into() };
                let file = file_key(r)?;
                let attributes = read_attrs(r)?;
                let caption = r.string()?;
                Media::Document { thumb, thumb_w, thumb_h, mime, size, file, attributes, caption }
            }
            cid @ (id::MEDIA_AUDIO_8 | id::MEDIA_AUDIO_17) => {
                let duration = r.i32()?;
                let mime = if cid == id::MEDIA_AUDIO_17 { r.string()? } else { "audio/ogg".to_owned() };
                let size = r.i32()?;
                Media::Audio { duration, mime, size: size.into(), file: file_key(r)? }
            }
            id::MEDIA_EXTERNAL_DOCUMENT => {
                let (doc_id, access_hash, date) = (r.i64()?, r.i64()?, r.i32()?);
                let mime = r.string()?;
                let size = r.i32()?;
                let thumb = PhotoSize::read(r)?;
                let dc_id = r.i32()?;
                let attributes = read_attrs(r)?;
                Media::ExternalDocument { id: doc_id, access_hash, date, mime, size, thumb, dc_id, attributes }
            }
            id::MEDIA_VENUE => Media::Venue {
                lat: r.f64()?,
                long: r.f64()?,
                title: r.string()?,
                address: r.string()?,
                provider: r.string()?,
                venue_id: r.string()?,
            },
            id::MEDIA_WEBPAGE => Media::WebPage { url: r.string()? },
            other => return Err(Error::Decode(format!("unknown media {other:#010x}"))),
        })
    }

    /// The file key, for media that refers to an encrypted file.
    pub fn file_key(&self) -> Option<&FileKey> {
        match self {
            Media::Photo { file, .. } | Media::Video { file, .. } | Media::Document { file, .. } | Media::Audio { file, .. } => Some(file),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Typing {
    Typing,
    Cancel,
    RecordVideo,
    UploadVideo,
    RecordAudio,
    UploadAudio,
    UploadPhoto,
    UploadDocument,
    GeoLocation,
    ChooseContact,
    RecordRound,
    UploadRound,
}

impl Typing {
    fn cid(self) -> u32 {
        match self {
            Typing::Typing => id::TYPING,
            Typing::Cancel => id::CANCEL,
            Typing::RecordVideo => id::RECORD_VIDEO,
            Typing::UploadVideo => id::UPLOAD_VIDEO,
            Typing::RecordAudio => id::RECORD_AUDIO,
            Typing::UploadAudio => id::UPLOAD_AUDIO,
            Typing::UploadPhoto => id::UPLOAD_PHOTO,
            Typing::UploadDocument => id::UPLOAD_DOCUMENT,
            Typing::GeoLocation => id::GEO_LOCATION,
            Typing::ChooseContact => id::CHOOSE_CONTACT,
            Typing::RecordRound => id::RECORD_ROUND,
            Typing::UploadRound => id::UPLOAD_ROUND,
        }
    }

    fn from_cid(cid: u32) -> Option<Self> {
        Some(match cid {
            id::TYPING => Typing::Typing,
            id::CANCEL => Typing::Cancel,
            id::RECORD_VIDEO => Typing::RecordVideo,
            id::UPLOAD_VIDEO => Typing::UploadVideo,
            id::RECORD_AUDIO => Typing::RecordAudio,
            id::UPLOAD_AUDIO => Typing::UploadAudio,
            id::UPLOAD_PHOTO => Typing::UploadPhoto,
            id::UPLOAD_DOCUMENT => Typing::UploadDocument,
            id::GEO_LOCATION => Typing::GeoLocation,
            id::CHOOSE_CONTACT => Typing::ChooseContact,
            id::RECORD_ROUND => Typing::RecordRound,
            id::UPLOAD_ROUND => Typing::UploadRound,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Action {
    SetTtl { seconds: i32 },
    ReadMessages { random_ids: Vec<i64> },
    DeleteMessages { random_ids: Vec<i64> },
    Screenshot { random_ids: Vec<i64> },
    FlushHistory,
    Resend { start_seq_no: i32, end_seq_no: i32 },
    NotifyLayer { layer: i32 },
    Typing { action: Typing },
    RequestKey { exchange_id: i64, g_a: Vec<u8> },
    AcceptKey { exchange_id: i64, g_b: Vec<u8>, key_fingerprint: i64 },
    AbortKey { exchange_id: i64 },
    CommitKey { exchange_id: i64, key_fingerprint: i64 },
    Noop,
}

impl Action {
    fn write(&self, w: &mut Writer) {
        match self {
            Action::SetTtl { seconds } => {
                w.u32(id::ACTION_SET_TTL);
                w.i32(*seconds);
            }
            Action::ReadMessages { random_ids } => {
                w.u32(id::ACTION_READ);
                w.vec_i64(random_ids);
            }
            Action::DeleteMessages { random_ids } => {
                w.u32(id::ACTION_DELETE);
                w.vec_i64(random_ids);
            }
            Action::Screenshot { random_ids } => {
                w.u32(id::ACTION_SCREENSHOT);
                w.vec_i64(random_ids);
            }
            Action::FlushHistory => w.u32(id::ACTION_FLUSH),
            Action::Resend { start_seq_no, end_seq_no } => {
                w.u32(id::ACTION_RESEND);
                w.i32(*start_seq_no);
                w.i32(*end_seq_no);
            }
            Action::NotifyLayer { layer } => {
                w.u32(id::ACTION_NOTIFY_LAYER);
                w.i32(*layer);
            }
            Action::Typing { action } => {
                w.u32(id::ACTION_TYPING);
                w.u32(action.cid());
            }
            Action::RequestKey { exchange_id, g_a } => {
                w.u32(id::ACTION_REQUEST_KEY);
                w.i64(*exchange_id);
                w.bytes(g_a);
            }
            Action::AcceptKey { exchange_id, g_b, key_fingerprint } => {
                w.u32(id::ACTION_ACCEPT_KEY);
                w.i64(*exchange_id);
                w.bytes(g_b);
                w.i64(*key_fingerprint);
            }
            Action::AbortKey { exchange_id } => {
                w.u32(id::ACTION_ABORT_KEY);
                w.i64(*exchange_id);
            }
            Action::CommitKey { exchange_id, key_fingerprint } => {
                w.u32(id::ACTION_COMMIT_KEY);
                w.i64(*exchange_id);
                w.i64(*key_fingerprint);
            }
            Action::Noop => w.u32(id::ACTION_NOOP),
        }
    }

    fn read(r: &mut Reader) -> Result<Self> {
        Ok(match r.u32()? {
            id::ACTION_SET_TTL => Action::SetTtl { seconds: r.i32()? },
            id::ACTION_READ => Action::ReadMessages { random_ids: r.vec_i64()? },
            id::ACTION_DELETE => Action::DeleteMessages { random_ids: r.vec_i64()? },
            id::ACTION_SCREENSHOT => Action::Screenshot { random_ids: r.vec_i64()? },
            id::ACTION_FLUSH => Action::FlushHistory,
            id::ACTION_RESEND => Action::Resend { start_seq_no: r.i32()?, end_seq_no: r.i32()? },
            id::ACTION_NOTIFY_LAYER => Action::NotifyLayer { layer: r.i32()? },
            id::ACTION_TYPING => {
                let cid = r.u32()?;
                // Newer upload actions carry a progress int; none exist in the
                // secret schema, so an unknown action is an error.
                Action::Typing { action: Typing::from_cid(cid).ok_or_else(|| Error::Decode(format!("unknown typing action {cid:#010x}")))? }
            }
            id::ACTION_REQUEST_KEY => Action::RequestKey { exchange_id: r.i64()?, g_a: r.bytes()? },
            id::ACTION_ACCEPT_KEY => Action::AcceptKey { exchange_id: r.i64()?, g_b: r.bytes()?, key_fingerprint: r.i64()? },
            id::ACTION_ABORT_KEY => Action::AbortKey { exchange_id: r.i64()? },
            id::ACTION_COMMIT_KEY => Action::CommitKey { exchange_id: r.i64()?, key_fingerprint: r.i64()? },
            id::ACTION_NOOP => Action::Noop,
            other => return Err(Error::Decode(format!("unknown service action {other:#010x}"))),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Default, serde::Serialize, serde::Deserialize)]
pub struct TextMessage {
    pub random_id: i64,
    pub ttl: i32,
    pub message: String,
    pub media: Option<Media>,
    pub entities: Vec<Entity>,
    pub via_bot_name: Option<String>,
    pub reply_to_random_id: Option<i64>,
    pub grouped_id: Option<i64>,
    pub no_webpage: bool,
    pub silent: bool,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
#[allow(clippy::large_enum_variant)] // short-lived values; boxing buys nothing
pub enum DecryptedMessage {
    Message(TextMessage),
    Service { random_id: i64, action: Action },
}

impl DecryptedMessage {
    pub fn random_id(&self) -> i64 {
        match self {
            DecryptedMessage::Message(m) => m.random_id,
            DecryptedMessage::Service { random_id, .. } => *random_id,
        }
    }

    /// Serialises for a peer on `layer` (≥ 73): entities that layer does not
    /// know are dropped, documents use the 64-bit size from layer 143.
    pub fn write(&self, w: &mut Writer, layer: i32) -> Result<()> {
        match self {
            DecryptedMessage::Service { random_id, action } => {
                w.u32(id::SERVICE_17);
                w.i64(*random_id);
                action.write(w);
            }
            DecryptedMessage::Message(m) => {
                let entities: Vec<&Entity> = m.entities.iter().filter(|e| entity_min_layer(&e.kind) <= layer).collect();
                let media = m.media.as_ref().filter(|x| !matches!(x, Media::Empty));
                let mut flags = 0u32;
                if m.no_webpage {
                    flags |= 1 << 1;
                }
                if m.reply_to_random_id.is_some() {
                    flags |= 1 << 3;
                }
                if m.silent {
                    flags |= 1 << 5;
                }
                if !entities.is_empty() {
                    flags |= 1 << 7;
                }
                if media.is_some() {
                    flags |= 1 << 9;
                }
                if m.via_bot_name.is_some() {
                    flags |= 1 << 11;
                }
                if m.grouped_id.is_some() {
                    flags |= 1 << 17;
                }
                w.u32(id::MESSAGE_73);
                w.u32(flags);
                w.i64(m.random_id);
                w.i32(m.ttl);
                w.string(&m.message);
                if let Some(media) = media {
                    media.write(w, layer)?;
                }
                if !entities.is_empty() {
                    w.u32(id::VECTOR);
                    w.i32(entities.len() as i32);
                    for e in entities {
                        e.write(w);
                    }
                }
                if let Some(v) = &m.via_bot_name {
                    w.string(v);
                }
                if let Some(r) = m.reply_to_random_id {
                    w.i64(r);
                }
                if let Some(g) = m.grouped_id {
                    w.i64(g);
                }
            }
        }
        Ok(())
    }

    pub fn read(r: &mut Reader) -> Result<Self> {
        r.enter()?;
        let out = Self::read_inner(r);
        r.leave();
        out
    }

    fn read_inner(r: &mut Reader) -> Result<Self> {
        Ok(match r.u32()? {
            id::SERVICE_17 => DecryptedMessage::Service { random_id: r.i64()?, action: Action::read(r)? },
            id::SERVICE_8 => {
                let random_id = r.i64()?;
                r.bytes()?; // random_bytes
                DecryptedMessage::Service { random_id, action: Action::read(r)? }
            }
            id::MESSAGE_8 => {
                let random_id = r.i64()?;
                r.bytes()?;
                let message = r.string()?;
                let media = Some(Media::read(r)?).filter(|m| !matches!(m, Media::Empty));
                DecryptedMessage::Message(TextMessage { random_id, message, media, ..Default::default() })
            }
            id::MESSAGE_17 => {
                let random_id = r.i64()?;
                let ttl = r.i32()?;
                let message = r.string()?;
                let media = Some(Media::read(r)?).filter(|m| !matches!(m, Media::Empty));
                DecryptedMessage::Message(TextMessage { random_id, ttl, message, media, ..Default::default() })
            }
            cid @ (id::MESSAGE_45 | id::MESSAGE_73) => {
                let flags = r.u32()?;
                let random_id = r.i64()?;
                let ttl = r.i32()?;
                let message = r.string()?;
                let media = if flags & (1 << 9) != 0 { Some(Media::read(r)?).filter(|m| !matches!(m, Media::Empty)) } else { None };
                let entities = if flags & (1 << 7) != 0 {
                    let n = r.vec_len(12)?;
                    (0..n).map(|_| Entity::read(r)).collect::<Result<Vec<_>>>()?
                } else {
                    Vec::new()
                };
                let via_bot_name = if flags & (1 << 11) != 0 { Some(r.string()?) } else { None };
                let reply_to_random_id = if flags & (1 << 3) != 0 { Some(r.i64()?) } else { None };
                let grouped_id = if cid == id::MESSAGE_73 && flags & (1 << 17) != 0 { Some(r.i64()?) } else { None };
                DecryptedMessage::Message(TextMessage {
                    random_id,
                    ttl,
                    message,
                    media,
                    entities,
                    via_bot_name,
                    reply_to_random_id,
                    grouped_id,
                    no_webpage: flags & (1 << 1) != 0,
                    silent: flags & (1 << 5) != 0,
                })
            }
            other => return Err(Error::Decode(format!("unknown message {other:#010x}"))),
        })
    }
}

/// `decryptedMessageLayer`: the wrapper every modern message travels in.
#[derive(Debug, Clone, PartialEq)]
pub struct LayerHeader {
    pub layer: i32,
    pub in_seq_no: i32,
    pub out_seq_no: i32,
}

/// What a decrypted payload turned out to be.
#[derive(Debug, Clone, PartialEq)]
pub enum Payload {
    /// A layered message. `message` is `Err` when the header parsed but the
    /// body uses something this client does not know: the sequence number is
    /// still consumed so the chat does not stall.
    Layered { header: LayerHeader, message: std::result::Result<DecryptedMessage, String> },
    /// A bare legacy message without sequence numbers (layer 8 service
    /// messages, used by some clients for the first `notifyLayer`).
    Bare(DecryptedMessage),
}

/// Minimum random bytes in the layer wrapper (official clients send 15+).
pub const LAYER_RANDOM_BYTES: usize = 15;

/// Writes the wrapper; `body_layer` is the layer the inner message is written
/// in (the lower of ours and the peer's), `header.layer` the one we advertise.
pub fn write_layer(header: &LayerHeader, body_layer: i32, message: &DecryptedMessage, random_bytes: &[u8]) -> Result<Vec<u8>> {
    let mut w = Writer::new();
    w.u32(id::LAYER);
    w.bytes(random_bytes);
    w.i32(header.layer);
    w.i32(header.in_seq_no);
    w.i32(header.out_seq_no);
    message.write(&mut w, body_layer)?;
    Ok(w.buf)
}

pub fn read_payload(data: &[u8]) -> Result<Payload> {
    let mut r = Reader::new(data);
    let cid = u32::from_le_bytes(data.get(..4).ok_or_else(short)?.try_into().unwrap());
    if cid != id::LAYER {
        return Ok(Payload::Bare(DecryptedMessage::read(&mut r)?));
    }
    r.u32()?;
    let random = r.bytes()?;
    if random.len() < LAYER_RANDOM_BYTES {
        return Err(Error::Decode("layer wrapper has too few random bytes".into()));
    }
    let header = LayerHeader { layer: r.i32()?, in_seq_no: r.i32()?, out_seq_no: r.i32()? };
    let message = DecryptedMessage::read(&mut r).map_err(|e| e.to_string());
    Ok(Payload::Layered { header, message })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rt(m: &DecryptedMessage, layer: i32) -> DecryptedMessage {
        let mut w = Writer::new();
        m.write(&mut w, layer).unwrap();
        let mut r = Reader::new(&w.buf);
        let back = DecryptedMessage::read(&mut r).unwrap();
        assert_eq!(r.remaining(), 0, "trailing bytes");
        back
    }

    fn fk() -> FileKey {
        FileKey { key: vec![7; 32], iv: vec![9; 32] }
    }

    #[test]
    fn tl_strings_pad_to_four_and_long_form() {
        let mut w = Writer::new();
        w.string("abc");
        assert_eq!(w.buf, vec![3, b'a', b'b', b'c']);
        let mut w = Writer::new();
        w.bytes(&[1, 2, 3, 4]);
        assert_eq!(w.buf.len(), 8);
        let long = vec![0x5a; 300];
        let mut w = Writer::new();
        w.bytes(&long);
        assert_eq!(&w.buf[..4], &[254, 0x2c, 0x01, 0x00]);
        assert_eq!(w.buf.len() % 4, 0);
        assert_eq!(Reader::new(&w.buf).bytes().unwrap(), long);
    }

    #[test]
    fn constructor_ids_match_the_published_schema_bytes() {
        // decryptedMessageService#73164160 random_id action:noop#a82fdd63
        let m = DecryptedMessage::Service { random_id: 1, action: Action::Noop };
        let mut w = Writer::new();
        m.write(&mut w, 144).unwrap();
        assert_eq!(&w.buf[..4], &[0x60, 0x41, 0x16, 0x73]);
        assert_eq!(&w.buf[12..16], &[0x63, 0xdd, 0x2f, 0xa8]);
        let t = DecryptedMessage::Message(TextMessage { random_id: 2, message: "hi".into(), ..Default::default() });
        let mut w = Writer::new();
        t.write(&mut w, 144).unwrap();
        assert_eq!(&w.buf[..4], &[0x74, 0x46, 0xcc, 0x91]);
    }

    #[test]
    fn text_with_everything_round_trips() {
        let m = DecryptedMessage::Message(TextMessage {
            random_id: -5,
            ttl: 30,
            message: "hello **world**".into(),
            media: None,
            entities: vec![
                Entity { offset: 0, length: 5, kind: EntityKind::Bold },
                Entity { offset: 6, length: 5, kind: EntityKind::TextUrl { url: "https://t.me".into() } },
                Entity { offset: 0, length: 2, kind: EntityKind::Pre { language: "rust".into() } },
                Entity { offset: 1, length: 1, kind: EntityKind::Spoiler },
                Entity { offset: 1, length: 1, kind: EntityKind::CustomEmoji { document_id: 99 } },
                Entity { offset: 1, length: 1, kind: EntityKind::Blockquote },
            ],
            via_bot_name: Some("gif".into()),
            reply_to_random_id: Some(77),
            grouped_id: Some(1234),
            no_webpage: true,
            silent: true,
        });
        assert_eq!(rt(&m, 144), m);
    }

    #[test]
    fn newer_entities_are_dropped_for_older_layers() {
        let m = DecryptedMessage::Message(TextMessage {
            random_id: 1,
            message: "x".into(),
            entities: vec![
                Entity { offset: 0, length: 1, kind: EntityKind::Bold },
                Entity { offset: 0, length: 1, kind: EntityKind::Spoiler },
                Entity { offset: 0, length: 1, kind: EntityKind::Strike },
            ],
            ..Default::default()
        });
        let DecryptedMessage::Message(back) = rt(&m, 73) else { panic!() };
        assert_eq!(back.entities.len(), 1);
        let DecryptedMessage::Message(back) = rt(&m, 101) else { panic!() };
        assert_eq!(back.entities.len(), 2);
    }

    #[test]
    fn media_round_trips_and_document_size_follows_layer() {
        let doc = Media::Document {
            thumb: vec![1, 2, 3],
            thumb_w: 90,
            thumb_h: 60,
            mime: "audio/ogg".into(),
            size: 4321,
            file: fk(),
            attributes: vec![
                DocAttr::Audio { voice: true, duration: 3, title: None, performer: None, waveform: Some(vec![1, 2, 3, 4, 5]) },
                DocAttr::Filename { name: "voice.ogg".into() },
                DocAttr::Video { round: true, duration: 2, w: 240, h: 240 },
                DocAttr::ImageSize { w: 1, h: 2 },
                DocAttr::Animated,
                DocAttr::Sticker { alt: "😀".into(), set_short_name: Some("pack".into()) },
            ],
            caption: "cap".into(),
        };
        for layer in [73, 143, 144] {
            let m = DecryptedMessage::Message(TextMessage { random_id: 3, media: Some(doc.clone()), ..Default::default() });
            assert_eq!(rt(&m, layer), m);
            let mut w = Writer::new();
            m.write(&mut w, layer).unwrap();
            let cid = if layer >= 143 { id::MEDIA_DOCUMENT_143 } else { id::MEDIA_DOCUMENT_45 };
            assert!(w.buf.windows(4).any(|x| x == cid.to_le_bytes()));
        }
        let mut big = doc.clone();
        if let Media::Document { size, .. } = &mut big {
            *size = 3 << 30;
        }
        let m = DecryptedMessage::Message(TextMessage { random_id: 3, media: Some(big), ..Default::default() });
        assert!(m.write(&mut Writer::new(), 101).is_err());
        assert_eq!(rt(&m, 144), m);

        let others = vec![
            Media::Photo { thumb: vec![9; 300], thumb_w: 1, thumb_h: 1, w: 800, h: 600, size: 99, file: fk(), caption: "p".into() },
            Media::Video { thumb: vec![], thumb_w: 0, thumb_h: 0, duration: 5, mime: "video/mp4".into(), w: 2, h: 3, size: 10, file: fk(), caption: String::new() },
            Media::Geo { lat: 51.5, long: -0.12 },
            Media::Contact { phone: "+1".into(), first_name: "A".into(), last_name: "B".into(), user_id: 5 },
            Media::Venue { lat: 1.0, long: 2.0, title: "t".into(), address: "a".into(), provider: "foursquare".into(), venue_id: "v".into() },
            Media::WebPage { url: "https://example.com".into() },
            Media::ExternalDocument {
                id: 1,
                access_hash: 2,
                date: 3,
                mime: "image/webp".into(),
                size: 100,
                thumb: PhotoSize { kind: "s".into(), w: 10, h: 10, bytes: Some(vec![1, 2]) },
                dc_id: 2,
                attributes: vec![DocAttr::Sticker { alt: "x".into(), set_short_name: None }],
            },
            Media::Audio { duration: 1, mime: "audio/ogg".into(), size: 5, file: fk() },
        ];
        for media in others {
            let m = DecryptedMessage::Message(TextMessage { random_id: 4, media: Some(media), ..Default::default() });
            assert_eq!(rt(&m, 144), m);
        }
    }

    #[test]
    fn every_action_round_trips() {
        let actions = vec![
            Action::SetTtl { seconds: 60 },
            Action::ReadMessages { random_ids: vec![1, 2] },
            Action::DeleteMessages { random_ids: vec![3] },
            Action::Screenshot { random_ids: vec![] },
            Action::FlushHistory,
            Action::Resend { start_seq_no: 2, end_seq_no: 8 },
            Action::NotifyLayer { layer: 144 },
            Action::Typing { action: Typing::RecordAudio },
            Action::RequestKey { exchange_id: -1, g_a: vec![5; 256] },
            Action::AcceptKey { exchange_id: 2, g_b: vec![6; 256], key_fingerprint: 9 },
            Action::AbortKey { exchange_id: 3 },
            Action::CommitKey { exchange_id: 4, key_fingerprint: -9 },
            Action::Noop,
        ];
        for action in actions {
            let m = DecryptedMessage::Service { random_id: 10, action };
            assert_eq!(rt(&m, 144), m);
        }
    }

    #[test]
    fn legacy_forms_parse() {
        // layer 8 service with random_bytes, carrying notifyLayer.
        let mut w = Writer::new();
        w.u32(id::SERVICE_8);
        w.i64(42);
        w.bytes(&[1, 2, 3]);
        w.u32(id::ACTION_NOTIFY_LAYER);
        w.i32(73);
        match read_payload(&w.buf).unwrap() {
            Payload::Bare(DecryptedMessage::Service { random_id: 42, action: Action::NotifyLayer { layer: 73 } }) => {}
            other => panic!("{other:?}"),
        }
        // layer 45 message with a layer 23 sticker attribute.
        let mut w = Writer::new();
        w.u32(id::MESSAGE_45);
        w.u32(1 << 9);
        w.i64(1);
        w.i32(0);
        w.string("");
        w.u32(id::MEDIA_EXTERNAL_DOCUMENT);
        w.i64(1);
        w.i64(2);
        w.i32(3);
        w.string("image/webp");
        w.i32(10);
        w.u32(id::PHOTO_SIZE);
        w.string("m");
        w.u32(id::FILE_LOCATION);
        w.i32(2);
        w.i64(1);
        w.i32(1);
        w.i64(1);
        w.i32(100);
        w.i32(100);
        w.i32(500);
        w.i32(2);
        w.u32(id::VECTOR);
        w.i32(1);
        w.u32(id::ATTR_STICKER_23);
        let mut r = Reader::new(&w.buf);
        let DecryptedMessage::Message(m) = DecryptedMessage::read(&mut r).unwrap() else { panic!() };
        assert!(matches!(m.media, Some(Media::ExternalDocument { size: 10, .. })));
    }

    #[test]
    fn layer_wrapper_round_trips_and_unknown_bodies_keep_the_header() {
        let header = LayerHeader { layer: 144, in_seq_no: 4, out_seq_no: 7 };
        let msg = DecryptedMessage::Service { random_id: 1, action: Action::Noop };
        let buf = write_layer(&header, 144, &msg, &[0u8; 15]).unwrap();
        assert_eq!(read_payload(&buf).unwrap(), Payload::Layered { header: header.clone(), message: Ok(msg) });

        let mut w = Writer::new();
        w.u32(id::LAYER);
        w.bytes(&[0u8; 15]);
        w.i32(150);
        w.i32(1);
        w.i32(2);
        w.u32(0xdead_beef);
        match read_payload(&w.buf).unwrap() {
            Payload::Layered { header, message: Err(_) } => assert_eq!(header.out_seq_no, 2),
            other => panic!("{other:?}"),
        }
        // Too few random bytes is refused outright.
        let short = write_layer(&header, 144, &DecryptedMessage::Service { random_id: 1, action: Action::Noop }, &[0u8; 4]).unwrap();
        assert!(read_payload(&short).is_err());
    }

    #[test]
    fn hostile_lengths_are_rejected() {
        let mut w = Writer::new();
        w.u32(id::ACTION_READ);
        w.u32(id::VECTOR);
        w.i32(1_000_000);
        assert!(Action::read(&mut Reader::new(&w.buf)).is_err());
        let mut w = Writer::new();
        w.u32(id::ACTION_READ);
        w.u32(id::VECTOR);
        w.i32(-1);
        assert!(Action::read(&mut Reader::new(&w.buf)).is_err());
        assert!(Reader::new(&[254, 0xff, 0xff, 0x00]).bytes().is_err());
        assert!(Reader::new(&[255]).bytes().is_err());
        assert!(read_payload(&[]).is_err());
    }
}

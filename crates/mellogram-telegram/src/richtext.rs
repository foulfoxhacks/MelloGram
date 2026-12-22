//! Rich messages (API layer 233 `richMessage`): the block-structured bodies
//! Telegram Desktop 7.x's rich text editor writes — headings, lists and
//! checklists, tables, quotes, code, button rows and file blocks.
//!
//! Converts Telegram's `PageBlock`/`RichText` trees to MelloGram's
//! backend-neutral [`RichDoc`] (inline formatting becomes text plus entities,
//! so the UI renders it like any message) and back for sending and editing.
//! Implemented from the published schema; no client code was copied.

use grammers_client::tl;
use mellogram_core::format::{EntityKind, TextEntity};
use mellogram_core::rich::{RichBlock, RichButton, RichCell, RichDoc, RichListItem, RichSpan};
use mellogram_core::IncomingMessage;
use serde::Serialize;

use crate::{Result, Telegram, TgError};

fn utf16_len(s: &str) -> u32 {
    s.encode_utf16().count() as u32
}

/// Deeper nesting than this is cut off (a hostile message can't blow the stack).
const MAX_NEST: usize = 24;

// ---- RichText → text + entities ------------------------------------------------------

/// Flattens Telegram's nested rich text into plain text plus entities.
pub fn span_from_tl(rt: &tl::enums::RichText) -> RichSpan {
    let mut text = String::new();
    let mut entities = Vec::new();
    flatten(rt, &mut text, &mut entities, 0);
    entities.sort_by_key(|e: &TextEntity| (e.offset, std::cmp::Reverse(e.length)));
    RichSpan { text, entities }
}

fn safe_link(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("tg://") || lower.starts_with("mailto:"))
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
        && url.len() <= 2048
}

fn flatten(rt: &tl::enums::RichText, out: &mut String, ents: &mut Vec<TextEntity>, depth: usize) {
    use tl::enums::RichText as R;
    if depth > MAX_NEST {
        return;
    }
    let wrap = |inner: &tl::enums::RichText, kind: Option<EntityKind>, extra: Option<String>, out: &mut String, ents: &mut Vec<TextEntity>| {
        let start = utf16_len(out);
        flatten(inner, out, ents, depth + 1);
        let end = utf16_len(out);
        if let Some(kind) = kind.filter(|_| end > start) {
            ents.push(TextEntity { kind, offset: start, length: end - start, extra });
        }
    };
    match rt {
        R::TextEmpty => {}
        R::TextPlain(t) => out.push_str(&t.text),
        R::TextBold(t) => wrap(&t.text, Some(EntityKind::Bold), None, out, ents),
        R::TextItalic(t) => wrap(&t.text, Some(EntityKind::Italic), None, out, ents),
        R::TextUnderline(t) => wrap(&t.text, Some(EntityKind::Underline), None, out, ents),
        R::TextStrike(t) => wrap(&t.text, Some(EntityKind::Strike), None, out, ents),
        R::TextSpoiler(t) => wrap(&t.text, Some(EntityKind::Spoiler), None, out, ents),
        R::TextFixed(t) => wrap(&t.text, Some(EntityKind::Code), None, out, ents),
        R::TextUrl(t) => {
            let ok = safe_link(&t.url);
            wrap(&t.text, ok.then_some(EntityKind::TextUrl), ok.then(|| t.url.clone()), out, ents)
        }
        R::TextEmail(t) => wrap(&t.text, Some(EntityKind::TextUrl), Some(format!("mailto:{}", t.email)), out, ents),
        R::TextPhone(t) => wrap(&t.text, Some(EntityKind::Phone), None, out, ents),
        R::TextConcat(t) => {
            for part in t.texts.iter().take(5000) {
                flatten(part, out, ents, depth + 1);
            }
        }
        R::TextSubscript(t) => wrap(&t.text, None, None, out, ents),
        R::TextSuperscript(t) => wrap(&t.text, None, None, out, ents),
        R::TextMarked(t) => wrap(&t.text, None, None, out, ents),
        R::TextAnchor(t) => wrap(&t.text, None, None, out, ents),
        R::TextImage(_) => out.push('🖼'),
        R::TextMath(t) => {
            let start = utf16_len(out);
            out.push_str(&t.source);
            let end = utf16_len(out);
            if end > start {
                ents.push(TextEntity { kind: EntityKind::Code, offset: start, length: end - start, extra: None });
            }
        }
        R::TextCustomEmoji(t) => {
            let start = utf16_len(out);
            out.push_str(if t.alt.is_empty() { "🙂" } else { &t.alt });
            ents.push(TextEntity { kind: EntityKind::CustomEmoji, offset: start, length: utf16_len(out) - start, extra: Some(t.document_id.to_string()) });
        }
        R::TextMention(t) => wrap(&t.text, Some(EntityKind::Mention), None, out, ents),
        R::TextHashtag(t) => wrap(&t.text, Some(EntityKind::Hashtag), None, out, ents),
        R::TextBotCommand(t) => wrap(&t.text, Some(EntityKind::BotCommand), None, out, ents),
        R::TextCashtag(t) => wrap(&t.text, Some(EntityKind::Cashtag), None, out, ents),
        R::TextAutoUrl(t) => wrap(&t.text, Some(EntityKind::Url), None, out, ents),
        R::TextAutoEmail(t) => wrap(&t.text, Some(EntityKind::Email), None, out, ents),
        R::TextAutoPhone(t) => wrap(&t.text, Some(EntityKind::Phone), None, out, ents),
        R::TextBankCard(t) => wrap(&t.text, None, None, out, ents),
        R::TextMentionName(t) => wrap(&t.text, Some(EntityKind::MentionName), Some(t.user_id.to_string()), out, ents),
        R::TextDate(t) => wrap(&t.text, None, None, out, ents),
        R::TextDiff(t) => wrap(&t.text, None, None, out, ents),
        R::TextButton(t) => match &t.r#type {
            tl::enums::InlineButtonType::Url(u) if safe_link(&u.url) => wrap(&t.text, Some(EntityKind::TextUrl), Some(u.url.clone()), out, ents),
            _ => wrap(&t.text, None, None, out, ents),
        },
        R::TextTonAddress(t) => wrap(&t.text, None, None, out, ents),
    }
}

// ---- text + entities → RichText ------------------------------------------------------

fn byte_at(text: &str, utf16: u32) -> usize {
    let mut n = 0u32;
    for (i, c) in text.char_indices() {
        if n >= utf16 {
            return i;
        }
        n += c.len_utf16() as u32;
    }
    text.len()
}

fn plain(s: &str) -> tl::enums::RichText {
    if s.is_empty() {
        tl::enums::RichText::TextEmpty
    } else {
        tl::enums::RichText::TextPlain(tl::types::TextPlain { text: s.to_owned() })
    }
}

/// Builds Telegram's rich text from text plus entities. The text is cut at
/// every entity edge and each piece is wrapped in the entities covering it
/// (outermost first), so overlapping ranges are always representable.
pub fn span_to_tl(span: &RichSpan) -> tl::enums::RichText {
    use tl::enums::RichText as R;
    let text = &span.text;
    let len = utf16_len(text);
    let ents: Vec<&TextEntity> = span.entities.iter().filter(|e| e.length > 0 && e.offset < len).collect();
    if ents.is_empty() {
        return plain(text);
    }
    let mut cuts: Vec<u32> = vec![0, len];
    for e in &ents {
        cuts.push(e.offset);
        cuts.push((e.offset + e.length).min(len));
    }
    cuts.sort_unstable();
    cuts.dedup();
    let mut parts = Vec::new();
    for w in cuts.windows(2) {
        let (a, b) = (w[0], w[1]);
        let piece = &text[byte_at(text, a)..byte_at(text, b)];
        if piece.is_empty() {
            continue;
        }
        let mut active: Vec<&&TextEntity> = ents.iter().filter(|e| e.offset <= a && e.offset + e.length >= b).collect();
        // Outermost (longest) last in this list, so it wraps everything else.
        active.sort_by_key(|e| e.length);
        let mut node = match active.iter().find(|e| e.kind == EntityKind::CustomEmoji).and_then(|e| e.extra.as_deref()?.parse::<i64>().ok()) {
            Some(document_id) => R::TextCustomEmoji(tl::types::TextCustomEmoji { document_id, alt: piece.to_owned() }),
            None => plain(piece),
        };
        for e in active {
            node = match e.kind {
                EntityKind::Bold => R::TextBold(Box::new(tl::types::TextBold { text: node })),
                EntityKind::Italic => R::TextItalic(Box::new(tl::types::TextItalic { text: node })),
                EntityKind::Underline => R::TextUnderline(Box::new(tl::types::TextUnderline { text: node })),
                EntityKind::Strike => R::TextStrike(Box::new(tl::types::TextStrike { text: node })),
                EntityKind::Spoiler => R::TextSpoiler(Box::new(tl::types::TextSpoiler { text: node })),
                EntityKind::Code | EntityKind::Pre => R::TextFixed(Box::new(tl::types::TextFixed { text: node })),
                EntityKind::TextUrl => match e.extra.as_deref().filter(|u| safe_link(u)) {
                    Some(url) => R::TextUrl(Box::new(tl::types::TextUrl { text: node, url: url.to_owned(), webpage_id: 0 })),
                    None => node,
                },
                EntityKind::Url => R::TextAutoUrl(Box::new(tl::types::TextAutoUrl { text: node })),
                EntityKind::Email => R::TextAutoEmail(Box::new(tl::types::TextAutoEmail { text: node })),
                EntityKind::Phone => R::TextAutoPhone(Box::new(tl::types::TextAutoPhone { text: node })),
                EntityKind::Mention => R::TextMention(Box::new(tl::types::TextMention { text: node })),
                EntityKind::Hashtag => R::TextHashtag(Box::new(tl::types::TextHashtag { text: node })),
                EntityKind::Cashtag => R::TextCashtag(Box::new(tl::types::TextCashtag { text: node })),
                EntityKind::BotCommand => R::TextBotCommand(Box::new(tl::types::TextBotCommand { text: node })),
                EntityKind::MentionName => match e.extra.as_deref().and_then(|u| u.parse::<i64>().ok()) {
                    Some(user_id) => R::TextMentionName(Box::new(tl::types::TextMentionName { text: node, user_id })),
                    None => node,
                },
                EntityKind::CustomEmoji | EntityKind::Blockquote | EntityKind::Other => node,
            };
        }
        parts.push(node);
    }
    match parts.len() {
        0 => R::TextEmpty,
        1 => parts.pop().unwrap_or(R::TextEmpty),
        _ => R::TextConcat(tl::types::TextConcat { texts: parts }),
    }
}

fn opt_span(rt: &tl::enums::RichText) -> Option<RichSpan> {
    Some(span_from_tl(rt)).filter(|s| !s.is_empty())
}

fn caption_of(c: &tl::enums::PageCaption) -> Option<RichSpan> {
    let tl::enums::PageCaption::Caption(c) = c;
    let mut text = span_from_tl(&c.text);
    let credit = span_from_tl(&c.credit);
    if !credit.is_empty() {
        if !text.text.is_empty() {
            text.text.push_str(" — ");
        }
        text.text.push_str(&credit.text);
    }
    Some(text).filter(|t| !t.is_empty())
}

fn caption_to_tl(c: &Option<RichSpan>) -> tl::enums::PageCaption {
    tl::enums::PageCaption::Caption(tl::types::PageCaption {
        text: c.as_ref().map(span_to_tl).unwrap_or(tl::enums::RichText::TextEmpty),
        credit: tl::enums::RichText::TextEmpty,
    })
}

// ---- PageBlock → RichBlock -----------------------------------------------------------

/// A file a rich message carries: id, name, size, MIME type.
type FileInfo = (i64, Option<String>, Option<u64>, Option<String>);

/// What a received message knows about the files its blocks name.
#[derive(Default)]
pub struct FileIndex {
    documents: Vec<FileInfo>,
}

impl FileIndex {
    pub fn from_documents(docs: &[tl::enums::Document]) -> Self {
        let documents = docs
            .iter()
            .filter_map(|d| match d {
                tl::enums::Document::Document(d) => {
                    let name = d.attributes.iter().find_map(|a| match a {
                        tl::enums::DocumentAttribute::Filename(f) => Some(f.file_name.clone()),
                        _ => None,
                    });
                    Some((d.id, name, u64::try_from(d.size).ok(), Some(d.mime_type.clone())))
                }
                _ => None,
            })
            .collect();
        Self { documents }
    }
    fn get(&self, id: i64) -> Option<&FileInfo> {
        self.documents.iter().find(|d| d.0 == id)
    }
}

fn button_from_tl(b: &tl::types::PageButton) -> RichButton {
    use tl::enums::InlineButtonType as T;
    let (kind, value) = match &b.r#type {
        T::Url(u) => ("url", Some(u.url.clone())),
        T::UrlAuth(u) => ("url", Some(u.url.clone())),
        T::WebView(u) => ("web-app", Some(u.url.clone())),
        T::Callback(_) => ("callback", None),
        T::UserProfile(u) => ("user", Some(u.user_id.to_string())),
        T::Copy(c) => ("copy", Some(c.copy_text.clone())),
        _ => ("unsupported", None),
    };
    let style = match &b.style {
        Some(tl::enums::RichButtonStyle::Style(s)) if s.bg_primary => "primary",
        Some(tl::enums::RichButtonStyle::Style(s)) if s.bg_danger => "danger",
        Some(tl::enums::RichButtonStyle::Style(s)) if s.bg_success => "success",
        Some(tl::enums::RichButtonStyle::Style(s)) if s.link => "link",
        _ => "",
    };
    RichButton { text: span_from_tl(&b.text).text, kind: kind.into(), value, style: style.into() }
}

fn blocks_from_tl(list: &[tl::enums::PageBlock], files: &FileIndex, depth: usize) -> Vec<RichBlock> {
    list.iter().take(1000).filter_map(|b| block_from_tl(b, files, depth)).collect()
}

fn heading(level: u8, t: &tl::enums::RichText) -> RichBlock {
    RichBlock::Heading { level, text: span_from_tl(t) }
}

fn media(kind: &str, caption: &tl::enums::PageCaption) -> RichBlock {
    RichBlock::Media { kind: kind.into(), caption: caption_of(caption) }
}

pub fn block_from_tl(b: &tl::enums::PageBlock, files: &FileIndex, depth: usize) -> Option<RichBlock> {
    use tl::enums::PageBlock as P;
    if depth > MAX_NEST {
        return None;
    }
    let nested = |blocks: &[tl::enums::PageBlock]| blocks_from_tl(blocks, files, depth + 1);
    Some(match b {
        P::Unsupported => RichBlock::Unsupported { kind: "unsupported".into() },
        P::Title(t) => heading(1, &t.text),
        P::Header(t) => heading(2, &t.text),
        P::Subtitle(t) => heading(3, &t.text),
        P::Subheader(t) => heading(3, &t.text),
        P::Heading1(t) => heading(1, &t.text),
        P::Heading2(t) => heading(2, &t.text),
        P::Heading3(t) => heading(3, &t.text),
        P::Heading4(t) => heading(4, &t.text),
        P::Heading5(t) => heading(5, &t.text),
        P::Heading6(t) => heading(6, &t.text),
        P::Kicker(t) => RichBlock::Paragraph { text: span_from_tl(&t.text) },
        P::Paragraph(t) => RichBlock::Paragraph { text: span_from_tl(&t.text) },
        P::Footer(t) => RichBlock::Paragraph { text: span_from_tl(&t.text) },
        P::AuthorDate(a) => RichBlock::Paragraph { text: span_from_tl(&a.author) },
        P::Preformatted(p) => RichBlock::Pre { language: p.language.clone(), text: span_from_tl(&p.text).text },
        P::Divider => RichBlock::Divider,
        P::Anchor(_) => return None,
        P::List(l) => RichBlock::List {
            ordered: false,
            start: None,
            items: l
                .items
                .iter()
                .map(|i| match i {
                    tl::enums::PageListItem::Text(t) => RichListItem { text: span_from_tl(&t.text), checkbox: t.checkbox, checked: t.checked, blocks: vec![] },
                    tl::enums::PageListItem::Blocks(t) => item_with_blocks(t.checkbox, t.checked, nested(&t.blocks)),
                })
                .collect(),
        },
        P::OrderedList(l) => RichBlock::List {
            ordered: true,
            start: l.start,
            items: l
                .items
                .iter()
                .map(|i| match i {
                    tl::enums::PageListOrderedItem::Text(t) => RichListItem { text: span_from_tl(&t.text), checkbox: t.checkbox, checked: t.checked, blocks: vec![] },
                    tl::enums::PageListOrderedItem::Blocks(t) => item_with_blocks(t.checkbox, t.checked, nested(&t.blocks)),
                })
                .collect(),
        },
        P::Blockquote(q) => RichBlock::Quote { text: span_from_tl(&q.text), collapsed: q.collapsed, caption: opt_span(&q.caption) },
        P::Pullquote(q) => RichBlock::Quote { text: span_from_tl(&q.text), collapsed: false, caption: opt_span(&q.caption) },
        P::BlockquoteBlocks(q) => {
            let inner = RichDoc { blocks: nested(&q.blocks), rtl: false };
            RichBlock::Quote { text: RichSpan::plain(inner.plain_text()), collapsed: false, caption: opt_span(&q.caption) }
        }
        P::Photo(p) => RichBlock::Photo { photo_id: p.photo_id.to_string(), caption: caption_of(&p.caption), upload: None },
        P::Document(d) => {
            let known = files.get(d.document_id);
            RichBlock::File {
                document_id: d.document_id.to_string(),
                name: known.and_then(|k| k.1.clone()),
                size: known.and_then(|k| k.2),
                mime: known.and_then(|k| k.3.clone()),
                caption: caption_of(&d.caption),
                upload: None,
            }
        }
        P::Video(v) => media("video", &v.caption),
        P::Audio(a) => media("audio", &a.caption),
        P::Embed(e) => media("embed", &e.caption),
        P::EmbedPost(e) => media("post", &e.caption),
        P::Collage(c) => media("collage", &c.caption),
        P::Slideshow(s) => media("slideshow", &s.caption),
        P::Map(m) => media("map", &m.caption),
        P::InputPageBlockMap(m) => media("map", &m.caption),
        P::Channel(_) => RichBlock::Media { kind: "channel".into(), caption: None },
        P::RelatedArticles(r) => RichBlock::Media { kind: "related articles".into(), caption: opt_span(&r.title) },
        P::Cover(c) => return block_from_tl(&c.cover, files, depth + 1),
        P::Table(t) => RichBlock::Table {
            title: opt_span(&t.title),
            bordered: t.bordered,
            striped: t.striped,
            rows: t
                .rows
                .iter()
                .take(500)
                .map(|tl::enums::PageTableRow::Row(r)| {
                    r.cells
                        .iter()
                        .take(50)
                        .map(|tl::enums::PageTableCell::Cell(c)| RichCell {
                            text: c.text.as_ref().map(span_from_tl).unwrap_or_default(),
                            header: c.header,
                            align: if c.align_center { "center" } else if c.align_right { "right" } else { "" }.into(),
                            colspan: c.colspan.and_then(|n| u32::try_from(n).ok()).filter(|n| *n > 0).unwrap_or(1),
                            rowspan: c.rowspan.and_then(|n| u32::try_from(n).ok()).filter(|n| *n > 0).unwrap_or(1),
                        })
                        .collect()
                })
                .collect(),
        },
        P::Details(d) => RichBlock::Details { title: span_from_tl(&d.title), open: d.open, blocks: nested(&d.blocks) },
        P::Math(m) => RichBlock::Math { source: m.source.clone() },
        P::Thinking(t) => RichBlock::Details { title: RichSpan::plain("Thinking"), open: false, blocks: vec![RichBlock::Paragraph { text: span_from_tl(&t.text) }] },
        P::ButtonRow(r) => RichBlock::Buttons {
            align: if r.align_center { "center" } else if r.align_right { "right" } else if r.align_left { "left" } else { "" }.into(),
            buttons: r.buttons.iter().take(24).map(|tl::enums::PageButton::Button(b)| button_from_tl(b)).collect(),
        },
    })
}

/// A list item given as blocks: a leading paragraph becomes its text.
fn item_with_blocks(checkbox: bool, checked: bool, mut blocks: Vec<RichBlock>) -> RichListItem {
    let text = match blocks.first() {
        Some(RichBlock::Paragraph { text }) => {
            let t = text.clone();
            blocks.remove(0);
            t
        }
        _ => RichSpan::default(),
    };
    RichListItem { text, checkbox, checked, blocks }
}

/// The message's rich body, if it has one.
pub fn doc_from_tl(r: &tl::enums::RichMessage) -> RichDoc {
    let tl::enums::RichMessage::Message(r) = r;
    let files = FileIndex::from_documents(&r.documents);
    RichDoc { blocks: blocks_from_tl(&r.blocks, &files, 0), rtl: r.rtl }
}

pub(crate) fn decorate(m: &grammers_client::message::Message, out: &mut IncomingMessage) {
    let tl::enums::Message::Message(raw) = &m.raw else { return };
    if let Some(r) = &raw.rich_message {
        let doc = doc_from_tl(r);
        if out.text.trim().is_empty() {
            out.text = doc.plain_text();
        }
        out.rich = Some(doc);
    }
}

// ---- RichBlock → PageBlock -----------------------------------------------------------

/// Files uploaded for a document, by the block's position in [`RichDoc::walk`].
#[derive(Default)]
pub struct Uploaded {
    pub ids: Vec<(usize, i64)>,
}

fn align_flags(a: &str) -> (bool, bool, bool) {
    (a == "left", a == "center", a == "right")
}

fn button_to_tl(b: &RichButton) -> Option<tl::enums::PageButton> {
    let r#type = match (b.kind.as_str(), b.value.as_deref()) {
        ("url", Some(url)) => tl::enums::InlineButtonType::Url(tl::types::InlineButtonTypeUrl { url: url.to_owned() }),
        ("copy", Some(text)) => tl::enums::InlineButtonType::Copy(tl::types::InlineButtonTypeCopy { copy_text: text.to_owned() }),
        _ => return None,
    };
    let style = match b.style.as_str() {
        "primary" | "danger" | "success" | "link" => Some(tl::enums::RichButtonStyle::Style(tl::types::RichButtonStyle {
            bg_primary: b.style == "primary",
            bg_danger: b.style == "danger",
            bg_success: b.style == "success",
            link: b.style == "link",
        })),
        _ => None,
    };
    Some(tl::enums::PageButton::Button(tl::types::PageButton { text: plain(&b.text), r#type, style }))
}

/// Converts a document for sending. `file_id(n)` gives the Telegram id of
/// the n-th file or photo block (depth-first order) after it was uploaded.
pub fn blocks_to_tl(doc: &RichDoc, file_id: &dyn Fn(usize) -> Option<i64>) -> Vec<tl::enums::PageBlock> {
    let mut counter = 0usize;
    doc.blocks.iter().filter_map(|b| block_to_tl(b, file_id, &mut counter)).collect()
}

fn block_to_tl(b: &RichBlock, file_id: &dyn Fn(usize) -> Option<i64>, n: &mut usize) -> Option<tl::enums::PageBlock> {
    use tl::enums::PageBlock as P;
    let nested = |list: &[RichBlock], n: &mut usize| list.iter().filter_map(|b| block_to_tl(b, file_id, n)).collect::<Vec<_>>();
    Some(match b {
        RichBlock::Paragraph { text } => P::Paragraph(tl::types::PageBlockParagraph { text: span_to_tl(text) }),
        RichBlock::Heading { level, text } => {
            let text = span_to_tl(text);
            match level {
                1 => P::Heading1(tl::types::PageBlockHeading1 { text }),
                2 => P::Heading2(tl::types::PageBlockHeading2 { text }),
                3 => P::Heading3(tl::types::PageBlockHeading3 { text }),
                4 => P::Heading4(tl::types::PageBlockHeading4 { text }),
                5 => P::Heading5(tl::types::PageBlockHeading5 { text }),
                _ => P::Heading6(tl::types::PageBlockHeading6 { text }),
            }
        }
        RichBlock::Pre { language, text } => P::Preformatted(tl::types::PageBlockPreformatted { text: plain(text), language: language.clone() }),
        RichBlock::Quote { text, collapsed, caption } => P::Blockquote(tl::types::PageBlockBlockquote {
            collapsed: *collapsed,
            text: span_to_tl(text),
            caption: caption.as_ref().map(span_to_tl).unwrap_or(tl::enums::RichText::TextEmpty),
        }),
        RichBlock::List { ordered, start, items } => {
            if *ordered {
                let items = items
                    .iter()
                    .map(|i| {
                        if i.blocks.is_empty() {
                            tl::enums::PageListOrderedItem::Text(tl::types::PageListOrderedItemText { checkbox: i.checkbox, checked: i.checked, num: None, text: span_to_tl(&i.text), value: None, r#type: None })
                        } else {
                            let mut blocks = vec![P::Paragraph(tl::types::PageBlockParagraph { text: span_to_tl(&i.text) })];
                            blocks.extend(nested(&i.blocks, n));
                            tl::enums::PageListOrderedItem::Blocks(tl::types::PageListOrderedItemBlocks { checkbox: i.checkbox, checked: i.checked, num: None, blocks, value: None, r#type: None })
                        }
                    })
                    .collect();
                P::OrderedList(tl::types::PageBlockOrderedList { reversed: false, items, start: start.filter(|s| *s != 1), r#type: None })
            } else {
                let items = items
                    .iter()
                    .map(|i| {
                        if i.blocks.is_empty() {
                            tl::enums::PageListItem::Text(tl::types::PageListItemText { checkbox: i.checkbox, checked: i.checked, text: span_to_tl(&i.text) })
                        } else {
                            let mut blocks = vec![P::Paragraph(tl::types::PageBlockParagraph { text: span_to_tl(&i.text) })];
                            blocks.extend(nested(&i.blocks, n));
                            tl::enums::PageListItem::Blocks(tl::types::PageListItemBlocks { checkbox: i.checkbox, checked: i.checked, blocks })
                        }
                    })
                    .collect();
                P::List(tl::types::PageBlockList { items })
            }
        }
        RichBlock::Table { title, bordered, striped, rows } => P::Table(tl::types::PageBlockTable {
            bordered: *bordered,
            striped: *striped,
            compact: false,
            title: title.as_ref().map(span_to_tl).unwrap_or(tl::enums::RichText::TextEmpty),
            rows: rows
                .iter()
                .map(|r| {
                    tl::enums::PageTableRow::Row(tl::types::PageTableRow {
                        cells: r
                            .iter()
                            .map(|c| {
                                tl::enums::PageTableCell::Cell(tl::types::PageTableCell {
                                    header: c.header,
                                    align_center: c.align == "center",
                                    align_right: c.align == "right",
                                    valign_middle: false,
                                    valign_bottom: false,
                                    text: (!c.text.text.is_empty()).then(|| span_to_tl(&c.text)),
                                    colspan: (c.colspan > 1).then_some(c.colspan as i32),
                                    rowspan: (c.rowspan > 1).then_some(c.rowspan as i32),
                                })
                            })
                            .collect(),
                    })
                })
                .collect(),
        }),
        RichBlock::Buttons { align, buttons } => {
            let (align_left, align_center, align_right) = align_flags(align);
            P::ButtonRow(tl::types::PageBlockButtonRow { align_left, align_center, align_right, buttons: buttons.iter().filter_map(button_to_tl).collect() })
        }
        RichBlock::File { document_id, caption, .. } => {
            let index = *n;
            *n += 1;
            let id = file_id(index).or_else(|| document_id.parse().ok())?;
            P::Document(tl::types::PageBlockDocument { document_id: id, caption: caption_to_tl(caption) })
        }
        RichBlock::Photo { photo_id, caption, .. } => {
            let index = *n;
            *n += 1;
            let id = file_id(index).or_else(|| photo_id.parse().ok())?;
            P::Photo(tl::types::PageBlockPhoto { spoiler: false, photo_id: id, caption: caption_to_tl(caption), url: None, webpage_id: None })
        }
        RichBlock::Divider => P::Divider,
        RichBlock::Details { title, open, blocks } => P::Details(tl::types::PageBlockDetails { open: *open, blocks: nested(blocks, n), title: span_to_tl(title) }),
        RichBlock::Math { source } => P::Math(tl::types::PageBlockMath { source: source.clone() }),
        RichBlock::Media { .. } | RichBlock::Unsupported { .. } => return None,
    })
}

/// File and photo blocks of a document, depth first (the order of
/// [`blocks_to_tl`]'s `file_id` index): (index, is_photo, staged path, existing id).
pub fn file_blocks(doc: &RichDoc) -> Vec<(usize, bool, Option<String>, Option<i64>)> {
    let mut out = Vec::new();
    for b in doc.walk() {
        match b {
            RichBlock::File { upload, document_id, .. } => out.push((out.len(), false, upload.clone(), document_id.parse().ok())),
            RichBlock::Photo { upload, photo_id, .. } => out.push((out.len(), true, upload.clone(), photo_id.parse().ok())),
            _ => {}
        }
    }
    out
}

// ---- sending, editing, files --------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct RichFileInfo {
    pub name: String,
    pub size: Option<u64>,
    pub mime: Option<String>,
}

fn bad(msg: impl Into<String>) -> TgError {
    TgError::Login(msg.into())
}

/// One uploaded file, as the rich message references it.
enum Attached {
    Document(i64, tl::enums::InputDocument),
    Photo(i64, tl::enums::InputPhoto),
}

impl Telegram {
    /// Uploads a staged file for a file or photo block (`messages.uploadMedia`).
    async fn attach_rich_file(&self, peer: &tl::enums::InputPeer, path: &std::path::Path, photo: bool) -> Result<Attached> {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
        let file = self.upload_path(path, &name).await?;
        let media = if photo {
            tl::enums::InputMedia::UploadedPhoto(tl::types::InputMediaUploadedPhoto { spoiler: false, live_photo: false, file, stickers: None, ttl_seconds: None, video: None })
        } else {
            tl::enums::InputMedia::UploadedDocument(tl::types::InputMediaUploadedDocument {
                nosound_video: false,
                force_file: true,
                spoiler: false,
                file,
                thumb: None,
                mime_type: mime_of(&name).into(),
                attributes: vec![tl::enums::DocumentAttribute::Filename(tl::types::DocumentAttributeFilename { file_name: name.clone() })],
                stickers: None,
                video_cover: None,
                video_timestamp: None,
                ttl_seconds: None,
            })
        };
        let got = self.client.invoke(&tl::functions::messages::UploadMedia { business_connection_id: None, peer: peer.clone(), media }).await?;
        match got {
            tl::enums::MessageMedia::Photo(p) => match p.photo {
                Some(tl::enums::Photo::Photo(p)) => Ok(Attached::Photo(p.id, tl::enums::InputPhoto::Photo(tl::types::InputPhoto { id: p.id, access_hash: p.access_hash, file_reference: p.file_reference }))),
                _ => Err(bad("Telegram did not accept the photo")),
            },
            tl::enums::MessageMedia::Document(d) => match d.document {
                Some(tl::enums::Document::Document(d)) => Ok(Attached::Document(d.id, tl::enums::InputDocument::Document(tl::types::InputDocument { id: d.id, access_hash: d.access_hash, file_reference: d.file_reference }))),
                _ => Err(bad("Telegram did not accept the file")),
            },
            _ => Err(bad("Telegram did not accept the file")),
        }
    }

    /// Builds the `inputRichMessage` for a document, uploading its staged files.
    async fn input_rich(&self, peer: &tl::enums::InputPeer, doc: &RichDoc) -> Result<tl::enums::InputRichMessage> {
        doc.validate_outgoing().map_err(bad)?;
        let mut ids: Vec<(usize, i64)> = Vec::new();
        let mut photos = Vec::new();
        let mut documents = Vec::new();
        for (index, photo, upload, _) in file_blocks(doc) {
            let Some(path) = upload else { continue };
            match self.attach_rich_file(peer, std::path::Path::new(&path), photo).await? {
                Attached::Document(id, d) => {
                    ids.push((index, id));
                    documents.push(d);
                }
                Attached::Photo(id, p) => {
                    ids.push((index, id));
                    photos.push(p);
                }
            }
        }
        let lookup = |n: usize| ids.iter().find(|(i, _)| *i == n).map(|(_, id)| *id);
        let blocks = blocks_to_tl(doc, &lookup);
        if blocks.is_empty() {
            return Err(bad("the message is empty"));
        }
        Ok(tl::enums::InputRichMessage::Message(tl::types::InputRichMessage {
            rtl: doc.rtl,
            noautolink: false,
            blocks,
            photos: Some(photos).filter(|p| !p.is_empty()),
            documents: Some(documents).filter(|d| !d.is_empty()),
            users: None,
        }))
    }

    /// Sends a rich message. Returns the sent message when Telegram reports it.
    pub async fn send_rich(&self, chat_id: i64, doc: &RichDoc, reply_to: Option<i32>, silent: bool) -> Result<Option<IncomingMessage>> {
        let peer = self.peer_ref(chat_id).await?;
        let input_peer: tl::enums::InputPeer = peer.into();
        let rich = self.input_rich(&input_peer, doc).await?;
        let random_id = {
            let mut b = [0u8; 8];
            let _ = getrandom::fill(&mut b);
            i64::from_le_bytes(b)
        };
        let updates = self
            .apply(&tl::functions::messages::SendMessage {
                no_webpage: true,
                silent,
                background: false,
                clear_draft: true,
                noforwards: false,
                update_stickersets_order: false,
                invert_media: false,
                allow_paid_floodskip: false,
                peer: input_peer,
                reply_to: reply_to.map(crate::actions::reply_target),
                message: doc.plain_text(),
                random_id,
                reply_markup: None,
                entities: None,
                schedule_date: None,
                schedule_repeat_period: None,
                send_as: None,
                quick_reply_shortcut: None,
                effect: None,
                allow_paid_stars: None,
                suggested_post: None,
                rich_message: Some(rich),
            })
            .await?;
        let Some(id) = sent_id(&updates, random_id) else { return Ok(None) };
        let msgs = self.client.get_messages_by_id(peer, &[id]).await?;
        Ok(msgs.into_iter().next().flatten().map(|m| crate::convert(&m)))
    }

    /// Replaces a rich message's body (keeping formatting, files and buttons).
    pub async fn edit_rich(&self, chat_id: i64, id: i32, doc: &RichDoc) -> Result<()> {
        let peer = self.peer_ref(chat_id).await?;
        let input_peer: tl::enums::InputPeer = peer.into();
        let rich = self.input_rich(&input_peer, doc).await?;
        self.apply(&tl::functions::messages::EditMessage {
            no_webpage: true,
            invert_media: false,
            peer: input_peer,
            id,
            message: Some(doc.plain_text()),
            media: None,
            reply_markup: None,
            entities: None,
            schedule_date: None,
            schedule_repeat_period: None,
            quick_reply_shortcut_id: None,
            rich_message: Some(rich),
        })
        .await?;
        Ok(())
    }

    /// Downloads a file block of a rich message to `dest`.
    pub async fn download_rich_file(&self, chat_id: i64, message_id: i32, document_id: i64, dest: &std::path::Path, max_bytes: u64) -> Result<RichFileInfo> {
        let peer = self.peer_ref(chat_id).await?;
        let msgs = self.client.get_messages_by_id(peer, &[message_id]).await?;
        let Some(Some(msg)) = msgs.into_iter().next() else { return Err(bad("message not found")) };
        let tl::enums::Message::Message(raw) = &msg.raw else { return Err(bad("message not found")) };
        let Some(tl::enums::RichMessage::Message(rich)) = &raw.rich_message else { return Err(bad("this message has no files")) };
        let doc = rich
            .documents
            .iter()
            .find_map(|d| match d {
                tl::enums::Document::Document(d) if d.id == document_id => Some(d.clone()),
                _ => None,
            })
            .ok_or_else(|| bad("that file is not in this message"))?;
        if u64::try_from(doc.size).unwrap_or(u64::MAX) > max_bytes {
            return Err(bad(format!("file is larger than the {} MB limit", max_bytes / 1024 / 1024)));
        }
        let name = doc
            .attributes
            .iter()
            .find_map(|a| match a {
                tl::enums::DocumentAttribute::Filename(f) => Some(f.file_name.clone()),
                _ => None,
            })
            .unwrap_or_else(|| "file".into());
        let location = RichDocumentAt {
            raw: tl::enums::InputFileLocation::InputDocumentFileLocation(tl::types::InputDocumentFileLocation {
                id: doc.id,
                access_hash: doc.access_hash,
                file_reference: doc.file_reference.clone(),
                thumb_size: String::new(),
            }),
            dc: doc.dc_id,
        };
        let tmp = dest.with_extension("part");
        self.client.download_media(&location, &tmp).await?;
        if tokio::fs::metadata(&tmp).await?.len() > max_bytes {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(bad("downloaded file exceeded the size limit"));
        }
        tokio::fs::rename(&tmp, dest).await?;
        Ok(RichFileInfo { name, size: u64::try_from(doc.size).ok(), mime: Some(doc.mime_type) })
    }

    /// Presses a callback button inside a rich message's button row.
    /// `path` is (block index in walk order, button index).
    pub async fn press_rich_button(&self, chat_id: i64, message_id: i32, block: usize, button: usize) -> Result<Option<String>> {
        let peer = self.peer_ref(chat_id).await?;
        let msgs = self.client.get_messages_by_id(peer, &[message_id]).await?;
        let Some(Some(msg)) = msgs.into_iter().next() else { return Err(bad("message not found")) };
        let tl::enums::Message::Message(raw) = &msg.raw else { return Err(bad("message not found")) };
        let Some(tl::enums::RichMessage::Message(rich)) = &raw.rich_message else { return Err(bad("not a rich message")) };
        let rows = button_rows(&rich.blocks);
        let data = rows
            .get(block)
            .and_then(|r| r.get(button))
            .and_then(|t| match t {
                tl::enums::InlineButtonType::Callback(c) if !c.requires_password => Some(c.data.clone()),
                _ => None,
            })
            .ok_or_else(|| bad("this button only works in Telegram's own apps"))?;
        let tl::enums::messages::BotCallbackAnswer::Answer(a) = self
            .client
            .invoke(&tl::functions::messages::GetBotCallbackAnswer { game: false, peer: peer.into(), msg_id: message_id, data: Some(data), password: None })
            .await?;
        Ok(a.message.or(a.url))
    }
}

/// Button types of every button row, in [`RichDoc::walk`] order of the rows.
fn button_rows(list: &[tl::enums::PageBlock]) -> Vec<Vec<tl::enums::InlineButtonType>> {
    // Mirror block_from_tl's walk: rows are counted in the same depth-first order.
    fn go(list: &[tl::enums::PageBlock], out: &mut Vec<Vec<tl::enums::InlineButtonType>>, depth: usize) {
        use tl::enums::PageBlock as P;
        if depth > MAX_NEST {
            return;
        }
        for b in list {
            match b {
                P::ButtonRow(r) => out.push(r.buttons.iter().take(24).map(|tl::enums::PageButton::Button(b)| b.r#type.clone()).collect()),
                P::List(l) => {
                    for i in &l.items {
                        if let tl::enums::PageListItem::Blocks(t) = i {
                            go(&t.blocks, out, depth + 1);
                        }
                    }
                }
                P::OrderedList(l) => {
                    for i in &l.items {
                        if let tl::enums::PageListOrderedItem::Blocks(t) = i {
                            go(&t.blocks, out, depth + 1);
                        }
                    }
                }
                P::Details(d) => go(&d.blocks, out, depth + 1),
                P::Cover(c) => go(std::slice::from_ref(&c.cover), out, depth + 1),
                _ => {}
            }
        }
    }
    let mut out = Vec::new();
    go(list, &mut out, 0);
    out
}

/// The id of the message a send produced.
fn sent_id(updates: &tl::enums::Updates, random_id: i64) -> Option<i32> {
    let list = match updates {
        tl::enums::Updates::Updates(u) => &u.updates,
        tl::enums::Updates::Combined(u) => &u.updates,
        tl::enums::Updates::UpdateShortSentMessage(s) => return Some(s.id),
        _ => return None,
    };
    list.iter().find_map(|u| match u {
        tl::enums::Update::MessageId(m) if m.random_id == random_id => Some(m.id),
        _ => None,
    })
}

fn mime_of(name: &str) -> &'static str {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "txt" | "md" | "log" => "text/plain",
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "mp3" => "audio/mpeg",
        "ogg" | "oga" => "audio/ogg",
        "mp4" => "video/mp4",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "csv" => "text/csv",
        _ => "application/octet-stream",
    }
}

struct RichDocumentAt {
    raw: tl::enums::InputFileLocation,
    dc: i32,
}

impl grammers_client::media::Downloadable for RichDocumentAt {
    fn to_raw_input_location(&self) -> Option<tl::enums::InputFileLocation> {
        Some(self.raw.clone())
    }
    fn dc_id(&self) -> Option<i32> {
        Some(self.dc)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ent(kind: EntityKind, offset: u32, length: u32, extra: Option<&str>) -> TextEntity {
        TextEntity { kind, offset, length, extra: extra.map(str::to_owned) }
    }

    #[test]
    fn spans_round_trip_through_rich_text() {
        let span = RichSpan {
            text: "bold 🦀 link and both".into(),
            entities: vec![
                ent(EntityKind::Bold, 0, 4, None),
                ent(EntityKind::CustomEmoji, 5, 2, Some("77")),
                ent(EntityKind::TextUrl, 8, 4, Some("https://e.x")),
                ent(EntityKind::Italic, 8, 13, None),
                ent(EntityKind::Underline, 17, 4, None),
            ],
        };
        let back = span_from_tl(&span_to_tl(&span));
        assert_eq!(back.text, span.text);
        let mut want = span.entities.clone();
        want.sort_by_key(|e| (e.offset, std::cmp::Reverse(e.length)));
        // Italic is cut where the link ends, so compare coverage per kind.
        let covers = |list: &[TextEntity], kind: EntityKind| -> Vec<u32> {
            let mut v: Vec<u32> = list.iter().filter(|e| e.kind == kind).flat_map(|e| e.offset..e.offset + e.length).collect();
            v.sort_unstable();
            v.dedup();
            v
        };
        for k in [EntityKind::Bold, EntityKind::CustomEmoji, EntityKind::TextUrl, EntityKind::Italic, EntityKind::Underline] {
            assert_eq!(covers(&back.entities, k.clone()), covers(&want, k));
        }
        assert_eq!(back.entities.iter().find(|e| e.kind == EntityKind::CustomEmoji).unwrap().extra.as_deref(), Some("77"));
    }

    #[test]
    fn unsafe_links_are_dropped_both_ways() {
        let rt = tl::enums::RichText::TextUrl(Box::new(tl::types::TextUrl { text: plain("x"), url: "javascript:alert(1)".into(), webpage_id: 0 }));
        assert!(span_from_tl(&rt).entities.is_empty());
        let span = RichSpan { text: "x".into(), entities: vec![ent(EntityKind::TextUrl, 0, 1, Some("javascript:1"))] };
        assert!(matches!(span_to_tl(&span), tl::enums::RichText::TextPlain(_)));
    }

    fn sample() -> RichDoc {
        RichDoc {
            rtl: false,
            blocks: vec![
                RichBlock::Heading { level: 2, text: RichSpan::plain("Title") },
                RichBlock::Paragraph { text: RichSpan { text: "hi".into(), entities: vec![ent(EntityKind::Bold, 0, 2, None)] } },
                RichBlock::List {
                    ordered: true,
                    start: Some(3),
                    items: vec![
                        RichListItem { text: RichSpan::plain("a"), checkbox: true, checked: true, blocks: vec![] },
                        RichListItem { text: RichSpan::plain("b"), checkbox: false, checked: false, blocks: vec![RichBlock::Pre { language: "rust".into(), text: "fn x(){}".into() }] },
                    ],
                },
                RichBlock::Quote { text: RichSpan::plain("q"), collapsed: true, caption: None },
                RichBlock::Table {
                    title: None,
                    bordered: true,
                    striped: true,
                    rows: vec![vec![
                        RichCell { text: RichSpan::plain("h"), header: true, align: "center".into(), colspan: 2, rowspan: 1 },
                    ]],
                },
                RichBlock::Buttons { align: "center".into(), buttons: vec![RichButton { text: "Go".into(), kind: "url".into(), value: Some("https://e.x".into()), style: "primary".into() }] },
                RichBlock::File { document_id: String::new(), name: None, size: None, mime: None, caption: Some(RichSpan::plain("spec")), upload: Some("/tmp/a.pdf".into()) },
                RichBlock::Divider,
                RichBlock::Details { title: RichSpan::plain("More"), open: false, blocks: vec![RichBlock::Math { source: "x^2".into() }] },
            ],
        }
    }

    #[test]
    fn documents_round_trip_through_page_blocks() {
        let doc = sample();
        assert_eq!(file_blocks(&doc), vec![(0, false, Some("/tmp/a.pdf".into()), None)]);
        let blocks = blocks_to_tl(&doc, &|n| (n == 0).then_some(4242));
        let docs = vec![tl::enums::Document::Document(tl::types::Document {
            id: 4242,
            access_hash: 1,
            file_reference: vec![],
            date: 0,
            mime_type: "application/pdf".into(),
            size: 2048,
            thumbs: None,
            video_thumbs: None,
            dc_id: 2,
            attributes: vec![tl::enums::DocumentAttribute::Filename(tl::types::DocumentAttributeFilename { file_name: "a.pdf".into() })],
        })];
        let back = doc_from_tl(&tl::enums::RichMessage::Message(tl::types::RichMessage { rtl: false, part: false, blocks, photos: vec![], documents: docs }));
        let mut want = doc.clone();
        if let RichBlock::File { document_id, name, size, mime, upload, .. } = &mut want.blocks[6] {
            *document_id = "4242".into();
            *name = Some("a.pdf".into());
            *size = Some(2048);
            *mime = Some("application/pdf".into());
            *upload = None;
        }
        assert_eq!(back, want);
    }

    #[test]
    fn received_buttons_and_unknown_blocks() {
        let row = tl::enums::PageBlock::ButtonRow(tl::types::PageBlockButtonRow {
            align_left: false,
            align_center: false,
            align_right: true,
            buttons: vec![
                tl::enums::PageButton::Button(tl::types::PageButton { text: plain("Cb"), r#type: tl::enums::InlineButtonType::Callback(tl::types::InlineButtonTypeCallback { requires_password: false, data: vec![1] }), style: None }),
                tl::enums::PageButton::Button(tl::types::PageButton { text: plain("Pay"), r#type: tl::enums::InlineButtonType::Buy, style: None }),
            ],
        });
        let got = block_from_tl(&row, &FileIndex::default(), 0).unwrap();
        assert_eq!(got, RichBlock::Buttons {
            align: "right".into(),
            buttons: vec![
                RichButton { text: "Cb".into(), kind: "callback".into(), value: None, style: String::new() },
                RichButton { text: "Pay".into(), kind: "unsupported".into(), value: None, style: String::new() },
            ],
        });
        assert_eq!(button_rows(std::slice::from_ref(&row)).len(), 1);
        assert!(matches!(block_from_tl(&tl::enums::PageBlock::Unsupported, &FileIndex::default(), 0), Some(RichBlock::Unsupported { .. })));
    }

    #[test]
    fn sent_message_id_is_found() {
        let u = tl::enums::Updates::Updates(tl::types::Updates {
            updates: vec![tl::enums::Update::MessageId(tl::types::UpdateMessageId { id: 55, random_id: 9 })],
            users: vec![],
            chats: vec![],
            date: 0,
            seq: 0,
        });
        assert_eq!(sent_id(&u, 9), Some(55));
        assert_eq!(sent_id(&u, 8), None);
    }

    #[test]
    fn quote_and_custom_emoji_entities_survive_sending() {
        let (text, ents) = mellogram_core::format::parse(">^ quoted ![👍](tg://emoji?id=5368324170671202286)\nafter ++u++");
        assert_eq!(text, "quoted 👍\nafter u");
        let tl_ents = crate::parity::entities_to_tl(&ents);
        assert_eq!(tl_ents.len(), 3);
        assert_eq!(crate::parity::entities_from_tl(&tl_ents), ents);
    }
}

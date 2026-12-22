//! Rich messages: Telegram's block-structured message body (API layer 233
//! `richMessage`, written in Telegram Desktop 7.x's rich text editor) with
//! headings, lists, checklists, tables, quotes, code, button rows and file
//! blocks. This is the backend-neutral form the UI renders and edits; the
//! Telegram crate converts it to and from `PageBlock`s. Inline formatting
//! inside a block is plain text plus [`TextEntity`] ranges, the same shape
//! as ordinary messages, so one renderer serves both.

use serde::{Deserialize, Serialize};

use crate::format::TextEntity;

/// Text with inline formatting (UTF-16 entity offsets).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RichSpan {
    pub text: String,
    #[serde(default)]
    pub entities: Vec<TextEntity>,
}

impl RichSpan {
    pub fn plain(text: impl Into<String>) -> Self {
        Self { text: text.into(), entities: Vec::new() }
    }
    pub fn is_empty(&self) -> bool {
        self.text.trim().is_empty()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RichListItem {
    pub text: RichSpan,
    /// A checklist item.
    #[serde(default)]
    pub checkbox: bool,
    #[serde(default)]
    pub checked: bool,
    /// Nested blocks (a sub-list, a code block…) after the text.
    #[serde(default)]
    pub blocks: Vec<RichBlock>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RichCell {
    pub text: RichSpan,
    #[serde(default)]
    pub header: bool,
    /// "" (start), "center" or "right".
    #[serde(default)]
    pub align: String,
    #[serde(default = "one")]
    pub colspan: u32,
    #[serde(default = "one")]
    pub rowspan: u32,
}

fn one() -> u32 {
    1
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RichButton {
    pub text: String,
    /// "url" | "copy" | "callback" | "user" | "web-app" | "unsupported"
    pub kind: String,
    /// Address, text to copy or user id, depending on `kind`.
    #[serde(default)]
    pub value: Option<String>,
    /// "" | "primary" | "danger" | "success" | "link"
    #[serde(default)]
    pub style: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum RichBlock {
    Paragraph { text: RichSpan },
    /// Level 1 (title) to 6.
    Heading { level: u8, text: RichSpan },
    Pre {
        #[serde(default)]
        language: String,
        text: String,
    },
    Quote {
        text: RichSpan,
        #[serde(default)]
        collapsed: bool,
        #[serde(default)]
        caption: Option<RichSpan>,
    },
    List {
        #[serde(default)]
        ordered: bool,
        #[serde(default)]
        start: Option<i32>,
        items: Vec<RichListItem>,
    },
    Table {
        #[serde(default)]
        title: Option<RichSpan>,
        #[serde(default)]
        bordered: bool,
        #[serde(default)]
        striped: bool,
        rows: Vec<Vec<RichCell>>,
    },
    Buttons {
        /// "" | "left" | "center" | "right"
        #[serde(default)]
        align: String,
        buttons: Vec<RichButton>,
    },
    /// A file. Received: `document_id` names one of the message's documents.
    /// Sending: `upload` is the path of a staged file to upload first.
    File {
        #[serde(default)]
        document_id: String,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        size: Option<u64>,
        #[serde(default)]
        mime: Option<String>,
        #[serde(default)]
        caption: Option<RichSpan>,
        #[serde(default)]
        upload: Option<String>,
    },
    Photo {
        #[serde(default)]
        photo_id: String,
        #[serde(default)]
        caption: Option<RichSpan>,
        #[serde(default)]
        upload: Option<String>,
    },
    Divider,
    /// A collapsible section.
    Details {
        title: RichSpan,
        #[serde(default)]
        open: bool,
        blocks: Vec<RichBlock>,
    },
    Math { source: String },
    /// Something this client shows only as a labelled placeholder (video,
    /// audio, embeds, maps…).
    Media {
        kind: String,
        #[serde(default)]
        caption: Option<RichSpan>,
    },
    Unsupported { kind: String },
}

/// A whole rich message body.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RichDoc {
    pub blocks: Vec<RichBlock>,
    #[serde(default)]
    pub rtl: bool,
}

/// Limits for documents written here (Telegram enforces its own on top).
pub const MAX_BLOCKS: usize = 300;
pub const MAX_DEPTH: usize = 4;
pub const MAX_TABLE_ROWS: usize = 100;
pub const MAX_TABLE_COLUMNS: usize = 20;
pub const MAX_BUTTONS: usize = 12;
pub const MAX_FILES: usize = 10;
pub const MAX_TEXT: usize = 32_768;

fn safe_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("tg://"))
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
        && url.len() <= 2048
}

impl RichDoc {
    /// Plain-text rendering: the fallback `message` text Telegram stores
    /// alongside the blocks, the chat-list preview and search text.
    pub fn plain_text(&self) -> String {
        let mut out = String::new();
        for b in &self.blocks {
            block_text(b, 0, &mut out);
        }
        out.trim_end().to_owned()
    }

    /// Every block, depth first.
    pub fn walk(&self) -> Vec<&RichBlock> {
        fn go<'a>(list: &'a [RichBlock], out: &mut Vec<&'a RichBlock>) {
            for b in list {
                out.push(b);
                match b {
                    RichBlock::List { items, .. } => items.iter().for_each(|i| go(&i.blocks, out)),
                    RichBlock::Details { blocks, .. } => go(blocks, out),
                    _ => {}
                }
            }
        }
        let mut out = Vec::new();
        go(&self.blocks, &mut out);
        out
    }

    /// Checks a document before sending: sizes, nesting, safe links, and
    /// only the button kinds a person may send (links and copy buttons).
    pub fn validate_outgoing(&self) -> Result<(), String> {
        if self.blocks.is_empty() {
            return Err("the message is empty".into());
        }
        fn depth(list: &[RichBlock]) -> usize {
            list.iter()
                .map(|b| match b {
                    RichBlock::List { items, .. } => 1 + items.iter().map(|i| depth(&i.blocks)).max().unwrap_or(0),
                    RichBlock::Details { blocks, .. } => 1 + depth(blocks),
                    _ => 1,
                })
                .max()
                .unwrap_or(0)
        }
        if depth(&self.blocks) > MAX_DEPTH {
            return Err(format!("lists and sections can be nested at most {MAX_DEPTH} deep"));
        }
        let all = self.walk();
        if all.len() > MAX_BLOCKS {
            return Err(format!("a rich message can have at most {MAX_BLOCKS} blocks"));
        }
        if self.plain_text().encode_utf16().count() > MAX_TEXT {
            return Err(format!("a rich message can have at most {MAX_TEXT} characters"));
        }
        let mut files = 0;
        for b in all {
            match b {
                RichBlock::Heading { level, .. } if !(1..=6).contains(level) => return Err("headings go from level 1 to 6".into()),
                RichBlock::Table { rows, .. } => {
                    if rows.is_empty() || rows.len() > MAX_TABLE_ROWS {
                        return Err(format!("a table needs 1 to {MAX_TABLE_ROWS} rows"));
                    }
                    if rows.iter().any(|r| r.is_empty() || r.len() > MAX_TABLE_COLUMNS) {
                        return Err(format!("a table row needs 1 to {MAX_TABLE_COLUMNS} cells"));
                    }
                    if rows.iter().flatten().any(|c| c.colspan == 0 || c.rowspan == 0 || c.colspan as usize > MAX_TABLE_COLUMNS || c.rowspan as usize > MAX_TABLE_ROWS) {
                        return Err("a table cell spans an impossible number of rows or columns".into());
                    }
                }
                RichBlock::List { items, .. } if items.is_empty() => return Err("a list needs at least one item".into()),
                RichBlock::Buttons { buttons, .. } => {
                    if buttons.is_empty() || buttons.len() > MAX_BUTTONS {
                        return Err(format!("a button row needs 1 to {MAX_BUTTONS} buttons"));
                    }
                    for btn in buttons {
                        if btn.text.trim().is_empty() || btn.text.chars().count() > 64 {
                            return Err("button labels need 1 to 64 characters".into());
                        }
                        match (btn.kind.as_str(), btn.value.as_deref()) {
                            ("url", Some(u)) if safe_url(u) => {}
                            ("url", _) => return Err(format!("“{}” needs an http(s) or tg:// address", btn.text)),
                            ("copy", Some(v)) if !v.is_empty() && v.chars().count() <= 256 => {}
                            ("copy", _) => return Err(format!("“{}” needs 1 to 256 characters to copy", btn.text)),
                            _ => return Err(format!("“{}”: only link and copy buttons can be sent", btn.text)),
                        }
                    }
                }
                RichBlock::File { upload, document_id, .. } | RichBlock::Photo { upload, photo_id: document_id, .. } => {
                    if upload.is_none() && document_id.parse::<i64>().is_err() {
                        return Err("a file block needs a file".into());
                    }
                    files += 1;
                }
                RichBlock::Unsupported { .. } | RichBlock::Media { .. } => return Err("this block can't be sent from MelloGram".into()),
                _ => {}
            }
        }
        if files > MAX_FILES {
            return Err(format!("a rich message can carry at most {MAX_FILES} files"));
        }
        Ok(())
    }
}

fn indent(out: &mut String, level: usize) {
    for _ in 0..level {
        out.push_str("  ");
    }
}

fn block_text(b: &RichBlock, level: usize, out: &mut String) {
    let line = |out: &mut String, s: &str| {
        indent(out, level);
        out.push_str(s);
        out.push('\n');
    };
    match b {
        RichBlock::Paragraph { text } | RichBlock::Heading { text, .. } => line(out, &text.text),
        RichBlock::Pre { text, .. } => line(out, text.trim_end_matches('\n')),
        RichBlock::Quote { text, .. } => {
            for l in text.text.lines() {
                line(out, &format!("> {l}"));
            }
        }
        RichBlock::List { ordered, start, items } => {
            let first = start.unwrap_or(1);
            for (n, item) in items.iter().enumerate() {
                let mark = match (item.checkbox, item.checked, ordered) {
                    (true, true, _) => "☑".to_owned(),
                    (true, false, _) => "☐".to_owned(),
                    (false, _, true) => format!("{}.", first.saturating_add(n as i32)),
                    (false, _, false) => "•".to_owned(),
                };
                line(out, &format!("{mark} {}", item.text.text));
                for sub in &item.blocks {
                    block_text(sub, level + 1, out);
                }
            }
        }
        RichBlock::Table { title, rows, .. } => {
            if let Some(t) = title.as_ref().filter(|t| !t.is_empty()) {
                line(out, &t.text);
            }
            for r in rows {
                line(out, &r.iter().map(|c| c.text.text.as_str()).collect::<Vec<_>>().join(" | "));
            }
        }
        RichBlock::Buttons { buttons, .. } => line(out, &buttons.iter().map(|b| format!("[{}]", b.text)).collect::<Vec<_>>().join(" ")),
        RichBlock::File { name, caption, .. } => {
            let label = name.clone().unwrap_or_else(|| "file".into());
            line(out, &format!("📎 {label}"));
            if let Some(c) = caption.as_ref().filter(|c| !c.is_empty()) {
                line(out, &c.text);
            }
        }
        RichBlock::Photo { caption, .. } => {
            line(out, "🖼 Photo");
            if let Some(c) = caption.as_ref().filter(|c| !c.is_empty()) {
                line(out, &c.text);
            }
        }
        RichBlock::Divider => line(out, "———"),
        RichBlock::Details { title, blocks, .. } => {
            line(out, &format!("▸ {}", title.text));
            for sub in blocks {
                block_text(sub, level + 1, out);
            }
        }
        RichBlock::Math { source } => line(out, source),
        RichBlock::Media { kind, caption } => {
            line(out, &format!("[{kind}]"));
            if let Some(c) = caption.as_ref().filter(|c| !c.is_empty()) {
                line(out, &c.text);
            }
        }
        RichBlock::Unsupported { .. } => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(t: &str) -> RichSpan {
        RichSpan::plain(t)
    }

    fn sample() -> RichDoc {
        RichDoc {
            rtl: false,
            blocks: vec![
                RichBlock::Heading { level: 1, text: p("Plan") },
                RichBlock::List {
                    ordered: true,
                    start: Some(3),
                    items: vec![
                        RichListItem { text: p("one"), ..Default::default() },
                        RichListItem { text: p("two"), blocks: vec![RichBlock::List { ordered: false, start: None, items: vec![RichListItem { text: p("done"), checkbox: true, checked: true, blocks: vec![] }] }], ..Default::default() },
                    ],
                },
                RichBlock::Table { title: None, bordered: true, striped: false, rows: vec![vec![RichCell { text: p("a"), header: true, align: String::new(), colspan: 1, rowspan: 1 }, RichCell { text: p("b"), header: true, align: "right".into(), colspan: 1, rowspan: 1 }]] },
                RichBlock::Buttons { align: String::new(), buttons: vec![RichButton { text: "Site".into(), kind: "url".into(), value: Some("https://example.com".into()), style: "primary".into() }] },
            ],
        }
    }

    #[test]
    fn plain_text_fallback() {
        assert_eq!(sample().plain_text(), "Plan\n3. one\n4. two\n  ☑ done\na | b\n[Site]");
    }

    #[test]
    fn json_shape_is_stable() {
        let json = serde_json::to_value(&sample()).unwrap();
        assert_eq!(json["blocks"][0]["type"], "heading");
        assert_eq!(json["blocks"][1]["items"][1]["blocks"][0]["items"][0]["checked"], true);
        let back: RichDoc = serde_json::from_value(json).unwrap();
        assert_eq!(back, sample());
        // The UI may leave optional fields out.
        let small: RichDoc = serde_json::from_str(r#"{"blocks":[{"type":"table","rows":[[{"text":{"text":"x"}}]]},{"type":"divider"}]}"#).unwrap();
        assert!(matches!(&small.blocks[0], RichBlock::Table { rows, .. } if rows[0][0].colspan == 1));
    }

    #[test]
    fn accepts_what_the_editor_sends() {
        // Captured from the rich message editor (app/ui/richtext.js).
        let doc: RichDoc = serde_json::from_str(
            r#"{"blocks":[{"type":"paragraph","text":{"text":"First para bold","entities":[{"kind":"bold","offset":11,"length":4}]}},{"type":"list","ordered":false,"items":[{"text":{"text":"Milk","entities":[]},"checkbox":false,"checked":false,"blocks":[]}]},{"type":"table","bordered":true,"striped":false,"rows":[[{"text":{"text":"Name","entities":[]},"header":true,"align":"","colspan":1,"rowspan":1}]]},{"type":"buttons","align":"","buttons":[{"text":"Site","kind":"url","value":"https://example.com","style":""}]},{"type":"file","document_id":"","name":"a.pdf","size":3,"caption":null,"upload":"C:/staged/a.pdf"},{"type":"details","title":{"text":"More","entities":[]},"open":false,"blocks":[{"type":"paragraph","text":{"text":"x","entities":[]}}]},{"type":"pre","language":"rust","text":"fn a() {}"},{"type":"quote","text":{"text":"q","entities":[]},"collapsed":true},{"type":"heading","level":2,"text":{"text":"H","entities":[]}},{"type":"divider"}],"rtl":false}"#,
        )
        .unwrap();
        assert_eq!(doc.blocks.len(), 10);
        assert!(doc.validate_outgoing().is_ok());
    }

    #[test]
    fn outgoing_checks() {
        assert!(sample().validate_outgoing().is_ok());
        let mut d = sample();
        d.blocks.push(RichBlock::Buttons { align: String::new(), buttons: vec![RichButton { text: "x".into(), kind: "callback".into(), value: None, style: String::new() }] });
        assert!(d.validate_outgoing().unwrap_err().contains("only link and copy"));
        let bad_link = RichDoc { rtl: false, blocks: vec![RichBlock::Buttons { align: String::new(), buttons: vec![RichButton { text: "x".into(), kind: "url".into(), value: Some("javascript:alert(1)".into()), style: String::new() }] }] };
        assert!(bad_link.validate_outgoing().is_err());
        assert!(RichDoc::default().validate_outgoing().is_err());
        let deep = (0..6).fold(RichBlock::Paragraph { text: p("x") }, |inner, _| RichBlock::Details { title: p("t"), open: false, blocks: vec![inner] });
        assert!(RichDoc { rtl: false, blocks: vec![deep] }.validate_outgoing().unwrap_err().contains("nested"));
        let no_file = RichDoc { rtl: false, blocks: vec![RichBlock::File { document_id: String::new(), name: None, size: None, mime: None, caption: None, upload: None }] };
        assert!(no_file.validate_outgoing().is_err());
    }
}

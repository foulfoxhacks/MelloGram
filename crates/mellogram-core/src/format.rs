//! Message formatting, the way Telegram Desktop's composer accepts it:
//! `**bold**`, `__italic__`, `~~strike~~`, `||spoiler||`, `` `code` ``,
//! ```` ```pre``` ```` (optional language on the first line) and
//! `[text](https://url)`. Single `*` and `_` are left alone, so snake_case
//! and file names never turn italic. Offsets and lengths are UTF-16 code
//! units, as the Telegram API counts them.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EntityKind {
    Bold,
    Italic,
    Underline,
    Strike,
    Spoiler,
    Code,
    Pre,
    TextUrl,
    Url,
    Mention,
    MentionName,
    Hashtag,
    Cashtag,
    BotCommand,
    Email,
    Phone,
    Blockquote,
    CustomEmoji,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextEntity {
    pub kind: EntityKind,
    /// UTF-16 offset.
    pub offset: u32,
    /// UTF-16 length.
    pub length: u32,
    /// Link target (`TextUrl`), language (`Pre`) or user id (`MentionName`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra: Option<String>,
}

fn utf16_len(s: &str) -> u32 {
    s.encode_utf16().count() as u32
}

const PAIRS: &[(&str, EntityKind)] = &[
    ("**", EntityKind::Bold),
    ("__", EntityKind::Italic),
    ("~~", EntityKind::Strike),
    ("||", EntityKind::Spoiler),
];

/// Only http(s), tg and mailto links are turned into entities.
fn safe_link(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("tg://") || lower.starts_with("mailto:"))
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
        && url.len() <= 2048
}

/// Parses the markers into plain text plus entities. Text without markers
/// comes back unchanged with no entities. Unclosed markers stay literal.
pub fn parse(input: &str) -> (String, Vec<TextEntity>) {
    let mut out = String::with_capacity(input.len());
    let mut entities = Vec::new();
    let mut open: Vec<(usize, u32)> = Vec::new(); // (index in PAIRS, utf16 start)
    let mut i = 0;
    let bytes = input.as_bytes();
    while i < input.len() {
        let rest = &input[i..];
        // ```pre``` blocks: contents are literal.
        if let Some(after) = rest.strip_prefix("```") {
            if let Some(end) = after.find("```") {
                let body = &after[..end];
                let (lang, code) = match body.split_once('\n') {
                    Some((l, c)) if !l.is_empty() && l.len() <= 32 && l.bytes().all(|b| b.is_ascii_alphanumeric() || b"+#-_.".contains(&b)) => (Some(l.to_owned()), c),
                    _ => (None, body.strip_prefix('\n').unwrap_or(body)),
                };
                if !code.is_empty() {
                    let start = utf16_len(&out);
                    out.push_str(code);
                    entities.push(TextEntity { kind: EntityKind::Pre, offset: start, length: utf16_len(code), extra: lang });
                    i += 3 + end + 3;
                    continue;
                }
            }
        }
        // `code`: literal contents, no newlines.
        if bytes[i] == b'`' {
            if let Some(end) = rest[1..].find('`') {
                let code = &rest[1..1 + end];
                if !code.is_empty() && !code.contains('\n') {
                    let start = utf16_len(&out);
                    out.push_str(code);
                    entities.push(TextEntity { kind: EntityKind::Code, offset: start, length: utf16_len(code), extra: None });
                    i += end + 2;
                    continue;
                }
            }
        }
        // [text](url)
        if bytes[i] == b'[' {
            if let Some(close) = rest.find("](") {
                let label = &rest[1..close];
                if let Some(end) = rest[close + 2..].find(')') {
                    let url = &rest[close + 2..close + 2 + end];
                    if !label.is_empty() && !label.contains(['[', ']', '\n']) && safe_link(url) {
                        let start = utf16_len(&out);
                        out.push_str(label);
                        entities.push(TextEntity { kind: EntityKind::TextUrl, offset: start, length: utf16_len(label), extra: Some(url.to_owned()) });
                        i += close + 2 + end + 1;
                        continue;
                    }
                }
            }
        }
        if let Some(p) = PAIRS.iter().position(|(m, _)| rest.starts_with(m)) {
            if let Some(pos) = open.iter().rposition(|(k, _)| *k == p) {
                let (_, start) = open.remove(pos);
                let now = utf16_len(&out);
                if now > start {
                    entities.push(TextEntity { kind: PAIRS[p].1.clone(), offset: start, length: now - start, extra: None });
                } else {
                    out.push_str(PAIRS[p].0);
                    out.push_str(PAIRS[p].0);
                }
            } else if rest[2..].contains(PAIRS[p].0) {
                open.push((p, utf16_len(&out)));
            } else {
                out.push_str(PAIRS[p].0);
            }
            i += 2;
            continue;
        }
        let ch = rest.chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    entities.sort_by_key(|e| (e.offset, std::cmp::Reverse(e.length)));
    (out, entities)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(s: &str) -> (String, Vec<(EntityKind, u32, u32)>) {
        let (t, e) = parse(s);
        (t, e.into_iter().map(|e| (e.kind, e.offset, e.length)).collect())
    }

    #[test]
    fn plain_text_is_untouched() {
        assert_eq!(parse("snake_case and a*b and file_name_v2.txt"), ("snake_case and a*b and file_name_v2.txt".into(), vec![]));
    }

    #[test]
    fn basic_markers() {
        assert_eq!(kinds("say **hi** now"), ("say hi now".into(), vec![(EntityKind::Bold, 4, 2)]));
        assert_eq!(kinds("__it__ ~~st~~ ||sp||"), ("it st sp".into(), vec![(EntityKind::Italic, 0, 2), (EntityKind::Strike, 3, 2), (EntityKind::Spoiler, 6, 2)]));
        assert_eq!(kinds("**bold __both__**"), ("bold both".into(), vec![(EntityKind::Bold, 0, 9), (EntityKind::Italic, 5, 4)]));
    }

    #[test]
    fn code_is_literal_and_offsets_are_utf16() {
        assert_eq!(kinds("🦀 `**x**`"), ("🦀 **x**".into(), vec![(EntityKind::Code, 3, 5)]));
        let (t, e) = parse("```rust\nfn main() {}\n```");
        assert_eq!(t, "fn main() {}\n");
        assert_eq!(e[0].kind, EntityKind::Pre);
        assert_eq!(e[0].extra.as_deref(), Some("rust"));
    }

    #[test]
    fn links_are_checked() {
        let (t, e) = parse("see [docs](https://example.com/a) ok");
        assert_eq!(t, "see docs ok");
        assert_eq!(e[0].extra.as_deref(), Some("https://example.com/a"));
        assert_eq!(parse("[x](javascript:alert(1))").1, vec![]);
    }

    #[test]
    fn never_panics_and_entities_stay_in_bounds() {
        // Deterministic pseudo-random strings built from marker fragments,
        // multi-byte characters and plain text.
        const PIECES: &[&str] = &["**", "__", "~~", "||", "`", "```", "[", "](", ")", "https://x.io", "\n", "🦀", "é", "a", " ", "_", "*", "javascript:", "rust\n", "中"];
        let mut seed: u64 = 0x9E37_79B9_7F4A_7C15;
        for _ in 0..20_000 {
            let mut s = String::new();
            for _ in 0..(seed % 24) {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                s.push_str(PIECES[(seed % PIECES.len() as u64) as usize]);
            }
            let (text, ents) = parse(&s);
            let len = text.encode_utf16().count() as u32;
            for e in &ents {
                assert!(e.length > 0 && e.offset + e.length <= len, "{s:?} -> {e:?}");
                if e.kind == EntityKind::TextUrl {
                    assert!(safe_link(e.extra.as_deref().unwrap_or("")));
                }
            }
        }
    }

    #[test]
    fn unclosed_markers_stay_literal() {
        assert_eq!(parse("2 ** 3 and ||open"), ("2 ** 3 and ||open".into(), vec![]));
    }
}

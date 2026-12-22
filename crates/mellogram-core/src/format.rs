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

/// Characters a backslash makes literal (`\*\*` stays `**`).
const ESCAPABLE: &[u8] = b"*_~|+`[]>!\\";

/// `++` only opens before a non-space and not right after a letter, digit or
/// `+`, and only closes after a non-space and not before one, so `C++` and
/// `a ++ b` stay as typed.
fn underline_can_open(before: Option<char>, after: Option<char>) -> bool {
    !before.is_some_and(|c| c.is_alphanumeric() || c == '+') && after.is_some_and(|c| !c.is_whitespace() && c != '+')
}
fn underline_can_close(before: Option<char>, after: Option<char>) -> bool {
    before.is_some_and(|c| !c.is_whitespace()) && !after.is_some_and(|c| c.is_alphanumeric() || c == '+')
}

/// `![👍](tg://emoji?id=5368324170671202286)` (the Bot API spelling).
fn custom_emoji_id(url: &str) -> Option<&str> {
    let id = url.strip_prefix("tg://emoji?id=")?;
    (!id.is_empty() && id.len() <= 20 && id.bytes().all(|b| b.is_ascii_digit())).then_some(id)
}

/// The quote marker at the start of a line: `> ` (or a bare `>` ending the
/// line) for a quote, `>^ ` for one that starts collapsed (Telegram's
/// expandable quote). Returns (marker length, collapsed).
fn quote_marker(line: &str) -> Option<(usize, bool)> {
    if let Some(r) = line.strip_prefix(">^") {
        return match r.as_bytes().first() {
            Some(b' ') => Some((3, true)),
            None | Some(b'\n') => Some((2, true)),
            _ => None,
        };
    }
    let r = line.strip_prefix('>')?;
    match r.as_bytes().first() {
        Some(b' ') => Some((2, false)),
        None | Some(b'\n') => Some((1, false)),
        _ => None,
    }
}

/// Parses the markers into plain text plus entities. Text without markers
/// comes back unchanged with no entities. Unclosed markers stay literal.
///
/// Besides the Telegram Desktop markers this understands `++underline++`,
/// `> quote` lines (`>^ ` for an expandable quote), custom emoji written as
/// `![👍](tg://emoji?id=…)` and backslash escapes (`\*\*`), which is what
/// [`to_markup`] writes, so formatting survives a round trip through a plain
/// text field.
pub fn parse(input: &str) -> (String, Vec<TextEntity>) {
    let (out, mut entities) = parse_inner(input, true);
    entities.sort_by_key(|e| (e.offset, std::cmp::Reverse(e.length)));
    (out, entities)
}

fn shifted(base: u32, list: Vec<TextEntity>) -> impl Iterator<Item = TextEntity> {
    list.into_iter().map(move |mut e| {
        e.offset += base;
        e
    })
}

fn parse_inner(input: &str, allow_quote: bool) -> (String, Vec<TextEntity>) {
    let mut out = String::with_capacity(input.len());
    let mut entities = Vec::new();
    let mut open: Vec<(usize, u32)> = Vec::new(); // (index in PAIRS, utf16 start)
    let mut i = 0;
    let bytes = input.as_bytes();
    while i < input.len() {
        let rest = &input[i..];
        let line_start = i == 0 || bytes[i - 1] == b'\n';
        // > quote lines, grouped while each line starts with a marker.
        if allow_quote && line_start {
            if let Some((_, collapsed)) = quote_marker(rest) {
                let mut body = String::new();
                let mut j = i;
                let mut first = true;
                while j < input.len() {
                    let line_end = input[j..].find('\n').map_or(input.len(), |n| j + n);
                    let Some((len, c)) = quote_marker(&input[j..]) else { break };
                    if c && !first {
                        break; // a new collapsed quote starts here
                    }
                    if !first {
                        body.push('\n');
                    }
                    body.push_str(&input[(j + len).min(line_end)..line_end]);
                    first = false;
                    j = line_end;
                    if j < input.len() && quote_marker(&input[j + 1..]).is_some_and(|(_, c)| !c) {
                        j += 1; // the newline joins two quote lines
                    } else {
                        break;
                    }
                }
                let (text, inner) = parse_inner(&body, false);
                // A marker with nothing after it is just a `>`.
                if !text.is_empty() {
                    let start = utf16_len(&out);
                    out.push_str(&text);
                    entities.push(TextEntity { kind: EntityKind::Blockquote, offset: start, length: utf16_len(&text), extra: collapsed.then(|| "collapsed".to_owned()) });
                    entities.extend(shifted(start, inner));
                    i = j;
                    continue;
                }
            }
        }
        // \x: x is literal.
        if bytes[i] == b'\\' && bytes.get(i + 1).is_some_and(|b| ESCAPABLE.contains(b)) {
            out.push(bytes[i + 1] as char);
            i += 2;
            continue;
        }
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
        // ![alt](tg://emoji?id=…)
        if rest.starts_with("![") {
            if let Some(close) = rest.find("](") {
                let alt = &rest[2..close];
                if let Some(end) = rest[close + 2..].find(')') {
                    let url = &rest[close + 2..close + 2 + end];
                    if let Some(id) = custom_emoji_id(url).filter(|_| !alt.is_empty() && alt.chars().count() <= 8 && !alt.contains(['[', ']', '\n'])) {
                        let start = utf16_len(&out);
                        out.push_str(alt);
                        entities.push(TextEntity { kind: EntityKind::CustomEmoji, offset: start, length: utf16_len(alt), extra: Some(id.to_owned()) });
                        i += close + 2 + end + 1;
                        continue;
                    }
                }
            }
        }
        // [text](url); the text may carry formatting of its own.
        if bytes[i] == b'[' {
            if let Some(close) = rest.find("](") {
                let label = &rest[1..close];
                if let Some(end) = rest[close + 2..].find(')') {
                    let url = &rest[close + 2..close + 2 + end];
                    if !label.is_empty() && !label.contains(['[', ']', '\n']) && safe_link(url) {
                        let (text, inner) = parse_inner(label, false);
                        if !text.is_empty() {
                            let start = utf16_len(&out);
                            out.push_str(&text);
                            entities.push(TextEntity { kind: EntityKind::TextUrl, offset: start, length: utf16_len(&text), extra: Some(url.to_owned()) });
                            entities.extend(shifted(start, inner));
                            i += close + 2 + end + 1;
                            continue;
                        }
                    }
                }
            }
        }
        // ++underline++ (with the flanking rules above).
        if rest.starts_with("++") {
            let before = input[..i].chars().next_back();
            let after = rest[2..].chars().next();
            let opened = open.iter().rposition(|(k, _)| *k == usize::MAX);
            if let Some(pos) = opened.filter(|_| underline_can_close(before, after)) {
                let (_, start) = open.remove(pos);
                let now = utf16_len(&out);
                entities.push(TextEntity { kind: EntityKind::Underline, offset: start, length: now - start, extra: None });
                i += 2;
                continue;
            }
            if underline_can_open(before, after) && rest[2..].contains("++") {
                open.push((usize::MAX, utf16_len(&out)));
                i += 2;
                continue;
            }
            out.push_str("++");
            i += 2;
            continue;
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
    (out, entities)
}

// ---- the other way: entities back to markers ----------------------------------------

/// Byte index in `text` of a UTF-16 offset (clamped to a char boundary).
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

fn pair_marker(kind: &EntityKind) -> Option<&'static str> {
    Some(match kind {
        EntityKind::Bold => "**",
        EntityKind::Italic => "__",
        EntityKind::Strike => "~~",
        EntityKind::Spoiler => "||",
        EntityKind::Underline => "++",
        _ => return None,
    })
}

/// Writes text and entities as the markers [`parse`] reads back. Formatting
/// that markers cannot express (a quote that does not cover whole lines,
/// code containing a backtick, mentions by id) is left out, never garbled.
pub fn to_markup(text: &str, entities: &[TextEntity]) -> String {
    // (byte position, rank, sort key, marker). Rank orders inserts at one
    // spot: closers (0) before quote prefixes (1) before openers (2); among
    // closers the inner (shorter) one first, among openers the outer first.
    let mut at: Vec<(usize, u8, i64, String)> = Vec::new();
    // Byte ranges whose text is literal (code, pre, emoji alt, link labels are not).
    let mut literal: Vec<(usize, usize)> = Vec::new();
    let len16 = utf16_len(text);
    // Quotes that can be written (whole lines), as byte ranges; the quoted
    // text runs from just after the line break to the end of its last line.
    let quotes: Vec<(usize, usize)> = entities
        .iter()
        .filter(|e| e.kind == EntityKind::Blockquote && e.length > 0 && e.offset < len16)
        .filter_map(|e| {
            let (a, b) = (byte_at(text, e.offset), byte_at(text, (e.offset + e.length).min(len16)));
            let b = if b > a && text[..b].ends_with('\n') { b - 1 } else { b };
            let ok = a < b && (a == 0 || text.as_bytes()[a - 1] == b'\n') && (b == text.len() || text.as_bytes()[b] == b'\n');
            ok.then_some((a, b))
        })
        .collect();
    for e in entities {
        if e.length == 0 || e.offset >= len16 {
            continue;
        }
        let end16 = (e.offset + e.length).min(len16);
        let (a, b) = (byte_at(text, e.offset), byte_at(text, end16));
        if a >= b {
            continue;
        }
        let span = (b - a) as i64;
        let body = &text[a..b];
        if let Some(m) = pair_marker(&e.kind) {
            // `++` must meet its flanking rules or it would read as literal,
            // so surrounding spaces move outside it.
            let (a, b) = if e.kind == EntityKind::Underline {
                let (a, b) = (a + (body.len() - body.trim_start().len()), b - (body.len() - body.trim_end().len()));
                if a >= b || !underline_can_open(text[..a].chars().next_back(), text[a..].chars().next()) || !underline_can_close(text[..b].chars().next_back(), text[b..].chars().next()) {
                    continue;
                }
                (a, b)
            } else {
                (a, b)
            };
            // A closer may not sit where a quote line starts (it would hide
            // the `>`): end the pair before the line break instead.
            let b = if b > a + 1 && quotes.iter().any(|&(qa, _)| qa == b) && text.as_bytes()[b - 1] == b'\n' { b - 1 } else { b };
            // A marker pair may not straddle a quote's edge: split it there.
            let mut cuts: Vec<usize> = quotes.iter().flat_map(|&(qa, qb)| [qa, qb]).filter(|&c| c > a && c < b).collect();
            cuts.sort_unstable();
            cuts.dedup();
            let mut from = a;
            for to in cuts.into_iter().chain(std::iter::once(b)) {
                // A piece after a quote starts on the next line: anything
                // written at the end of the quote's last line is quoted.
                if quotes.iter().any(|&(_, qb)| qb == from) && text.as_bytes().get(from) == Some(&b'\n') {
                    from += 1;
                }
                if to > from {
                    let span = (to - from) as i64;
                    at.push((from, 2, -(span * 2 + 1), m.to_owned()));
                    at.push((to, 0, span * 2 + 1, m.to_owned()));
                }
                from = to;
            }
            continue;
        }
        let crosses_quote = quotes.iter().any(|&(qa, qb)| (a < qa && b > qa) || (a < qb && b > qb));
        if crosses_quote && e.kind != EntityKind::Blockquote {
            continue;
        }
        match e.kind {
            EntityKind::Code if !body.contains(['`', '\n']) => {
                at.push((a, 2, -(span * 2), "`".into()));
                at.push((b, 0, span * 2, "`".into()));
                literal.push((a, b));
            }
            EntityKind::Pre | EntityKind::Code if !body.contains("```") => {
                let lang = e.extra.as_deref().filter(|l| !l.is_empty() && l.len() <= 32 && l.bytes().all(|b| b.is_ascii_alphanumeric() || b"+#-_.".contains(&b)));
                // Without a language the first line must not look like one.
                let head = match lang {
                    Some(l) => format!("```{l}\n"),
                    None => "```\n".into(),
                };
                at.push((a, 2, -(span * 2), head));
                at.push((b, 0, span * 2, "```".into()));
                literal.push((a, b));
            }
            EntityKind::TextUrl if e.extra.as_deref().is_some_and(|u| safe_link(u) && !u.contains(')')) && !body.contains(['[', ']', '\n']) => {
                at.push((a, 2, -(span * 2), "[".into()));
                at.push((b, 0, span * 2, format!("]({})", e.extra.as_deref().unwrap_or_default())));
            }
            EntityKind::CustomEmoji if e.extra.as_deref().is_some_and(|id| custom_emoji_id(&format!("tg://emoji?id={id}")).is_some()) && body.chars().count() <= 8 && !body.contains(['[', ']', '\n']) => {
                at.push((a, 2, -(span * 2), "![".into()));
                at.push((b, 0, span * 2, format!("](tg://emoji?id={})", e.extra.as_deref().unwrap_or_default())));
                literal.push((a, b));
            }
            EntityKind::Blockquote => {
                // Whole lines only; a trailing newline stays outside.
                let b = if text[..b].ends_with('\n') { b - 1 } else { b };
                let starts_line = a == 0 || text.as_bytes()[a - 1] == b'\n';
                let ends_line = b == text.len() || text.as_bytes()[b] == b'\n';
                if !starts_line || !ends_line || a >= b {
                    continue;
                }
                let collapsed = e.extra.as_deref() == Some("collapsed");
                at.push((a, 1, 0, if collapsed { ">^ " } else { "> " }.into()));
                for (n, _) in text[a..b].match_indices('\n') {
                    at.push((a + n + 1, 0, i64::MIN, "> ".into()));
                }
            }
            _ => {}
        }
    }
    at.sort_by(|x, y| x.0.cmp(&y.0).then(x.1.cmp(&y.1)).then(x.2.cmp(&y.2)));
    let in_literal = |i: usize| literal.iter().any(|&(a, b)| i >= a && i < b);
    let mut out = String::with_capacity(text.len() + at.len() * 3);
    let mut next = 0;
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    for (k, &(i, c)) in chars.iter().enumerate() {
        while next < at.len() && at[next].0 <= i {
            out.push_str(&at[next].3);
            next += 1;
        }
        let cursor = i + c.len_utf8();
        if in_literal(i) {
            out.push(c);
            continue;
        }
        let prev = if k > 0 { Some(chars[k - 1].1) } else { None };
        let following = chars.get(k + 1).map(|x| x.1);
        let line_start = i == 0 || text.as_bytes()[i - 1] == b'\n';
        // A marker written right next to this character (one that was
        // inserted at this spot or just after it).
        let touches_marker = |ch: char| {
            at.iter().any(|m| (m.0 == i && m.3.ends_with(ch)) || (m.0 == cursor && m.3.starts_with(ch)))
        };
        let escape = match c {
            '`' | '[' | ']' => true,
            '*' | '_' | '~' | '|' | '+' => prev == Some(c) || following == Some(c) || touches_marker(c),
            '>' => line_start && quote_marker(&text[i..]).is_some(),
            '!' => following == Some('['),
            // Before an escapable character, or before a marker (they all start with one).
            '\\' => following.is_some_and(|f| f.is_ascii() && ESCAPABLE.contains(&(f as u8))) || at.iter().any(|m| m.0 == cursor),
            _ => false,
        };
        if escape {
            out.push('\\');
        }
        out.push(c);
    }
    while next < at.len() {
        out.push_str(&at[next].3);
        next += 1;
    }
    out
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

    fn ent(kind: EntityKind, offset: u32, length: u32, extra: Option<&str>) -> TextEntity {
        TextEntity { kind, offset, length, extra: extra.map(str::to_owned) }
    }

    #[test]
    fn underline_needs_flanking() {
        assert_eq!(kinds("a ++b c++ d"), ("a b c d".into(), vec![(EntityKind::Underline, 2, 3)]));
        assert_eq!(parse("C++ and C++").1, vec![]);
        assert_eq!(parse("x ++ y ++ z").1, vec![]);
    }

    #[test]
    fn quotes_and_collapsed_quotes() {
        let (t, e) = parse("hi\n> one **b**\n> two\nafter");
        assert_eq!(t, "hi\none b\ntwo\nafter");
        assert_eq!(e, vec![ent(EntityKind::Blockquote, 3, 9, None), ent(EntityKind::Bold, 7, 1, None)]);
        let (t, e) = parse(">^ long\n> more");
        assert_eq!(t, "long\nmore");
        assert_eq!(e, vec![ent(EntityKind::Blockquote, 0, 9, Some("collapsed"))]);
        // Not quotes: no space after the marker, or not at a line start.
        assert_eq!(parse(">.< and a > b").1, vec![]);
        assert_eq!(parse(">").0, ">");
    }

    #[test]
    fn custom_emoji_and_escapes() {
        let (t, e) = parse("ok ![👍](tg://emoji?id=5368324170671202286)");
        assert_eq!(t, "ok 👍");
        assert_eq!(e, vec![ent(EntityKind::CustomEmoji, 3, 2, Some("5368324170671202286"))]);
        assert!(parse("![x](tg://emoji?id=abc)").1.iter().all(|e| e.kind != EntityKind::CustomEmoji));
        assert_eq!(parse(r"\*\*not bold\*\* \`x\` \\ C:\Users"), (r"**not bold** `x` \ C:\Users".into(), vec![]));
    }

    #[test]
    fn link_labels_keep_their_formatting() {
        let (t, e) = parse("[**big** link](https://x.io)");
        assert_eq!(t, "big link");
        assert_eq!(e, vec![ent(EntityKind::TextUrl, 0, 8, Some("https://x.io")), ent(EntityKind::Bold, 0, 3, None)]);
    }

    #[test]
    fn markup_round_trips_by_hand() {
        let cases: Vec<(&str, Vec<TextEntity>)> = vec![
            ("plain snake_case a*b", vec![]),
            ("2 ** 3 `x` [y] > z", vec![]),
            ("> not a quote\nC++", vec![]),
            ("bold and under", vec![ent(EntityKind::Bold, 0, 4, None), ent(EntityKind::Underline, 9, 5, None)]),
            ("*x* and ~~", vec![ent(EntityKind::Bold, 0, 3, None), ent(EntityKind::Italic, 8, 2, None)]),
            ("a\\ b", vec![ent(EntityKind::Bold, 3, 1, None)]),
            ("quote\nline two\nout", vec![ent(EntityKind::Blockquote, 0, 14, Some("collapsed")), ent(EntityKind::Italic, 2, 6, None)]),
            ("fn x() {}\n", vec![ent(EntityKind::Pre, 0, 10, Some("rust"))]),
            ("see 🦀 here", vec![ent(EntityKind::CustomEmoji, 4, 2, Some("42")), ent(EntityKind::TextUrl, 0, 3, Some("https://e.x/a"))]),
            ("spoil\n> q", vec![ent(EntityKind::Spoiler, 0, 5, None)]),
        ];
        for (text, ents) in cases {
            let markup = to_markup(text, &ents);
            let (t, mut e) = parse(&markup);
            let mut want = ents.clone();
            want.sort_by_key(|e| (e.offset, std::cmp::Reverse(e.length)));
            e.sort_by_key(|e| (e.offset, std::cmp::Reverse(e.length)));
            assert_eq!((t.as_str(), e), (text, want), "markup was {markup:?}");
        }
    }

    #[test]
    fn markup_round_trips_fuzzed() {
        const PIECES: &[&str] = &["a", "b", " ", "*", "**", "_", "~", "|", "+", "`", "[", "]", "(", ")", "!", ">", "> ", "\\", "\n", "🦀", "é", "中", "^", "tg://", "x"];
        let kinds = [EntityKind::Bold, EntityKind::Italic, EntityKind::Strike, EntityKind::Spoiler, EntityKind::Code, EntityKind::TextUrl, EntityKind::Blockquote];
        let mut seed: u64 = 0x2545_F491_4F6C_DD1D;
        let mut rnd = |n: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % n.max(1)
        };
        for _ in 0..20_000 {
            let mut text = String::new();
            for _ in 0..rnd(16) + 1 {
                text.push_str(PIECES[rnd(PIECES.len() as u64) as usize]);
            }
            // UTF-16 boundaries of characters, and of lines.
            let mut bounds = vec![0u32];
            let mut n = 0u32;
            for c in text.chars() {
                n += c.len_utf16() as u32;
                bounds.push(n);
            }
            let mut ents: Vec<TextEntity> = Vec::new();
            for _ in 0..rnd(4) {
                let kind = kinds[rnd(kinds.len() as u64) as usize].clone();
                let a = bounds[rnd(bounds.len() as u64) as usize];
                let b = bounds[rnd(bounds.len() as u64) as usize];
                let (a, b) = (a.min(b), a.max(b));
                if a == b {
                    continue;
                }
                let e = TextEntity { kind: kind.clone(), offset: a, length: b - a, extra: match kind {
                    EntityKind::TextUrl => Some("https://e.x/p".into()),
                    _ => None,
                } };
                let body: String = text.encode_utf16().skip(a as usize).take((b - a) as usize).map(|u| u).collect::<Vec<u16>>().iter().map(|&u| char::from_u32(u32::from(u)).unwrap_or('?')).collect();
                let line_ok = |e: &TextEntity| {
                    let u: Vec<u16> = text.encode_utf16().collect();
                    let s = e.offset as usize;
                    let t = (e.offset + e.length) as usize;
                    (s == 0 || u[s - 1] == 10) && (t == u.len() || u[t] == 10) && u[t - 1] != 10
                };
                // Only generate what markers can express exactly.
                let ok = match kind {
                    EntityKind::Code => !body.contains(['`', '\n']),
                    EntityKind::TextUrl => !body.contains(['[', ']', '\n']),
                    EntityKind::Blockquote => line_ok(&e),
                    _ => true,
                };
                let overlaps = |x: &TextEntity, y: &TextEntity| x.offset < y.offset + y.length && y.offset < x.offset + x.length;
                let nests = |x: &TextEntity, y: &TextEntity| (x.offset >= y.offset && x.offset + x.length <= y.offset + y.length) || (y.offset >= x.offset && y.offset + y.length <= x.offset + x.length);
                let inside = |x: &TextEntity, q: &TextEntity| x.offset >= q.offset && x.offset + x.length <= q.offset + q.length;
                let touches = |x: &TextEntity, y: &TextEntity| x.offset <= y.offset + y.length && y.offset <= x.offset + x.length;
                let literal = |k: &EntityKind| matches!(k, EntityKind::Code);
                let clash = ents.iter().any(|o| {
                    (o.kind == e.kind && touches(o, &e))
                        || (overlaps(o, &e) && (literal(&o.kind) || literal(&e.kind)))
                        || (overlaps(o, &e) && (o.kind == EntityKind::TextUrl || e.kind == EntityKind::TextUrl) && !nests(o, &e))
                        || (o.kind == EntityKind::Blockquote && overlaps(o, &e) && !inside(&e, o))
                        || (e.kind == EntityKind::Blockquote && overlaps(o, &e) && !inside(o, &e))
                        || (o.kind == EntityKind::Blockquote && e.kind == EntityKind::Blockquote)
                        || (o.kind == EntityKind::Blockquote && e.offset + e.length == o.offset)
                        || (e.kind == EntityKind::Blockquote && o.offset + o.length == e.offset)
                        || (o.kind == EntityKind::TextUrl && e.kind == EntityKind::Blockquote && overlaps(o, &e))
                        || (e.kind == EntityKind::TextUrl && o.kind == EntityKind::Blockquote && overlaps(o, &e))
                });
                if ok && !clash {
                    ents.push(e);
                }
            }
            let markup = to_markup(&text, &ents);
            let (t, mut got) = parse(&markup);
            ents.sort_by_key(|e| (e.offset, std::cmp::Reverse(e.length), format!("{:?}", e.kind)));
            got.sort_by_key(|e| (e.offset, std::cmp::Reverse(e.length), format!("{:?}", e.kind)));
            assert_eq!((&t, &got), (&text, &ents), "markup was {markup:?}");
        }
    }
}

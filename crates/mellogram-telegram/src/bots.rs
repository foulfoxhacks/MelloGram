//! Bots beyond commands and callback buttons: mini apps (Telegram WebApps),
//! HTML5 games, login-URL buttons, attachment-menu bots, HTML widgets and
//! ephemeral ("invisible") bot messages, on the documented MTProto methods
//! of layer 233. Behaviour was studied from the public API documentation and
//! the official clients' observable behaviour; no client code was copied.
//!
//! Everything here only talks to Telegram. Showing a mini app, and keeping
//! its untrusted page away from MelloGram, is the app's job (see
//! `app/src-tauri/src/bots.rs`).

use std::collections::HashMap;
use std::io::Read as _;
use std::sync::{LazyLock, Mutex};

use grammers_client::tl;
use mellogram_core::model::{BotExtra, GameInfo, MessageButton, WidgetInfo};
use mellogram_core::IncomingMessage;
use serde::Serialize;

use crate::actions::{bad, peer_chat_id, random_id};
use crate::{parity, Result, Telegram};

/// Longest `start_param` Telegram accepts.
const MAX_START_PARAM: usize = 512;
/// Largest `web_app_data_send` payload (Telegram's limit is 4096 bytes).
const MAX_WEB_APP_DATA: usize = 4096;
/// Largest decoded widget HTML we hand to the UI.
const MAX_WIDGET_HTML: usize = 512 * 1024;

// ---- validation -------------------------------------------------------------------

/// The theme keys a mini app understands. Anything else is dropped.
const THEME_KEYS: &[&str] = &[
    "bg_color",
    "text_color",
    "hint_color",
    "link_color",
    "button_color",
    "button_text_color",
    "secondary_bg_color",
    "header_bg_color",
    "bottom_bar_bg_color",
    "accent_text_color",
    "section_bg_color",
    "section_header_text_color",
    "section_separator_color",
    "subtitle_text_color",
    "destructive_text_color",
];

fn is_hex_color(v: &str) -> bool {
    v.len() == 7 && v.starts_with('#') && v[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

/// Theme parameters as a JSON object of known keys and `#rrggbb` colours.
/// The UI computes them from its CSS variables; anything malformed is dropped
/// so the bot only ever receives colours.
pub fn sanitize_theme(json: &str) -> Option<String> {
    let map: serde_json::Map<String, serde_json::Value> = serde_json::from_str(json).ok()?;
    let clean: serde_json::Map<String, serde_json::Value> = map
        .into_iter()
        .filter(|(k, v)| THEME_KEYS.contains(&k.as_str()) && v.as_str().is_some_and(is_hex_color))
        .map(|(k, v)| (k, serde_json::Value::String(v.as_str().unwrap_or_default().to_ascii_lowercase())))
        .collect();
    (!clean.is_empty()).then(|| serde_json::Value::Object(clean).to_string())
}

/// A start parameter: Telegram allows `A-Z a-z 0-9 _ -`, up to 512 characters.
pub fn valid_start_param(p: &str) -> bool {
    p.len() <= MAX_START_PARAM && p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Mini app pages must be served over HTTPS. Telegram only ever hands out
/// https URLs; anything else is refused rather than loaded.
pub fn checked_web_app_url(url: &str) -> Result<String> {
    let url = url.trim();
    let rest = url.strip_prefix("https://").ok_or_else(|| bad("this mini app does not use a secure (https) address"))?;
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host = host.rsplit('@').next().unwrap_or_default();
    let host_only = host.split(':').next().unwrap_or_default().to_ascii_lowercase();
    if host_only.is_empty() || host_only == "localhost" || host_only.ends_with(".localhost") || host.contains(char::is_whitespace) {
        return Err(bad("this mini app address is not allowed"));
    }
    if url.len() > 16 * 1024 {
        return Err(bad("this mini app address is too long"));
    }
    Ok(url.to_owned())
}

fn valid_username(name: &str) -> bool {
    (4..=32).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') && name.as_bytes()[0].is_ascii_alphabetic()
}

fn valid_app_name(name: &str) -> bool {
    (1..=64).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

// ---- links -----------------------------------------------------------------------

/// A `t.me` / `tg:` link that opens a mini app or game.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum AppLink {
    /// `t.me/<bot>/<app>?startapp=<param>` (a named Mini App).
    Named { bot: String, app: String, start: Option<String>, compact: bool, fullscreen: bool },
    /// `t.me/<bot>?startapp[=<param>]` (the bot's main Mini App).
    Main { bot: String, start: Option<String>, compact: bool, fullscreen: bool },
    /// `t.me/<bot>?startattach[=<param>]` (an attachment-menu bot).
    Attach { bot: String, start: Option<String> },
}

/// Recognises mini app links. Returns None for every other link, so the
/// normal link handling can take over.
pub fn parse_app_link(link: &str) -> Option<AppLink> {
    let link = link.trim();
    let (path, query) = if let Some(rest) = link.strip_prefix("tg://resolve?").or_else(|| link.strip_prefix("tg:resolve?")) {
        (None, rest)
    } else {
        let rest = ["https://", "http://", ""].iter().find_map(|p| link.strip_prefix(p))?;
        let rest = ["www.", ""].iter().find_map(|p| rest.strip_prefix(p))?;
        let rest = ["t.me/", "telegram.me/", "telegram.dog/"].iter().find_map(|p| rest.strip_prefix(p))?;
        let rest = rest.split('#').next().unwrap_or_default();
        let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
        (Some(path), query)
    };
    let pairs: Vec<(&str, &str)> = query.split('&').filter(|kv| !kv.is_empty()).map(|kv| kv.split_once('=').unwrap_or((kv, ""))).collect();
    let get = |key: &str| pairs.iter().find(|(k, _)| *k == key).map(|(_, v)| *v);
    let (bot, app) = match path {
        Some(path) => {
            let parts: Vec<&str> = path.trim_end_matches('/').split('/').collect();
            match parts.as_slice() {
                [bot] => (bot.to_string(), None),
                [bot, app] => (bot.to_string(), Some(app.to_string())),
                _ => return None,
            }
        }
        None => (get("domain")?.to_owned(), get("appname").map(str::to_owned)),
    };
    if !valid_username(&bot) {
        return None;
    }
    let param = |key: &str| -> Option<Option<String>> {
        let v = get(key)?;
        Some((!v.is_empty() && valid_start_param(v)).then(|| v.to_owned()))
    };
    let mode = get("mode").unwrap_or_default();
    let (compact, fullscreen) = (mode == "compact", mode == "fullscreen");
    match app {
        Some(app) => {
            if !valid_app_name(&app) || app.bytes().all(|b| b.is_ascii_digit()) {
                return None; // t.me/<channel>/<post>
            }
            Some(AppLink::Named { bot, app, start: param("startapp").flatten(), compact, fullscreen })
        }
        None => {
            if let Some(start) = param("startapp") {
                Some(AppLink::Main { bot, start, compact, fullscreen })
            } else {
                param("startattach").map(|start| AppLink::Attach { bot, start })
            }
        }
    }
}

// ---- message decoration -------------------------------------------------------------

/// Addresses of `web_app` buttons in a reply keyboard, parallel to its rows.
pub fn keyboard_web_app_urls(k: &tl::types::ReplyKeyboardMarkup) -> Vec<Vec<Option<String>>> {
    let urls: Vec<Vec<Option<String>>> = k
        .rows
        .iter()
        .map(|tl::enums::KeyboardButtonRow::Row(r)| {
            r.buttons
                .iter()
                .map(|tl::enums::KeyboardButton::Button(b)| match &b.r#type {
                    tl::enums::ButtonType::SimpleWebView(w) => Some(w.url.clone()),
                    _ => None,
                })
                .collect()
        })
        .collect();
    // Most keyboards have none; keep the common case small on the wire.
    if urls.iter().flatten().all(Option::is_none) {
        Vec::new()
    } else {
        urls
    }
}

/// Widget payloads are bytes. They are decoded as gzip when they carry the
/// gzip magic, otherwise as UTF-8. Anything else is not shown.
pub fn decode_widget_payload(payload: &[u8]) -> Option<String> {
    let bytes = if payload.starts_with(&[0x1f, 0x8b]) {
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(payload).take(MAX_WIDGET_HTML as u64 + 1).read_to_end(&mut out).ok()?;
        out
    } else {
        payload.to_vec()
    };
    if bytes.is_empty() || bytes.len() > MAX_WIDGET_HTML {
        return None;
    }
    String::from_utf8(bytes).ok()
}

pub fn widget_info(w: &tl::types::MessageMediaWidget) -> WidgetInfo {
    WidgetInfo {
        width: w.width.clamp(0, 4096),
        height: w.height.clamp(0, 4096),
        html: decode_widget_payload(&w.payload),
        can_query: w.can_query,
        public_data: w.public_data.clone(),
        chat_data: w.chat_data.clone(),
    }
}

fn extra_from_media(media: Option<&tl::enums::MessageMedia>) -> Option<BotExtra> {
    match media? {
        tl::enums::MessageMedia::Game(g) => {
            let tl::enums::Game::Game(g) = &g.game;
            Some(BotExtra { game: Some(GameInfo { short_name: g.short_name.clone(), title: g.title.clone(), description: g.description.clone() }), ..Default::default() })
        }
        tl::enums::MessageMedia::Widget(w) => Some(BotExtra { widget: Some(widget_info(w)), ..Default::default() }),
        _ => None,
    }
}

/// Games and widgets on ordinary messages.
pub fn decorate(m: &grammers_client::message::Message, out: &mut IncomingMessage) {
    let tl::enums::Message::Message(raw) = &m.raw else { return };
    if let Some(extra) = extra_from_media(raw.media.as_ref()) {
        out.bot_extra = Some(extra);
    }
}

// ---- ephemeral ("invisible") bot messages ---------------------------------------------

/// Reply markup of recent ephemeral messages, so their callback buttons can be
/// pressed by row and column like ordinary ones (the data never leaves Rust).
static EPHEMERAL_MARKUP: LazyLock<Mutex<HashMap<(i64, i32), tl::types::ReplyInlineMarkup>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
const EPHEMERAL_CACHE: usize = 256;

/// An ephemeral bot message → a message the UI can show. Its id lives in its
/// own namespace (it can equal a real message id), so the UI keeps these apart
/// from the history.
pub fn convert_ephemeral(m: &tl::types::EphemeralMessage) -> IncomingMessage {
    let chat_id = m.peer_id.as_ref().map(peer_chat_id).unwrap_or_else(|| peer_chat_id(&m.from_id));
    let mut out = IncomingMessage {
        chat_id,
        id: m.id,
        sender_id: Some(peer_chat_id(&m.from_id)),
        text: m.message.clone(),
        date: i64::from(m.date),
        outgoing: m.out,
        has_media: m.media.is_some(),
        protected: m.noforwards,
        entities: m.entities.as_deref().map(parity::entities_from_tl).unwrap_or_default(),
        ..Default::default()
    };
    let mut extra = extra_from_media(m.media.as_ref()).unwrap_or_default();
    extra.ephemeral = true;
    out.bot_extra = Some(extra);
    if let Some(tl::enums::ReplyMarkup::ReplyInlineMarkup(k)) = &m.reply_markup {
        out.buttons = crate::actions::inline_buttons(k);
        let mut cache = EPHEMERAL_MARKUP.lock().unwrap();
        if cache.len() >= EPHEMERAL_CACHE {
            cache.clear();
        }
        cache.insert((chat_id, m.id), k.clone());
    }
    out
}

/// Bot updates the app reacts to.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum BotEvent {
    /// A bot sent (or edited) a message only you can see.
    Ephemeral { message: IncomingMessage },
    EphemeralDeleted { chat_id: i64, ids: Vec<i32> },
    /// The bot answered a mini app query (`answerWebAppQuery`): close it.
    WebViewResultSent { query_id: String },
    /// The attachment-menu bot list changed.
    AttachMenuChanged,
    /// A bot changed its menu button.
    MenuButtonChanged { bot_id: i64 },
}

pub fn event_from_raw(update: &tl::enums::Update) -> Option<BotEvent> {
    use tl::enums::Update as U;
    match update {
        U::NewEphemeralMessage(u) => {
            let tl::enums::EphemeralMessage::Message(m) = &u.message;
            Some(BotEvent::Ephemeral { message: convert_ephemeral(m) })
        }
        U::EditEphemeralMessage(u) => {
            let tl::enums::EphemeralMessage::Message(m) = &u.message;
            Some(BotEvent::Ephemeral { message: convert_ephemeral(m) })
        }
        U::DeleteEphemeralMessages(u) => Some(BotEvent::EphemeralDeleted { chat_id: peer_chat_id(&u.peer), ids: u.ids.clone() }),
        U::WebViewResultSent(u) => Some(BotEvent::WebViewResultSent { query_id: u.query_id.to_string() }),
        U::AttachMenuBots => Some(BotEvent::AttachMenuChanged),
        U::BotMenuButton(u) => Some(BotEvent::MenuButtonChanged { bot_id: u.bot_id }),
        _ => None,
    }
}

// ---- results -----------------------------------------------------------------------

/// A mini app ready to be shown.
#[derive(Debug, Clone, Serialize)]
pub struct WebApp {
    pub url: String,
    /// Set for apps opened with `requestWebView`: keep it alive with
    /// [`Telegram::prolong_web_view`] and close the app when the bot answers
    /// it. A string: it does not fit a JS number.
    pub query_id: Option<String>,
    pub fullscreen: bool,
    pub fullsize: bool,
}

fn web_app(r: tl::enums::WebViewResult) -> Result<WebApp> {
    let tl::enums::WebViewResult::Url(r) = r;
    Ok(WebApp { url: checked_web_app_url(&r.url)?, query_id: r.query_id.map(|q| q.to_string()), fullscreen: r.fullscreen, fullsize: r.fullsize })
}

#[derive(Debug, Clone, Serialize)]
pub struct MenuButton {
    pub text: String,
    pub url: String,
}

/// What a bot offers beyond commands.
#[derive(Debug, Clone, Default, Serialize)]
pub struct BotApps {
    pub bot_id: i64,
    pub name: String,
    pub username: Option<String>,
    /// A menu button that opens a mini app (otherwise it lists commands).
    pub menu_button: Option<MenuButton>,
    /// The bot has a main Mini App ("Open app" on its profile).
    pub has_main_app: bool,
    /// The bot can be added to the attachment menu.
    pub attach_menu: bool,
    pub attach_menu_enabled: bool,
    pub privacy_policy_url: Option<String>,
    /// The bot sends "only you can see this" welcome messages.
    pub has_welcome_messages: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct AttachMenuBot {
    pub bot_id: i64,
    pub name: String,
    pub request_write_access: bool,
    pub inactive: bool,
    pub in_attach_menu: bool,
    pub in_side_menu: bool,
    /// Where it can be opened: "same-bot", "bots", "users", "groups", "channels".
    pub peer_types: Vec<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BotAppInfo {
    pub bot_id: i64,
    pub short_name: String,
    pub title: String,
    pub description: String,
    /// The app asks to message you; ask the user before opening it.
    pub request_write_access: bool,
    /// Never opened before: show its description and ask first.
    pub inactive: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct HighScoreRow {
    pub position: i32,
    pub user_id: i64,
    pub name: String,
    pub score: i32,
}

/// What a login button asks for.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum UrlAuth {
    /// Show a consent dialog, then call `accept_url_auth`.
    Request {
        bot_id: i64,
        bot_name: String,
        bot_username: Option<String>,
        domain: String,
        request_write_access: bool,
        request_phone_number: bool,
        browser: Option<String>,
        platform: Option<String>,
        ip: Option<String>,
        region: Option<String>,
        /// Pick the code the website shows (anti-phishing); empty = none.
        match_codes: Vec<String>,
        verified_app_name: Option<String>,
    },
    /// Logged in: open this URL.
    Accepted { url: Option<String> },
    /// Telegram declined to log in; open the original URL as a normal link.
    Default { url: String },
}

fn url_auth(r: tl::enums::UrlAuthResult, original: &str) -> UrlAuth {
    match r {
        tl::enums::UrlAuthResult::Request(r) => {
            let (bot_id, bot_name, bot_username) = match &r.bot {
                tl::enums::User::User(u) => {
                    let name = [u.first_name.as_deref(), u.last_name.as_deref()].into_iter().flatten().collect::<Vec<_>>().join(" ");
                    (u.id, name, u.username.clone())
                }
                tl::enums::User::Empty(u) => (u.id, "a bot".into(), None),
            };
            UrlAuth::Request {
                bot_id,
                bot_name,
                bot_username,
                domain: r.domain,
                request_write_access: r.request_write_access,
                request_phone_number: r.request_phone_number,
                browser: r.browser,
                platform: r.platform,
                ip: r.ip,
                region: r.region,
                match_codes: r.match_codes.unwrap_or_default().into_iter().take(8).collect(),
                verified_app_name: r.verified_app_name,
            }
        }
        tl::enums::UrlAuthResult::Accepted(a) => UrlAuth::Accepted { url: a.url },
        tl::enums::UrlAuthResult::Default => UrlAuth::Default { url: original.to_owned() },
    }
}

fn user_name(u: &tl::enums::User) -> (i64, String, Option<String>) {
    match u {
        tl::enums::User::User(u) => {
            let name = [u.first_name.as_deref(), u.last_name.as_deref()].into_iter().flatten().collect::<Vec<_>>().join(" ");
            (u.id, name, u.username.clone())
        }
        tl::enums::User::Empty(u) => (u.id, String::new(), None),
    }
}

fn peer_type_name(t: &tl::enums::AttachMenuPeerType) -> &'static str {
    use tl::enums::AttachMenuPeerType as T;
    match t {
        T::SameBotPm => "same-bot",
        T::BotPm => "bots",
        T::Pm => "users",
        T::Chat => "groups",
        T::Broadcast => "channels",
    }
}

fn theme(theme: Option<&str>) -> Option<tl::enums::DataJson> {
    theme.and_then(sanitize_theme).map(|data| tl::types::DataJson { data }.into())
}

fn start(param: Option<&str>) -> Result<Option<String>> {
    match param.map(str::trim).filter(|p| !p.is_empty()) {
        Some(p) if valid_start_param(p) => Ok(Some(p.to_owned())),
        Some(_) => Err(bad("this link carries an invalid start parameter")),
        None => Ok(None),
    }
}

/// Where a mini app was opened from, for `messages.requestWebView`.
#[derive(Debug, Clone, Default)]
pub struct WebViewSource {
    /// Chat the app was opened in (the bot's own chat for buttons in it).
    pub chat_id: i64,
    pub bot_id: i64,
    pub url: Option<String>,
    pub start_param: Option<String>,
    pub from_bot_menu: bool,
    pub silent: bool,
    pub reply_to: Option<i32>,
}

fn reply_to(id: Option<i32>) -> Option<tl::enums::InputReplyTo> {
    id.map(|id| {
        tl::types::InputReplyToMessage {
            reply_to_msg_id: id,
            top_msg_id: None,
            reply_to_peer_id: None,
            quote_text: None,
            quote_entities: None,
            quote_offset: None,
            monoforum_peer_id: None,
            todo_item_id: None,
            poll_option: None,
            quote_rich: None,
        }
        .into()
    })
}

impl Telegram {
    async fn inline_button(&self, chat_id: i64, message_id: i32, row: usize, column: usize) -> Result<tl::enums::InlineButtonType> {
        let peer = self.peer_ref(chat_id).await?;
        let msg = self.client.get_messages_by_id(peer, &[message_id]).await?.into_iter().flatten().next().ok_or_else(|| bad("that message is gone"))?;
        match msg.reply_markup() {
            Some(tl::enums::ReplyMarkup::ReplyInlineMarkup(k)) => k
                .rows
                .into_iter()
                .nth(row)
                .and_then(|tl::enums::KeyboardInlineButtonRow::Row(r)| r.buttons.into_iter().nth(column))
                .map(|tl::enums::KeyboardInlineButton::Button(b)| b.r#type),
            _ => None,
        }
        .ok_or_else(|| bad("the bot changed this message; look at it again"))
    }

    /// The mini app behind an inline `web_app` button.
    pub async fn button_web_app_url(&self, chat_id: i64, message_id: i32, row: usize, column: usize) -> Result<String> {
        match self.inline_button(chat_id, message_id, row, column).await? {
            tl::enums::InlineButtonType::WebView(w) => checked_web_app_url(&w.url),
            _ => Err(bad("the bot changed this message; look at it again")),
        }
    }

    /// `messages.requestWebView`: inline `web_app` buttons, the menu button
    /// and attachment-menu bots.
    pub async fn request_web_view(&self, src: &WebViewSource, theme_json: Option<&str>, platform: &str) -> Result<WebApp> {
        let peer = self.peer_ref(src.chat_id).await?;
        let bot = self.input_user(src.bot_id).await?;
        let url = src.url.as_deref().map(checked_web_app_url).transpose()?;
        let call = tl::functions::messages::RequestWebView {
            from_bot_menu: src.from_bot_menu,
            silent: src.silent,
            compact: false,
            fullscreen: false,
            peer: peer.into(),
            bot,
            url,
            start_param: start(src.start_param.as_deref())?,
            theme_params: theme(theme_json),
            platform: platform.to_owned(),
            reply_to: reply_to(src.reply_to),
            send_as: None,
        };
        web_app(self.client.invoke(&call).await?)
    }

    /// `messages.requestSimpleWebView`: reply-keyboard `web_app` buttons and
    /// an inline bot's "switch to web view" button.
    pub async fn request_simple_web_view(&self, bot_id: i64, url: &str, from_switch_webview: bool, theme_json: Option<&str>, platform: &str) -> Result<WebApp> {
        let bot = self.input_user(bot_id).await?;
        let call = tl::functions::messages::RequestSimpleWebView {
            from_switch_webview,
            from_side_menu: false,
            compact: false,
            fullscreen: false,
            bot,
            url: Some(checked_web_app_url(url)?),
            start_param: None,
            theme_params: theme(theme_json),
            platform: platform.to_owned(),
        };
        web_app(self.client.invoke(&call).await?)
    }

    /// `messages.requestMainWebView`: the bot's main Mini App.
    pub async fn request_main_web_view(&self, chat_id: i64, bot_id: i64, start_param: Option<&str>, theme_json: Option<&str>, platform: &str) -> Result<WebApp> {
        let peer = self.peer_ref(chat_id).await?;
        let bot = self.input_user(bot_id).await?;
        let call = tl::functions::messages::RequestMainWebView {
            compact: false,
            fullscreen: false,
            peer: peer.into(),
            bot,
            start_param: start(start_param)?,
            theme_params: theme(theme_json),
            platform: platform.to_owned(),
        };
        web_app(self.client.invoke(&call).await?)
    }

    /// `messages.getBotApp`: a named Mini App, to show before opening it.
    pub async fn bot_app(&self, bot_id: i64, short_name: &str) -> Result<BotAppInfo> {
        if !valid_app_name(short_name) {
            return Err(bad("that is not a Mini App name"));
        }
        let bot = self.input_user(bot_id).await?;
        let app = tl::types::InputBotAppShortName { bot_id: bot, short_name: short_name.to_owned() }.into();
        let tl::enums::messages::BotApp::App(r) = self.client.invoke(&tl::functions::messages::GetBotApp { app, hash: 0 }).await?;
        let tl::enums::BotApp::App(app) = r.app else { return Err(bad("this Mini App is not available")) };
        Ok(BotAppInfo { bot_id, short_name: app.short_name, title: app.title, description: app.description, request_write_access: r.request_write_access, inactive: r.inactive })
    }

    /// `messages.requestAppWebView`: open a named Mini App.
    pub async fn request_app_web_view(&self, chat_id: i64, bot_id: i64, short_name: &str, start_param: Option<&str>, write_allowed: bool, theme_json: Option<&str>, platform: &str) -> Result<WebApp> {
        if !valid_app_name(short_name) {
            return Err(bad("that is not a Mini App name"));
        }
        let peer = self.peer_ref(chat_id).await?;
        let bot = self.input_user(bot_id).await?;
        let call = tl::functions::messages::RequestAppWebView {
            write_allowed,
            compact: false,
            fullscreen: false,
            peer: peer.into(),
            app: tl::types::InputBotAppShortName { bot_id: bot, short_name: short_name.to_owned() }.into(),
            start_param: start(start_param)?,
            theme_params: theme(theme_json),
            platform: platform.to_owned(),
        };
        web_app(self.client.invoke(&call).await?)
    }

    /// Keeps a `requestWebView` query alive. `false` once Telegram says the
    /// query is gone (the app should then stop prolonging).
    pub async fn prolong_web_view(&self, chat_id: i64, bot_id: i64, query_id: i64, silent: bool, reply: Option<i32>) -> Result<bool> {
        let peer = self.peer_ref(chat_id).await?;
        let bot = self.input_user(bot_id).await?;
        let call = tl::functions::messages::ProlongWebView { silent, peer: peer.into(), bot, query_id, reply_to: reply_to(reply), send_as: None };
        match self.client.invoke(&call).await {
            Ok(_) => Ok(true),
            Err(e) if e.is("QUERY_ID_INVALID") => Ok(false),
            Err(e) => Err(e.into()),
        }
    }

    /// `web_app_data_send` from an app opened by a keyboard button.
    pub async fn send_web_view_data(&self, bot_id: i64, button_text: &str, data: &str) -> Result<()> {
        if data.is_empty() || data.len() > MAX_WEB_APP_DATA {
            return Err(bad("the mini app sent too much data"));
        }
        let bot = self.input_user(bot_id).await?;
        self.apply(&tl::functions::messages::SendWebViewData { bot, random_id: random_id(), button_text: button_text.chars().take(256).collect(), data: data.to_owned() }).await?;
        Ok(())
    }

    /// `bots.invokeWebViewCustomMethod` (mini app cloud storage and custom
    /// bot methods). `params` must be a JSON value; the answer is JSON text.
    pub async fn invoke_web_view_method(&self, bot_id: i64, method: &str, params: &str) -> Result<String> {
        if method.is_empty() || method.len() > 64 || !method.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
            return Err(bad("invalid method"));
        }
        if params.len() > 64 * 1024 || serde_json::from_str::<serde_json::Value>(params).is_err() {
            return Err(bad("invalid parameters"));
        }
        let bot = self.input_user(bot_id).await?;
        let call = tl::functions::bots::InvokeWebViewCustomMethod { bot, custom_method: method.to_owned(), params: tl::types::DataJson { data: params.to_owned() }.into() };
        let tl::enums::DataJson::Json(r) = self.client.invoke(&call).await?;
        Ok(r.data)
    }

    /// Whether the bot may already message you (`web_app_request_write_access`).
    pub async fn bot_can_write(&self, bot_id: i64) -> Result<bool> {
        let bot = self.input_user(bot_id).await?;
        Ok(matches!(self.client.invoke(&tl::functions::bots::CanSendMessage { bot }).await?, tl::enums::Bool::BoolTrue))
    }

    /// Lets the bot message you. Only call after the user agreed.
    pub async fn allow_bot_write(&self, bot_id: i64) -> Result<()> {
        let bot = self.input_user(bot_id).await?;
        self.apply(&tl::functions::bots::AllowSendMessage { bot }).await?;
        Ok(())
    }

    /// Sends your own contact card to the bot (`web_app_request_phone`).
    /// Only call after the user agreed.
    pub async fn share_phone_with_bot(&self, bot_id: i64) -> Result<()> {
        let tl::enums::users::UserFull::Full(full) = self.client.invoke(&tl::functions::users::GetFullUser { id: tl::enums::InputUser::UserSelf }).await?;
        let me = full.users.iter().find_map(|u| match u {
            tl::enums::User::User(u) if u.is_self => Some(u.clone()),
            _ => None,
        });
        let me = me.ok_or_else(|| bad("could not read your own profile"))?;
        let phone = me.phone.clone().filter(|p| !p.is_empty()).ok_or_else(|| bad("your account has no phone number to share"))?;
        let peer = self.peer_ref(bot_id).await?;
        let media = tl::types::InputMediaContact { phone_number: phone, first_name: me.first_name.unwrap_or_default(), last_name: me.last_name.unwrap_or_default(), vcard: String::new() }.into();
        self.apply(&tl::functions::messages::SendMedia {
            silent: false,
            background: false,
            clear_draft: false,
            noforwards: false,
            update_stickersets_order: false,
            invert_media: false,
            allow_paid_floodskip: false,
            peer: peer.into(),
            reply_to: None,
            media,
            message: String::new(),
            random_id: random_id(),
            reply_markup: None,
            entities: None,
            schedule_date: None,
            schedule_repeat_period: None,
            send_as: None,
            quick_reply_shortcut: None,
            effect: None,
            allow_paid_stars: None,
            suggested_post: None,
        })
        .await?;
        Ok(())
    }

    /// Menu button, main app and attachment-menu details of a bot.
    pub async fn bot_apps(&self, bot_id: i64) -> Result<BotApps> {
        let id = self.input_user(bot_id).await?;
        let tl::enums::users::UserFull::Full(full) = self.client.invoke(&tl::functions::users::GetFullUser { id }).await?;
        self.remember(&full.users, &full.chats).await;
        let tl::enums::UserFull::Full(f) = full.full_user;
        let mut out = BotApps { bot_id, has_welcome_messages: false, ..Default::default() };
        if let Some(tl::enums::User::User(u)) = full.users.iter().find(|u| matches!(u, tl::enums::User::User(u) if u.id == f.id)) {
            let (_, name, username) = user_name(&tl::enums::User::User(u.clone()));
            out.name = name;
            out.username = username;
            out.has_main_app = u.bot_has_main_app;
            out.attach_menu = u.bot_attach_menu;
            out.attach_menu_enabled = u.attach_menu_enabled;
        }
        if let Some(tl::enums::BotInfo::Info(info)) = f.bot_info {
            if let Some(tl::enums::BotMenuButton::Button(b)) = info.menu_button {
                if checked_web_app_url(&b.url).is_ok() {
                    out.menu_button = Some(MenuButton { text: b.text, url: b.url });
                }
            }
            out.privacy_policy_url = info.privacy_policy_url.filter(|u| u.starts_with("https://"));
        }
        Ok(out)
    }

    /// Bots in your attachment menu.
    pub async fn attach_menu_bots(&self) -> Result<Vec<AttachMenuBot>> {
        let tl::enums::AttachMenuBots::Bots(r) = self.client.invoke(&tl::functions::messages::GetAttachMenuBots { hash: 0 }).await? else { return Ok(Vec::new()) };
        self.remember(&r.users, &[]).await;
        Ok(r
            .bots
            .into_iter()
            .map(|tl::enums::AttachMenuBot::Bot(b)| {
                let name = r.users.iter().map(user_name).find(|(id, ..)| *id == b.bot_id).map(|(_, n, _)| n).unwrap_or_else(|| b.short_name.clone());
                AttachMenuBot {
                    // Bot API style id (users are positive).
                    bot_id: b.bot_id,
                    name,
                    request_write_access: b.request_write_access,
                    inactive: b.inactive,
                    in_attach_menu: b.show_in_attach_menu,
                    in_side_menu: b.show_in_side_menu,
                    peer_types: b.peer_types.unwrap_or_default().iter().map(peer_type_name).collect(),
                }
            })
            .collect())
    }

    /// Adds a bot to (or removes it from) the attachment menu.
    pub async fn toggle_attach_menu(&self, bot_id: i64, enabled: bool, write_allowed: bool) -> Result<()> {
        let bot = self.input_user(bot_id).await?;
        self.client.invoke(&tl::functions::messages::ToggleBotInAttachMenu { write_allowed, bot, enabled: enabled.into() }).await?;
        Ok(())
    }

    // ---- games ----

    /// Presses a game button: the bot answers with the game's URL.
    pub async fn game_url(&self, chat_id: i64, message_id: i32, row: usize, column: usize) -> Result<String> {
        match self.inline_button(chat_id, message_id, row, column).await? {
            tl::enums::InlineButtonType::Game => {}
            _ => return Err(bad("the bot changed this message; look at it again")),
        }
        let peer = self.peer_ref(chat_id).await?;
        let answer = self.client.invoke(&tl::functions::messages::GetBotCallbackAnswer { game: true, peer: peer.into(), msg_id: message_id, data: None, password: None }).await;
        match answer {
            Ok(tl::enums::messages::BotCallbackAnswer::Answer(a)) => checked_web_app_url(&a.url.ok_or_else(|| bad("the bot did not send the game"))?),
            Err(e) if e.is("BOT_RESPONSE_TIMEOUT") => Err(bad("the bot did not answer")),
            Err(e) => Err(e.into()),
        }
    }

    /// High scores around you for the game in a message.
    pub async fn game_high_scores(&self, chat_id: i64, message_id: i32) -> Result<Vec<HighScoreRow>> {
        let peer = self.peer_ref(chat_id).await?;
        let call = tl::functions::messages::GetGameHighScores { peer: peer.into(), id: message_id, user_id: tl::enums::InputUser::UserSelf };
        let tl::enums::messages::HighScores::Scores(r) = self.client.invoke(&call).await?;
        let names: HashMap<i64, String> = r.users.iter().map(user_name).map(|(id, n, _)| (id, n)).collect();
        Ok(r
            .scores
            .into_iter()
            .take(100)
            .map(|tl::enums::HighScore::Score(s)| HighScoreRow { position: s.pos, user_id: s.user_id, name: names.get(&s.user_id).cloned().unwrap_or_default(), score: s.score })
            .collect())
    }

    // ---- login buttons ----

    async fn url_auth_button(&self, chat_id: i64, message_id: i32, row: usize, column: usize) -> Result<(i32, String)> {
        match self.inline_button(chat_id, message_id, row, column).await? {
            tl::enums::InlineButtonType::UrlAuth(u) => Ok((u.button_id, u.url)),
            _ => Err(bad("the bot changed this message; look at it again")),
        }
    }

    /// Presses a login button. Telegram either asks for consent, logs in
    /// right away, or tells us to open the URL as a plain link.
    pub async fn request_url_auth(&self, chat_id: i64, message_id: i32, row: usize, column: usize) -> Result<UrlAuth> {
        let (button_id, url) = self.url_auth_button(chat_id, message_id, row, column).await?;
        let peer = self.peer_ref(chat_id).await?;
        let call = tl::functions::messages::RequestUrlAuth { peer: Some(peer.into()), msg_id: Some(message_id), button_id: Some(button_id), url: None, in_app_origin: None };
        Ok(url_auth(self.client.invoke(&call).await?, &url))
    }

    /// Logs in after the user agreed in the consent dialog.
    #[allow(clippy::too_many_arguments)]
    pub async fn accept_url_auth(&self, chat_id: i64, message_id: i32, row: usize, column: usize, write_allowed: bool, share_phone: bool, match_code: Option<String>) -> Result<UrlAuth> {
        let (button_id, url) = self.url_auth_button(chat_id, message_id, row, column).await?;
        let peer = self.peer_ref(chat_id).await?;
        let call = tl::functions::messages::AcceptUrlAuth {
            write_allowed,
            share_phone_number: share_phone,
            peer: Some(peer.into()),
            msg_id: Some(message_id),
            button_id: Some(button_id),
            url: None,
            match_code: match_code.filter(|c| !c.is_empty() && c.len() <= 32),
            tonconnect_session: None,
        };
        Ok(url_auth(self.client.invoke(&call).await?, &url))
    }

    /// Tells Telegram the user said no.
    pub async fn decline_url_auth(&self, chat_id: i64, message_id: i32, row: usize, column: usize) -> Result<()> {
        let (_, url) = self.url_auth_button(chat_id, message_id, row, column).await?;
        let _ = self.client.invoke(&tl::functions::messages::DeclineUrlAuth { url }).await?;
        Ok(())
    }

    // ---- widgets ----

    /// A widget asks its bot for data (`messages.getBotWidgetQueryAnswer`).
    pub async fn widget_query(&self, chat_id: i64, message_id: i32, data: &str) -> Result<Option<String>> {
        if data.len() > 4096 {
            return Err(bad("the widget sent too much data"));
        }
        let peer = self.peer_ref(chat_id).await?;
        let call = tl::functions::messages::GetBotWidgetQueryAnswer {
            peer: peer.into(),
            msg_id: message_id,
            query_type: tl::types::WidgetQueryTypeData { with_wallet: false }.into(),
            data: data.as_bytes().to_vec(),
        };
        match self.client.invoke(&call).await {
            Ok(tl::enums::messages::BotWidgetQueryAnswer::Answer(a)) => Ok(a.result),
            Err(e) if e.is("BOT_RESPONSE_TIMEOUT") => Err(bad("the bot did not answer")),
            Err(e) => Err(e.into()),
        }
    }

    /// Fresh public data for a widget (`messages.getWidgetPublicData`).
    pub async fn widget_public_data(&self, chat_id: i64, message_id: i32) -> Result<Option<String>> {
        let peer = self.peer_ref(chat_id).await?;
        match self.client.invoke(&tl::functions::messages::GetWidgetPublicData { peer: peer.into(), msg_id: message_id, hash: 0 }).await? {
            tl::enums::messages::WidgetPublicData::Data(d) => Ok(Some(d.data)),
            tl::enums::messages::WidgetPublicData::NotModified(_) => Ok(None),
        }
    }

    // ---- ephemeral messages ----

    /// Presses a callback button on an ephemeral message.
    pub async fn press_ephemeral_button(&self, chat_id: i64, message_id: i32, row: usize, column: usize) -> Result<crate::actions::BotAnswer> {
        let button = EPHEMERAL_MARKUP
            .lock()
            .unwrap()
            .get(&(chat_id, message_id))
            .and_then(|k| k.rows.get(row).cloned())
            .and_then(|tl::enums::KeyboardInlineButtonRow::Row(r)| r.buttons.into_iter().nth(column));
        let data = match button {
            Some(tl::enums::KeyboardInlineButton::Button(b)) => match b.r#type {
                tl::enums::InlineButtonType::Callback(c) if !c.requires_password => c.data,
                _ => return Err(bad("this button is not supported here")),
            },
            None => return Err(bad("this message is gone")),
        };
        let peer = self.peer_ref(chat_id).await?;
        match self.client.invoke(&tl::functions::ephemeral::GetCallbackAnswer { peer: peer.into(), id: message_id, data: Some(data) }).await {
            Ok(tl::enums::messages::BotCallbackAnswer::Answer(a)) => Ok(crate::actions::BotAnswer { message: a.message.filter(|m| !m.is_empty()), alert: a.alert, url: a.url }),
            Err(e) if e.is("BOT_RESPONSE_TIMEOUT") => Err(bad("the bot did not answer")),
            Err(e) => Err(e.into()),
        }
    }

    /// The "only you can see this" welcome messages a bot shows in its chat
    /// (layer 233 `ephemeral.getWelcomeMessages`).
    pub async fn bot_welcome_messages(&self, chat_id: i64) -> Result<Vec<IncomingMessage>> {
        let peer = self.peer_ref(chat_id).await?;
        match self.client.invoke(&tl::functions::ephemeral::GetWelcomeMessages { peer: peer.into(), hash: 0 }).await? {
            tl::enums::ephemeral::WelcomeMessages::Messages(r) => Ok(r
                .messages
                .iter()
                .take(20)
                .map(|tl::enums::EphemeralMessage::Message(m)| convert_ephemeral(m))
                .collect()),
            tl::enums::ephemeral::WelcomeMessages::NotModified => Ok(Vec::new()),
        }
    }
}

/// Inline buttons of an ephemeral message for the UI (callback data stays here).
pub fn ephemeral_buttons(chat_id: i64, id: i32) -> Vec<Vec<MessageButton>> {
    EPHEMERAL_MARKUP.lock().unwrap().get(&(chat_id, id)).map(crate::actions::inline_buttons).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_keeps_only_known_colours() {
        let t = sanitize_theme(r##"{"bg_color":"#1E1D29","text_color":"#fff","evil":"#000000","link_color":"javascript:x","button_color":"#00AAFF"}"##).unwrap();
        let v: serde_json::Value = serde_json::from_str(&t).unwrap();
        assert_eq!(v["bg_color"], "#1e1d29");
        assert_eq!(v["button_color"], "#00aaff");
        assert!(v.get("text_color").is_none());
        assert!(v.get("evil").is_none());
        assert!(v.get("link_color").is_none());
        assert_eq!(sanitize_theme("[]"), None);
        assert_eq!(sanitize_theme(r#"{"bg_color":"red"}"#), None);
    }

    #[test]
    fn web_app_urls_must_be_https_and_public() {
        assert!(checked_web_app_url("https://example.org/app?x=1#tgWebAppData=abc").is_ok());
        for bad in ["http://example.org", "javascript:alert(1)", "https://localhost/", "https://tauri.localhost/index.html", "https://ipc.localhost", "https:///x", "file:///etc/passwd", "https://user@mgmedia.localhost/"] {
            assert!(checked_web_app_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn start_params() {
        assert!(valid_start_param("ref_123-abc"));
        assert!(valid_start_param(""));
        assert!(!valid_start_param("a b"));
        assert!(!valid_start_param("<script>"));
        assert!(!valid_start_param(&"a".repeat(513)));
    }

    #[test]
    fn app_links() {
        let named = |bot: &str, app: &str, start: Option<&str>| Some(AppLink::Named { bot: bot.into(), app: app.into(), start: start.map(Into::into), compact: false, fullscreen: false });
        assert_eq!(parse_app_link("https://t.me/wallet_bot/start?startapp=ref1"), named("wallet_bot", "start", Some("ref1")));
        assert_eq!(parse_app_link("t.me/wallet_bot/start"), named("wallet_bot", "start", None));
        assert_eq!(parse_app_link("tg://resolve?domain=wallet_bot&appname=start&startapp=x"), named("wallet_bot", "start", Some("x")));
        assert_eq!(parse_app_link("https://t.me/mybot?startapp"), Some(AppLink::Main { bot: "mybot".into(), start: None, compact: false, fullscreen: false }));
        assert_eq!(parse_app_link("https://t.me/mybot?startapp=abc&mode=fullscreen"), Some(AppLink::Main { bot: "mybot".into(), start: Some("abc".into()), compact: false, fullscreen: true }));
        assert_eq!(parse_app_link("https://t.me/mybot?startattach=p"), Some(AppLink::Attach { bot: "mybot".into(), start: Some("p".into()) }));
        // Invalid parameters are dropped, not passed on.
        assert_eq!(parse_app_link("https://t.me/mybot?startapp=a%20b"), Some(AppLink::Main { bot: "mybot".into(), start: None, compact: false, fullscreen: false }));
        for no in ["https://t.me/durov", "https://t.me/durov/42", "https://t.me/mybot?start=x", "https://t.me.evil.com/mybot?startapp", "https://example.com/mybot?startapp", "https://t.me/a/b/c", "tg://resolve?domain=x"] {
            assert_eq!(parse_app_link(no), None, "{no}");
        }
    }

    #[test]
    fn widget_payloads() {
        assert_eq!(decode_widget_payload(b"<b>hi</b>").as_deref(), Some("<b>hi</b>"));
        assert_eq!(decode_widget_payload(&[0xff, 0xfe, 0x00]), None);
        assert_eq!(decode_widget_payload(b""), None);
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        std::io::Write::write_all(&mut gz, b"<p>packed</p>").unwrap();
        assert_eq!(decode_widget_payload(&gz.finish().unwrap()).as_deref(), Some("<p>packed</p>"));
    }

    #[test]
    fn keyboard_web_apps_are_found() {
        let button = |text: &str, r#type| tl::types::KeyboardButton { style: None, text: text.into(), r#type }.into();
        let rows = vec![tl::types::KeyboardButtonRow { buttons: vec![button("Hi", tl::enums::ButtonType::Default), button("Shop", tl::types::ButtonTypeSimpleWebView { url: "https://shop.example".into() }.into())] }.into()];
        let k = tl::types::ReplyKeyboardMarkup { resize: false, single_use: false, selective: false, persistent: false, force_reply: false, rows, placeholder: None };
        assert_eq!(keyboard_web_app_urls(&k), vec![vec![None, Some("https://shop.example".to_string())]]);
        let plain = tl::types::ReplyKeyboardMarkup { rows: vec![tl::types::KeyboardButtonRow { buttons: vec![button("Hi", tl::enums::ButtonType::Default)] }.into()], ..k };
        assert!(keyboard_web_app_urls(&plain).is_empty());
    }

    #[test]
    fn ephemeral_messages_are_marked_and_keep_buttons_private() {
        let markup = tl::types::ReplyInlineMarkup {
            force_reply: false,
            rows: vec![tl::types::KeyboardInlineButtonRow { buttons: vec![tl::types::KeyboardInlineButton { style: None, text: "Ok".into(), r#type: tl::types::InlineButtonTypeCallback { requires_password: false, data: b"secret".to_vec() }.into() }.into()] }.into()],
        };
        let m = tl::types::EphemeralMessage {
            out: false,
            welcome_template: false,
            invert_media: false,
            noforwards: false,
            id: 3,
            from_id: tl::types::PeerUser { user_id: 777 }.into(),
            peer_id: None,
            receiver_id: 1,
            top_msg_id: None,
            date: 100,
            message: "just for you".into(),
            entities: None,
            media: None,
            reply_markup: Some(markup.into()),
            reply_to: None,
            rich_message: None,
            chat_instance: None,
            anchor_msg_id: None,
        };
        let out = convert_ephemeral(&m);
        assert_eq!(out.chat_id, 777);
        assert!(out.bot_extra.as_ref().unwrap().ephemeral);
        assert_eq!(out.buttons[0][0].kind, "callback");
        assert_eq!(out.buttons[0][0].value, None);
        assert_eq!(ephemeral_buttons(777, 3).len(), 1);
    }
}

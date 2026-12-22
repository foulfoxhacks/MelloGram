//! Money: Telegram Stars (balance, history, top-up, paying Stars invoices,
//! subscriptions, paid reactions, bot and channel revenue), classic payments
//! (payment forms, the provider's own page, receipts, saved info), gifts
//! (catalogue, sending, saved and collectible gifts), Premium (features,
//! gift codes, gifting with Stars) and the TON balance.
//!
//! Written from Telegram's documented API, not from any client's code.
//!
//! Safety rules this module keeps:
//! - Every payment goes through a form fetched from Telegram first. The form
//!   (its id, total, currency and recipient) is remembered here, and a payment
//!   is only sent when the caller repeats the exact total it showed the user;
//!   anything else is refused before Telegram is asked.
//! - MelloGram never sees card numbers: card payments happen on the
//!   provider's own page, which hands back a provider token. A token that
//!   looks like a raw card number is refused.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use grammers_client::tl;
use serde::{Deserialize, Serialize};

use crate::actions::{bad, peer_chat_id, random_id};
use crate::features::Person;
use crate::{Result, Telegram, TgError};

// ---- amounts ---------------------------------------------------------------------

/// An amount of Stars (with `nanos`, billionths of a Star) or of TON
/// (`ton: true`, `value` in nanotons).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Amount {
    pub value: i64,
    pub nanos: i32,
    pub ton: bool,
}

pub(crate) fn amount_of(a: &tl::enums::StarsAmount) -> Amount {
    match a {
        tl::enums::StarsAmount::Amount(a) => Amount { value: a.amount, nanos: a.nanos, ton: false },
        tl::enums::StarsAmount::StarsTonAmount(a) => Amount { value: a.amount, nanos: 0, ton: true },
    }
}

fn web_url(d: &Option<tl::enums::WebDocument>) -> Option<String> {
    match d.as_ref()? {
        tl::enums::WebDocument::Document(d) => Some(d.url.clone()),
        tl::enums::WebDocument::NoProxy(d) => Some(d.url.clone()),
    }
}

fn text_of(t: &Option<tl::enums::TextWithEntities>) -> Option<String> {
    t.as_ref().map(|tl::enums::TextWithEntities::Entities(t)| t.text.clone()).filter(|t| !t.is_empty())
}

fn plain_text(text: &str) -> tl::enums::TextWithEntities {
    tl::types::TextWithEntities { text: text.to_owned(), entities: Vec::new() }.into()
}

// ---- invoices --------------------------------------------------------------------

/// What is being paid for. The page names an invoice with one of these and
/// the backend turns it into Telegram's `InputInvoice`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum InvoiceRef {
    /// `t.me/invoice/<slug>` or `t.me/$<slug>` links.
    Slug { slug: String },
    /// An invoice or paid media in a message.
    Message { chat_id: i64, message_id: i32 },
    /// Buying Stars.
    StarsTopup { stars: i64, currency: String, amount: i64 },
    /// Sending a gift to a person or channel.
    StarGift {
        peer: i64,
        #[serde(with = "id_text")]
        gift_id: i64,
        #[serde(default)]
        hide_name: bool,
        #[serde(default)]
        message: Option<String>,
        #[serde(default)]
        include_upgrade: bool,
    },
    /// Gifting Premium, paid with Stars.
    PremiumGiftStars {
        user: i64,
        months: i32,
        #[serde(default)]
        message: Option<String>,
    },
    /// Joining a paid channel through its invite link.
    ChatInvite { hash: String },
}

/// Telegram ids above 2^53 do not survive a JavaScript number, so the page
/// sends them as text; plain numbers are accepted too.
mod id_text {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(v: &i64, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&v.to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Id {
            Text(String),
            Number(i64),
        }
        match Id::deserialize(d)? {
            Id::Number(n) => Ok(n),
            Id::Text(t) => t.parse().map_err(serde::de::Error::custom),
        }
    }
}

fn slug_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Strips `https://`, `http://` and `www.`, and recognises `t.me`/`telegram.me`.
fn tme_path(link: &str) -> Option<&str> {
    let l = link.trim();
    let l = l.strip_prefix("https://").or_else(|| l.strip_prefix("http://")).unwrap_or(l);
    let l = l.strip_prefix("www.").unwrap_or(l);
    l.strip_prefix("t.me/").or_else(|| l.strip_prefix("telegram.me/")).or_else(|| l.strip_prefix("telegram.dog/"))
}

fn query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|kv| kv.strip_prefix(key).and_then(|v| v.strip_prefix('=')))
}

/// An invoice link: `t.me/invoice/<slug>`, `t.me/$<slug>` or
/// `tg://invoice?slug=<slug>`.
pub fn parse_invoice_link(link: &str) -> Option<InvoiceRef> {
    let slug = if let Some(path) = tme_path(link) {
        let path = path.split(['?', '#']).next().unwrap_or("");
        path.strip_prefix("invoice/").or_else(|| path.strip_prefix('$'))?.trim_end_matches('/')
    } else {
        let rest = link.trim().strip_prefix("tg://invoice?")?;
        query_param(rest, "slug")?
    };
    slug_ok(slug).then(|| InvoiceRef::Slug { slug: slug.to_owned() })
}

/// A Premium gift code link: `t.me/giftcode/<slug>` or `tg://giftcode?slug=`.
pub fn parse_gift_code(link: &str) -> Option<String> {
    let slug = if let Some(path) = tme_path(link) {
        path.split(['?', '#']).next().unwrap_or("").strip_prefix("giftcode/")?.trim_end_matches('/')
    } else if let Some(rest) = link.trim().strip_prefix("tg://giftcode?") {
        query_param(rest, "slug")?
    } else {
        link.trim()
    };
    slug_ok(slug).then(|| slug.to_owned())
}

/// A collectible gift link: `t.me/nft/<slug>`.
pub fn parse_unique_gift(link: &str) -> Option<String> {
    let slug = match tme_path(link) {
        Some(path) => path.split(['?', '#']).next().unwrap_or("").strip_prefix("nft/")?.trim_end_matches('/'),
        None => link.trim(),
    };
    slug_ok(slug).then(|| slug.to_owned())
}

// ---- saved gifts -----------------------------------------------------------------

/// Text form of `InputSavedStarGift`, for the page:
/// `u:<msg_id>`, `c:<chat_id>:<saved_id>` or `s:<slug>`.
pub fn format_gift_ref(g: &tl::enums::InputSavedStarGift, chat_id: i64) -> String {
    match g {
        tl::enums::InputSavedStarGift::User(u) => format!("u:{}", u.msg_id),
        tl::enums::InputSavedStarGift::Chat(c) => format!("c:{chat_id}:{}", c.saved_id),
        tl::enums::InputSavedStarGift::Slug(s) => format!("s:{}", s.slug),
    }
}

/// Parsed gift reference (the chat part still needs resolving).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GiftRef {
    User { msg_id: i32 },
    Chat { chat_id: i64, saved_id: i64 },
    Slug { slug: String },
}

pub fn parse_gift_ref(s: &str) -> Option<GiftRef> {
    let (kind, rest) = s.split_once(':')?;
    match kind {
        "u" => rest.parse().ok().filter(|m: &i32| *m > 0).map(|msg_id| GiftRef::User { msg_id }),
        "c" => {
            let (chat, saved) = rest.split_once(':')?;
            Some(GiftRef::Chat { chat_id: chat.parse().ok()?, saved_id: saved.parse().ok()? })
        }
        "s" => slug_ok(rest).then(|| GiftRef::Slug { slug: rest.to_owned() }),
        _ => None,
    }
}

// ---- forms -----------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct Price {
    pub label: String,
    pub amount: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Address {
    pub street_line1: String,
    #[serde(default)]
    pub street_line2: String,
    pub city: String,
    #[serde(default)]
    pub state: String,
    pub country_iso2: String,
    pub post_code: String,
}

/// Name, phone, email and shipping address asked for by an invoice.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct RequestedInfo {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub phone: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub shipping_address: Option<Address>,
}

fn info_of(i: &tl::enums::PaymentRequestedInfo) -> RequestedInfo {
    let tl::enums::PaymentRequestedInfo::Info(i) = i;
    RequestedInfo {
        name: i.name.clone(),
        phone: i.phone.clone(),
        email: i.email.clone(),
        shipping_address: i.shipping_address.as_ref().map(|tl::enums::PostAddress::Address(a)| Address {
            street_line1: a.street_line1.clone(),
            street_line2: a.street_line2.clone(),
            city: a.city.clone(),
            state: a.state.clone(),
            country_iso2: a.country_iso2.clone(),
            post_code: a.post_code.clone(),
        }),
    }
}

fn info_to_tl(i: &RequestedInfo) -> Result<tl::enums::PaymentRequestedInfo> {
    let field = |v: &Option<String>, max: usize, what: &str| -> Result<Option<String>> {
        match v.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(s) if s.chars().count() > max => Err(bad(format!("{what} is too long"))),
            Some(s) => Ok(Some(s.to_owned())),
            None => Ok(None),
        }
    };
    let address = match &i.shipping_address {
        Some(a) => {
            if a.street_line1.trim().is_empty() || a.city.trim().is_empty() || a.post_code.trim().is_empty() {
                return Err(bad("fill in the street, city and post code"));
            }
            if a.country_iso2.len() != 2 || !a.country_iso2.bytes().all(|b| b.is_ascii_alphabetic()) {
                return Err(bad("choose a country (two-letter code)"));
            }
            Some(tl::enums::PostAddress::Address(tl::types::PostAddress {
                street_line1: a.street_line1.trim().chars().take(256).collect(),
                street_line2: a.street_line2.trim().chars().take(256).collect(),
                city: a.city.trim().chars().take(128).collect(),
                state: a.state.trim().chars().take(128).collect(),
                country_iso2: a.country_iso2.to_ascii_uppercase(),
                post_code: a.post_code.trim().chars().take(32).collect(),
            }))
        }
        None => None,
    };
    Ok(tl::types::PaymentRequestedInfo {
        name: field(&i.name, 256, "the name")?,
        phone: field(&i.phone, 32, "the phone number")?,
        email: field(&i.email, 254, "the email address")?,
        shipping_address: address,
    }
    .into())
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Needs {
    pub name: bool,
    pub phone: bool,
    pub email: bool,
    pub shipping: bool,
    /// Shipping options depend on the address.
    pub flexible: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProviderMethod {
    pub url: String,
    pub title: String,
}

/// A payment form, ready to show. `form_id` is text because it does not fit
/// in a JavaScript number.
#[derive(Debug, Clone, Serialize)]
pub struct InvoiceForm {
    pub form_id: String,
    /// `stars` (paid from the Stars balance) or `card` (the provider's page).
    pub kind: &'static str,
    pub title: String,
    pub description: String,
    pub photo: Option<String>,
    /// Who receives the money (the bot), when Telegram says.
    pub recipient: Option<Person>,
    pub currency: String,
    pub prices: Vec<Price>,
    /// Sum of `prices`, in the currency's smallest unit (Stars for `XTR`).
    pub total: i64,
    pub test: bool,
    pub recurring: bool,
    pub subscription_period: Option<i32>,
    pub terms_url: Option<String>,
    pub needs: Needs,
    pub max_tip: Option<i64>,
    pub suggested_tips: Vec<i64>,
    pub saved_info: Option<RequestedInfo>,
    pub can_save: bool,
    /// The provider's own payment page.
    pub provider_url: Option<String>,
    /// A provider that needs a card form inside the app; MelloGram does not
    /// collect card details, so these are paid in another way.
    pub native_provider: Option<String>,
    pub other_methods: Vec<ProviderMethod>,
    /// Stars balance for `stars` forms (filled by the caller when known).
    pub balance: Option<Amount>,
}

/// What a payment form needs remembered between "show" and "pay".
#[derive(Debug, Clone)]
struct CachedForm {
    invoice: InvoiceRef,
    stars: bool,
    currency: String,
    base_total: i64,
    max_tip: i64,
    shipping: Vec<(String, i64)>,
    info_id: Option<String>,
    needs_info: bool,
    needs_shipping: bool,
    /// The provider's page, then any other payment pages it offers.
    urls: Vec<String>,
    at: Instant,
}

const FORM_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_FORMS: usize = 32;

static FORMS: Mutex<Option<HashMap<i64, CachedForm>>> = Mutex::new(None);

fn remember_form(id: i64, form: CachedForm) {
    let mut guard = FORMS.lock().unwrap();
    let map = guard.get_or_insert_with(HashMap::new);
    map.retain(|_, f| f.at.elapsed() < FORM_TTL);
    if map.len() >= MAX_FORMS {
        if let Some(oldest) = map.iter().min_by_key(|(_, f)| f.at).map(|(k, _)| *k) {
            map.remove(&oldest);
        }
    }
    map.insert(id, form);
}

fn cached_form(id: i64) -> Result<CachedForm> {
    let guard = FORMS.lock().unwrap();
    guard
        .as_ref()
        .and_then(|m| m.get(&id))
        .filter(|f| f.at.elapsed() < FORM_TTL)
        .cloned()
        .ok_or_else(|| bad("this payment form expired; open the invoice again"))
}

fn update_form(id: i64, f: impl FnOnce(&mut CachedForm)) {
    if let Some(form) = FORMS.lock().unwrap().as_mut().and_then(|m| m.get_mut(&id)) {
        f(form);
    }
}

fn forget_form(id: i64) {
    if let Some(m) = FORMS.lock().unwrap().as_mut() {
        m.remove(&id);
    }
}

/// The provider page to open for a card form: `method` 0 is the main page,
/// higher numbers the other ways it offers. Only pages Telegram named.
pub fn provider_page(form_id: &str, method: usize) -> Result<String> {
    let form = cached_form(parse_form_id(form_id)?)?;
    form.urls.get(method).cloned().ok_or_else(|| bad("this seller's payment page cannot be opened here; use an official Telegram app"))
}

/// Total of a remembered form with the given shipping option and tip, for
/// showing before the provider page opens.
pub fn form_total(form_id: &str, shipping_id: Option<&str>, tip: i64) -> Result<(i64, String)> {
    let form = cached_form(parse_form_id(form_id)?)?;
    Ok((payable_total(&form, shipping_id, tip)?, form.currency))
}

fn parse_form_id(id: &str) -> Result<i64> {
    id.parse().map_err(|_| bad("unknown payment form"))
}

/// The total to be charged: prices plus the chosen shipping plus the tip.
/// Refuses a tip above the invoice's maximum and an unknown shipping option.
fn payable_total(form: &CachedForm, shipping_id: Option<&str>, tip: i64) -> Result<i64> {
    if tip < 0 || tip > form.max_tip {
        return Err(bad("that tip is not allowed for this invoice"));
    }
    let shipping = match shipping_id {
        Some(id) => form.shipping.iter().find(|(s, _)| s == id).map(|(_, a)| *a).ok_or_else(|| bad("choose a shipping option"))?,
        None if form.needs_shipping && !form.shipping.is_empty() => return Err(bad("choose a shipping option")),
        None => 0,
    };
    form.base_total.checked_add(shipping).and_then(|t| t.checked_add(tip)).ok_or_else(|| bad("the total is out of range"))
}

/// Refuses unless the total shown to the user is the one that will be charged.
fn check_expected(expected: i64, actual: i64) -> Result<()> {
    if expected != actual {
        return Err(bad("the price changed since it was shown; nothing was paid. Review the new amount and confirm again."));
    }
    Ok(())
}

/// Luhn check on a run of 13–19 digits (a card number).
fn looks_like_card_number(digits: &str) -> bool {
    if !(13..=19).contains(&digits.len()) {
        return false;
    }
    let mut sum = 0;
    for (i, c) in digits.bytes().rev().enumerate() {
        let mut d = u32::from(c - b'0');
        if i % 2 == 1 {
            d *= 2;
            if d > 9 {
                d -= 9;
            }
        }
        sum += d;
    }
    sum % 10 == 0
}

/// The credentials a provider's page posted (`payment_form_submit`), checked:
/// a JSON object of reasonable size with no raw card number in it.
/// Returns `(credentials JSON, title)`.
pub fn credentials_from_event(event_data: &str) -> Result<(String, String)> {
    if event_data.len() > 16 * 1024 {
        return Err(bad("the payment page sent too much data"));
    }
    let v: serde_json::Value = serde_json::from_str(event_data).map_err(|_| bad("the payment page sent something unreadable"))?;
    let creds = v.get("credentials").filter(|c| c.is_object()).ok_or_else(|| bad("the payment page did not return payment details"))?;
    let text = creds.to_string();
    // Digits, allowing the spaces and dashes card numbers are written with.
    let mut run = String::new();
    for c in text.chars().chain(std::iter::once('"')) {
        if c.is_ascii_digit() {
            run.push(c);
        } else if c == ' ' || c == '-' {
            continue;
        } else {
            if looks_like_card_number(&run) {
                return Err(bad("the payment page returned a raw card number; MelloGram does not handle card numbers, so nothing was paid"));
            }
            run.clear();
        }
    }
    let title = v.get("title").and_then(|t| t.as_str()).unwrap_or("").chars().take(128).collect();
    Ok((text, title))
}

/// Outcome of a payment.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "result", rename_all = "kebab-case")]
pub enum PayResult {
    Done,
    /// The bank wants a check (3-D Secure) on this page.
    Verify { url: String },
}

// ---- views -----------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct TxPeer {
    /// `user`, `chat`, `fragment`, `app-store`, `play-market`,
    /// `premium-bot`, `ads`, `api` or `unknown`.
    pub kind: &'static str,
    pub id: Option<i64>,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StarsTx {
    pub id: String,
    pub amount: Amount,
    pub date: i64,
    pub peer: TxPeer,
    pub title: Option<String>,
    pub description: Option<String>,
    pub photo: Option<String>,
    pub refund: bool,
    pub pending: bool,
    pub failed: bool,
    pub gift: bool,
    pub reaction: bool,
    pub subscription_period: Option<i32>,
    pub msg_id: Option<i32>,
    pub url: Option<String>,
    pub premium_months: Option<i32>,
    pub paid_messages: Option<i32>,
    pub stargift: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct TxPage {
    pub balance: Amount,
    pub items: Vec<StarsTx>,
    pub next_offset: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StarsSub {
    pub id: String,
    pub peer: TxPeer,
    pub until: i64,
    pub period: i32,
    pub amount: i64,
    pub title: Option<String>,
    pub photo: Option<String>,
    pub canceled: bool,
    pub can_refulfill: bool,
    pub missing_balance: bool,
    pub bot_canceled: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SubPage {
    pub items: Vec<StarsSub>,
    pub next_offset: Option<String>,
    pub missing_balance: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopupOption {
    pub stars: i64,
    pub currency: String,
    pub amount: i64,
    pub extended: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Receipt {
    pub date: i64,
    pub title: String,
    pub description: String,
    pub photo: Option<String>,
    pub recipient: Option<Person>,
    pub currency: String,
    pub total: i64,
    pub prices: Vec<Price>,
    pub tip: Option<i64>,
    pub shipping: Option<Price>,
    pub info: Option<RequestedInfo>,
    pub paid_with: Option<String>,
    pub transaction_id: Option<String>,
    pub stars: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Revenue {
    pub current: Amount,
    pub available: Amount,
    pub overall: Amount,
    pub withdrawal_enabled: bool,
    pub next_withdrawal_at: Option<i64>,
    pub usd_rate: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct GiftInfo {
    pub id: String,
    pub stars: i64,
    pub convert_stars: i64,
    pub upgrade_stars: Option<i64>,
    pub limited: bool,
    pub sold_out: bool,
    pub remains: Option<i32>,
    pub total: Option<i32>,
    pub require_premium: bool,
    pub birthday: bool,
    pub title: Option<String>,
    /// Sticker document id, for `picker_file`.
    pub sticker: Option<String>,
    pub sticker_mime: Option<String>,
    pub per_user_remains: Option<i32>,
    pub locked_until: Option<i64>,
    pub auction: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct GiftAttribute {
    /// `model`, `pattern`, `backdrop` or `original`.
    pub kind: &'static str,
    pub name: String,
    pub rarity_permille: Option<i32>,
    pub rarity: Option<&'static str>,
    pub colors: Option<[i32; 4]>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UniqueGift {
    pub id: String,
    pub title: String,
    pub slug: String,
    pub num: i32,
    pub owner: Option<String>,
    pub owner_address: Option<String>,
    pub attributes: Vec<GiftAttribute>,
    pub issued: i32,
    pub total: i32,
    pub value: Option<(i64, String)>,
    pub resale: Vec<Amount>,
    pub sticker: Option<String>,
    pub sticker_mime: Option<String>,
    pub link: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SavedGift {
    /// Reference for the gift actions (see [`parse_gift_ref`]).
    pub gift_ref: Option<String>,
    pub from: Option<TxPeer>,
    pub date: i64,
    pub message: Option<String>,
    pub name_hidden: bool,
    /// Hidden from the profile.
    pub unsaved: bool,
    pub pinned: bool,
    pub refunded: bool,
    pub can_upgrade: bool,
    pub convert_stars: Option<i64>,
    pub upgrade_stars: Option<i64>,
    pub transfer_stars: Option<i64>,
    pub gift: Option<GiftInfo>,
    pub unique: Option<UniqueGift>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GiftPage {
    pub count: i32,
    pub items: Vec<SavedGift>,
    pub next_offset: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PremiumOption {
    pub months: i32,
    pub currency: String,
    pub amount: i64,
    pub bot_url: String,
    pub current: bool,
    pub can_upgrade: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PremiumPromo {
    pub status: String,
    pub sections: Vec<String>,
    pub options: Vec<PremiumOption>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GiftCodeOption {
    pub users: i32,
    pub months: i32,
    pub currency: String,
    pub amount: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct GiftCodeInfo {
    pub from: Option<TxPeer>,
    pub to: Option<i64>,
    pub date: i64,
    pub days: i32,
    pub used: Option<i64>,
    pub via_giveaway: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct WalletView {
    pub address: String,
    pub balance: i64,
    pub backup_enabled: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct WalletTx {
    pub id: String,
    pub incoming: bool,
    pub failed: bool,
    pub amount: i64,
    pub fee: i64,
    pub date: i64,
    pub peer: Option<String>,
    pub comment: Option<String>,
    pub tx_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WalletPage {
    pub balance: i64,
    pub items: Vec<WalletTx>,
    pub next_offset: Option<String>,
}

fn rarity(r: &tl::enums::StarGiftAttributeRarity) -> (Option<i32>, Option<&'static str>) {
    match r {
        tl::enums::StarGiftAttributeRarity::Rarity(r) => (Some(r.permille), None),
        tl::enums::StarGiftAttributeRarity::Uncommon => (None, Some("uncommon")),
        tl::enums::StarGiftAttributeRarity::Rare => (None, Some("rare")),
        tl::enums::StarGiftAttributeRarity::Epic => (None, Some("epic")),
        tl::enums::StarGiftAttributeRarity::Legendary => (None, Some("legendary")),
    }
}

fn attributes(list: &[tl::enums::StarGiftAttribute]) -> Vec<GiftAttribute> {
    list.iter()
        .map(|a| match a {
            tl::enums::StarGiftAttribute::Model(m) => {
                let (p, r) = rarity(&m.rarity);
                GiftAttribute { kind: "model", name: m.name.clone(), rarity_permille: p, rarity: r, colors: None }
            }
            tl::enums::StarGiftAttribute::Pattern(m) => {
                let (p, r) = rarity(&m.rarity);
                GiftAttribute { kind: "pattern", name: m.name.clone(), rarity_permille: p, rarity: r, colors: None }
            }
            tl::enums::StarGiftAttribute::Backdrop(b) => {
                let (p, r) = rarity(&b.rarity);
                GiftAttribute { kind: "backdrop", name: b.name.clone(), rarity_permille: p, rarity: r, colors: Some([b.center_color, b.edge_color, b.pattern_color, b.text_color]) }
            }
            tl::enums::StarGiftAttribute::OriginalDetails(o) => GiftAttribute {
                kind: "original",
                name: text_of(&o.message).unwrap_or_default(),
                rarity_permille: None,
                rarity: None,
                colors: None,
            },
        })
        .collect()
}

/// Names of the users and chats in a response, by chat id.
struct Names(HashMap<i64, String>);

impl Names {
    fn peer(&self, p: &tl::enums::Peer) -> TxPeer {
        let id = peer_chat_id(p);
        let kind = if matches!(p, tl::enums::Peer::User(_)) { "user" } else { "chat" };
        TxPeer { kind, id: Some(id), name: self.0.get(&id).cloned() }
    }
}

const MAX_GIFT_DOCS: usize = 2000;

impl Telegram {
    fn names(&self, users: &[tl::enums::User], chats: &[tl::enums::Chat]) -> Names {
        let mut map = HashMap::new();
        for p in self.people(users) {
            map.insert(p.id, p.name);
        }
        for c in chats {
            if let Some(p) = self.person_from_chat(c) {
                map.insert(p.id, p.name);
            }
        }
        Names(map)
    }

    async fn input_peer(&self, chat_id: i64) -> Result<tl::enums::InputPeer> {
        if chat_id == 0 {
            return Ok(tl::enums::InputPeer::PeerSelf);
        }
        Ok(tl::enums::InputPeer::from(self.peer_ref(chat_id).await?))
    }

    async fn money_input_user(&self, chat_id: i64) -> Result<tl::enums::InputUser> {
        match self.input_peer(chat_id).await? {
            tl::enums::InputPeer::User(u) => Ok(tl::types::InputUser { user_id: u.user_id, access_hash: u.access_hash }.into()),
            tl::enums::InputPeer::PeerSelf => Ok(tl::enums::InputUser::UserSelf),
            _ => Err(bad("that is not a person")),
        }
    }

    /// Keeps a gift's sticker so `picker_file` can show it.
    fn keep_sticker(&self, d: &tl::enums::Document) -> (Option<String>, Option<String>) {
        let tl::enums::Document::Document(d) = d else { return (None, None) };
        let mut map = self.docs.lock().unwrap();
        if map.len() > MAX_GIFT_DOCS {
            map.clear();
        }
        map.insert(d.id, d.clone());
        (Some(d.id.to_string()), Some(d.mime_type.clone()))
    }

    fn gift_info(&self, g: &tl::types::StarGift) -> GiftInfo {
        let (sticker, sticker_mime) = self.keep_sticker(&g.sticker);
        GiftInfo {
            id: g.id.to_string(),
            stars: g.stars,
            convert_stars: g.convert_stars,
            upgrade_stars: g.upgrade_stars,
            limited: g.limited,
            sold_out: g.sold_out,
            remains: g.availability_remains,
            total: g.availability_total,
            require_premium: g.require_premium,
            birthday: g.birthday,
            title: g.title.clone(),
            sticker,
            sticker_mime,
            per_user_remains: g.per_user_remains,
            locked_until: g.locked_until_date.map(i64::from),
            auction: g.auction,
        }
    }

    fn unique_gift_view(&self, u: &tl::types::StarGiftUnique, names: &Names) -> UniqueGift {
        let model = u.attributes.iter().find_map(|a| match a {
            tl::enums::StarGiftAttribute::Model(m) => Some(&m.document),
            _ => None,
        });
        let (sticker, sticker_mime) = model.map(|d| self.keep_sticker(d)).unwrap_or((None, None));
        UniqueGift {
            id: u.id.to_string(),
            title: u.title.clone(),
            slug: u.slug.clone(),
            num: u.num,
            owner: u.owner_name.clone().or_else(|| u.owner_id.as_ref().and_then(|p| names.peer(p).name)),
            owner_address: u.owner_address.clone(),
            attributes: attributes(&u.attributes),
            issued: u.availability_issued,
            total: u.availability_total,
            value: u.value_amount.zip(u.value_currency.clone()),
            resale: u.resell_amount.as_deref().unwrap_or_default().iter().map(amount_of).collect(),
            sticker,
            sticker_mime,
            link: format!("https://t.me/nft/{}", u.slug),
        }
    }

    // ---- Stars ----

    /// Stars (or, with `ton`, TON) balance and history. `direction`:
    /// `in`, `out` or anything else for both.
    pub async fn stars_transactions(&self, ton: bool, direction: &str, offset: &str) -> Result<TxPage> {
        let tl::enums::payments::StarsStatus::Status(s) = self
            .client
            .invoke(&tl::functions::payments::GetStarsTransactions {
                inbound: direction == "in",
                outbound: direction == "out",
                ascending: false,
                ton,
                subscription_id: None,
                peer: tl::enums::InputPeer::PeerSelf,
                offset: offset.chars().take(256).collect(),
                limit: 50,
            })
            .await?;
        self.remember(&s.users, &s.chats).await;
        let names = self.names(&s.users, &s.chats);
        let items = s.history.unwrap_or_default().into_iter().map(|tl::enums::StarsTransaction::Transaction(t)| tx_of(&t, &names)).collect();
        Ok(TxPage { balance: amount_of(&s.balance), items, next_offset: s.next_offset.filter(|o| !o.is_empty()) })
    }

    pub async fn stars_balance(&self, ton: bool) -> Result<Amount> {
        let tl::enums::payments::StarsStatus::Status(s) =
            self.client.invoke(&tl::functions::payments::GetStarsStatus { ton, peer: tl::enums::InputPeer::PeerSelf }).await?;
        Ok(amount_of(&s.balance))
    }

    pub async fn stars_subscriptions(&self, offset: &str) -> Result<SubPage> {
        let tl::enums::payments::StarsStatus::Status(s) = self
            .client
            .invoke(&tl::functions::payments::GetStarsSubscriptions {
                missing_balance: false,
                peer: tl::enums::InputPeer::PeerSelf,
                offset: offset.chars().take(256).collect(),
            })
            .await?;
        self.remember(&s.users, &s.chats).await;
        let names = self.names(&s.users, &s.chats);
        let items = s
            .subscriptions
            .unwrap_or_default()
            .into_iter()
            .map(|tl::enums::StarsSubscription::Subscription(x)| {
                let tl::enums::StarsSubscriptionPricing::Pricing(p) = &x.pricing;
                StarsSub {
                    id: x.id.clone(),
                    peer: names.peer(&x.peer),
                    until: i64::from(x.until_date),
                    period: p.period,
                    amount: p.amount,
                    title: x.title.clone(),
                    photo: web_url(&x.photo),
                    canceled: x.canceled,
                    can_refulfill: x.can_refulfill,
                    missing_balance: x.missing_balance,
                    bot_canceled: x.bot_canceled,
                }
            })
            .collect();
        Ok(SubPage { items, next_offset: s.subscriptions_next_offset.filter(|o| !o.is_empty()), missing_balance: s.subscriptions_missing_balance })
    }

    /// Cancels (or restores) a Stars subscription; it stays active until the
    /// period already paid for ends.
    pub async fn set_stars_subscription(&self, id: &str, cancel: bool) -> Result<()> {
        if id.is_empty() || id.len() > 256 {
            return Err(bad("unknown subscription"));
        }
        self.client
            .invoke(&tl::functions::payments::ChangeStarsSubscription {
                peer: tl::enums::InputPeer::PeerSelf,
                subscription_id: id.to_owned(),
                canceled: Some(cancel),
            })
            .await?;
        Ok(())
    }

    /// Pays again for a subscription that lapsed for lack of Stars.
    pub async fn renew_stars_subscription(&self, id: &str) -> Result<()> {
        if id.is_empty() || id.len() > 256 {
            return Err(bad("unknown subscription"));
        }
        self.client
            .invoke(&tl::functions::payments::FulfillStarsSubscription { peer: tl::enums::InputPeer::PeerSelf, subscription_id: id.to_owned() })
            .await?;
        Ok(())
    }

    pub async fn stars_topup_options(&self) -> Result<Vec<TopupOption>> {
        let list = self.client.invoke(&tl::functions::payments::GetStarsTopupOptions {}).await?;
        Ok(list
            .into_iter()
            .map(|tl::enums::StarsTopupOption::Option(o)| TopupOption { stars: o.stars, currency: o.currency, amount: o.amount, extended: o.extended })
            .collect())
    }

    /// Sends Stars as a paid reaction to a channel post.
    pub async fn send_paid_reaction(&self, chat_id: i64, message_id: i32, count: i32, anonymous: bool) -> Result<()> {
        if !(1..=10_000).contains(&count) {
            return Err(bad("choose between 1 and 10,000 Stars"));
        }
        let peer = self.input_peer(chat_id).await?;
        self.client.invoke(&tl::functions::messages::SendPaidReaction {
            peer,
            msg_id: message_id,
            count,
            random_id: random_id(),
            private: Some(if anonymous { tl::enums::PaidReactionPrivacy::Anonymous } else { tl::enums::PaidReactionPrivacy::Default }),
        })
        .await
        .map_err(money_err)?;
        Ok(())
    }

    // ---- invoices and payment forms ----

    async fn input_invoice(&self, r: &InvoiceRef) -> Result<tl::enums::InputInvoice> {
        Ok(match r {
            InvoiceRef::Slug { slug } => {
                if !slug_ok(slug) {
                    return Err(bad("that invoice link is not valid"));
                }
                tl::types::InputInvoiceSlug { slug: slug.clone() }.into()
            }
            InvoiceRef::Message { chat_id, message_id } => {
                tl::types::InputInvoiceMessage { peer: self.input_peer(*chat_id).await?, msg_id: *message_id }.into()
            }
            InvoiceRef::StarsTopup { stars, currency, amount } => tl::types::InputInvoiceStars {
                purpose: tl::types::InputStorePaymentStarsTopup { stars: *stars, currency: currency.clone(), amount: *amount, spend_purpose_peer: None }.into(),
            }
            .into(),
            InvoiceRef::StarGift { peer, gift_id, hide_name, message, include_upgrade } => tl::types::InputInvoiceStarGift {
                hide_name: *hide_name,
                include_upgrade: *include_upgrade,
                peer: self.input_peer(*peer).await?,
                gift_id: *gift_id,
                message: message.as_deref().map(str::trim).filter(|m| !m.is_empty()).map(|m| plain_text(&m.chars().take(255).collect::<String>())),
            }
            .into(),
            InvoiceRef::PremiumGiftStars { user, months, message } => tl::types::InputInvoicePremiumGiftStars {
                user_id: self.money_input_user(*user).await?,
                months: *months,
                message: message.as_deref().map(str::trim).filter(|m| !m.is_empty()).map(|m| plain_text(&m.chars().take(255).collect::<String>())),
            }
            .into(),
            InvoiceRef::ChatInvite { hash } => {
                if !slug_ok(hash) {
                    return Err(bad("that invite link is not valid"));
                }
                tl::types::InputInvoiceChatInviteSubscription { hash: hash.clone() }.into()
            }
        })
    }

    /// Fetches the payment form for an invoice and remembers it for payment.
    pub async fn invoice_form(&self, invoice: &InvoiceRef) -> Result<InvoiceForm> {
        let input = self.input_invoice(invoice).await?;
        let form = self.client.invoke(&tl::functions::payments::GetPaymentForm { invoice: input, theme_params: None }).await.map_err(money_err)?;
        let (form_id, tl::enums::Invoice::Invoice(inv)) = (form.form_id(), form.invoice());
        let prices: Vec<Price> = inv.prices.iter().map(|tl::enums::LabeledPrice::Price(p)| Price { label: p.label.clone(), amount: p.amount }).collect();
        let total = prices.iter().try_fold(0i64, |a, p| a.checked_add(p.amount)).ok_or_else(|| bad("the invoice total is out of range"))?;
        let needs = Needs {
            name: inv.name_requested,
            phone: inv.phone_requested,
            email: inv.email_requested,
            shipping: inv.shipping_address_requested,
            flexible: inv.flexible,
        };
        let mut out = InvoiceForm {
            form_id: form_id.to_string(),
            kind: "stars",
            title: String::new(),
            description: String::new(),
            photo: None,
            recipient: None,
            currency: inv.currency.clone(),
            prices,
            total,
            test: inv.test,
            recurring: inv.recurring,
            subscription_period: inv.subscription_period,
            terms_url: inv.terms_url.clone(),
            needs: needs.clone(),
            max_tip: inv.max_tip_amount,
            suggested_tips: inv.suggested_tip_amounts.clone().unwrap_or_default(),
            saved_info: None,
            can_save: false,
            provider_url: None,
            native_provider: None,
            other_methods: Vec::new(),
            balance: None,
        };
        match &form {
            tl::enums::payments::PaymentForm::Form(f) => {
                self.remember(&f.users, &[]).await;
                out.kind = "card";
                out.title = f.title.clone();
                out.description = f.description.clone();
                out.photo = web_url(&f.photo);
                out.recipient = self.people(&f.users).into_iter().find(|p| p.id == f.bot_id);
                out.saved_info = f.saved_info.as_ref().map(info_of);
                out.can_save = f.can_save_credentials;
                out.provider_url = Some(f.url.clone()).filter(|u| u.starts_with("https://"));
                out.native_provider = f.native_provider.clone();
                out.other_methods = f
                    .additional_methods
                    .iter()
                    .flatten()
                    .map(|tl::enums::PaymentFormMethod::Method(m)| ProviderMethod { url: m.url.clone(), title: m.title.clone() })
                    .filter(|m| m.url.starts_with("https://"))
                    .collect();
            }
            tl::enums::payments::PaymentForm::Stars(f) => {
                self.remember(&f.users, &[]).await;
                out.title = f.title.clone();
                out.description = f.description.clone();
                out.photo = web_url(&f.photo);
                out.recipient = self.people(&f.users).into_iter().find(|p| p.id == f.bot_id);
            }
            tl::enums::payments::PaymentForm::StarGift(_) => {
                out.title = "Gift".into();
            }
        }
        if out.kind == "stars" && out.currency != "XTR" {
            return Err(bad("Telegram sent a Stars form in another currency; nothing was paid"));
        }
        if out.kind == "stars" {
            out.balance = self.stars_balance(false).await.ok();
        }
        remember_form(
            form_id,
            CachedForm {
                invoice: invoice.clone(),
                stars: out.kind == "stars",
                currency: out.currency.clone(),
                base_total: total,
                max_tip: inv.max_tip_amount.unwrap_or(0).max(0),
                shipping: Vec::new(),
                info_id: None,
                needs_info: needs.name || needs.phone || needs.email || needs.shipping,
                needs_shipping: needs.flexible,
                urls: if out.native_provider.is_some() { Vec::new() } else { out.provider_url.iter().cloned().collect::<Vec<_>>() }
                    .into_iter()
                    .chain(out.other_methods.iter().map(|m| m.url.clone()))
                    .collect(),
                at: Instant::now(),
            },
        );
        Ok(out)
    }

    /// Pays a Stars form. `expected` must be the total the user confirmed.
    pub async fn pay_stars(&self, form_id: &str, expected: i64) -> Result<PayResult> {
        let id = parse_form_id(form_id)?;
        let form = cached_form(id)?;
        if !form.stars {
            return Err(bad("this invoice is not paid in Stars"));
        }
        check_expected(expected, form.base_total)?;
        let invoice = self.input_invoice(&form.invoice).await?;
        let r = self.client.invoke(&tl::functions::payments::SendStarsForm { form_id: id, invoice }).await.map_err(money_err)?;
        forget_form(id);
        self.payment_result(r).await
    }

    async fn payment_result(&self, r: tl::enums::payments::PaymentResult) -> Result<PayResult> {
        match r {
            tl::enums::payments::PaymentResult::Result(p) => {
                let users = match &p.updates {
                    tl::enums::Updates::Updates(u) => (u.users.clone(), u.chats.clone()),
                    tl::enums::Updates::Combined(u) => (u.users.clone(), u.chats.clone()),
                    _ => (Vec::new(), Vec::new()),
                };
                self.remember(&users.0, &users.1).await;
                Ok(PayResult::Done)
            }
            tl::enums::payments::PaymentResult::PaymentVerificationNeeded(v) if v.url.starts_with("https://") => Ok(PayResult::Verify { url: v.url }),
            tl::enums::payments::PaymentResult::PaymentVerificationNeeded(_) => Err(bad("the bank asked for a check on a page that is not secure; open the invoice in an official app")),
        }
    }

    /// Checks name, phone, email and address with the bot; returns the
    /// shipping options it offers.
    pub async fn validate_payment_info(&self, form_id: &str, info: &RequestedInfo, save: bool) -> Result<Vec<(String, String, i64)>> {
        let id = parse_form_id(form_id)?;
        let form = cached_form(id)?;
        let invoice = self.input_invoice(&form.invoice).await?;
        let tl::enums::payments::ValidatedRequestedInfo::Info(v) = self
            .client
            .invoke(&tl::functions::payments::ValidateRequestedInfo { save, invoice, info: info_to_tl(info)? })
            .await
            .map_err(money_err)?;
        let options: Vec<(String, String, i64)> = v
            .shipping_options
            .unwrap_or_default()
            .into_iter()
            .map(|tl::enums::ShippingOption::Option(o)| {
                let sum = o.prices.iter().map(|tl::enums::LabeledPrice::Price(p)| p.amount).sum();
                (o.id, o.title, sum)
            })
            .collect();
        update_form(id, |f| {
            f.info_id = v.id.clone();
            f.shipping = options.iter().map(|(i, _, a)| (i.clone(), *a)).collect();
        });
        Ok(options)
    }

    /// Sends a card payment with the provider token from the provider's page.
    #[allow(clippy::too_many_arguments)]
    pub async fn send_card_payment(&self, form_id: &str, expected: i64, shipping_id: Option<&str>, tip: i64, credentials: &str, save: bool) -> Result<PayResult> {
        let id = parse_form_id(form_id)?;
        let form = cached_form(id)?;
        if form.stars {
            return Err(bad("this invoice is paid in Stars"));
        }
        if form.needs_info && form.info_id.is_none() {
            return Err(bad("fill in the details the seller asked for first"));
        }
        check_expected(expected, payable_total(&form, shipping_id, tip)?)?;
        let (data, _) = credentials_from_event(credentials)?;
        let invoice = self.input_invoice(&form.invoice).await?;
        let r = self
            .client
            .invoke(&tl::functions::payments::SendPaymentForm {
                form_id: id,
                invoice,
                requested_info_id: form.info_id.clone(),
                shipping_option_id: shipping_id.map(str::to_owned),
                credentials: tl::types::InputPaymentCredentials { save, data: tl::types::DataJson { data }.into() }.into(),
                tip_amount: (tip > 0).then_some(tip),
            })
            .await
            .map_err(money_err)?;
        forget_form(id);
        self.payment_result(r).await
    }

    pub async fn payment_receipt(&self, chat_id: i64, message_id: i32) -> Result<Receipt> {
        let peer = self.input_peer(chat_id).await?;
        let r = self.client.invoke(&tl::functions::payments::GetPaymentReceipt { peer, msg_id: message_id }).await.map_err(money_err)?;
        let prices = |inv: &tl::enums::Invoice| {
            let tl::enums::Invoice::Invoice(i) = inv;
            i.prices.iter().map(|tl::enums::LabeledPrice::Price(p)| Price { label: p.label.clone(), amount: p.amount }).collect::<Vec<_>>()
        };
        Ok(match r {
            tl::enums::payments::PaymentReceipt::Receipt(r) => {
                self.remember(&r.users, &[]).await;
                Receipt {
                    date: i64::from(r.date),
                    title: r.title.clone(),
                    description: r.description.clone(),
                    photo: web_url(&r.photo),
                    recipient: self.people(&r.users).into_iter().find(|p| p.id == r.bot_id),
                    currency: r.currency.clone(),
                    total: r.total_amount,
                    prices: prices(&r.invoice),
                    tip: r.tip_amount,
                    shipping: r.shipping.as_ref().map(|tl::enums::ShippingOption::Option(o)| Price {
                        label: o.title.clone(),
                        amount: o.prices.iter().map(|tl::enums::LabeledPrice::Price(p)| p.amount).sum(),
                    }),
                    info: r.info.as_ref().map(info_of),
                    paid_with: Some(r.credentials_title.clone()).filter(|t| !t.is_empty()),
                    transaction_id: None,
                    stars: false,
                }
            }
            tl::enums::payments::PaymentReceipt::Stars(r) => {
                self.remember(&r.users, &[]).await;
                Receipt {
                    date: i64::from(r.date),
                    title: r.title.clone(),
                    description: r.description.clone(),
                    photo: web_url(&r.photo),
                    recipient: self.people(&r.users).into_iter().find(|p| p.id == r.bot_id),
                    currency: r.currency.clone(),
                    total: r.total_amount,
                    prices: prices(&r.invoice),
                    tip: None,
                    shipping: None,
                    info: None,
                    paid_with: None,
                    transaction_id: Some(r.transaction_id.clone()),
                    stars: true,
                }
            }
        })
    }

    /// Saved order info and whether a card token is saved (by Telegram).
    pub async fn saved_payment_info(&self) -> Result<(Option<RequestedInfo>, bool)> {
        let tl::enums::payments::SavedInfo::Info(s) = self.client.invoke(&tl::functions::payments::GetSavedInfo {}).await?;
        Ok((s.saved_info.as_ref().map(info_of), s.has_saved_credentials))
    }

    pub async fn clear_saved_payment_info(&self, info: bool, credentials: bool) -> Result<()> {
        if !info && !credentials {
            return Ok(());
        }
        self.client.invoke(&tl::functions::payments::ClearSavedInfo { credentials, info }).await?;
        Ok(())
    }

    // ---- revenue (bots and channels you own) ----

    pub async fn revenue(&self, chat_id: i64, ton: bool) -> Result<Revenue> {
        let peer = self.input_peer(chat_id).await?;
        let tl::enums::payments::StarsRevenueStats::Stats(s) =
            self.client.invoke(&tl::functions::payments::GetStarsRevenueStats { dark: false, ton, peer }).await.map_err(money_err)?;
        let tl::enums::StarsRevenueStatus::Status(st) = &s.status;
        Ok(Revenue {
            current: amount_of(&st.current_balance),
            available: amount_of(&st.available_balance),
            overall: amount_of(&st.overall_revenue),
            withdrawal_enabled: st.withdrawal_enabled,
            next_withdrawal_at: st.next_withdrawal_at.map(i64::from),
            usd_rate: s.usd_rate,
        })
    }

    /// The Fragment page that pays out revenue. Needs the two-step password.
    pub async fn revenue_withdrawal_url(&self, chat_id: i64, ton: bool, amount: Option<i64>, password: &str) -> Result<String> {
        if amount.is_some_and(|a| a <= 0) {
            return Err(bad("enter an amount above zero"));
        }
        let peer = self.input_peer(chat_id).await?;
        let (info, check) = self.password_proof(Some(password)).await?;
        if !info.has_password {
            return Err(bad("Telegram requires two-step verification to withdraw. Turn it on in Settings → Two-Step Verification."));
        }
        let tl::enums::payments::StarsRevenueWithdrawalUrl::Url(u) = self
            .client
            .invoke(&tl::functions::payments::GetStarsRevenueWithdrawalUrl { ton, peer, amount, password: check })
            .await
            .map_err(money_err)?;
        safe_https(u.url)
    }

    pub async fn revenue_ads_url(&self, chat_id: i64) -> Result<String> {
        let peer = self.input_peer(chat_id).await?;
        let tl::enums::payments::StarsRevenueAdsAccountUrl::Url(u) =
            self.client.invoke(&tl::functions::payments::GetStarsRevenueAdsAccountUrl { peer }).await.map_err(money_err)?;
        safe_https(u.url)
    }

    // ---- gifts ----

    pub async fn star_gifts(&self) -> Result<Vec<GiftInfo>> {
        Ok(match self.client.invoke(&tl::functions::payments::GetStarGifts { hash: 0 }).await? {
            tl::enums::payments::StarGifts::Gifts(g) => g
                .gifts
                .iter()
                .filter_map(|g| match g {
                    tl::enums::StarGift::Gift(g) => Some(self.gift_info(g)),
                    tl::enums::StarGift::Unique(_) => None,
                })
                .collect(),
            tl::enums::payments::StarGifts::NotModified => Vec::new(),
        })
    }

    /// `None` when the gift can be sent, otherwise Telegram's reason.
    pub async fn can_send_gift(&self, gift_id: i64) -> Result<Option<String>> {
        Ok(match self.client.invoke(&tl::functions::payments::CheckCanSendGift { gift_id }).await.map_err(money_err)? {
            tl::enums::payments::CheckCanSendGiftResult::Ok => None,
            tl::enums::payments::CheckCanSendGiftResult::Fail(f) => Some(text_of(&Some(f.reason)).unwrap_or_else(|| "This gift cannot be sent now.".into())),
        })
    }

    /// Gifts received by `chat_id` (0 = you).
    pub async fn saved_gifts(&self, chat_id: i64, offset: &str) -> Result<GiftPage> {
        let peer = self.input_peer(chat_id).await?;
        let tl::enums::payments::SavedStarGifts::Gifts(g) = self
            .client
            .invoke(&tl::functions::payments::GetSavedStarGifts {
                exclude_unsaved: false,
                exclude_saved: false,
                exclude_unlimited: false,
                exclude_unique: false,
                sort_by_value: false,
                exclude_upgradable: false,
                exclude_unupgradable: false,
                peer_color_available: false,
                exclude_hosted: false,
                peer,
                collection_id: None,
                offset: offset.chars().take(256).collect(),
                limit: 50,
            })
            .await
            .map_err(money_err)?;
        self.remember(&g.users, &g.chats).await;
        let names = self.names(&g.users, &g.chats);
        let items = g
            .gifts
            .iter()
            .map(|tl::enums::SavedStarGift::Gift(s)| {
                let input = match (s.msg_id, s.saved_id) {
                    (Some(m), _) if chat_id == 0 => Some(format!("u:{m}")),
                    (_, Some(id)) => Some(format!("c:{chat_id}:{id}")),
                    (Some(m), None) => Some(format!("u:{m}")),
                    (None, None) => match &s.gift {
                        tl::enums::StarGift::Unique(u) => Some(format!("s:{}", u.slug)),
                        _ => None,
                    },
                };
                let (gift, unique) = match &s.gift {
                    tl::enums::StarGift::Gift(x) => (Some(self.gift_info(x)), None),
                    tl::enums::StarGift::Unique(u) => (None, Some(self.unique_gift_view(u, &names))),
                };
                SavedGift {
                    gift_ref: input,
                    from: s.from_id.as_ref().map(|p| names.peer(p)),
                    date: i64::from(s.date),
                    message: text_of(&s.message),
                    name_hidden: s.name_hidden,
                    unsaved: s.unsaved,
                    pinned: s.pinned_to_top,
                    refunded: s.refunded,
                    can_upgrade: s.can_upgrade,
                    convert_stars: s.convert_stars,
                    upgrade_stars: s.upgrade_stars,
                    transfer_stars: s.transfer_stars,
                    gift,
                    unique,
                }
            })
            .collect();
        Ok(GiftPage { count: g.count, items, next_offset: g.next_offset.filter(|o| !o.is_empty()) })
    }

    async fn input_saved_gift(&self, r: &str) -> Result<tl::enums::InputSavedStarGift> {
        Ok(match parse_gift_ref(r).ok_or_else(|| bad("unknown gift"))? {
            GiftRef::User { msg_id } => tl::types::InputSavedStarGiftUser { msg_id }.into(),
            GiftRef::Chat { chat_id, saved_id } => tl::types::InputSavedStarGiftChat { peer: self.input_peer(chat_id).await?, saved_id }.into(),
            GiftRef::Slug { slug } => tl::types::InputSavedStarGiftSlug { slug }.into(),
        })
    }

    /// Shows or hides a received gift on the profile.
    pub async fn set_gift_shown(&self, gift_ref: &str, shown: bool) -> Result<()> {
        let stargift = self.input_saved_gift(gift_ref).await?;
        self.client.invoke(&tl::functions::payments::SaveStarGift { unsave: !shown, stargift }).await.map_err(money_err)?;
        Ok(())
    }

    /// Turns a received gift into Stars. The gift is gone afterwards.
    pub async fn convert_gift(&self, gift_ref: &str) -> Result<()> {
        let stargift = self.input_saved_gift(gift_ref).await?;
        self.client.invoke(&tl::functions::payments::ConvertStarGift { stargift }).await.map_err(money_err)?;
        Ok(())
    }

    pub async fn unique_gift(&self, slug: &str) -> Result<UniqueGift> {
        let slug = parse_unique_gift(slug).ok_or_else(|| bad("that gift link is not valid"))?;
        let tl::enums::payments::UniqueStarGift::Gift(g) = self.client.invoke(&tl::functions::payments::GetUniqueStarGift { slug }).await.map_err(money_err)?;
        self.remember(&g.users, &g.chats).await;
        let names = self.names(&g.users, &g.chats);
        match &g.gift {
            tl::enums::StarGift::Unique(u) => Ok(self.unique_gift_view(u, &names)),
            tl::enums::StarGift::Gift(_) => Err(bad("that is not a collectible gift")),
        }
    }

    // ---- Premium ----

    pub async fn premium_promo(&self) -> Result<PremiumPromo> {
        let tl::enums::help::PremiumPromo::Promo(p) = self.client.invoke(&tl::functions::help::GetPremiumPromo {}).await?;
        Ok(PremiumPromo {
            status: p.status_text.clone(),
            sections: p.video_sections.clone(),
            options: p
                .period_options
                .iter()
                .map(|tl::enums::PremiumSubscriptionOption::Option(o)| PremiumOption {
                    months: o.months,
                    currency: o.currency.clone(),
                    amount: o.amount,
                    bot_url: o.bot_url.clone(),
                    current: o.current,
                    can_upgrade: o.can_purchase_upgrade,
                })
                .collect(),
        })
    }

    pub async fn premium_gift_options(&self) -> Result<Vec<GiftCodeOption>> {
        let list = self.client.invoke(&tl::functions::payments::GetPremiumGiftCodeOptions { boost_peer: None }).await?;
        Ok(list
            .into_iter()
            .map(|tl::enums::PremiumGiftCodeOption::Option(o)| GiftCodeOption { users: o.users, months: o.months, currency: o.currency, amount: o.amount })
            .filter(|o| o.users == 1)
            .collect())
    }

    pub async fn check_gift_code(&self, link: &str) -> Result<GiftCodeInfo> {
        let slug = parse_gift_code(link).ok_or_else(|| bad("that gift code is not valid"))?;
        let tl::enums::payments::CheckedGiftCode::Code(c) = self.client.invoke(&tl::functions::payments::CheckGiftCode { slug }).await.map_err(money_err)?;
        self.remember(&c.users, &c.chats).await;
        let names = self.names(&c.users, &c.chats);
        Ok(GiftCodeInfo {
            from: c.from_id.as_ref().map(|p| names.peer(p)),
            to: c.to_id,
            date: i64::from(c.date),
            days: c.days,
            used: c.used_date.map(i64::from),
            via_giveaway: c.via_giveaway,
        })
    }

    pub async fn apply_gift_code(&self, link: &str) -> Result<()> {
        let slug = parse_gift_code(link).ok_or_else(|| bad("that gift code is not valid"))?;
        self.client.invoke(&tl::functions::payments::ApplyGiftCode { slug }).await.map_err(money_err)?;
        Ok(())
    }

    // ---- TON ----

    /// Telegram's built-in TON wallet, if this account has one.
    pub async fn wallet_state(&self) -> Result<Option<WalletView>> {
        match self.client.invoke(&tl::functions::wallet::GetState {}).await {
            Ok(tl::enums::WalletState::State(s)) => Ok(Some(WalletView { address: s.address, balance: s.balance, backup_enabled: s.backup_enabled })),
            Ok(tl::enums::WalletState::Empty(_)) => Ok(None),
            Err(e) if matches!(&e, grammers_client::InvocationError::Rpc(r) if r.code == 400 || r.code == 403 || r.code == 501) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub async fn wallet_transactions(&self, offset: &str) -> Result<WalletPage> {
        let tl::enums::wallet::Transactions::Transactions(t) = self
            .client
            .invoke(&tl::functions::wallet::GetTransactions { inbound: false, outbound: false, offset: offset.chars().take(256).collect(), limit: 50 })
            .await
            .map_err(money_err)?;
        self.remember(&t.users, &t.chats).await;
        let names = self.names(&t.users, &t.chats);
        let items = t
            .transactions
            .iter()
            .map(|tl::enums::WalletTransaction::Transaction(x)| WalletTx {
                id: x.id.clone(),
                incoming: x.incoming,
                failed: x.failed,
                amount: x.amount,
                fee: x.fee,
                date: i64::from(x.date),
                peer: match &x.peer {
                    tl::enums::WalletTransactionPeer::User(u) => names.0.get(&u.user_id).cloned().or_else(|| u.domain.clone()).or_else(|| Some(u.address.clone())),
                    tl::enums::WalletTransactionPeer::Address(a) => a.domain.clone().or_else(|| Some(a.address.clone())),
                    tl::enums::WalletTransactionPeer::Onramp(a) => Some(a.provider_name.clone()),
                    tl::enums::WalletTransactionPeer::Channel(c) => names.0.get(&(-1_000_000_000_000 - c.channel_id)).cloned().or_else(|| Some(c.address.clone())),
                    tl::enums::WalletTransactionPeer::TelegramGift(_) => Some("Telegram gift".into()),
                    tl::enums::WalletTransactionPeer::Unsupported => None,
                },
                comment: x.comment.clone(),
                tx_hash: x.tx_hash.clone(),
            })
            .collect();
        Ok(WalletPage { balance: t.balance, items, next_offset: t.next_offset.filter(|o| !o.is_empty()) })
    }
}

fn tx_of(t: &tl::types::StarsTransaction, names: &Names) -> StarsTx {
    use tl::enums::StarsTransactionPeer as P;
    let peer = match &t.peer {
        P::Peer(p) => names.peer(&p.peer),
        P::Fragment => TxPeer { kind: "fragment", id: None, name: Some("Fragment".into()) },
        P::AppStore => TxPeer { kind: "app-store", id: None, name: Some("App Store".into()) },
        P::PlayMarket => TxPeer { kind: "play-market", id: None, name: Some("Google Play".into()) },
        P::PremiumBot => TxPeer { kind: "premium-bot", id: None, name: Some("Premium Bot".into()) },
        P::Ads => TxPeer { kind: "ads", id: None, name: Some("Telegram Ads".into()) },
        P::Api => TxPeer { kind: "api", id: None, name: Some("Bot API".into()) },
        P::Unsupported => TxPeer { kind: "unknown", id: None, name: None },
    };
    StarsTx {
        id: t.id.clone(),
        amount: amount_of(&t.amount),
        date: i64::from(t.date),
        peer,
        title: t.title.clone(),
        description: t.description.clone(),
        photo: web_url(&t.photo),
        refund: t.refund,
        pending: t.pending,
        failed: t.failed,
        gift: t.gift,
        reaction: t.reaction,
        subscription_period: t.subscription_period,
        msg_id: t.msg_id,
        url: t.transaction_url.clone().filter(|u| u.starts_with("https://")),
        premium_months: t.premium_gift_months,
        paid_messages: t.paid_messages,
        stargift: t.stargift.is_some(),
    }
}

fn safe_https(url: String) -> Result<String> {
    if url.starts_with("https://") && url.len() < 4096 {
        Ok(url)
    } else {
        Err(bad("Telegram returned a link that is not secure; not opening it"))
    }
}

/// Telegram's payment errors, as a next step.
fn money_err(error: grammers_client::InvocationError) -> TgError {
    let grammers_client::InvocationError::Rpc(rpc) = &error else {
        return TgError::Rpc(error);
    };
    let wait = rpc.value.map(|v| format!(" Telegram asks you to wait {v} seconds.")).unwrap_or_default();
    let msg = match rpc.name.as_str() {
        "BALANCE_TOO_LOW" | "STARS_BALANCE_TOO_LOW" => "Not enough Stars. Buy more Stars and try again; nothing was paid.".to_owned(),
        "FORM_EXPIRED" | "FORM_ID_EXPIRED" | "FORM_SUBMIT_DUPLICATE" => "This payment form expired; open the invoice again. Nothing was paid.".to_owned(),
        "INVOICE_ALREADY_PAID" | "PAYMENT_ALREADY_PAID" => "This invoice is already paid.".to_owned(),
        "MESSAGE_ID_INVALID" | "INVOICE_INVALID" | "SLUG_INVALID" => "That is not an invoice Telegram can open.".to_owned(),
        "PAYMENT_UNSUPPORTED" => "This payment is not available in third-party apps; use an official Telegram app.".to_owned(),
        "PAYMENT_CREDENTIALS_INVALID" | "PAYMENT_FAILED" => "The payment provider refused the payment; nothing was paid.".to_owned(),
        "REQ_INFO_NAME_INVALID" => "The seller rejected the name.".to_owned(),
        "REQ_INFO_PHONE_INVALID" => "The seller rejected the phone number.".to_owned(),
        "REQ_INFO_EMAIL_INVALID" => "The seller rejected the email address.".to_owned(),
        "ADDRESS_INVALID" | "ADDRESS_STREET_LINE1_INVALID" | "ADDRESS_CITY_INVALID" | "ADDRESS_POSTCODE_INVALID" | "ADDRESS_COUNTRY_INVALID" | "ADDRESS_STATE_INVALID" => {
            "The seller rejected the shipping address.".to_owned()
        }
        "SHIPPING_NOT_AVAILABLE" => "The seller does not ship to that address.".to_owned(),
        "STARGIFT_USAGE_LIMITED" | "STARGIFT_SOLD_OUT" => "This gift is sold out.".to_owned(),
        "STARGIFT_INVALID" => "That gift is no longer available.".to_owned(),
        "STARGIFT_CONVERT_TOO_OLD" => "This gift can no longer be turned into Stars.".to_owned(),
        "STARGIFT_NOT_FOUND" | "SAVED_ID_EMPTY" => "That gift was not found.".to_owned(),
        "GIFT_CODE_INVALID" | "GIFT_SLUG_INVALID" => "That gift code is not valid.".to_owned(),
        "GIFT_SLUG_EXPIRED" => "That gift code has expired.".to_owned(),
        "PREMIUM_SUB_ACTIVE_UNTIL" => format!("Premium is already active; the code can be applied later.{wait}"),
        "PASSWORD_HASH_INVALID" => "Wrong password. Nothing was withdrawn.".to_owned(),
        "PASSWORD_MISSING" => "Turn on two-step verification first.".to_owned(),
        "PASSWORD_TOO_FRESH" | "SESSION_TOO_FRESH" => format!("Telegram does not allow withdrawals so soon after the password or sign-in changed.{wait}"),
        "CHAT_ADMIN_REQUIRED" | "BOT_INVALID" => "Only the owner can do that.".to_owned(),
        "REACTION_INVALID" | "PAID_REACTIONS_DISABLED" => "Star reactions are not enabled for this post.".to_owned(),
        "FLOOD_WAIT" | "FLOOD_PREMIUM_WAIT" => format!("Too many attempts.{wait}"),
        _ => return TgError::Rpc(error),
    };
    TgError::Login(msg)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form(total: i64, max_tip: i64, shipping: &[(&str, i64)], needs_shipping: bool) -> CachedForm {
        CachedForm {
            invoice: InvoiceRef::Slug { slug: "abc".into() },
            stars: false,
            currency: "EUR".into(),
            base_total: total,
            max_tip,
            shipping: shipping.iter().map(|(a, b)| ((*a).to_owned(), *b)).collect(),
            info_id: None,
            needs_info: false,
            needs_shipping,
            urls: Vec::new(),
            at: Instant::now(),
        }
    }

    #[test]
    fn invoice_links() {
        assert_eq!(parse_invoice_link("https://t.me/invoice/AbC_1-2"), Some(InvoiceRef::Slug { slug: "AbC_1-2".into() }));
        assert_eq!(parse_invoice_link("t.me/$xyz"), Some(InvoiceRef::Slug { slug: "xyz".into() }));
        assert_eq!(parse_invoice_link("tg://invoice?slug=q1"), Some(InvoiceRef::Slug { slug: "q1".into() }));
        assert_eq!(parse_invoice_link("https://telegram.me/invoice/abc?x=1"), Some(InvoiceRef::Slug { slug: "abc".into() }));
        assert_eq!(parse_invoice_link("https://t.me/someone"), None);
        assert_eq!(parse_invoice_link("https://t.me/invoice/"), None);
        assert_eq!(parse_invoice_link("https://t.me/invoice/a b"), None);
        assert_eq!(parse_invoice_link("https://evil.example/invoice/abc"), None);
    }

    #[test]
    fn gift_links() {
        assert_eq!(parse_gift_code("https://t.me/giftcode/CODE123").as_deref(), Some("CODE123"));
        assert_eq!(parse_gift_code("tg://giftcode?slug=CODE").as_deref(), Some("CODE"));
        assert_eq!(parse_gift_code("CODE9").as_deref(), Some("CODE9"));
        assert_eq!(parse_gift_code("https://t.me/nope/CODE"), None);
        assert_eq!(parse_unique_gift("https://t.me/nft/PlushPepe-12").as_deref(), Some("PlushPepe-12"));
        assert_eq!(parse_unique_gift("bad slug"), None);
    }

    #[test]
    fn invoice_refs_round_trip_through_json() {
        let r: InvoiceRef = serde_json::from_value(serde_json::json!({ "kind": "stars-topup", "stars": 100, "currency": "USD", "amount": 199 })).unwrap();
        assert_eq!(r, InvoiceRef::StarsTopup { stars: 100, currency: "USD".into(), amount: 199 });
        let g: InvoiceRef = serde_json::from_value(serde_json::json!({ "kind": "star-gift", "peer": 5, "gift_id": 9 })).unwrap();
        assert_eq!(g, InvoiceRef::StarGift { peer: 5, gift_id: 9, hide_name: false, message: None, include_upgrade: false });
        let m: InvoiceRef = serde_json::from_value(serde_json::json!({ "kind": "message", "chat_id": -100, "message_id": 3 })).unwrap();
        assert_eq!(m, InvoiceRef::Message { chat_id: -100, message_id: 3 });
        assert!(serde_json::from_value::<InvoiceRef>(serde_json::json!({ "kind": "free-money" })).is_err());
        let big: InvoiceRef = serde_json::from_value(serde_json::json!({ "kind": "star-gift", "peer": 5, "gift_id": "5170145012310081615" })).unwrap();
        assert!(matches!(big, InvoiceRef::StarGift { gift_id: 5_170_145_012_310_081_615, .. }));
    }

    #[test]
    fn gift_refs() {
        assert_eq!(parse_gift_ref("u:42"), Some(GiftRef::User { msg_id: 42 }));
        assert_eq!(parse_gift_ref("c:-1001234:99"), Some(GiftRef::Chat { chat_id: -1001234, saved_id: 99 }));
        assert_eq!(parse_gift_ref("s:Plush-1"), Some(GiftRef::Slug { slug: "Plush-1".into() }));
        assert_eq!(parse_gift_ref("u:-1"), None);
        assert_eq!(parse_gift_ref("x:1"), None);
        assert_eq!(parse_gift_ref("c:1"), None);
        assert_eq!(parse_gift_ref("s:a/b"), None);
        let g: tl::enums::InputSavedStarGift = tl::types::InputSavedStarGiftUser { msg_id: 7 }.into();
        assert_eq!(format_gift_ref(&g, 0), "u:7");
    }

    #[test]
    fn totals_include_shipping_and_tip_only_when_valid() {
        let f = form(1000, 300, &[("std", 250), ("fast", 900)], true);
        assert_eq!(payable_total(&f, Some("std"), 0).unwrap(), 1250);
        assert_eq!(payable_total(&f, Some("fast"), 300).unwrap(), 2200);
        assert!(payable_total(&f, Some("fast"), 301).is_err(), "tip above max");
        assert!(payable_total(&f, Some("std"), -1).is_err());
        assert!(payable_total(&f, Some("teleport"), 0).is_err());
        assert!(payable_total(&f, None, 0).is_err(), "shipping must be chosen");
        let g = form(500, 0, &[], false);
        assert_eq!(payable_total(&g, None, 0).unwrap(), 500);
        assert!(payable_total(&g, None, 1).is_err(), "no tips allowed");
        let h = form(i64::MAX, 10, &[], false);
        assert!(payable_total(&h, None, 10).is_err(), "overflow");
    }

    #[test]
    fn a_changed_price_is_refused() {
        assert!(check_expected(100, 100).is_ok());
        assert!(check_expected(99, 100).is_err());
        assert!(check_expected(101, 100).is_err());
    }

    #[test]
    fn form_cache_expires_and_is_bounded() {
        remember_form(-77, form(10, 0, &[], false));
        assert_eq!(cached_form(-77).unwrap().base_total, 10);
        update_form(-77, |f| f.info_id = Some("i".into()));
        assert_eq!(cached_form(-77).unwrap().info_id.as_deref(), Some("i"));
        forget_form(-77);
        assert!(cached_form(-77).is_err());
        for i in 0..(MAX_FORMS as i64 + 5) {
            remember_form(10_000 + i, form(i, 0, &[], false));
        }
        assert!(FORMS.lock().unwrap().as_ref().unwrap().len() <= MAX_FORMS);
        assert!(cached_form(10_000 + MAX_FORMS as i64 + 4).is_ok(), "newest kept");
        assert!(parse_form_id("12x").is_err());
    }

    #[test]
    fn card_numbers_are_never_accepted_from_the_provider_page() {
        assert!(looks_like_card_number("4242424242424242"));
        assert!(!looks_like_card_number("4242424242424241"));
        assert!(!looks_like_card_number("1234"));
        let ok = r#"{"credentials":{"token":"tok_1Abc","type":"card"},"title":"Visa *4242"}"#;
        let (data, title) = credentials_from_event(ok).unwrap();
        assert!(data.contains("tok_1Abc"));
        assert_eq!(title, "Visa *4242");
        let raw = r#"{"credentials":{"number":"4242 4242 4242 4242","cvc":"123"}}"#;
        assert!(credentials_from_event(raw).is_err());
        let raw2 = r#"{"credentials":{"number":"4242424242424242"}}"#;
        assert!(credentials_from_event(raw2).is_err());
        assert!(credentials_from_event(r#"{"title":"x"}"#).is_err());
        assert!(credentials_from_event("not json").is_err());
        assert!(credentials_from_event(&format!(r#"{{"credentials":{{"t":"{}"}}}}"#, "a".repeat(20_000))).is_err());
    }

    #[test]
    fn requested_info_is_checked() {
        let mut i = RequestedInfo { name: Some(" Ada ".into()), ..Default::default() };
        let tl::enums::PaymentRequestedInfo::Info(t) = info_to_tl(&i).unwrap();
        assert_eq!(t.name.as_deref(), Some("Ada"));
        assert_eq!(t.email, None);
        i.shipping_address = Some(Address { street_line1: "1 Road".into(), city: "Town".into(), country_iso2: "de".into(), post_code: "123".into(), ..Default::default() });
        let tl::enums::PaymentRequestedInfo::Info(t) = info_to_tl(&i).unwrap();
        let Some(tl::enums::PostAddress::Address(a)) = t.shipping_address else { panic!() };
        assert_eq!(a.country_iso2, "DE");
        i.shipping_address.as_mut().unwrap().country_iso2 = "Germany".into();
        assert!(info_to_tl(&i).is_err());
        i.shipping_address.as_mut().unwrap().country_iso2 = "DE".into();
        i.shipping_address.as_mut().unwrap().city = " ".into();
        assert!(info_to_tl(&i).is_err());
        let back = info_of(&tl::types::PaymentRequestedInfo { name: Some("A".into()), phone: None, email: None, shipping_address: None }.into());
        assert_eq!(back.name.as_deref(), Some("A"));
    }

    #[test]
    fn amounts() {
        assert_eq!(amount_of(&tl::types::StarsAmount { amount: 5, nanos: 10 }.into()), Amount { value: 5, nanos: 10, ton: false });
        assert_eq!(amount_of(&tl::types::StarsTonAmount { amount: 1_500_000_000 }.into()), Amount { value: 1_500_000_000, nanos: 0, ton: true });
    }

    #[test]
    fn links_must_be_https() {
        assert!(safe_https("https://fragment.com/x".into()).is_ok());
        assert!(safe_https("http://fragment.com/x".into()).is_err());
        assert!(safe_https("javascript:alert(1)".into()).is_err());
    }

    #[test]
    fn transactions_describe_their_peer() {
        let names = Names(HashMap::from([(42, "Bot".to_owned())]));
        let mut t = tl::types::StarsTransaction {
            refund: false, pending: false, failed: false, gift: false, reaction: true, stargift_upgrade: false, business_transfer: false,
            stargift_resale: false, posts_search: false, stargift_prepaid_upgrade: false, stargift_drop_original_details: false,
            phonegroup_message: false, stargift_auction_bid: false, offer: false, id: "t1".into(),
            amount: tl::types::StarsAmount { amount: -5, nanos: 0 }.into(), date: 9,
            peer: tl::types::StarsTransactionPeer { peer: tl::types::PeerUser { user_id: 42 }.into() }.into(),
            title: None, description: None, photo: None, transaction_date: None, transaction_url: Some("http://x".into()), bot_payload: None,
            msg_id: Some(3), extended_media: None, subscription_period: None, giveaway_post_id: None, stargift: None, floodskip_number: None,
            starref_commission_permille: None, starref_peer: None, starref_amount: None, paid_messages: None, premium_gift_months: None,
            ads_proceeds_from_date: None, ads_proceeds_to_date: None,
        };
        let v = tx_of(&t, &names);
        assert_eq!(v.peer.name.as_deref(), Some("Bot"));
        assert_eq!(v.amount.value, -5);
        assert!(v.reaction);
        assert_eq!(v.url, None, "non-https link dropped");
        t.peer = tl::enums::StarsTransactionPeer::Fragment;
        assert_eq!(tx_of(&t, &names).peer.kind, "fragment");
    }

    #[test]
    fn errors_are_explained() {
        let e = |n: &str| money_err(grammers_client::InvocationError::Rpc(grammers_client::sender::RpcError { code: 400, name: n.into(), value: None, caused_by: None })).to_string();
        assert!(e("BALANCE_TOO_LOW").contains("nothing was paid"));
        assert!(e("FORM_EXPIRED").contains("expired"));
        assert!(e("SOMETHING_NEW").contains("SOMETHING_NEW"));
    }
}

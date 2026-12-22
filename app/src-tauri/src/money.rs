//! Money commands: Stars, payment forms, the payment provider's page,
//! receipts, revenue, gifts, Premium and TON.
//!
//! Card payments never pass through MelloGram's own page. The provider's
//! payment page opens in a separate window with no access to the app's
//! commands; when the shopper submits, the page calls
//! `TelegramWebviewProxy.postEvent("payment_form_submit", …)` (the interface
//! Telegram's payment pages use), which a small script turns into a
//! navigation to a reserved address. That navigation is cancelled here and its
//! data, a provider token, goes to Telegram. Card numbers are refused.

use std::sync::Arc;

use mellogram_telegram::money::{
    self, Amount, GiftCodeInfo, GiftInfo, GiftPage, InvoiceForm, InvoiceRef, PayResult, PremiumPromo, Receipt, RequestedInfo, Revenue,
    SubPage, TopupOption, TxPage, UniqueGift, WalletPage, WalletView,
};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;
use zeroize::Zeroizing;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Host the payment page's script navigates to with its result. `.invalid`
/// can never resolve, so nothing leaves the machine if interception fails.
const RESULT_HOST: &str = "mellogram-pay.invalid";

/// Gives the provider page the `TelegramWebviewProxy` it expects.
#[cfg(desktop)]
const PROXY_JS: &str = r#"(function () {
  if (window.TelegramWebviewProxy) return;
  function post(name, data) {
    var text = typeof data === "string" ? data : JSON.stringify(data || {});
    var url = "https://mellogram-pay.invalid/event?name=" + encodeURIComponent(String(name)) + "&data=" + encodeURIComponent(text);
    try { window.top.location.href = url; } catch (e) { window.location.href = url; }
  }
  window.TelegramWebviewProxy = { postEvent: post };
})();"#;

/// What the payment window reported.
#[derive(Debug, PartialEq, Eq)]
pub enum PageEvent {
    Submitted(String),
    Closed,
}

/// Reads `name` and `data` from a result navigation; `None` for any other URL.
pub fn page_event(url: &str) -> Option<(String, String)> {
    let parsed = tauri::Url::parse(url).ok()?;
    if parsed.scheme() != "https" || parsed.host_str() != Some(RESULT_HOST) {
        return None;
    }
    let mut name = None;
    let mut data = None;
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "name" => name = Some(v.into_owned()),
            "data" => data = Some(v.into_owned()),
            _ => {}
        }
    }
    Some((name?, data.unwrap_or_default()))
}

/// Whether the payment window may go to `url`: https pages only.
pub fn allowed_in_payment_window(url: &str) -> bool {
    tauri::Url::parse(url).is_ok_and(|u| u.scheme() == "https" && u.host_str().is_some_and(|h| h != RESULT_HOST))
}

/// Opens `url` in a separate window and waits for the page to submit or for
/// the user to close it. `close_on_telegram` ends a bank check when the page
/// returns to Telegram.
#[cfg(desktop)]
async fn payment_window(app: &tauri::AppHandle, url: &str, title: &str, close_on_telegram: bool) -> R<PageEvent> {
    use std::sync::Mutex;
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

    if !allowed_in_payment_window(url) {
        return Err("Telegram sent a payment page that is not secure; not opening it.".into());
    }
    let target = tauri::Url::parse(url).map_err(err)?;
    let label = format!("mellopay{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0));
    let (tx, rx) = tokio::sync::oneshot::channel::<PageEvent>();
    let tx = Arc::new(Mutex::new(Some(tx)));
    let nav_tx = Arc::clone(&tx);
    let nav_label = label.clone();
    let nav_app = app.clone();
    let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(target))
        .title(title)
        .inner_size(480.0, 720.0)
        .initialization_script(PROXY_JS)
        .on_navigation(move |u| {
            let s = u.as_str();
            if let Some((name, data)) = page_event(s) {
                if name == "payment_form_submit" {
                    if let Some(t) = nav_tx.lock().unwrap().take() {
                        let _ = t.send(PageEvent::Submitted(data));
                    }
                    if let Some(w) = nav_app.get_webview_window(&nav_label) {
                        let _ = w.close();
                    }
                }
                return false;
            }
            if close_on_telegram && (u.scheme() == "tg" || u.host_str().is_some_and(|h| h == "t.me" || h.ends_with(".t.me"))) {
                if let Some(t) = nav_tx.lock().unwrap().take() {
                    let _ = t.send(PageEvent::Closed);
                }
                if let Some(w) = nav_app.get_webview_window(&nav_label) {
                    let _ = w.close();
                }
                return false;
            }
            allowed_in_payment_window(s)
        })
        .build()
        .map_err(err)?;
    let close_tx = Arc::clone(&tx);
    window.on_window_event(move |e| {
        if matches!(e, tauri::WindowEvent::Destroyed | tauri::WindowEvent::CloseRequested { .. }) {
            if let Some(t) = close_tx.lock().unwrap().take() {
                let _ = t.send(PageEvent::Closed);
            }
        }
    });
    match tokio::time::timeout(std::time::Duration::from_secs(20 * 60), rx).await {
        Ok(Ok(ev)) => Ok(ev),
        Ok(Err(_)) => Ok(PageEvent::Closed),
        Err(_) => {
            let _ = window.close();
            Ok(PageEvent::Closed)
        }
    }
}

#[cfg(mobile)]
async fn payment_window(_app: &tauri::AppHandle, _url: &str, _title: &str, _close_on_telegram: bool) -> R<PageEvent> {
    Err("Card payments need a separate secure window, which the Android app does not have yet. Pay with Stars, or use an official Telegram app for card payments. Nothing was paid.".into())
}

// ---- Stars ----

#[derive(Serialize)]
pub struct StarsOverview {
    balance: Amount,
    ton: Option<Amount>,
}

#[tauri::command]
pub async fn stars_overview(state: S<'_>) -> R<StarsOverview> {
    let tg = state.telegram().await?;
    let balance = tg.stars_balance(false).await.map_err(err)?;
    let ton = tg.stars_balance(true).await.ok().filter(|a| a.value != 0);
    Ok(StarsOverview { balance, ton })
}

#[tauri::command]
pub async fn stars_transactions(state: S<'_>, ton: Option<bool>, direction: Option<String>, offset: Option<String>) -> R<TxPage> {
    state
        .telegram()
        .await?
        .stars_transactions(ton.unwrap_or(false), direction.as_deref().unwrap_or("all"), offset.as_deref().unwrap_or(""))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn stars_subscriptions(state: S<'_>, offset: Option<String>) -> R<SubPage> {
    state.telegram().await?.stars_subscriptions(offset.as_deref().unwrap_or("")).await.map_err(err)
}

#[tauri::command]
pub async fn set_stars_subscription(state: S<'_>, id: String, cancel: bool) -> R<()> {
    state.telegram().await?.set_stars_subscription(&id, cancel).await.map_err(err)
}

#[tauri::command]
pub async fn renew_stars_subscription(state: S<'_>, id: String) -> R<()> {
    state.telegram().await?.renew_stars_subscription(&id).await.map_err(err)
}

#[tauri::command]
pub async fn stars_topup_options(state: S<'_>) -> R<Vec<TopupOption>> {
    state.telegram().await?.stars_topup_options().await.map_err(err)
}

#[tauri::command]
pub async fn send_paid_reaction(state: S<'_>, chat_id: i64, message_id: i32, count: i32, anonymous: Option<bool>) -> R<()> {
    state.telegram().await?.send_paid_reaction(chat_id, message_id, count, anonymous.unwrap_or(false)).await.map_err(err)
}

// ---- invoices ----

/// The payment form for an invoice. `invoice` is an [`InvoiceRef`]; a link
/// (`t.me/invoice/…`, `t.me/$…`) may be passed as `link` instead.
#[tauri::command]
pub async fn invoice_form(state: S<'_>, invoice: Option<InvoiceRef>, link: Option<String>) -> R<InvoiceForm> {
    let invoice = match (invoice, link) {
        (Some(i), _) => i,
        (None, Some(l)) => money::parse_invoice_link(&l).ok_or("That is not an invoice link.")?,
        (None, None) => return Err("No invoice given.".into()),
    };
    state.telegram().await?.invoice_form(&invoice).await.map_err(err)
}

/// Pays a Stars invoice. `expected` is the total the user confirmed.
#[tauri::command]
pub async fn pay_stars_invoice(state: S<'_>, form_id: String, expected: i64) -> R<PayResult> {
    state.telegram().await?.pay_stars(&form_id, expected).await.map_err(err)
}

#[tauri::command]
pub async fn validate_payment_info(state: S<'_>, form_id: String, info: RequestedInfo, save: Option<bool>) -> R<Vec<Value>> {
    let options = state.telegram().await?.validate_payment_info(&form_id, &info, save.unwrap_or(false)).await.map_err(err)?;
    Ok(options.into_iter().map(|(id, title, amount)| json!({ "id": id, "title": title, "amount": amount })).collect())
}

/// Opens the provider's payment page and, when the shopper submits there,
/// sends the payment. `expected` must equal the total shown and confirmed.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn pay_with_provider(
    app: tauri::AppHandle,
    state: S<'_>,
    form_id: String,
    expected: i64,
    shipping_id: Option<String>,
    tip: Option<i64>,
    save: Option<bool>,
    method: Option<usize>,
) -> R<Value> {
    let tip = tip.unwrap_or(0);
    let (total, currency) = money::form_total(&form_id, shipping_id.as_deref(), tip).map_err(err)?;
    if total != expected {
        return Err("The price changed since it was shown; nothing was paid. Review the new amount and confirm again.".into());
    }
    let page = money::provider_page(&form_id, method.unwrap_or(0)).map_err(err)?;
    let host = tauri::Url::parse(&page).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_default();
    let event = payment_window(&app, &page, &format!("Payment ({total} {currency}) — {host}"), false).await?;
    let PageEvent::Submitted(data) = event else {
        return Ok(json!({ "result": "cancelled" }));
    };
    let data = Zeroizing::new(data);
    let tg = state.telegram().await?;
    let r = tg.send_card_payment(&form_id, expected, shipping_id.as_deref(), tip, &data, save.unwrap_or(false)).await.map_err(err)?;
    if let PayResult::Verify { url } = &r {
        // The bank's check opens in the same kind of window; the result
        // arrives as a message from the bot, so only wait for it to close.
        let _ = payment_window(&app, url, "Payment check", true).await?;
        return Ok(json!({ "result": "verified-or-closed" }));
    }
    Ok(serde_json::to_value(r).map_err(err)?)
}

#[tauri::command]
pub async fn payment_receipt(state: S<'_>, chat_id: i64, message_id: i32) -> R<Receipt> {
    state.telegram().await?.payment_receipt(chat_id, message_id).await.map_err(err)
}

#[tauri::command]
pub async fn saved_payment_info(state: S<'_>) -> R<Value> {
    let (info, has_credentials) = state.telegram().await?.saved_payment_info().await.map_err(err)?;
    Ok(json!({ "info": info, "has_credentials": has_credentials }))
}

#[tauri::command]
pub async fn clear_saved_payment_info(state: S<'_>, info: bool, credentials: bool) -> R<()> {
    state.telegram().await?.clear_saved_payment_info(info, credentials).await.map_err(err)
}

// ---- revenue ----

#[tauri::command]
pub async fn revenue_stats(state: S<'_>, chat_id: i64, ton: Option<bool>) -> R<Revenue> {
    state.telegram().await?.revenue(chat_id, ton.unwrap_or(false)).await.map_err(err)
}

/// Fragment's withdrawal page for a bot's or channel's revenue.
#[tauri::command]
pub async fn revenue_withdrawal_url(state: S<'_>, chat_id: i64, ton: Option<bool>, amount: Option<i64>, password: String) -> R<String> {
    let password = Zeroizing::new(password);
    state.telegram().await?.revenue_withdrawal_url(chat_id, ton.unwrap_or(false), amount, &password).await.map_err(err)
}

#[tauri::command]
pub async fn revenue_ads_url(state: S<'_>, chat_id: i64) -> R<String> {
    state.telegram().await?.revenue_ads_url(chat_id).await.map_err(err)
}

// ---- gifts ----

#[tauri::command]
pub async fn star_gifts(state: S<'_>) -> R<Vec<GiftInfo>> {
    state.telegram().await?.star_gifts().await.map_err(err)
}

#[tauri::command]
pub async fn can_send_gift(state: S<'_>, gift_id: String) -> R<Option<String>> {
    let id: i64 = gift_id.parse().map_err(|_| "unknown gift")?;
    state.telegram().await?.can_send_gift(id).await.map_err(err)
}

#[tauri::command]
pub async fn saved_gifts(state: S<'_>, chat_id: Option<i64>, offset: Option<String>) -> R<GiftPage> {
    state.telegram().await?.saved_gifts(chat_id.unwrap_or(0), offset.as_deref().unwrap_or("")).await.map_err(err)
}

#[tauri::command]
pub async fn set_gift_shown(state: S<'_>, gift_ref: String, shown: bool) -> R<()> {
    state.telegram().await?.set_gift_shown(&gift_ref, shown).await.map_err(err)
}

#[tauri::command]
pub async fn convert_gift(state: S<'_>, gift_ref: String) -> R<()> {
    state.telegram().await?.convert_gift(&gift_ref).await.map_err(err)
}

#[tauri::command]
pub async fn unique_gift(state: S<'_>, slug: String) -> R<UniqueGift> {
    state.telegram().await?.unique_gift(&slug).await.map_err(err)
}

// ---- Premium ----

#[tauri::command]
pub async fn premium_promo(state: S<'_>) -> R<PremiumPromo> {
    state.telegram().await?.premium_promo().await.map_err(err)
}

#[tauri::command]
pub async fn premium_gift_options(state: S<'_>) -> R<Vec<money::GiftCodeOption>> {
    state.telegram().await?.premium_gift_options().await.map_err(err)
}

#[tauri::command]
pub async fn check_gift_code(state: S<'_>, code: String) -> R<GiftCodeInfo> {
    state.telegram().await?.check_gift_code(&code).await.map_err(err)
}

#[tauri::command]
pub async fn apply_gift_code(state: S<'_>, code: String) -> R<()> {
    state.telegram().await?.apply_gift_code(&code).await.map_err(err)
}

// ---- TON ----

#[tauri::command]
pub async fn wallet_state(state: S<'_>) -> R<Option<WalletView>> {
    state.telegram().await?.wallet_state().await.map_err(err)
}

#[tauri::command]
pub async fn wallet_transactions(state: S<'_>, offset: Option<String>) -> R<WalletPage> {
    state.telegram().await?.wallet_transactions(offset.as_deref().unwrap_or("")).await.map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_reserved_address_carries_results() {
        let (n, d) = page_event("https://mellogram-pay.invalid/event?name=payment_form_submit&data=%7B%22credentials%22%3A%7B%7D%7D").unwrap();
        assert_eq!(n, "payment_form_submit");
        assert_eq!(d, r#"{"credentials":{}}"#);
        assert!(page_event("https://example.com/event?name=payment_form_submit&data=x").is_none());
        assert!(page_event("http://mellogram-pay.invalid/event?name=x").is_none());
        assert!(page_event("https://mellogram-pay.invalid/event?data=x").is_none());
    }

    #[test]
    fn payment_window_stays_on_https() {
        assert!(allowed_in_payment_window("https://pay.example.com/form"));
        assert!(!allowed_in_payment_window("http://pay.example.com/form"));
        assert!(!allowed_in_payment_window("file:///etc/passwd"));
        assert!(!allowed_in_payment_window("javascript:alert(1)"));
        assert!(!allowed_in_payment_window("https://mellogram-pay.invalid/x"));
    }
}

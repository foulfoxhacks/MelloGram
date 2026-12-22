# Account security and Money — parity report

Branch: `worktree-agent-a7b8f13c425a2f8e1`. Written from Telegram's documented
API (layer 233 schema, core.telegram.org/api/srp); no Telegram client code used.

**Nothing here has been tried against Telegram's servers** (there is no test
account). What is verified: unit tests, a compiling build, and the UI clicked
through against the fake backend (`scripts/ui-preview.mjs`) on desktop and
mobile layouts.

## Account security

| Feature | Native (desktop + Android) | Web client |
|---|---|---|
| Turn on two-step verification (password, hint, recovery email) | Yes | Yes (mtcute's SRP) |
| Change password | Yes, asks for current password first | Yes |
| Change hint | Yes (password re-sent with a fresh salt, as the API requires) | Yes |
| Set / change / remove recovery email; confirm code, resend, cancel | Yes | Yes |
| Turn off | Yes: current password, then a confirmation that says what is lost | Yes |
| Forgot password: recovery email code, then new password or none | Yes, signed in and on the sign-in screen | Yes (signed in; removes the password) |
| Reset with 7-day wait, cancel a pending reset | Yes, with countdown | Yes |
| Password strength meter | Yes (zxcvbn, in Rust) | No |
| Change phone number | Yes, with confirmation | Yes |
| Change login email | Yes, when the account has one | No |
| Passkeys | List and remove. Creating one is not possible: passkeys belong to telegram.org, and a webview on another origin cannot create WebAuthn credentials for it | No |

Backend: `crates/mellogram-telegram/src/account_security.rs`. SRP for the
current password reuses the sign-in code (`srp_check`). New passwords are
hashed with Telegram's `new_algo`. 32 random bytes are appended to `salt1`,
and `v = g^PH2 mod p` is stored. The prime is checked first: it must be a full
2048-bit safe prime, and g must be from 2 to 7 (this stops grammers' panic on
other values).
A test plays the server side of SRP with our verifier and checks that the
sign-in proof (grammers `calculate_2fa`) matches. `EMAIL_UNCONFIRMED_n` comes
back as "code sent", not as an error. Each change is one server call, and the
UI reloads the state from Telegram afterwards. Passwords are wiped from memory
(`zeroize`) in the command layer.

## Money

| Feature | Native | Web |
|---|---|---|
| Stars balance, history (all/in/out, paged) | Yes | Yes (first page) |
| Buy Stars (top-up options, then invoice) | Yes, desktop only: card form on the provider's page | No (needs the provider window) |
| Pay Stars invoices (links, messages, mini apps) | Yes | Links only |
| Paid media | "Pay / unlock…" on unsupported media (message invoice) | No |
| Star reactions | "Send Stars ⭐…" on channel posts | No |
| Stars subscriptions: cancel, restore, renew | Yes | Cancel and restore |
| Bot/channel revenue, Fragment withdrawal (needs 2FA password), ads account | Yes (Stars and TON) | No |
| Card payments | Desktop: the provider's page opens in a separate window with no access to app commands. Its `TelegramWebviewProxy.postEvent("payment_form_submit")` turns into a navigation to `mellogram-pay.invalid`, which is intercepted. Only a provider token is sent, and a token that looks like a card number (Luhn) is refused. Order details, shipping and tips are handled; 3-D Secure opens in the same kind of window. Android: refused with an explanation (Tauri mobile has no second window). Native-only providers (Stripe/Smartglocal card forms) are refused, because they would need raw card entry | No |
| Receipts | "Payment receipt" on a message | No |
| Saved order info and card tokens: view, clear | Yes | No |
| Gifts: catalogue, send (with message and hidden name), received gifts, show/hide on profile, convert to Stars, collectible details and lookup | Yes | Received gifts: show/hide, convert |
| Premium: features page, subscribe (Premium bot invoice or bot), gift codes (check/apply), gift Premium paid in Stars | Yes | Gift codes |
| TON: TON balance and history (Stars API `ton`), built-in wallet balance and history (`wallet.*`), TON revenue withdrawal | View only | No |

Exact amount and recipient: every payment dialog shows recipient, line items
and total, then asks for an explicit confirmation. The backend remembers each
form it fetched (id, total, currency, shipping options) and refuses to pay
unless the caller repeats the exact total it showed. The web client fetches
the form again just before paying and stops if the total changed.

API for the bots/mini-app agent: `window.MelloMoney.openInvoice(slugOrInvoice)`.
It takes a slug, a `t.me/invoice/…` or `t.me/$…` link, `{ chat_id, message_id }`,
or an `InvoiceRef` object (`{ kind: "slug" | "message" | "stars-topup" |
"star-gift" | "premium-gift-stars" | "chat-invite", … }`). It resolves to
`{ result: "done" | "cancelled" | "unsupported" | "error" | … }`. The same
function is at `window.MelloGram.Money.openInvoice`. The Tauri command
`invoice_form` also accepts `{ link }`.

## Not possible or not done

- **Staking ("Stake Grams")**: layer 233 has no staking methods. The only
  match, `inputMediaStakeDice`, is a dice game. The TON page explains this and
  opens `@wallet` after a confirmation.
- **Sending TON**: `wallet.sendTransfer` needs a transfer signed with the
  wallet key, which Telegram keeps on the phone. MelloGram shows wallet balance
  and history only.
- **Gift upgrade, transfer, resale, auctions, collections; Stars gifting to
  others; giveaways**: API present, not wired.
- **Login-screen "Forgot password?"**: the app only learns whether a recovery
  email exists by trying, so the dialog asks the user which path to take.
- **Invoice detection**: invoices and paid media still render as unsupported
  media. The menu actions try them as invoices, and Telegram's error says when
  a message is not one.
- **Buy buttons** (`inlineButtonTypeBuy`) still show as unsupported. That code
  belongs to the bots agent, who can call `MelloMoney.openInvoice({ chat_id,
  message_id })`.

## Shared files touched (small additive edits)

- `crates/mellogram-telegram/src/lib.rs`: two `pub mod` lines.
- `crates/mellogram-telegram/Cargo.toml`: sha2, hmac, pbkdf2, num-bigint
  (versions grammers already uses) and serde_json.
- `app/src-tauri/src/lib.rs`: two `mod` lines and handler entries.
- `app/src-tauri/src/commands.rs`: `after_login` made `pub(crate)`.
- `app/ui/settings.js`: `Settings.addPage(key, page, after)`.
- `app/ui/app.js`: "Forgot password?" button on the password step, and
  `.filter(Boolean)` on login fields.
- `app/ui/index.html`: `money.css`, `account_security.js`, `money.js`.
- `scripts/ui-preview.mjs`: fake-backend answers.
- `services/web-client/public/chats.js`, `styles.css`: install the web module
  and its styles.

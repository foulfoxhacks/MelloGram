# Telegram secret chats (desktop + Android app)

**Experimental, off by default, not externally reviewed.** This is an
independent implementation of Telegram's documented secret chat protocol
(core.telegram.org/api/end-to-end, seq_no, PFS). It is separate from MelloGram's
own end-to-end overlay (`crates/mellogram-e2e`), and the UI labels it
"Telegram end-to-end · experimental · stored only on this device".

## What was built

| Layer | Where | What |
|---|---|---|
| Protocol (no network) | `crates/mellogram-secret` | DH (`dh.rs`): prime and `g` checks, `g_a`/`g_b` range checks, key fingerprint, key visualization. MTProto 2.0 E2E encryption (`crypto.rs`): AES-256-IGE, `msg_key` from SHA-256 with x=0/8 by role, fail-closed on a bad `msg_key` or padding. Decrypted-message TL (`tl.rs`) up to layer 144, with negotiation down to layer 73 (46 assumed until the peer says otherwise). Sequence numbers (`seq.rs`): `in_seq_no`/`out_seq_no`, gap detection, resend requests, replay and `random_id` dedup. Chat state machine (`chat.rs`): request/accept/discard, TTL, read receipts, typing, delete, screenshot notice, re-keying after 100 messages or a week (`requestKey`/`acceptKey`/`commitKey`/`abortKey`) |
| Telegram transport | `crates/mellogram-telegram/src/secret.rs` | `messages.getDhConfig`, `requestEncryption`/`acceptEncryption`/`discardEncryption`, `sendEncrypted`/`sendEncryptedService`/`sendEncryptedFile` (encrypted upload with key+iv), `readEncryptedHistory`, `setEncryptedTyping`; the update pump forwards `updateEncryption`, `updateNewEncryptedMessage`, `updateEncryptedChatTyping`, `updateEncryptedMessagesRead` as `TgEvent::Secret` |
| App | `app/src-tauri/src/secret_chats.rs` | A per-account store sealed with the install's device key (`<config>/secret-chats/<slot>/vault.sealed`, private file mode). It is never part of a settings backup or export, and plaintext buffers are zeroized. An update worker plus 18 commands: status, enable, wipe, start, accept, close, history, send text, file, sticker, open media, TTL, delete, clear, typing, mark read, key, rekey |
| UI | `app/ui/secret.js`, `secret.css` | Settings → Secret Chats (experimental): a toggle with a confirmation dialog showing the warning. Once it's on: a 🔐 list, start from a user, accept incoming, a conversation view with attachments (≤20 MB), voice and stickers, a key image and emoji for verification, a TTL picker, and close/wipe. Fake-backend handlers are in `scripts/ui-preview.mjs` |

## Verified here
- 56 unit tests: crypto round trips and fail-closed cases, DH parameter
  checks, seq_no gaps and replays, layer negotiation, TL encode/decode,
  re-key state machine, store sealing.
- Clippy and the workspace tests (see the coordinator's merge log).

## Not verified / before release
- No live account: interop with official clients (key exchange, layer
  negotiation, file decryption, re-keying) has not been tried.
- **Needs an external security review** before the experimental label comes
  off. Specific points: DH parameter validation, `msg_key` checks, the
  re-key race when both sides start one, and the at-rest vault.
- Secret chats are bound to this device and account, as in the official apps.
  Uninstalling or wiping the app loses them.

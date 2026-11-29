# API and authentication audit

## Clients and state

- Desktop and Android call `crates/mellogram-telegram` for Telegram MTProto, using a local SQLite session.
- Browser preview has a separate `@mtcute/web` flow, IndexedDB session, and opaque-byte Telegram relay.
- MelloID auth is a separate identity/profile service. It does not deliver MelloGram Telegram login codes.
- No shared MelloGram SMS-provider backend exists.

## Observed protocol flow

The Pixel AVD `auth.sendCode` flow reached Telegram, which reported app delivery and a five-digit code length. The subsequent `auth.resendCode` returned RPC 406 `SEND_CODE_UNAVAILABLE`. Source passes Telegram's `next_type` into the code-delivery model; the UI had shown a generic resend action when that field was absent. Telegram's [authorization guide](https://core.telegram.org/api/auth) defines `next_type` as the next code method, and [`auth.resendCode`](https://core.telegram.org/method/auth.resendCode) documents `SEND_CODE_UNAVAILABLE` when no resend option remains. The targeted fix now checks this state before resending and handles Telegram's RPC message explicitly.

## Support boundary

SMS is not an MelloGram feature or gateway in this checkout. Telegram may select SMS or another route in situations it permits; clients must reflect Telegram's response and cannot manufacture delivery capability. Some Telegram login options are limited to official mobile apps. No TLS/auth checks, rate limits, or code verification were bypassed.

## Validation status

- Rust unit test covers the no-next-delivery resend guard.
- Web test covers friendly mapping of `SEND_CODE_UNAVAILABLE`.
- Android and Windows builds pass; live send/resend behavior was reproduced on Pixel AVD.
- Code submission, authorized session creation, live MelloID sign-in, browser session restoration, and Windows login remain unverified.

Never store verification codes, passwords, API hashes, tokens, SQLite session files, or MTProto auth keys in logs or audit artifacts.

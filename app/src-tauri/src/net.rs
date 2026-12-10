//! Shared HTTPS agent for the few plain web requests the app makes
//! (update check, themes, MelloID, health checks, WakaTime).

use std::time::Duration;

/// A ureq agent that honours HTTPS_PROXY/ALL_PROXY and, when given, stops a
/// request after `timeout`. HTTP error statuses come back as
/// `ureq::Error::StatusCode`.
pub fn agent(timeout: Option<Duration>) -> ureq::Agent {
    ureq::Agent::config_builder().proxy(ureq::Proxy::try_from_env()).timeout_global(timeout).build().into()
}

/// Reads at most `limit` bytes of a response body as text.
pub fn read_text(resp: ureq::http::Response<ureq::Body>, limit: u64) -> std::io::Result<String> {
    use std::io::Read;
    let mut text = String::new();
    resp.into_body().into_reader().take(limit).read_to_string(&mut text)?;
    Ok(text)
}

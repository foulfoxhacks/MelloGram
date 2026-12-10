//! Everyday conveniences: web search, inserting dates, hiding blocked users,
//! and colour-blind friendly status indicators.

use mellogram_core::{Category, Permission, Plugin, PluginContext, PluginManifest};

ui_plugin!(
    WebSearch, "web-search", "Web Search", Chat,
    "Adds “Search the web” to the message menu, using the search engine you choose.",
    "Vencord: ReplaceGoogleSearch", false, "web-search.js", [Permission::Ui, Permission::ReadMessages],
    [
        SettingDef::select("engine", "Search engine", "duckduckgo", &[
            ("duckduckgo", "DuckDuckGo"),
            ("google", "Google"),
            ("bing", "Bing"),
            ("startpage", "Startpage"),
            ("brave", "Brave Search"),
            ("custom", "Custom"),
        ]),
        SettingDef::text("custom", "Custom search URL", "").describe("An https:// address with %s where the search terms go."),
    ]
);

ui_plugin!(
    InsertTime, "insert-time", "Insert Time", Chat,
    "A composer button that inserts a date or time in your locale, with the time zone.",
    "Vencord: SendTimestamps", false, "insert-time.js", [Permission::Ui],
    []
);

ui_plugin!(
    HideBlocked, "hide-blocked", "Hide Blocked", Privacy,
    "Collapses messages from people you have blocked in groups you share with them.",
    "Vencord: NoBlockedMessages", false, "hide-blocked.js", [Permission::Ui, Permission::ReadMessages],
    [SettingDef::select("mode", "Blocked messages", "collapse", &[
        ("collapse", "Collapse (click to show)"),
        ("remove", "Hide completely"),
    ])]
);

/// Status dots that don't rely on colour alone.
pub struct ColorSafeStatus;

impl Plugin for ColorSafeStatus {
    fn manifest(&self) -> PluginManifest {
        PluginManifest {
            description: "Online dots get a check mark and higher contrast, so status doesn't depend on telling green from grey.",
            inspired_by: Some("Vencord: ColorSighted"),
            permissions: &[Permission::Styles],
            ..PluginManifest::new("color-safe-status", "Colour-safe Status", Category::Appearance)
        }
    }

    fn css(&self, _: &PluginContext) -> Option<String> {
        Some(
            ".mg-avatar.mg-avatar-online::after{content:\"✓\";width:14px;height:14px;font-size:10px;line-height:14px;\
             text-align:center;font-weight:700;color:#000;background:#5ef08c;border-color:#000}\
             .mg-receipt.mg-read{text-decoration:underline}"
                .to_owned(),
        )
    }
}

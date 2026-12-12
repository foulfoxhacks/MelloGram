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

ui_plugin!(
    FormatPreview, "format-preview", "Format Preview", Chat,
    "Shows how bold, italic, code, spoilers and links will look before you send.",
    "Vencord: PreviewMessage", false, "format-preview.js", [Permission::Ui],
    []
);

ui_plugin!(
    QuickMention, "quick-mention", "Quick Mention", Chat,
    "Adds “Mention” to the message menu, putting the sender's @username in the composer.",
    "Vencord: QuickMention", false, "quick-mention.js", [Permission::Ui, Permission::ReadMessages],
    []
);

ui_plugin!(
    NameColors, "name-colors", "Name Colours", Appearance,
    "Every sender gets a steady colour from their user id, so busy groups are easier to follow.",
    "Vencord: IrcColors", false, "name-colors.js", [Permission::Ui],
    []
);

ui_plugin!(
    BlurMedia, "blur-media", "Blur Media", Privacy,
    "Blurs photos, videos and stickers in chats you choose until you hover or tap them.",
    "Vencord: BlurNSFW", false, "blur-media.js", [Permission::Ui],
    [SettingDef::list("chats", "Chats with blurred media", &[])]
);

ui_plugin!(
    QuickReactions, "quick-reactions", "Quick Reactions", Chat,
    "A row of your favourite reactions on every message, one tap away.",
    "Vencord: MoreQuickReactions", false, "quick-reactions.js", [Permission::Ui, Permission::ReadMessages],
    [SettingDef::list("emojis", "Reactions (up to 8)", &["👍", "❤️", "😂", "🔥", "🎉", "😮"])]
);

ui_plugin!(
    ClickActions, "click-actions", "Click Actions", Chat,
    "Choose what double-click and Shift+click do on a message: reply, edit your own, react, copy or delete.",
    "Vencord: MessageClickActions", false, "click-actions.js", [Permission::Ui, Permission::ReadMessages],
    [
        SettingDef::select("double", "Double-click", "edit", &[
            ("reply", "Reply"),
            ("edit", "Edit my messages, reply to others"),
            ("react", "React 👍"),
            ("copy", "Copy text"),
            ("none", "Nothing"),
        ]),
        SettingDef::select("shift", "Shift+click", "delete", &[
            ("delete", "Delete my message"),
            ("reply", "Reply"),
            ("copy", "Copy text"),
            ("none", "Nothing"),
        ]),
        SettingDef::boolean("no_confirm", "Delete without asking", false)
            .describe("Shift+click deletes your message straight away instead of asking first."),
    ]
);

ui_plugin!(
    StreamerMode, "streamer-mode", "Streamer Mode", Privacy,
    "Hides phone numbers, usernames and chat previews while you share your screen. Toggle with Ctrl+Shift+S.",
    "Vencord: StreamerModeOnStream", false, "streamer-mode.js", [Permission::Ui],
    [
        SettingDef::boolean("previews", "Hide chat list previews", true),
        SettingDef::boolean("phones", "Hide phone numbers", true),
        SettingDef::boolean("usernames", "Hide @usernames in profiles", false),
        SettingDef::boolean("on_start", "Turn on when MelloGram starts", true)
            .describe("Otherwise it starts off and Ctrl+Shift+S turns it on."),
    ]
);

/// One folder icon for every folder in the desktop folder rail.
pub struct PlainFolderIcons;

impl Plugin for PlainFolderIcons {
    fn manifest(&self) -> PluginManifest {
        PluginManifest {
            description: "Every chat folder in the side rail gets the same plain folder icon instead of its emoji or first letter.",
            inspired_by: Some("Vencord: PlainFolderIcon"),
            permissions: &[Permission::Styles],
            ..PluginManifest::new("plain-folder-icons", "Plain Folder Icons", Category::Appearance)
        }
    }

    fn css(&self, _: &PluginContext) -> Option<String> {
        Some(
            ".mg-folder-item:not(:first-child) .mg-folder-icon{font-size:0}\
             .mg-folder-item:not(:first-child) .mg-folder-icon::before{content:\"📁\";font-size:20px}"
                .to_owned(),
        )
    }
}

ui_plugin!(
    MessageLinkPreviews, "message-link-previews", "Message Link Previews", Chat,
    "Telegram message links (t.me/…/123) show a preview of the message they point at; click it to jump there.",
    "Vencord: MessageLinkEmbeds", true, "message-link-previews.js", [Permission::Ui, Permission::ReadMessages],
    []
);

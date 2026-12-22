//! Tools for channels and groups: boosts, statistics, giveaways (viewing),
//! welcome messages, and a news feed built from your channels.

use std::sync::Arc;

use grammers_client::tl;
use mellogram_core::format::TextEntity;
use mellogram_core::IncomingMessage;
use serde::Serialize;

use crate::actions::{bad, bounded, parse, peer_chat_id, random_id};
use crate::features::Person;
use crate::{parity, PeerKind, Result, Telegram};

fn channel_chat_id(id: i64) -> i64 {
    -1_000_000_000_000 - id
}

fn messages_of(list: tl::enums::messages::Messages) -> (Vec<tl::enums::Message>, Vec<tl::enums::User>, Vec<tl::enums::Chat>) {
    use tl::enums::messages::Messages as M;
    match list {
        M::Messages(m) => (m.messages, m.users, m.chats),
        M::Slice(m) => (m.messages, m.users, m.chats),
        M::ChannelMessages(m) => (m.messages, m.users, m.chats),
        M::NotModified(_) => Default::default(),
    }
}

fn chats_of(c: tl::enums::messages::Chats) -> Vec<tl::enums::Chat> {
    match c {
        tl::enums::messages::Chats::Chats(c) => c.chats,
        tl::enums::messages::Chats::Slice(c) => c.chats,
    }
}

// ---- statistics graphs ---------------------------------------------------------------

/// One line, bar or area of a chart.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Series {
    pub key: String,
    pub name: String,
    /// `#rrggbb`, or absent when Telegram sent something else.
    pub color: Option<String>,
    /// "line" | "bar" | "area" | "step"
    pub kind: String,
    pub values: Vec<f64>,
}

/// A statistics chart, simplified from the JSON Telegram sends.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Chart {
    pub title: Option<String>,
    /// X values: unix milliseconds for time charts, hours/indexes otherwise.
    pub x: Vec<i64>,
    pub series: Vec<Series>,
    pub percentage: bool,
    pub stacked: bool,
    pub y_scaled: bool,
}

const MAX_POINTS: usize = 5000;
const MAX_SERIES: usize = 24;

fn safe_color(c: &str) -> Option<String> {
    // Telegram sometimes appends a dark-theme colour ("#aaa#bbb"); keep the first.
    let c = c.split('#').nth(1).map(|c| format!("#{c}"))?;
    let hex = &c[1..];
    (matches!(hex.len(), 3 | 6 | 8) && hex.chars().all(|ch| ch.is_ascii_hexdigit())).then_some(c)
}

/// Reads a `statsGraph` JSON document. `None` if it isn't one.
pub fn parse_chart(json: &str) -> Option<Chart> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let columns = v.get("columns")?.as_array()?;
    let text = |obj: &str, key: &str| v.get(obj).and_then(|o| o.get(key)).and_then(|s| s.as_str()).map(str::to_owned);
    let flag = |key: &str| v.get(key).and_then(|b| b.as_bool()).unwrap_or(false);
    let mut x = Vec::new();
    let mut series = Vec::new();
    for col in columns {
        let col = col.as_array()?;
        let key = col.first()?.as_str()?.to_owned();
        let values = col.iter().skip(1).take(MAX_POINTS);
        let kind = text("types", &key).unwrap_or_else(|| if key == "x" { "x".into() } else { "line".into() });
        if kind == "x" {
            x = values.map(|n| n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)).unwrap_or(0)).collect();
        } else if series.len() < MAX_SERIES {
            let kind = if matches!(kind.as_str(), "line" | "bar" | "area" | "step") { kind } else { "line".into() };
            series.push(Series {
                name: text("names", &key).unwrap_or_else(|| key.clone()),
                color: text("colors", &key).as_deref().and_then(safe_color),
                kind,
                values: values.map(|n| n.as_f64().unwrap_or(0.0)).collect(),
                key,
            });
        }
    }
    if series.is_empty() {
        return None;
    }
    Some(Chart { title: v.get("title").and_then(|t| t.as_str()).map(str::to_owned), x, series, percentage: flag("percentage"), stacked: flag("stacked"), y_scaled: flag("y_scaled") })
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum Graph {
    Ready { chart: Chart, zoom_token: Option<String> },
    /// Load it with `load_stats_graph(token)`.
    Async { token: String },
    Error { error: String },
}

fn graph_of(g: tl::enums::StatsGraph) -> Graph {
    match g {
        tl::enums::StatsGraph::Graph(g) => {
            let tl::enums::DataJson::Json(d) = g.json;
            match parse_chart(&d.data) {
                Some(chart) => Graph::Ready { chart, zoom_token: g.zoom_token },
                None => Graph::Error { error: "This chart has no data yet.".into() },
            }
        }
        tl::enums::StatsGraph::Async(a) => Graph::Async { token: a.token },
        tl::enums::StatsGraph::Error(e) => Graph::Error { error: e.error },
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct NamedGraph {
    pub key: &'static str,
    pub title: &'static str,
    pub graph: Graph,
}

#[derive(Debug, Clone, Serialize)]
pub struct Metric {
    pub key: &'static str,
    pub label: &'static str,
    pub current: f64,
    pub previous: Option<f64>,
    /// `current` is a percentage.
    pub percent: bool,
}

fn abs(key: &'static str, label: &'static str, v: &tl::enums::StatsAbsValueAndPrev) -> Metric {
    let tl::enums::StatsAbsValueAndPrev::Prev(v) = v;
    Metric { key, label, current: v.current, previous: Some(v.previous), percent: false }
}

fn pct(key: &'static str, label: &'static str, v: &tl::enums::StatsPercentValue) -> Metric {
    let tl::enums::StatsPercentValue::Value(v) = v;
    Metric { key, label, current: if v.total > 0.0 { v.part / v.total * 100.0 } else { 0.0 }, previous: None, percent: true }
}

#[derive(Debug, Clone, Serialize)]
pub struct PostCounters {
    /// "message" | "story"
    pub kind: &'static str,
    pub id: i32,
    pub views: i32,
    pub forwards: i32,
    pub reactions: i32,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopMember {
    pub person: Person,
    /// e.g. "1,204 messages · 38 chars avg" — the UI shows it as is.
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChatStats {
    /// "channel" | "group"
    pub kind: &'static str,
    pub period: (i64, i64),
    pub metrics: Vec<Metric>,
    pub graphs: Vec<NamedGraph>,
    pub recent: Vec<PostCounters>,
    pub top_posters: Vec<TopMember>,
    pub top_admins: Vec<TopMember>,
    pub top_inviters: Vec<TopMember>,
    /// The data centre statistics came from; pass it back to `load_stats_graph`.
    pub dc: Option<i32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ItemStats {
    pub views: Graph,
    pub reactions: Graph,
    /// Public posts that forwarded it.
    pub public_forwards: i32,
    pub dc: Option<i32>,
}

// ---- boosts ------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct BoostStatus {
    pub level: i32,
    pub current_level_boosts: i32,
    pub boosts: i32,
    pub gift_boosts: Option<i32>,
    pub next_level_boosts: Option<i32>,
    /// Share of boosters with Premium, in percent.
    pub premium_audience: Option<f64>,
    pub url: String,
    pub my_boost: bool,
    pub my_boost_slots: Vec<i32>,
    pub prepaid_giveaways: usize,
    /// 0–1 progress towards the next level.
    pub progress: f64,
}

/// How far a chat is from its next boost level, 0–1.
pub fn boost_progress(boosts: i32, current_level_boosts: i32, next_level_boosts: Option<i32>) -> f64 {
    match next_level_boosts {
        None => 1.0,
        Some(next) if next <= current_level_boosts => 1.0,
        Some(next) => (f64::from(boosts - current_level_boosts) / f64::from(next - current_level_boosts)).clamp(0.0, 1.0),
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct MyBoost {
    pub slot: i32,
    pub chat: Option<Person>,
    pub date: i64,
    pub expires: i64,
    pub cooldown_until: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Booster {
    pub person: Option<Person>,
    pub date: i64,
    pub expires: i64,
    pub multiplier: i32,
    pub gift: bool,
    pub giveaway: bool,
    pub unclaimed: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct BoostList {
    pub count: i32,
    pub boosters: Vec<Booster>,
    pub next_offset: Option<String>,
}

/// Where a `t.me/boost/…` link points.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BoostLink {
    Username(String),
    /// Bot API chat id of a private channel (`?c=` links).
    Channel(i64),
}

pub fn parse_boost_link(link: &str) -> Option<BoostLink> {
    let l = link.trim();
    let rest = ["https://", "http://", ""].iter().find_map(|p| {
        let s = l.strip_prefix(p)?;
        ["t.me/boost", "telegram.me/boost", "www.t.me/boost"].iter().find_map(|h| s.strip_prefix(h))
    });
    let query = |q: &str, key: &str| q.split('&').find_map(|kv| kv.strip_prefix(key)?.strip_prefix('=').map(str::to_owned));
    let channel = |v: String| v.parse::<i64>().ok().filter(|n| *n > 0).map(|n| BoostLink::Channel(channel_chat_id(n)));
    let username = |v: &str| crate::actions::valid_username(v).then(|| BoostLink::Username(v.to_owned()));
    if let Some(rest) = rest {
        if let Some(name) = rest.strip_prefix('/') {
            let name = name.split(['?', '/', '#']).next().unwrap_or("");
            return username(name);
        }
        let q = rest.strip_prefix('?')?;
        return query(q, "c").and_then(channel);
    }
    let q = l.strip_prefix("tg://boost?").or_else(|| l.strip_prefix("tg:boost?"))?;
    if let Some(d) = query(q, "domain") {
        return username(&d);
    }
    query(q, "channel").and_then(channel)
}

// ---- giveaways -----------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct Giveaway {
    /// "giveaway" (announced) | "results"
    pub kind: &'static str,
    /// Prizes for an announcement, winners for results.
    pub quantity: i32,
    pub months: Option<i32>,
    pub stars: Option<i64>,
    pub prize: Option<String>,
    /// When winners are (or were) chosen, unix seconds.
    pub until: i64,
    pub only_new_subscribers: bool,
    pub winners_visible: bool,
    pub countries: Vec<String>,
    pub channels: Vec<Person>,
    pub winners: Vec<Person>,
    pub unclaimed: i32,
    pub additional_channels: i32,
    pub refunded: bool,
    pub status: Option<GiveawayStatus>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum GiveawayStatus {
    Active {
        participating: bool,
        preparing_results: bool,
        start_date: i64,
        /// You joined a required channel too early to take part.
        joined_too_early: Option<i64>,
        /// You are an admin of this chat, so you can't take part.
        admin_of: Option<i64>,
        disallowed_country: Option<String>,
    },
    Finished {
        winner: bool,
        refunded: bool,
        start_date: i64,
        finish_date: i64,
        winners_count: i32,
        activated_count: Option<i32>,
        /// Your prize's gift code, when you won Premium.
        gift_code: Option<String>,
        stars_prize: Option<i64>,
    },
}

fn status_of(i: tl::enums::payments::GiveawayInfo) -> GiveawayStatus {
    match i {
        tl::enums::payments::GiveawayInfo::Info(i) => GiveawayStatus::Active {
            participating: i.participating,
            preparing_results: i.preparing_results,
            start_date: i64::from(i.start_date),
            joined_too_early: i.joined_too_early_date.map(i64::from),
            admin_of: i.admin_disallowed_chat_id.map(channel_chat_id),
            disallowed_country: i.disallowed_country,
        },
        tl::enums::payments::GiveawayInfo::Results(r) => GiveawayStatus::Finished {
            winner: r.winner,
            refunded: r.refunded,
            start_date: i64::from(r.start_date),
            finish_date: i64::from(r.finish_date),
            winners_count: r.winners_count,
            activated_count: r.activated_count,
            gift_code: r.gift_code_slug,
            stars_prize: r.stars_prize,
        },
    }
}

/// Marks giveaway messages, which grammers has no media type for, so the UI
/// can show a giveaway card instead of an empty bubble.
pub const GIVEAWAY_MIME: &str = "telegram/giveaway";

pub(crate) fn giveaway_media(media: &tl::enums::MessageMedia) -> Option<mellogram_core::MediaInfo> {
    let prize = |months: Option<i32>, stars: Option<i64>, desc: &Option<String>| {
        let mut parts = Vec::new();
        if let Some(s) = stars {
            parts.push(format!("{s} Stars"));
        }
        if let Some(m) = months {
            parts.push(format!("Telegram Premium for {m} month{}", if m == 1 { "" } else { "s" }));
        }
        if let Some(d) = desc.as_deref().filter(|d| !d.is_empty()) {
            parts.push(d.to_owned());
        }
        if parts.is_empty() { "a prize".to_owned() } else { parts.join(" + ") }
    };
    let title = match media {
        tl::enums::MessageMedia::Giveaway(g) => format!("Giveaway: {} × {}", g.quantity, prize(g.months, g.stars, &g.prize_description)),
        tl::enums::MessageMedia::GiveawayResults(r) => format!("Giveaway results: {} winner{} of {}", r.winners_count, if r.winners_count == 1 { "" } else { "s" }, prize(r.months, r.stars, &r.prize_description)),
        _ => return None,
    };
    Some(mellogram_core::MediaInfo { kind: mellogram_core::MediaKind::Unsupported, mime: Some(GIVEAWAY_MIME.into()), title: Some(title), emoji: Some("🎁".into()), ..Default::default() })
}

pub(crate) fn decorate(m: &grammers_client::message::Message, out: &mut IncomingMessage) {
    let tl::enums::Message::Message(raw) = &m.raw else { return };
    if let Some(info) = raw.media.as_ref().and_then(giveaway_media) {
        out.has_media = true;
        out.media = Some(info);
    }
}

// ---- welcome messages -------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct WelcomeMessage {
    pub id: i32,
    pub date: i64,
    pub text: String,
    pub entities: Vec<TextEntity>,
    pub has_media: bool,
}

// ---- news feed ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct FeedPost {
    pub channel: Person,
    pub message: IncomingMessage,
}

#[derive(Debug, Clone, Serialize)]
pub struct NewsFeed {
    /// Recent posts from channels you follow, newest first.
    pub posts: Vec<FeedPost>,
    /// Recent posts from channels Telegram recommends to you.
    pub recommended: Vec<FeedPost>,
    pub recommended_channels: Vec<Person>,
}

/// Newest first, without duplicates, one post per album, at most `cap`.
pub fn merge_posts(groups: Vec<Vec<FeedPost>>, cap: usize) -> Vec<FeedPost> {
    let mut all: Vec<FeedPost> = groups.into_iter().flatten().collect();
    all.sort_by(|a, b| b.message.date.cmp(&a.message.date).then(b.message.id.cmp(&a.message.id)));
    let mut seen = std::collections::HashSet::new();
    let mut albums = std::collections::HashSet::new();
    all.retain(|p| {
        let m = &p.message;
        if !seen.insert((m.chat_id, m.id)) {
            return false;
        }
        match m.grouped_id {
            Some(g) => albums.insert((m.chat_id, g)),
            None => true,
        }
    });
    all.truncate(cap);
    all
}

const FEED_CAP: usize = 300;

// ---- the calls ---------------------------------------------------------------------------

impl Telegram {
    async fn tools_channel(&self, chat_id: i64) -> Result<tl::enums::InputChannel> {
        match tl::enums::InputPeer::from(self.peer_ref(chat_id).await?) {
            tl::enums::InputPeer::Channel(c) => Ok(tl::types::InputChannel { channel_id: c.channel_id, access_hash: c.access_hash }.into()),
            _ => Err(bad("this only works in channels and supergroups")),
        }
    }

    /// Statistics live in a particular data centre; Telegram says which with
    /// `STATS_MIGRATE_X` when asked elsewhere.
    async fn in_stats_dc<R: tl::RemoteCall>(&self, dc: Option<i32>, req: &R) -> Result<(R::Return, Option<i32>)> {
        if let Some(dc) = dc {
            return Ok((self.invoke_dc(dc, req).await?, Some(dc)));
        }
        match self.client.invoke(req).await {
            Err(grammers_client::InvocationError::Rpc(e)) if e.name.starts_with("STATS_MIGRATE") => {
                let dc = e.value.and_then(|v| i32::try_from(v).ok()).ok_or_else(|| bad("Telegram did not say where these statistics are"))?;
                Ok((self.invoke_dc(dc, req).await?, Some(dc)))
            }
            r => Ok((r?, None)),
        }
    }

    async fn invoke_dc<R: tl::RemoteCall>(&self, dc: i32, req: &R) -> Result<R::Return> {
        match self.client.invoke_in_dc(dc, req).await {
            Err(grammers_client::InvocationError::Rpc(e)) if e.name == "AUTH_KEY_UNREGISTERED" => {
                let tl::enums::auth::ExportedAuthorization::Authorization(a) = self.client.invoke(&tl::functions::auth::ExportAuthorization { dc_id: dc }).await?;
                self.client.invoke_in_dc(dc, &tl::functions::auth::ImportAuthorization { id: a.id, bytes: a.bytes }).await?;
                Ok(self.client.invoke_in_dc(dc, req).await?)
            }
            r => Ok(r?),
        }
    }

    // ---- statistics ----

    /// Statistics of a channel or supergroup you can see statistics for.
    pub async fn chat_stats(&self, chat_id: i64, dark: bool) -> Result<ChatStats> {
        let channel = self.tools_channel(chat_id).await?;
        let chats = chats_of(self.client.invoke(&tl::functions::channels::GetChannels { id: vec![channel.clone()] }).await?);
        let broadcast = matches!(chats.first(), Some(tl::enums::Chat::Channel(c)) if c.broadcast);
        let range = |r: &tl::enums::StatsDateRangeDays| {
            let tl::enums::StatsDateRangeDays::Days(r) = r;
            (i64::from(r.min_date), i64::from(r.max_date))
        };
        if broadcast {
            let (tl::enums::stats::BroadcastStats::Stats(s), dc) = self.in_stats_dc(None, &tl::functions::stats::GetBroadcastStats { dark, channel }).await?;
            let g = |key, title, graph| NamedGraph { key, title, graph: graph_of(graph) };
            return Ok(ChatStats {
                kind: "channel",
                period: range(&s.period),
                metrics: vec![
                    abs("followers", "Followers", &s.followers),
                    pct("notifications", "Notifications enabled", &s.enabled_notifications),
                    abs("views_per_post", "Views per post", &s.views_per_post),
                    abs("shares_per_post", "Shares per post", &s.shares_per_post),
                    abs("reactions_per_post", "Reactions per post", &s.reactions_per_post),
                    abs("views_per_story", "Views per story", &s.views_per_story),
                    abs("shares_per_story", "Shares per story", &s.shares_per_story),
                    abs("reactions_per_story", "Reactions per story", &s.reactions_per_story),
                ],
                graphs: vec![
                    g("growth", "Growth", s.growth_graph),
                    g("followers", "Followers", s.followers_graph),
                    g("mute", "Notifications", s.mute_graph),
                    g("top_hours", "Views by hours", s.top_hours_graph),
                    g("views_by_source", "Views by source", s.views_by_source_graph),
                    g("new_followers_by_source", "New followers by source", s.new_followers_by_source_graph),
                    g("languages", "Languages", s.languages_graph),
                    g("interactions", "Interactions", s.interactions_graph),
                    g("iv_interactions", "Instant View interactions", s.iv_interactions_graph),
                    g("reactions_by_emotion", "Reactions", s.reactions_by_emotion_graph),
                    g("story_interactions", "Story interactions", s.story_interactions_graph),
                    g("story_reactions_by_emotion", "Story reactions", s.story_reactions_by_emotion_graph),
                ],
                recent: s
                    .recent_posts_interactions
                    .iter()
                    .map(|p| match p {
                        tl::enums::PostInteractionCounters::Message(m) => PostCounters { kind: "message", id: m.msg_id, views: m.views, forwards: m.forwards, reactions: m.reactions },
                        tl::enums::PostInteractionCounters::Story(m) => PostCounters { kind: "story", id: m.story_id, views: m.views, forwards: m.forwards, reactions: m.reactions },
                    })
                    .collect(),
                top_posters: Vec::new(),
                top_admins: Vec::new(),
                top_inviters: Vec::new(),
                dc,
            });
        }
        let (tl::enums::stats::MegagroupStats::Stats(s), dc) = self.in_stats_dc(None, &tl::functions::stats::GetMegagroupStats { dark, channel }).await?;
        self.remember(&s.users, &[]).await;
        let people = self.people(&s.users);
        let who = |id: i64| people.iter().find(|p| p.id == id).cloned();
        let g = |key, title, graph| NamedGraph { key, title, graph: graph_of(graph) };
        Ok(ChatStats {
            kind: "group",
            period: range(&s.period),
            metrics: vec![abs("members", "Members", &s.members), abs("messages", "Messages", &s.messages), abs("viewers", "Viewing members", &s.viewers), abs("posters", "Posting members", &s.posters)],
            graphs: vec![
                g("growth", "Growth", s.growth_graph),
                g("members", "Members", s.members_graph),
                g("new_members_by_source", "New members by source", s.new_members_by_source_graph),
                g("languages", "Members' languages", s.languages_graph),
                g("messages", "Messages", s.messages_graph),
                g("actions", "Actions", s.actions_graph),
                g("top_hours", "Top hours", s.top_hours_graph),
                g("weekdays", "Top days of week", s.weekdays_graph),
            ],
            recent: Vec::new(),
            top_posters: s
                .top_posters
                .iter()
                .filter_map(|tl::enums::StatsGroupTopPoster::Poster(p)| Some(TopMember { person: who(p.user_id)?, detail: format!("{} messages · {} characters on average", p.messages, p.avg_chars) }))
                .collect(),
            top_admins: s
                .top_admins
                .iter()
                .filter_map(|tl::enums::StatsGroupTopAdmin::Admin(a)| Some(TopMember { person: who(a.user_id)?, detail: format!("{} deleted · {} removed · {} restricted", a.deleted, a.kicked, a.banned) }))
                .collect(),
            top_inviters: s
                .top_inviters
                .iter()
                .filter_map(|tl::enums::StatsGroupTopInviter::Inviter(i)| Some(TopMember { person: who(i.user_id)?, detail: format!("{} invited", i.invitations) }))
                .collect(),
            dc,
        })
    }

    /// Loads a chart that statistics sent as a token, or zooms into one day
    /// of a chart (`x` in unix milliseconds, with the chart's zoom token).
    pub async fn load_stats_graph(&self, token: &str, x: Option<i64>, dc: Option<i32>) -> Result<Graph> {
        let token = bounded(token, 1024, "the chart token")?;
        let (g, _) = self.in_stats_dc(dc, &tl::functions::stats::LoadAsyncGraph { token, x }).await?;
        Ok(graph_of(g))
    }

    /// Views and reactions over time for one channel post.
    pub async fn message_stats(&self, chat_id: i64, msg_id: i32, dark: bool) -> Result<ItemStats> {
        let channel = self.tools_channel(chat_id).await?;
        let (tl::enums::stats::MessageStats::Stats(s), dc) = self.in_stats_dc(None, &tl::functions::stats::GetMessageStats { dark, channel: channel.clone(), msg_id }).await?;
        let forwards = match self.in_stats_dc(dc, &tl::functions::stats::GetMessagePublicForwards { channel, msg_id, offset: String::new(), limit: 1 }).await {
            Ok((tl::enums::stats::PublicForwards::Forwards(f), _)) => f.count,
            Err(_) => 0,
        };
        Ok(ItemStats { views: graph_of(s.views_graph), reactions: graph_of(s.reactions_by_emotion_graph), public_forwards: forwards, dc })
    }

    /// Views and reactions over time for one story (yours, or a channel's).
    pub async fn story_stats(&self, chat_id: Option<i64>, story_id: i32, dark: bool) -> Result<ItemStats> {
        let peer = self.story_peer(chat_id).await?;
        let (tl::enums::stats::StoryStats::Stats(s), dc) = self.in_stats_dc(None, &tl::functions::stats::GetStoryStats { dark, peer: peer.clone(), id: story_id }).await?;
        let forwards = match self.in_stats_dc(dc, &tl::functions::stats::GetStoryPublicForwards { peer, id: story_id, offset: String::new(), limit: 1 }).await {
            Ok((tl::enums::stats::PublicForwards::Forwards(f), _)) => f.count,
            Err(_) => 0,
        };
        Ok(ItemStats { views: graph_of(s.views_graph), reactions: graph_of(s.reactions_by_emotion_graph), public_forwards: forwards, dc })
    }

    // ---- boosts ----

    pub async fn boost_status(&self, chat_id: i64) -> Result<BoostStatus> {
        let peer = self.peer_ref(chat_id).await?;
        let tl::enums::premium::BoostsStatus::Status(s) = self.client.invoke(&tl::functions::premium::GetBoostsStatus { peer: peer.into() }).await?;
        Ok(BoostStatus {
            progress: boost_progress(s.boosts, s.current_level_boosts, s.next_level_boosts),
            level: s.level,
            current_level_boosts: s.current_level_boosts,
            boosts: s.boosts,
            gift_boosts: s.gift_boosts,
            next_level_boosts: s.next_level_boosts,
            premium_audience: s.premium_audience.as_ref().map(|tl::enums::StatsPercentValue::Value(v)| if v.total > 0.0 { v.part / v.total * 100.0 } else { 0.0 }),
            url: s.boost_url,
            my_boost: s.my_boost,
            my_boost_slots: s.my_boost_slots.unwrap_or_default(),
            prepaid_giveaways: s.prepaid_giveaways.map_or(0, |g| g.len()),
        })
    }

    fn my_boosts_of(&self, r: tl::types::premium::MyBoosts) -> Vec<MyBoost> {
        let mut people = self.people(&r.users);
        people.extend(r.chats.iter().filter_map(|c| self.person_from_chat(c)));
        r.my_boosts
            .iter()
            .map(|tl::enums::MyBoost::Boost(b)| MyBoost {
                slot: b.slot,
                chat: b.peer.as_ref().and_then(|p| people.iter().find(|x| x.id == peer_chat_id(p)).cloned()),
                date: i64::from(b.date),
                expires: i64::from(b.expires),
                cooldown_until: b.cooldown_until_date.map(i64::from),
            })
            .collect()
    }

    /// Your boost slots (Premium gives several) and where they are used.
    pub async fn my_boosts(&self) -> Result<Vec<MyBoost>> {
        let tl::enums::premium::MyBoosts::Boosts(r) = self.client.invoke(&tl::functions::premium::GetMyBoosts {}).await?;
        self.remember(&r.users, &r.chats).await;
        Ok(self.my_boosts_of(r))
    }

    /// Boosts a channel or group with the given slots (all free ones if empty).
    pub async fn apply_boost(&self, chat_id: i64, slots: &[i32]) -> Result<Vec<MyBoost>> {
        let peer = self.peer_ref(chat_id).await?;
        let slots = Some(slots.iter().copied().take(100).collect::<Vec<_>>()).filter(|s| !s.is_empty());
        let tl::enums::premium::MyBoosts::Boosts(r) = self.client.invoke(&tl::functions::premium::ApplyBoost { slots, peer: peer.into() }).await?;
        self.remember(&r.users, &r.chats).await;
        Ok(self.my_boosts_of(r))
    }

    /// Who boosts a channel or group you run (`gifts`: only gifted boosts).
    pub async fn boosters(&self, chat_id: i64, gifts: bool, offset: &str) -> Result<BoostList> {
        let peer = self.peer_ref(chat_id).await?;
        let offset = bounded(offset, 128, "the offset")?;
        let tl::enums::premium::BoostsList::List(r) = self.client.invoke(&tl::functions::premium::GetBoostsList { gifts, peer: peer.into(), offset, limit: 50 }).await?;
        self.remember(&r.users, &[]).await;
        let people = self.people(&r.users);
        Ok(BoostList {
            count: r.count,
            boosters: r
                .boosts
                .iter()
                .map(|tl::enums::Boost::Boost(b)| Booster {
                    person: b.user_id.and_then(|id| people.iter().find(|p| p.id == id).cloned()),
                    date: i64::from(b.date),
                    expires: i64::from(b.expires),
                    multiplier: b.multiplier.unwrap_or(1),
                    gift: b.gift,
                    giveaway: b.giveaway,
                    unclaimed: b.unclaimed,
                })
                .collect(),
            next_offset: r.next_offset,
        })
    }

    /// The chat a boost link points to.
    pub async fn boost_link_chat(&self, link: &str) -> Result<i64> {
        match parse_boost_link(link).ok_or_else(|| bad("that isn't a boost link"))? {
            BoostLink::Channel(id) => Ok(id),
            BoostLink::Username(name) => self.resolve_chat(&name).await?.ok_or_else(|| bad(format!("Nobody on Telegram is called @{name}"))),
        }
    }

    // ---- giveaways ----

    /// Details of a giveaway or giveaway-results message; `None` if the
    /// message is something else.
    pub async fn giveaway(&self, chat_id: i64, msg_id: i32) -> Result<Option<Giveaway>> {
        let peer = self.peer_ref(chat_id).await?;
        let id = vec![tl::types::InputMessageId { id: msg_id }.into()];
        let list = if peer.id.kind() == PeerKind::Channel {
            self.client.invoke(&tl::functions::channels::GetMessages { channel: self.tools_channel(chat_id).await?, id }).await?
        } else {
            self.client.invoke(&tl::functions::messages::GetMessages { id }).await?
        };
        let (messages, users, chats) = messages_of(list);
        self.remember(&users, &chats).await;
        let people = self.people(&users);
        let chat = |id: i64| chats.iter().filter_map(|c| self.person_from_chat(c)).find(|p| p.id == channel_chat_id(id));
        let Some(tl::enums::Message::Message(m)) = messages.into_iter().find(|m| crate::features::message_id(m) == msg_id) else { return Ok(None) };
        let mut g = match m.media {
            Some(tl::enums::MessageMedia::Giveaway(g)) => Giveaway {
                kind: "giveaway",
                quantity: g.quantity,
                months: g.months,
                stars: g.stars,
                prize: g.prize_description,
                until: i64::from(g.until_date),
                only_new_subscribers: g.only_new_subscribers,
                winners_visible: g.winners_are_visible,
                countries: g.countries_iso2.unwrap_or_default(),
                channels: g.channels.iter().filter_map(|&c| chat(c)).collect(),
                winners: Vec::new(),
                unclaimed: 0,
                additional_channels: 0,
                refunded: false,
                status: None,
            },
            Some(tl::enums::MessageMedia::GiveawayResults(r)) => Giveaway {
                kind: "results",
                quantity: r.winners_count,
                months: r.months,
                stars: r.stars,
                prize: r.prize_description,
                until: i64::from(r.until_date),
                only_new_subscribers: r.only_new_subscribers,
                winners_visible: true,
                countries: Vec::new(),
                channels: chat(r.channel_id).into_iter().collect(),
                winners: r.winners.iter().filter_map(|&id| people.iter().find(|p| p.id == id).cloned()).collect(),
                unclaimed: r.unclaimed_count,
                additional_channels: r.additional_peers_count.unwrap_or(0),
                refunded: r.refunded,
                status: None,
            },
            _ => return Ok(None),
        };
        // Results messages point back at the announcement, which holds the info.
        g.status = self.client.invoke(&tl::functions::payments::GetGiveawayInfo { peer: peer.into(), msg_id }).await.ok().map(status_of);
        Ok(Some(g))
    }

    // ---- welcome messages ----

    /// Messages shown privately to each new member of a group or subscriber
    /// of a channel (layer 233 `ephemeral.*`).
    pub async fn welcome_messages(&self, chat_id: i64) -> Result<Vec<WelcomeMessage>> {
        let peer = self.peer_ref(chat_id).await?;
        Ok(match self.client.invoke(&tl::functions::ephemeral::GetWelcomeMessages { peer: peer.into(), hash: 0 }).await? {
            tl::enums::ephemeral::WelcomeMessages::Messages(r) => r
                .messages
                .into_iter()
                .map(|tl::enums::EphemeralMessage::Message(m)| WelcomeMessage {
                    id: m.id,
                    date: i64::from(m.date),
                    entities: m.entities.as_deref().map(parity::entities_from_tl).unwrap_or_default(),
                    text: m.message,
                    has_media: m.media.is_some(),
                })
                .collect(),
            tl::enums::ephemeral::WelcomeMessages::NotModified => Vec::new(),
        })
    }

    fn welcome_text(text: &str) -> Result<(String, crate::actions::Entities)> {
        let text = bounded(text, 4096, "the welcome message")?;
        if text.is_empty() {
            return Err(bad("write the welcome message first"));
        }
        Ok(parse(&text))
    }

    /// Adds a welcome message template. Templates have no single receiver;
    /// `inputUserEmpty` stands for "every new member".
    pub async fn add_welcome_message(&self, chat_id: i64, text: &str) -> Result<()> {
        let (message, entities) = Self::welcome_text(text)?;
        let peer = self.peer_ref(chat_id).await?;
        self.apply(&tl::functions::ephemeral::SendMessage {
            invert_media: false,
            welcome: true,
            anchor: false,
            noforwards: false,
            peer: Some(peer.into()),
            receiver_id: tl::enums::InputUser::Empty,
            query_id: None,
            message,
            entities,
            media: None,
            reply_markup: None,
            rich_message: None,
            random_id: random_id(),
            reply_to: None,
        })
        .await?;
        Ok(())
    }

    pub async fn edit_welcome_message(&self, chat_id: i64, id: i32, text: &str) -> Result<()> {
        let (message, entities) = Self::welcome_text(text)?;
        let peer = self.peer_ref(chat_id).await?;
        self.apply(&tl::functions::ephemeral::EditMessage {
            invert_media: false,
            welcome: true,
            peer: Some(peer.into()),
            receiver_id: tl::enums::InputUser::Empty,
            id,
            message: Some(message),
            media: None,
            entities: Some(entities.unwrap_or_default()),
            reply_markup: None,
            rich_message: None,
        })
        .await?;
        Ok(())
    }

    /// Deletes one welcome message, or all of them when `id` is `None`.
    pub async fn delete_welcome_message(&self, chat_id: i64, id: Option<i32>) -> Result<()> {
        let peer: tl::enums::InputPeer = self.peer_ref(chat_id).await?.into();
        match id {
            Some(id) => self.client.invoke(&tl::functions::ephemeral::DeleteWelcomeMessage { peer, id }).await?,
            None => self.client.invoke(&tl::functions::ephemeral::DeleteAllWelcomeMessages { peer }).await?,
        };
        Ok(())
    }

    // ---- news feed ----

    /// Channels Telegram recommends: similar to `chat_id`, or for you.
    pub async fn channel_recommendations(&self, chat_id: Option<i64>) -> Result<Vec<Person>> {
        let channel = match chat_id {
            Some(id) => Some(self.tools_channel(id).await?),
            None => None,
        };
        let chats = chats_of(self.client.invoke(&tl::functions::channels::GetChannelRecommendations { channel }).await?);
        self.remember(&[], &chats).await;
        Ok(chats.iter().filter_map(|c| self.person_from_chat(c)).collect())
    }

    /// Recent posts from the channels you follow plus posts from recommended
    /// channels. Layer 233 has no feed method, so this is put together here
    /// from each channel's latest posts and `channels.getChannelRecommendations`.
    pub async fn news_feed(self: &Arc<Self>, exclude: &[i64], max_channels: usize, per_channel: usize) -> Result<NewsFeed> {
        let max_channels = max_channels.clamp(1, 40);
        let per_channel = per_channel.clamp(1, 10);
        let mut channels: Vec<_> = self.dialogs(500).await?.into_iter().filter(|c| c.kind == "channel" && !exclude.contains(&c.id)).collect();
        channels.sort_by_key(|c| std::cmp::Reverse(c.last_date.unwrap_or(0)));
        let followed: Vec<Person> = channels
            .iter()
            .take(max_channels)
            .map(|c| Person { id: c.id, name: c.title.clone(), username: c.username.clone(), kind: "channel", photo: c.photo.clone(), presence: None, bot: false, phone: None })
            .collect();
        let posts = merge_posts(self.latest_posts(&followed, per_channel).await, FEED_CAP);
        let known: Vec<i64> = channels.iter().map(|c| c.id).collect();
        let recommended_channels: Vec<Person> = match self.channel_recommendations(None).await {
            Ok(list) => list.into_iter().filter(|p| !known.contains(&p.id) && !exclude.contains(&p.id)).take(12).collect(),
            Err(e) => {
                tracing::debug!("no channel recommendations: {e}");
                Vec::new()
            }
        };
        let picks: Vec<Person> = recommended_channels.iter().take(6).cloned().collect();
        let recommended = merge_posts(self.latest_posts(&picks, 2).await, 30);
        Ok(NewsFeed { posts, recommended, recommended_channels })
    }

    /// The latest posts of several channels, a few requests at a time.
    async fn latest_posts(self: &Arc<Self>, channels: &[Person], per_channel: usize) -> Vec<Vec<FeedPost>> {
        let mut out = Vec::new();
        for chunk in channels.chunks(5) {
            let mut set = tokio::task::JoinSet::new();
            for c in chunk.iter().cloned() {
                let me = Arc::clone(self);
                set.spawn(async move {
                    match me.history(c.id, per_channel, None).await {
                        Ok(list) => list.into_iter().filter(|m| !m.text.is_empty() || m.has_media).map(|message| FeedPost { channel: c.clone(), message }).collect(),
                        Err(e) => {
                            tracing::debug!("feed: could not load {}: {e}", c.id);
                            Vec::new()
                        }
                    }
                });
            }
            while let Some(r) = set.join_next().await {
                if let Ok(list) = r {
                    out.push(list);
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_stats_chart() {
        let json = r##"{"columns":[["x",1700000000000,1700086400000],["y0",5,7],["y1",1,null]],"types":{"x":"x","y0":"line","y1":"weird"},"names":{"y0":"Joined"},"colors":{"y0":"#3497ED#2373DB","y1":"red\"/><script>"},"title":"Growth","y_scaled":true}"##;
        let c = parse_chart(json).unwrap();
        assert_eq!(c.x, vec![1_700_000_000_000, 1_700_086_400_000]);
        assert_eq!(c.series.len(), 2);
        assert_eq!((c.series[0].name.as_str(), c.series[0].color.as_deref(), c.series[0].kind.as_str()), ("Joined", Some("#3497ED"), "line"));
        // Unknown names fall back to the key, unsafe colours and kinds are dropped.
        assert_eq!((c.series[1].name.as_str(), c.series[1].color.as_deref(), c.series[1].kind.as_str()), ("y1", None, "line"));
        assert_eq!(c.series[1].values, vec![1.0, 0.0]);
        assert!(c.y_scaled && !c.percentage && c.title.as_deref() == Some("Growth"));
        assert!(parse_chart("{}").is_none() && parse_chart("nonsense").is_none() && parse_chart(r#"{"columns":[["x",1]]}"#).is_none());
    }

    #[test]
    fn boost_progress_within_level() {
        assert_eq!(boost_progress(15, 10, Some(20)), 0.5);
        assert_eq!(boost_progress(10, 10, Some(20)), 0.0);
        assert_eq!(boost_progress(50, 10, None), 1.0);
        assert_eq!(boost_progress(25, 10, Some(20)), 1.0);
        assert_eq!(boost_progress(5, 10, Some(10)), 1.0);
    }

    #[test]
    fn boost_links() {
        assert_eq!(parse_boost_link("https://t.me/boost/durov"), Some(BoostLink::Username("durov".into())));
        assert_eq!(parse_boost_link("t.me/boost/some_channel?x=1"), Some(BoostLink::Username("some_channel".into())));
        assert_eq!(parse_boost_link("https://t.me/boost?c=1234"), Some(BoostLink::Channel(-1_000_000_001_234)));
        assert_eq!(parse_boost_link("tg://boost?domain=durov"), Some(BoostLink::Username("durov".into())));
        assert_eq!(parse_boost_link("tg://boost?channel=77"), Some(BoostLink::Channel(-1_000_000_000_077)));
        assert_eq!(parse_boost_link("https://t.me/durov"), None);
        assert_eq!(parse_boost_link("https://t.me/boost?c=-5"), None);
        assert_eq!(parse_boost_link("https://t.me/boost/a"), None);
        assert_eq!(parse_boost_link("https://evil.example/t.me/boost/durov"), None);
    }

    #[test]
    fn giveaway_messages_get_a_card() {
        let g = tl::types::MessageMediaGiveaway { only_new_subscribers: false, winners_are_visible: true, channels: vec![1], countries_iso2: None, prize_description: None, quantity: 3, months: Some(3), stars: None, until_date: 0 };
        let info = giveaway_media(&g.into()).unwrap();
        assert_eq!(info.mime.as_deref(), Some(GIVEAWAY_MIME));
        assert_eq!(info.title.as_deref(), Some("Giveaway: 3 × Telegram Premium for 3 months"));
        let r = tl::types::MessageMediaGiveawayResults { only_new_subscribers: false, refunded: false, channel_id: 1, additional_peers_count: None, launch_msg_id: 2, winners_count: 1, unclaimed_count: 0, winners: vec![5], months: None, stars: Some(500), prize_description: Some("mug".into()), until_date: 0 };
        assert_eq!(giveaway_media(&r.into()).unwrap().title.as_deref(), Some("Giveaway results: 1 winner of 500 Stars + mug"));
        assert!(giveaway_media(&tl::enums::MessageMedia::Empty).is_none());
    }

    fn post(chat_id: i64, id: i32, date: i64, grouped_id: Option<i64>) -> FeedPost {
        let channel = Person { id: chat_id, name: "C".into(), username: None, kind: "channel", photo: None, presence: None, bot: false, phone: None };
        FeedPost { channel, message: IncomingMessage { chat_id, id, date, grouped_id, ..Default::default() } }
    }

    #[test]
    fn feed_is_newest_first_without_duplicates_or_album_repeats() {
        let merged = merge_posts(vec![vec![post(-1, 1, 100, None), post(-1, 2, 300, Some(9)), post(-1, 3, 300, Some(9))], vec![post(-2, 1, 200, None), post(-1, 1, 100, None)]], 10);
        let ids: Vec<(i64, i32)> = merged.iter().map(|p| (p.message.chat_id, p.message.id)).collect();
        assert_eq!(ids, vec![(-1, 3), (-2, 1), (-1, 1)]);
        assert_eq!(merge_posts(vec![vec![post(-1, 1, 1, None), post(-1, 2, 2, None)]], 1).len(), 1);
    }
}

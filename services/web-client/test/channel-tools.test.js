import assert from "node:assert/strict";
import { test } from "node:test";
import {
  boostProgress, canWelcome, compact, feedChannels, giveawayCard, giveawayStatus, linePath, mergeFeed, metric, parseBoostLink, parseGraph,
  pickBoostSlot, statsDc, storyAudience, storyPrivacy, storyProblem,
} from "../public/channel-tools.js";

const u = (id) => ({ _: "inputUser", userId: id, accessHash: 1n });

test("story audiences become Telegram privacy rules", () => {
  assert.deepEqual(storyPrivacy("everyone"), [{ _: "inputPrivacyValueAllowAll" }]);
  assert.deepEqual(storyPrivacy("contacts", { except: [u(1)] }), [{ _: "inputPrivacyValueAllowContacts" }, { _: "inputPrivacyValueDisallowUsers", users: [u(1)] }]);
  assert.deepEqual(storyPrivacy("close", { except: [u(1)] }), [{ _: "inputPrivacyValueAllowCloseFriends" }]);
  assert.deepEqual(storyPrivacy("selected", { allow: [u(2)] }), [{ _: "inputPrivacyValueAllowUsers", users: [u(2)] }]);
  assert.throws(() => storyPrivacy("selected"), /at least one/);
  assert.throws(() => storyPrivacy("nobody"), /Unknown/);
  assert.equal(storyAudience({ raw: { closeFriends: true } }), "Close friends");
  assert.equal(storyAudience({ raw: { privacy: [{ _: "privacyValueAllowContacts" }] } }), "Contacts");
  assert.equal(storyAudience({ raw: { privacy: [{ _: "privacyValueAllowUsers", users: [1] }] } }), "Selected people");
});

test("stories are checked before upload", () => {
  const ok = { type: "image/jpeg", size: 10, hours: 24 };
  assert.equal(storyProblem(ok), null);
  assert.match(storyProblem({ ...ok, type: "image/gif" }), /JPEG or PNG/);
  assert.match(storyProblem({ ...ok, type: "video/mp4", duration: 61 }), /60 seconds/);
  assert.equal(storyProblem({ ...ok, type: "video/mp4", duration: 60.2 }), null);
  assert.match(storyProblem({ ...ok, size: 0 }), /empty/);
  assert.match(storyProblem({ ...ok, hours: 48 }), /Premium/);
  assert.equal(storyProblem({ ...ok, hours: 48, premium: true }), null);
  assert.match(storyProblem({ ...ok, hours: 7, premium: true }), /how long/);
  assert.match(storyProblem({ ...ok, caption: "x".repeat(201) }), /200/);
});

test("statistics graphs parse, with colours sanitised and unknown kinds as lines", () => {
  const g = parseGraph(JSON.stringify({
    columns: [["x", 1000, 2000], ["y0", 1, null], ["y1", 5, 6]],
    types: { x: "x", y0: "line", y1: "weird" },
    names: { y0: "Joined", y1: "Left" },
    colors: { y0: "RED#ff0000", y1: "javascript:alert(1)" },
    y_scaled: true,
  }));
  assert.deepEqual(g.x, [1000, 2000]);
  assert.deepEqual(g.series.map((s) => [s.name, s.color, s.type, s.values]), [["Joined", "#ff0000", "line", [1, 0]], ["Left", null, "line", [5, 6]]]);
  assert.equal(g.scaled, true);
  assert.equal(parseGraph(JSON.stringify({ columns: [["x", 1], ["y0", 1]], types: { y0: "bar" }, stacked: true })).kind, "stacked");
  assert.equal(parseGraph(JSON.stringify({ columns: [["y0", 1]], types: { y0: "step" } })).kind, "step");
  assert.equal(parseGraph("not json"), null);
  assert.equal(parseGraph({ columns: [] }), null);
  assert.equal(linePath([0, 10], 100, 50), "M0.0 50.0 L100.0 0.0");
  assert.equal(linePath([], 1, 1), "");
  assert.equal(linePath([5, 10], 100, 50, 10, 5), "M0.0 50.0 L100.0 0.0");
});

test("metrics, compact numbers and the stats data centre", () => {
  assert.deepEqual(metric({ _: "statsAbsValueAndPrev", current: 1500, previous: 1000 }), { value: "1.5K", change: "+500 (+50.0%)", up: true });
  assert.equal(metric({ _: "statsAbsValueAndPrev", current: 1, previous: 2 }).up, false);
  assert.equal(metric(null), null);
  assert.equal(compact(12_345_678), "12M");
  assert.equal(compact(999), "999");
  assert.equal(statsDc({ text: "STATS_MIGRATE_4" }), 4);
  assert.equal(statsDc({ message: "FLOOD_WAIT" }), null);
  assert.equal(statsDc({ text: "STATS_MIGRATE_9" }), null);
});

test("boost progress, links and slots", () => {
  assert.deepEqual(boostProgress({ level: 1, boosts: 7, currentLevelBoosts: 5, nextLevelBoosts: 9 }), { level: 1, boosts: 7, percent: 50, left: 2, max: false });
  assert.equal(boostProgress({ level: 9, boosts: 100, currentLevelBoosts: 90 }).max, true);
  assert.deepEqual(parseBoostLink("https://t.me/boost/mellonews"), { username: "mellonews" });
  assert.deepEqual(parseBoostLink("t.me/mellonews?boost"), { username: "mellonews" });
  assert.deepEqual(parseBoostLink("https://t.me/boost?c=123"), { channelId: 123 });
  assert.deepEqual(parseBoostLink("tg://boost?domain=mellonews"), { username: "mellonews" });
  assert.equal(parseBoostLink("https://t.me.evil.example/boost/mellonews"), null);
  assert.equal(parseBoostLink("http://t.me/boost/mellonews"), null);
  assert.equal(parseBoostLink("https://t.me/boost/a"), null);
  assert.equal(pickBoostSlot([{ slot: 1, peer: {} }, { slot: 2 }]), 2);
  assert.equal(pickBoostSlot([{ slot: 1, peer: {}, cooldownUntilDate: 2e9 }], 1e9), null);
  assert.equal(pickBoostSlot([{ slot: 3, peer: {} }]), 3);
  assert.equal(pickBoostSlot([]), null);
});

test("giveaway cards and status", () => {
  const card = giveawayCard({ _: "messageMediaGiveaway", channels: [1, 2], quantity: 3, months: 6, untilDate: 1700000000, onlyNewSubscribers: true, countriesIso2: ["NL"] });
  assert.equal(card.title, "🎁 Giveaway");
  assert.match(card.lines[0], /3× Telegram Premium for 6 months/);
  assert.match(card.lines[1], /2 channels · new subscribers only/);
  assert.match(card.lines[2], /NL/);
  assert.match(giveawayCard({ _: "messageMediaGiveawayResults", winnersCount: 1, unclaimedCount: 0, stars: 500, quantity: 1 }).lines.join(), /500 Stars.*1 winner/);
  assert.equal(giveawayCard({ _: "messageMediaPhoto" }), null);
  assert.match(giveawayStatus({ _: "payments.giveawayInfoResults", winner: true, giftCodeSlug: "ABC" }), /ABC/);
  assert.match(giveawayStatus({ _: "payments.giveawayInfoResults", winnersCount: 2 }), /did not win/);
  assert.match(giveawayStatus({ _: "payments.giveawayInfo", participating: true }), /taking part/);
  assert.match(giveawayStatus({ _: "payments.giveawayInfo", disallowedCountry: "XX" }), /XX/);
  assert.match(giveawayStatus({ _: "payments.giveawayInfo", startDate: 0 }, 10), /Subscribe/);
});

test("the news feed merges newest first, one post per album, without hidden channels", () => {
  const p = (chatId, id, date, groupedId = null) => ({ chatId, id, date, groupedId });
  const feed = mergeFeed([[p(1, 1, 10), p(1, 2, 30, "g"), p(1, 3, 31, "g")], [p(2, 1, 20), p(2, 1, 20)], [p(3, 9, 99)]], new Set(["3"]));
  assert.deepEqual(feed.map((x) => `${x.chatId}:${x.id}`), ["1:2", "2:1", "1:1"]);
  const chats = [{ id: 1, kind: "channel", lastDate: 5 }, { id: 2, kind: "group", lastDate: 9 }, { id: 3, kind: "channel", lastDate: 7 }, { id: 4, kind: "channel", archived: true, lastDate: 99 }];
  assert.deepEqual(feedChannels(chats).map((c) => c.id), [3, 1]);
  assert.equal(canWelcome({ kind: "group", supergroup: true, creator: true }), true);
  assert.equal(canWelcome({ kind: "group", supergroup: true, adminRights: { deleteMessages: true } }), false);
  assert.equal(canWelcome({ kind: "user" }), false);
});

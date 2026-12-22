import assert from "node:assert/strict";
import test from "node:test";

import { MUTE_CHOICES, TTL_CHOICES, muteUntil, nearestTtl, profileFields, sessionRows, ttlLabel, usernameProblem, webLoginRows } from "../public/account-tools.js";
import { entityIndex, inputChannelOf, inputPeerOfRaw, inputUserOf, rawName } from "../public/tl-peers.js";
import { firstUnseen, storyQueue } from "../public/web-stories.js";
import { translationTarget } from "../public/web-messages.js";
import { manageRights } from "../public/web-admin.js";
import { scheduleInput } from "../public/web-actions.js";
import { MODULES } from "../public/web-modules.js";

test("devices list this browser first, then by last activity", () => {
  const rows = sessionRows([
    { _: "authorization", hash: 1n, appName: "Telegram Desktop", appVersion: "5.0", deviceModel: "PC", platform: "Windows", systemVersion: "11", ip: "192.0.2.1", country: "NL", dateActive: 10 },
    { _: "authorization", hash: 2n, current: true, appName: "MelloGram Web", dateActive: 1 },
    { _: "authorization", hash: 3n, appName: "Telegram Android", dateActive: 50, passwordPending: true },
  ]);
  assert.deepEqual(rows.map((r) => r.hash), [2n, 3n, 1n]);
  assert.equal(rows[0].active, "online");
  assert.equal(rows[1].pending, true);
  assert.equal(rows[2].title, "Telegram Desktop 5.0");
  assert.equal(rows[2].device, "PC, Windows 11");
  assert.equal(rows[2].place, "192.0.2.1 · NL");
});

test("website logins name the domain and the bot", () => {
  const rows = webLoginRows({ authorizations: [{ _: "webAuthorization", hash: 5n, botId: 9, domain: "example.org", browser: "Firefox", platform: "Linux", ip: "192.0.2.2", region: "EU", dateActive: 3 }], users: [{ id: 9, username: "loginbot" }] });
  assert.deepEqual(rows.map((r) => [r.domain, r.bot, r.device]), [["example.org", "@loginbot", "Firefox, Linux"]]);
});

test("self-destruct choices and labels", () => {
  assert.deepEqual(TTL_CHOICES.map(ttlLabel), ["1 month", "3 months", "6 months", "1 year", "18 months", "2 years"]);
  assert.equal(nearestTtl(183), 180);
  assert.equal(nearestTtl(1000), 730);
});

test("usernames and profile fields are validated like Telegram does", () => {
  assert.equal(usernameProblem(""), "");
  assert.equal(usernameProblem("@good_name"), "");
  assert.match(usernameProblem("abc"), /at least 5/);
  assert.match(usernameProblem("1abcde"), /start with a letter/);
  assert.match(usernameProblem("abc-de"), /letters, numbers/);
  assert.match(usernameProblem("abcde_"), /underscore/);
  assert.deepEqual(profileFields({ firstName: " Ada ", lastName: "", about: " hi " }), { firstName: "Ada", lastName: "", about: "hi" });
  assert.match(profileFields({ firstName: "" }).error, /first name/);
  assert.match(profileFields({ firstName: "A", about: "x".repeat(71) }).error, /70/);
  assert.equal(profileFields({ firstName: "A", about: "x".repeat(100) }, { premium: true }).about.length, 100);
});

test("mute durations map to Telegram's mute_until", () => {
  assert.equal(muteUntil(0), 0);
  assert.equal(muteUntil(Infinity), 2147483647);
  assert.equal(muteUntil(3600, 1_000_000), 1000 + 3600);
  assert.equal(MUTE_CHOICES.at(-1)[1], Infinity);
});

test("input peers convert to channels and users for raw calls", () => {
  assert.deepEqual(inputChannelOf({ _: "inputPeerChannel", channelId: 5, accessHash: 7n }), { _: "inputChannel", channelId: 5, accessHash: 7n });
  assert.throws(() => inputChannelOf({ _: "inputPeerChat", chatId: 5 }), /supergroups/);
  assert.deepEqual(inputUserOf({ _: "inputPeerSelf" }), { _: "inputUserSelf" });
  assert.deepEqual(inputUserOf({ _: "inputPeerUser", userId: 3, accessHash: 1n }), { _: "inputUser", userId: 3, accessHash: 1n });
  assert.throws(() => inputUserOf({ _: "inputPeerChannel" }));
  assert.deepEqual(inputPeerOfRaw({ _: "user", id: 3, accessHash: 1n }), { _: "inputPeerUser", userId: 3, accessHash: 1n });
  assert.equal(inputPeerOfRaw({ _: "user", id: 3 }), null, "min users without a hash cannot be addressed");
  assert.deepEqual(inputPeerOfRaw({ _: "chat", id: 4 }), { _: "inputPeerChat", chatId: 4 });
  assert.equal(rawName({ firstName: "Ada", lastName: "L" }), "Ada L");
  assert.equal(rawName({ title: "Group" }), "Group");
  assert.equal(entityIndex({ users: [{ id: 1, firstName: "A" }] }).user(1).firstName, "A");
});

test("stories put unseen peers first and start at the first unseen story", () => {
  const q = storyQueue([
    { peer: { id: 1 }, maxReadId: 5, stories: [{ id: 4 }, { id: 5 }] },
    { peer: { id: 2 }, maxReadId: 1, stories: [{ id: 1 }, { id: 2 }, { id: 3 }] },
    { peer: { id: 3 }, maxReadId: 0, stories: [] },
  ]);
  assert.deepEqual(q.map((e) => [e.peer.id, e.unseen]), [[2, true], [1, false]]);
  assert.equal(firstUnseen(q[0]), 1);
  assert.equal(firstUnseen(q[1]), 0);
});

test("translations go to the browser's language", () => {
  assert.equal(translationTarget(["de-DE", "en"]), "de");
  assert.equal(translationTarget(["zh-Hant-TW"]), "zh");
  assert.equal(translationTarget(["*", ""]), "en");
  assert.equal(translationTarget([]), "en");
});

test("management is offered only to owners and admins, per right", () => {
  assert.equal(manageRights({ kind: "user" }), null);
  assert.equal(manageRights({ kind: "group", supergroup: true }), null);
  const owner = manageRights({ kind: "group", supergroup: true, creator: true });
  assert.deepEqual(Object.values(owner).every(Boolean), true);
  const inviter = manageRights({ kind: "group", supergroup: true, adminRights: { inviteUsers: true } });
  assert.equal(inviter.invites, true);
  assert.equal(inviter.ban, false);
  assert.equal(inviter.members, false);
  const basic = manageRights({ kind: "group", supergroup: false, creator: true });
  assert.equal(basic.members, false, "basic groups have no member list API");
  assert.equal(basic.permissions, true);
  assert.equal(basic.log, false);
  const channel = manageRights({ kind: "channel", supergroup: true, adminRights: { postMessages: true } });
  assert.equal(channel.members, true);
  assert.equal(channel.slowMode, false);
});

test("scheduled times fill a local datetime input", () => {
  const unix = new Date(2026, 0, 2, 3, 4).getTime() / 1000;
  assert.equal(scheduleInput(unix), "2026-01-02T03:04");
});

test("every feature module is registered", () => {
  const names = MODULES.map((m) => m.name);
  for (const name of ["installAccount", "installChatList", "installMessages", "installAdmin", "installThreads", "installBots", "installStories", "installStickers", "installLinks", "installMedia", "installStoryPost", "installChannels", "installRichText", "installCommunities", "installCalls", "installSecret", "installMiniApps", "installMoneyExtra"]) assert.ok(names.includes(name), name);
  assert.equal(new Set(names).size, names.length, "no module is installed twice");
  for (const install of MODULES) assert.equal(typeof install, "function");
  assert.equal(MODULES[0].name, "installAccount", "the account module provides addSetting to the rest");
});

test("uploads follow Telegram's per-account file limit", async () => {
  const { MAX_FILE, MAX_FILE_PREMIUM } = await import("../public/media-paging.js");
  const { planUploads } = await import("../public/web-actions.js");
  const big = { name: "big.mkv", type: "video/x-matroska", size: MAX_FILE + 1 };
  const ok = { name: "ok.zip", type: "", size: 50 * 1024 * 1024 };
  const free = planUploads([big, ok]);
  assert.deepEqual(free.tooLarge.map((f) => f.name), ["big.mkv"]);
  assert.equal(free.albums.flat().length, 1);
  const premium = planUploads([big, ok], false, { premium: true });
  assert.equal(premium.tooLarge.length, 0);
  assert.equal(premium.albums.flat().length, 2);
  assert.equal(planUploads([{ name: "huge", type: "", size: MAX_FILE_PREMIUM + 1 }], false, { premium: true }).tooLarge.length, 1);
});

test("/api/status lists every parity feature group, honestly marked as beta", async () => {
  const { capabilities } = await import("../src/capabilities.js");
  const ids = ["accounts", "chat-list", "message-details", "groups", "threads", "bots", "stories", "links", "media-relay"];
  const off = capabilities(false);
  const on = capabilities(true);
  for (const id of ids) {
    const a = off.find((c) => c.id === id);
    const b = on.find((c) => c.id === id);
    assert.ok(a && b, id);
    assert.ok(b.detail.length > 20, id);
    if (id !== "media-relay") {
      assert.equal(a.ready, false, `${id} is not claimed as finished`);
      assert.equal(b.beta, true, id);
      assert.match(a.detail, /beta/, `${id} says it needs the beta when sign-in is off`);
    }
  }
  assert.doesNotMatch(on.find((c) => c.id === "messaging").detail, /4 MiB/);
});

test("go to date starts at local midnight and refuses impossible dates", async () => {
  const { dayStart } = await import("../public/web-messages.js");
  assert.equal(dayStart("2026-03-04"), new Date(2026, 2, 4).getTime() / 1000);
  assert.equal(dayStart("2026-02-30"), null);
  assert.equal(dayStart(""), null);
  assert.equal(dayStart("04/03/2026"), null);
});

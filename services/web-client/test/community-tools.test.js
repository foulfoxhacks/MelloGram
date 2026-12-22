import assert from "node:assert/strict";
import { test } from "node:test";
import { communityOf, communityProblem, communityService, foldedPreview, groupByCommunity, linkedPeer, muteUntil } from "../public/community-tools.js";

test("community chats summarise and group the chat list", () => {
  const c = communityOf({ _: "community", id: 5, accessHash: 7n, title: "Makers", creator: true, collapsedInDialogs: true });
  assert.deepEqual([c.id, c.title, c.admin, c.collapsed, c.left], ["5", "Makers", true, true, false]);
  assert.deepEqual(c.input, { _: "inputChannel", channelId: 5, accessHash: 7n });
  assert.equal(communityOf({ _: "channel", id: 1 }), null);
  assert.equal(communityOf({ _: "communityForbidden", id: 6, accessHash: 1n, title: "Gone" }).forbidden, true);
  const chats = [
    { id: 1, displayName: "News", communityId: "5", unreadCount: 2 },
    { id: 2, displayName: "Solo", communityId: null, unreadCount: 9 },
    { id: 3, displayName: "Workshop", communityId: "5", unreadCount: 4, muted: true },
    { id: 4, displayName: "Elsewhere", communityId: "99", unreadCount: 1 },
  ];
  const groups = groupByCommunity(chats, [c]);
  assert.equal(groups.length, 1);
  assert.deepEqual([groups[0].chats.map((x) => x.id), groups[0].unread, groups[0].mutedUnread], [[1, 3], 2, 4]);
  assert.equal(groupByCommunity([], [c], true).length, 1);
  assert.equal(foldedPreview(["A", "B"]), "A, B");
  assert.equal(foldedPreview(["A", "B", "C", "D"]), "A, B, C…");
  assert.equal(foldedPreview([]), "No chats yet");
});

test("service lines, mute times, names and linked peers", () => {
  const known = new Map([["5", { title: "Makers" }]]);
  assert.equal(communityService({ _: "messageActionChangeCommunity", communityId: 5 }, "Ann", known), "Ann added this chat to “Makers”");
  assert.equal(communityService({ _: "messageActionChangeCommunity" }, null, known), "An admin removed this chat from its community");
  assert.equal(communityService({ _: "messageActionChatJoinedViaCommunity", communityId: 6 }, "Bob", known), "Bob joined from a community");
  assert.equal(communityService({ _: "messageActionChatCreate" }, "x", known), null);
  assert.equal(muteUntil(0), 0);
  assert.equal(muteUntil(3600, 1000), 4600);
  assert.equal(muteUntil(Infinity), 2147483647);
  assert.equal(communityProblem(" "), "Give the community a name.");
  assert.match(communityProblem("x".repeat(129)), /128/);
  assert.match(communityProblem("ok", "y".repeat(256)), /255/);
  assert.equal(communityProblem("ok", "fine"), null);
  assert.deepEqual(linkedPeer({ peer: { _: "peerChannel", channelId: 12 }, visible: false, canViewHistory: true }), { key: String(-1000000000012), rawId: "12", visible: false, canViewHistory: true });
  assert.equal(linkedPeer({ peer: { _: "peerChat", chatId: 3 }, visible: true }).key, "-3");
  assert.equal(linkedPeer({}), null);
});

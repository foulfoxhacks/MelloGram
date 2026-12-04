import test from "node:test";
import assert from "node:assert/strict";
import { EARLY_MEMBER_BEFORE, automaticBadges, isAdmin, serverBadges, validateGrant } from "../src/badges.js";
import { publicProfileProjection, validateAndSanitizeProfile } from "../src/profile.js";

test("automatic badges: early member and visible verified connections only", () => {
  const badges = automaticBadges({
    createdAt: "2026-05-01T00:00:00.000Z",
    connections: [
      { provider: "github", visible: true },
      { provider: "discord", visible: false },
      { provider: "myspace", visible: true },
    ],
  });
  assert.deepEqual(badges.map((b) => b.key), ["early-member", "verified-github"]);
  assert.deepEqual(automaticBadges({ createdAt: EARLY_MEMBER_BEFORE }), []);
  assert.deepEqual(automaticBadges({ createdAt: null }), []);
});

test("server badges are marked official and deduplicated, issued first", () => {
  const out = serverBadges(
    [{ key: "early-member", title: "Early member" }],
    [{ badge_key: "early-member", title: "Founder", description: "x", issued_at: 1 }, { badge_key: "tester", title: "Tester", description: "", issued_at: 2 }],
  );
  assert.equal(out.length, 2);
  assert.equal(out[0].title, "Founder");
  for (const b of out) {
    assert.equal(b.issuer, "melloid");
    assert.equal(b.server_issued, true);
    assert.equal(b.category, "melloid");
    assert.match(b.id, /^melloid-/);
  }
  assert.equal(out[1].awarded_at, new Date(2000).toISOString());
});

test("badge grants are validated", () => {
  assert.deepEqual(validateGrant({ key: "beta-tester", title: " Beta tester ", description: "" }), { key: "beta-tester", title: "Beta tester", description: "" });
  for (const bad of [{ key: "Bad", title: "x" }, { key: "early-member", title: "x" }, { key: "verified-github", title: "x" }, { key: "ok", title: "" }, { key: "ok", title: "x".repeat(49) }, { key: "ok", title: "x", description: "d".repeat(161) }]) {
    assert.throws(() => validateGrant(bad));
  }
});

test("admin list comes from ADMIN_TELEGRAM_IDS", () => {
  const env = { ADMIN_TELEGRAM_IDS: " 123, 456 ," };
  assert.equal(isAdmin(env, 123), true);
  assert.equal(isAdmin(env, "456"), true);
  assert.equal(isAdmin(env, 789), false);
  assert.equal(isAdmin({}, 123), false);
  assert.equal(isAdmin({ ADMIN_TELEGRAM_IDS: "" }, ""), false);
});

function minimal(extra = {}) {
  return { schema_version: 1, slug: "pat", display_name: "Pat", accent_color: "#35bdb1", visibility: "public", profile_theme: "aurora", avatar_frame: "none", profile_effect: "none", bio_sections: [], links: [], widgets: [], connections: [], badges: [], ...extra };
}

test("pronouns are trimmed, limited and projected with member_since and official badges", () => {
  const profile = validateAndSanitizeProfile(minimal({ pronouns: "  they/them " }));
  assert.equal(profile.pronouns, "they/them");
  assert.throws(() => validateAndSanitizeProfile(minimal({ pronouns: "x".repeat(41) })), /Pronouns/);
  const official = serverBadges([{ key: "early-member", title: "Early member" }]);
  const out = publicProfileProjection({ ...profile, badges: [{ id: "a", title: "Mine", visible: true }, { id: "b", title: "Hidden", visible: false }] }, [], official, "2026-05-01T00:00:00.000Z");
  assert.equal(out.pronouns, "they/them");
  assert.equal(out.member_since, "2026-05-01T00:00:00.000Z");
  assert.deepEqual(out.badges.map((b) => b.title), ["Early member", "Mine"]);
});

test("self-made badges can't pose as MelloID badges", () => {
  const profile = validateAndSanitizeProfile(minimal({ badges: [
      { id: "x", title: "Staff", category: "collectible", issuer: "melloid", visible: true },
      { id: "y", title: "Fake", category: "melloid", server_issued: true, visible: true },
  ] }));
  assert.deepEqual(profile.badges.map((b) => [b.title, b.issuer, b.server_issued]), [["Staff", "self", false]]);
});

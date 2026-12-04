import test from "node:test";
import assert from "node:assert/strict";
import { validateCommunity, validSlug, telegramUsername, can, canAssign, likePattern, validateReport, botApiBase, verifyChatAdmin, publicCommunity } from "../src/communities.js";

test("slugs: lowercase, 3–32, no reserved words or double hyphens", () => {
  for (const ok of ["rust-builders", "abc", "a1b2"]) assert.ok(validSlug(ok), ok);
  for (const bad of ["ab", "-abc", "abc-", "Ab", "a--b", "admin", "official", "x".repeat(33), "a b"]) assert.ok(!validSlug(bad), bad);
});

test("telegram usernames are normalised from @, t.me and https links", () => {
  assert.equal(telegramUsername("@RustBuilders"), "rustbuilders");
  assert.equal(telegramUsername("https://t.me/rust_builders?start=1"), "rust_builders");
  assert.equal(telegramUsername("t.me/abcd"), "abcd");
  assert.equal(telegramUsername("abc"), null, "too short");
  assert.equal(telegramUsername("https://evil.example/abcd"), null);
  assert.equal(telegramUsername("1abcd"), null);
});

test("community validation cleans input and refuses unsafe links", () => {
  const c = validateCommunity({ slug: "Rust-Builders", name: "  Rust\u0000 Builders ", categories: ["development", "development"], tags: ["#Rust", "wasm"], links: [{ title: "Site", url: "https://rust.example/" }], visibility: "weird" }, { creating: true });
  assert.equal(c.slug, "rust-builders");
  assert.equal(c.name, "Rust Builders");
  assert.deepEqual(c.categories, ["development"]);
  assert.deepEqual(c.tags, ["rust", "wasm"]);
  assert.equal(c.visibility, "public");
  assert.throws(() => validateCommunity({ name: "x", icon_url: "javascript:alert(1)" }), /https/);
  assert.throws(() => validateCommunity({ name: "x", links: [{ url: "http://insecure.example" }] }), /https/);
  assert.throws(() => validateCommunity({ name: "x", icon_url: "https://user:pw@evil.example/a.png" }), /https/);
  assert.throws(() => validateCommunity({ name: "x", categories: ["a", "b"] }), /categories/);
  assert.throws(() => validateCommunity({ name: "x", categories: ["art", "music", "news", "sports"] }), /three/);
  assert.throws(() => validateCommunity({ name: "" }), /name/);
  assert.throws(() => validateCommunity({ name: "x".repeat(65) }), /64/);
  assert.throws(() => validateCommunity({ name: "x", tags: ["bad tag"] }), /tags/);
});

test("roles: permissions and who may assign what", () => {
  assert.ok(can("owner", "delete"));
  assert.ok(!can("admin", "delete"));
  assert.ok(can("moderator", "moderate") && !can("moderator", "manage_profile"));
  assert.ok(can("manager", "manage_announcements") && !can("manager", "manage_roles"));
  assert.ok(!can("member", "view_analytics") && !can(null, "moderate"));
  assert.ok(canAssign("owner", null, "admin"));
  assert.ok(!canAssign("owner", null, "owner"), "ownership moves only by transfer");
  assert.ok(!canAssign("owner", "owner", "admin"));
  assert.ok(canAssign("admin", "member", "moderator"));
  assert.ok(!canAssign("admin", "admin", "member"), "admins can't demote admins");
  assert.ok(!canAssign("admin", null, "admin"));
  assert.ok(!canAssign("moderator", null, "member"));
});

test("search patterns escape LIKE wildcards", () => {
  assert.equal(likePattern("100%_off\\"), "%100\\%\\_off\\\\%");
});

test("reports need a known reason", () => {
  assert.deepEqual(validateReport({ reason: "spam", detail: " x " }), { reason: "spam", detail: "x" });
  assert.throws(() => validateReport({ reason: "dislike" }));
});

test("Bot API base can be overridden only to localhost", () => {
  assert.equal(botApiBase({}), "https://api.telegram.org");
  assert.equal(botApiBase({ TELEGRAM_API_BASE: "http://localhost:9999" }), "http://localhost:9999");
  assert.equal(botApiBase({ TELEGRAM_API_BASE: "https://evil.example" }), "https://api.telegram.org");
  assert.equal(botApiBase({ TELEGRAM_API_BASE: "http://localhost.evil.example" }), "https://api.telegram.org");
});

const fakeBot = (answers) => async (url) => {
  const method = new URL(url).pathname.split("/").pop();
  return { json: async () => answers[method] || { ok: false } };
};

test("linking a chat requires Telegram to list you as creator or admin", async () => {
  const env = { TELEGRAM_BOT_TOKEN: "1:x", TELEGRAM_BOT_USERNAME: "melloidbot" };
  const chat = { ok: true, result: { type: "supergroup", title: "Rust Builders" } };
  const admins = (status, id = 42) => ({ ok: true, result: [{ status, user: { id } }] });
  assert.deepEqual(await verifyChatAdmin(env, "rustb", 42, fakeBot({ getChat: chat, getChatAdministrators: admins("creator"), getChatMemberCount: { ok: true, result: 1200 } })),
    { ok: true, kind: "group", title: "Rust Builders", member_count: 1200 });
  assert.equal((await verifyChatAdmin(env, "rustb", 42, fakeBot({ getChat: chat, getChatAdministrators: admins("administrator") }))).ok, true);
  assert.match((await verifyChatAdmin(env, "rustb", 42, fakeBot({ getChat: chat, getChatAdministrators: admins("member") }))).error, /admin/);
  assert.match((await verifyChatAdmin(env, "rustb", 42, fakeBot({ getChat: chat, getChatAdministrators: admins("creator", 7) }))).error, /admin/);
  assert.match((await verifyChatAdmin(env, "rustb", 42, fakeBot({ getChat: chat }))).error, /@melloidbot/);
  assert.match((await verifyChatAdmin(env, "rustb", 42, fakeBot({}))).error, /doesn't know/);
  assert.match((await verifyChatAdmin(env, "rustb", 42, fakeBot({ getChat: { ok: true, result: { type: "private" } } }))).error, /not a group/);
  assert.match((await verifyChatAdmin({}, "rustb", 42, fakeBot({}))).error, /configured/);
});

test("public projection hides owner and internal fields", () => {
  const p = publicCommunity({ slug: "abc", name: "A", description: "", icon_url: null, banner_url: null, categories: '["art"]', tags: "not json", featured: 1, owner_telegram_id: "42", updated_at: 0, status: "active" }, "https://id.example");
  assert.equal(p.url, "https://id.example/c/abc");
  assert.deepEqual(p.tags, []);
  assert.ok(!("owner_telegram_id" in p) && !("status" in p));
});

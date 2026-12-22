import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/worker.js";
import {
  MAX_BYTES,
  MAX_CONNECTIONS,
  MAX_MEDIA_CONNECTIONS,
  MEDIA_MIB_DEFAULT,
  MEDIA_MIB_MAX,
  MEDIA_MIB_MIN,
  openConnections,
  relayFetch,
  relayLimits,
  relayUrl,
} from "../src/relay.js";

const env = (extra = {}) => ({
  PUBLIC_BASE_URL: "https://wc.example.com",
  API_BASE_URL: "https://wc-api.example.com",
  ASSETS: { fetch: async () => new Response("<!" + "doctype html>", { headers: { "Content-Type": "text/html" } }) },
  ...extra,
});
const ok = { Upgrade: "websocket", Origin: "https://wc.example.com" };
const call = (path, headers = {}, extra = {}, method = "GET") =>
  worker.fetch(new Request(`https://wc-api.example.com${path}`, { method, headers }), env(extra));

test("only the chat and media relays exist, with their own limits", () => {
  assert.deepEqual(relayLimits("dc"), { kind: "dc", maxBytes: MAX_BYTES, maxConnections: MAX_CONNECTIONS });
  const media = relayLimits("media");
  assert.equal(media.maxBytes, MEDIA_MIB_DEFAULT * 1024 * 1024);
  assert.equal(media.maxConnections, MAX_MEDIA_CONNECTIONS);
  assert.ok(media.maxBytes > MAX_BYTES, "file pages need more than the chat budget");
  for (const bad of ["", "tcp", "http", "../dc", "DC", "media2", undefined]) assert.equal(relayLimits(bad), null, String(bad));
});

test("a deployment can tune the media budget only inside fixed bounds", () => {
  assert.equal(relayLimits("media", { RELAY_MEDIA_MIB: "64" }).maxBytes, 64 * 1024 * 1024);
  assert.equal(relayLimits("media", { RELAY_MEDIA_MIB: "1" }).maxBytes, MEDIA_MIB_MIN * 1024 * 1024);
  assert.equal(relayLimits("media", { RELAY_MEDIA_MIB: "99999" }).maxBytes, MEDIA_MIB_MAX * 1024 * 1024);
  assert.equal(relayLimits("media", { RELAY_MEDIA_MIB: "lots" }).maxBytes, MEDIA_MIB_DEFAULT * 1024 * 1024);
  assert.equal(relayLimits("media", { RELAY_MEDIA_MIB: "-5" }).maxBytes, MEDIA_MIB_DEFAULT * 1024 * 1024);
  // The chat relay's budget is not configurable.
  assert.equal(relayLimits("dc", { RELAY_MEDIA_MIB: "512" }).maxBytes, MAX_BYTES);
});

test("the media relay applies the same origin, method and upgrade checks", async () => {
  assert.equal((await call("/relay/media/2")).status, 426);
  assert.equal((await call("/relay/media/2", { ...ok, Origin: "https://evil.example" })).status, 403);
  assert.equal((await call("/relay/media/2", { Upgrade: "websocket" })).status, 403);
  const post = await call("/relay/media/2", ok, {}, "POST");
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET");
  assert.equal(post.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await call("/relay/media/6", ok)).status, 404);
  assert.equal((await call("/relay/media/0", ok)).status, 404);
});

test("the media relay never takes a destination from the client", async () => {
  for (const path of ["/relay/media/149.154.167.51", "/relay/media/2/443", "/relay/media/2%2F..", "/relay/media/..%2Fdc%2F2", "/relay/tcp/2", "/relay/media", "/relay/media/"]) {
    const response = await call(path, ok);
    assert.notEqual(response.status, 101, path);
    assert.ok([404].includes(response.status), `${path} -> ${response.status}`);
  }
});

test("the media relay is rate limited by client IP like the chat relay", async () => {
  const seen = [];
  const limiter = { RELAY_RATE_LIMIT: { limit: async ({ key }) => { seen.push(key); return { success: false }; } } };
  const response = await call("/relay/media/4", { ...ok, "CF-Connecting-IP": "192.0.2.9" }, limiter);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "60");
  assert.deepEqual(seen, ["192.0.2.9"]);
  const broken = { RELAY_RATE_LIMIT: { limit: async () => { throw new Error("down"); } } };
  assert.equal((await call("/relay/media/4", { ...ok, "CF-Connecting-IP": "192.0.2.9" }, broken)).status, 503);
});

test("a refused socket releases its media slot", async () => {
  // Outside workerd `cloudflare:sockets` cannot load, so the relay answers 501
  // and must give back the slot it reserved.
  const before = openConnections();
  for (let i = 0; i < MAX_MEDIA_CONNECTIONS + 2; i++) {
    const response = await relayFetch(new Request("https://wc-api.example.com/relay/media/2", { headers: ok }), env(), "2", "media");
    assert.equal(response.status, 501);
  }
  assert.deepEqual(openConnections(), before);
  assert.equal((await relayFetch(new Request("https://wc-api.example.com/relay/x/2", { headers: ok }), env(), "2", "x")).status, 404);
});

test("the page is told the media socket URL on the API host", () => {
  assert.equal(relayUrl("https://wc-api.example.com", 2, "media"), "wss://wc-api.example.com/relay/media/2");
  assert.equal(relayUrl("https://wc-api.example.com", 2), "wss://wc-api.example.com/relay/dc/2");
  assert.throws(() => relayUrl("https://wc-api.example.com", 2, "tcp"));
});

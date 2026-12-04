import test from "node:test";
import assert from "node:assert/strict";
import worker, { rateLimitClass } from "../src/worker.js";

const env = (extra = {}) => ({ PUBLIC_BASE_URL: "https://id.example", ASSETS: { fetch: async () => new Response("asset") }, ...extra });
const call = (path, init = {}, e = env()) => worker.fetch(new Request(`https://id.example${path}`, init), e);

test("unknown API routes answer with a structured JSON 404", async () => {
  const r = await call("/api/v1/nope");
  assert.equal(r.status, 404);
  assert.match(r.headers.get("Content-Type"), /application\/json/);
  assert.deepEqual(await r.json(), { error: "No such API route, or that method is not supported here.", code: "not_found" });
});

test("errors carry a stable code and every response has the security headers", async () => {
  const r = await call("/api/v1/me/connections");
  assert.equal(r.status, 401);
  const body = await r.json();
  assert.equal(body.code, "unauthorized");
  assert.ok(body.error);
  for (const h of ["X-Content-Type-Options", "X-Frame-Options", "Strict-Transport-Security"]) assert.ok(r.headers.get(h), h);
  assert.equal(r.headers.get("Cache-Control"), "no-store");
});

test("rate limit classes", () => {
  assert.equal(rateLimitClass("GET", "/auth/telegram/start"), "AUTH_LIMIT");
  assert.equal(rateLimitClass("GET", "/login"), "AUTH_LIMIT");
  assert.equal(rateLimitClass("PUT", "/api/v1/me/profile"), "WRITE_LIMIT");
  assert.equal(rateLimitClass("GET", "/api/v1/communities"), "READ_LIMIT");
  assert.equal(rateLimitClass("GET", "/dashboard"), null);
});

test("an exhausted limiter answers 429 per client address; a broken one is ignored", async () => {
  const seen = [];
  const limiter = { limit: async ({ key }) => (seen.push(key), { success: false }) };
  const r = await call("/api/v1/nope", { headers: { "CF-Connecting-IP": "203.0.113.9" } }, env({ READ_LIMIT: limiter }));
  assert.equal(r.status, 429);
  assert.equal(r.headers.get("Retry-After"), "60");
  assert.equal((await r.json()).code, "rate_limited");
  assert.deepEqual(seen, ["READ_LIMIT:203.0.113.9"]);

  const ok = { limit: async () => ({ success: true }) };
  assert.equal((await call("/api/v1/nope", {}, env({ READ_LIMIT: ok }))).status, 404);
  const broken = { limit: async () => { throw new Error("down"); } };
  const orig = console.error; console.error = () => {};
  try { assert.equal((await call("/api/v1/nope", {}, env({ READ_LIMIT: broken }))).status, 404); }
  finally { console.error = orig; }
});

// docs/API.md is the contract: every route the code serves must be listed.
test("every MelloID API route is documented in docs/API.md", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  const doc = read("../../../docs/API.md");
  const code = read("../src/worker.js") + read("../src/communities.js") + read("../src/admin.js");
  const routes = new Set();
  for (const [, p] of code.matchAll(/"(\/api\/v1\/[a-z0-9/_-]*)"/g)) routes.add(p);
  // Regex routes: the fixed part before the first group.
  for (const [, p] of code.matchAll(/\/\^(\\\/api\\\/v1\\\/[^([]*)/g)) routes.add(p.replace(/\\\//g, "/"));
  const missing = [...routes].filter((r) => !doc.includes(r));
  // Sub-routes of one community: rest === "/x" or rest.match(/^\/x\/...).
  for (const [, a, b] of code.matchAll(/rest === "\/([a-z]+)"|rest\.match\(\/\^\\\/([a-z]+)/g)) { const sub = a || b; if (!doc.includes(`{slug}/${sub}`)) missing.push(`{slug}/${sub}`); }
  assert.ok(routes.size >= 12, `found only ${routes.size} routes; the extractor is broken`);
  assert.deepEqual([...new Set(missing)], [], "routes missing from docs/API.md");
});

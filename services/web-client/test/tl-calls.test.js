// Every raw Telegram call the web client makes (`{ _: "messages.x", ... }`)
// is checked against the API schema shipped with mtcute: the method or
// constructor exists, every key is one of its arguments, and no required
// argument is missing. A typo here would otherwise only show up as a
// server error for a real account.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const schemaUrl = new URL("../node_modules/@mtcute/core/tl/api-schema.json", import.meta.url);
const sources = [
  ...readdirSync(new URL("../public/", import.meta.url)).filter((f) => f.endsWith(".js")).map((f) => new URL(`../public/${f}`, import.meta.url)),
  new URL("../browser/telegram.js", import.meta.url),
];
const camel = (s) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());

/** The `{ _: "name", ... }` literals in `src` with their top-level keys. */
function tlLiterals(src) {
  const out = [];
  const re = /\{\s*_:\s*"([A-Za-z0-9_.]+)"/g;
  let m;
  while ((m = re.exec(src))) {
    let depth = 0;
    let end = src.length;
    for (let i = m.index; i < src.length; i++) {
      const c = src[i];
      if ("{([".includes(c)) depth++;
      else if ("})]".includes(c) && --depth === 0) { end = i; break; }
    }
    const body = src.slice(m.index + 1, end);
    const keys = [];
    let spread = false;
    let d = 0;
    let token = "";
    for (let j = 0; j < body.length; j++) {
      const c = body[j];
      if ("{([".includes(c)) d++;
      else if ("})]".includes(c)) d--;
      if (d !== 0) continue;
      token = c === "," ? "" : token + c;
      const key = /^\s*([A-Za-z_$][\w$]*)\s*:$/.exec(token);
      if (key) keys.push(key[1]);
      if (/^\s*\.\.\.$/.test(token)) spread = true;
      const short = /^\s*([A-Za-z_$][\w$]*)\s*$/.exec(token);
      if (short && (body[j + 1] === "," || j + 1 === body.length)) keys.push(short[1]);
    }
    out.push({ name: m[1], keys: keys.filter((k) => k !== "_"), spread, line: src.slice(0, m.index).split("\n").length });
  }
  return out;
}

test("the literal scanner finds names, keys and spreads", () => {
  const [a, b] = tlLiterals('f({ _: "x.y", peer, limit: 3, q: g({ a: 1 }), ...rest }); g({ _: "z", id: 1 })');
  assert.deepEqual([a.name, a.keys, a.spread], ["x.y", ["peer", "limit", "q"], true]);
  assert.deepEqual([b.name, b.keys, b.spread], ["z", ["id"], false]);
});

test("raw Telegram calls match the API schema", { skip: !existsSync(schemaUrl) && "dependencies not installed" }, () => {
  const schema = JSON.parse(readFileSync(schemaUrl, "utf8"));
  const byName = new Map(schema.e.map((e) => [e.name, e]));
  const problems = [];
  let checked = 0;
  for (const url of sources) {
    const file = url.pathname.split("/").pop();
    for (const lit of tlLiterals(readFileSync(url, "utf8"))) {
      const entry = byName.get(lit.name);
      if (!entry) { problems.push(`${file}:${lit.line} unknown ${lit.name}`); continue; }
      checked++;
      const args = new Map(entry.arguments.filter((a) => a.type !== "#").map((a) => [camel(a.name), a]));
      for (const k of lit.keys) if (!args.has(k)) problems.push(`${file}:${lit.line} ${lit.name}: unknown argument ${k}`);
      if (!lit.spread) {
        for (const [k, a] of args) if (!a.typeModifiers?.predicate && a.type !== "true" && !lit.keys.includes(k)) problems.push(`${file}:${lit.line} ${lit.name}: missing ${k}`);
      }
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(checked > 80, `checked ${checked} calls`);
});

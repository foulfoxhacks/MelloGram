import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("the web client ships the desktop app's design tokens unchanged", async () => {
  const app = await readFile(new URL("../../../app/ui/mello-tokens.css", import.meta.url), "utf8");
  const web = await readFile(new URL("../public/mello-tokens.css", import.meta.url), "utf8");
  assert.equal(web, app);
});

test("the shell keeps every element the sign-in and chat scripts look up", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const scripts = await Promise.all(["signin.js", "chats.js", "app.js"].map((f) => readFile(new URL(`../public/${f}`, import.meta.url), "utf8")));
  const ids = new Set(scripts.join("\n").match(/(?:byId|getElementById)\("([^"]+)"\)/g).map((m) => m.match(/"([^"]+)"/)[1]));
  for (const id of ids) assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
});

// Fails if a built-in plugin UI script calls an `MG.<name>` or
// `MG.<group>.<name>` member that the plugin API in app/ui/mg.js does not
// define. Catches typos like `MG.ui.modal` (the API is `MG.modal`) before they
// ship as a runtime crash.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const mg = readFileSync(join(root, "app/ui/mg.js"), "utf8");
const start = mg.indexOf("function createPluginApi");
if (start < 0) throw new Error("createPluginApi not found in app/ui/mg.js");
const body = mg.slice(start);
const ret = body.indexOf("const MG = {");
if (ret < 0) throw new Error("`const MG = {` not found in createPluginApi");
// The object ends at the first line that closes it at 2-space indent.
const api = body.slice(ret, body.indexOf("\n  };", ret) + 5);

// Top-level members are at 4-space indent; group members at 6.
const top = new Set([...api.matchAll(/^ {4}(?:async |get )?([A-Za-z_$][\w$]*)\s*[:,(]/gm)].map((m) => m[1]));
const groups = {};
for (const m of api.matchAll(/^ {4}([A-Za-z_$][\w$]*): \{\n([\s\S]*?)^ {4}\},?$/gm)) {
  groups[m[1]] = new Set([...m[2].matchAll(/^ {6}(?:async |get )?([A-Za-z_$][\w$]*)\s*[:,(]/gm)].map((x) => x[1]));
}

const dir = join(root, "crates/mellogram-plugins/ui");
const problems = [];
for (const file of readdirSync(dir).filter((f) => f.endsWith(".js"))) {
  const src = readFileSync(join(dir, file), "utf8");
  for (const m of src.matchAll(/\bMG\.([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?/g)) {
    const [, a, b] = m;
    if (!top.has(a)) problems.push(`${file}: MG.${a} is not part of the plugin API`);
    else if (b && groups[a] && !groups[a].has(b)) problems.push(`${file}: MG.${a}.${b} is not part of the plugin API`);
  }
}
if (problems.length) {
  console.error([...new Set(problems)].join("\n"));
  process.exit(1);
}
console.log(`plugin API check: ${readdirSync(dir).length} scripts, ${top.size} members, ${Object.keys(groups).length} groups — OK`);

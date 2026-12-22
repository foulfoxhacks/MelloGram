// Local preview without Wrangler: runs the real Worker module through a tiny
// node:http adapter and serves the shell from public/. Useful for checking the
// page and /api/status on a machine that cannot install Wrangler.
//
//   node dev.mjs [port]        # default 8787
//   node dev.mjs --preview     # the signed-in UI with a fake Telegram client
//                              # (scripts/preview/boot.js), for UI checks
//
// This is a development convenience, not the deployment path: Wrangler owns
// bindings, headers and asset routing in production.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import worker from "./src/worker.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
const preview = args.includes("--preview");
const port = Number(args.find((a) => /^\d+$/.test(a)) || 8787);
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".wasm": "application/wasm",
  ".ico": "image/x-icon",
};

async function asset(request) {
  const path = new URL(request.url).pathname;
  if (preview && path === "/") {
    // Same shell, but booted by the fake client instead of the sign-in page.
    const html = (await readFile(join(here, "public", "index.html"), "utf8")).replace('src="/app.js"', 'src="/__preview/boot.js"');
    return new Response(html, { headers: { "Content-Type": types[".html"] } });
  }
  if (preview && path.startsWith("/__preview/")) {
    const file = normalize(join(here, "scripts", "preview", path.slice("/__preview/".length)));
    if (!file.startsWith(join(here, "scripts", "preview"))) return new Response("not found", { status: 404 });
    try { return new Response(await readFile(file), { headers: { "Content-Type": types[extname(file)] || "application/octet-stream" } }); }
    catch { return new Response("not found", { status: 404 }); }
  }
  const file = normalize(join(here, "public", path === "/" ? "index.html" : path));
  if (!file.startsWith(join(here, "public"))) {
    return new Response("not found", { status: 404 });
  }
  try {
    const body = await readFile(file);
    return new Response(body, {
      headers: { "Content-Type": types[extname(file)] || "application/octet-stream" },
    });
  } catch {
    return new Response("not found", { status: 404 });
  }
}

const env = {
  PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
  ASSETS: { fetch: asset },
};

createServer(async (req, res) => {
  const origin = `http://${req.headers.host || `127.0.0.1:${port}`}`;
  // A stand-in mini app for the preview, served as a third-party page would be.
  if (preview && /^\/__miniapp\/(index\.html|app\.js|pay\.html|pay\.js)$/.test(req.url.split("?")[0])) {
    const name = req.url.split("?")[0].slice("/__miniapp/".length);
    res.writeHead(200, { "Content-Type": types[extname(name)] });
    res.end(await readFile(join(here, "scripts", "preview", "miniapp", name)));
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = new Request(new URL(req.url, origin), {
    method: req.method,
    headers: req.headers,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
  });
  const response = await worker.fetch(request, env);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, "0.0.0.0", () => {
  console.log(`MelloGram web client on http://0.0.0.0:${port}`);
});

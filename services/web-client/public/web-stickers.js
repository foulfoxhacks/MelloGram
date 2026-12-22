// Sticker and GIF management on the web (Settings → Stickers and GIFs):
//   • installed sticker sets: reorder, archive, remove
//   • archived sets: restore
//   • search Telegram's sticker sets and add them
//   • saved GIFs: remove; "Save GIF" on a GIF in a chat
//   • t.me/addstickers/… links open a preview with Add / Remove
// Changes are saved to the account, so they appear in every Telegram app.
import { el } from "./web-actions.js";
import { showDialog } from "./message-tools.js";
import { moveItem } from "./folder-rules.js";

const inputSet = (set) => ({ _: "inputStickerSetID", id: set.id, accessHash: set.accessHash });
const inputDoc = (doc) => ({ _: "inputDocument", id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference });

export function installStickers(ctx) {
  const { client, sdk } = ctx;
  const btn = (text, run, cls = "mw-ghost", extra = {}) => el("button", { type: "button", class: `mw-btn ${cls}`, text, onclick: run, ...extra });
  const muted = (text) => el("p", { class: "mw-muted", text });
  const thumbUrls = [];

  async function thumb(doc) {
    try {
      const d = new sdk.Document(doc);
      const t = d.thumbnails?.find((x) => x.type !== "i" && x.fileSize < 256 * 1024) || d.thumbnails?.[0];
      if (!t) return null;
      const url = URL.createObjectURL(new Blob([await client.downloadAsBuffer(t, { abortSignal: ctx.signal })], { type: "image/webp" }));
      thumbUrls.push(url);
      return url;
    } catch { return null; }
  }
  const tileFor = (doc, label) => {
    const tile = el("span", { class: "mw-pick-tile", "aria-label": label || "Sticker", text: label || "" });
    void thumb(doc).then((url) => { if (url && tile.isConnected) tile.replaceChildren(el("img", { src: url, alt: "" })); });
    return tile;
  };

  function manager() {
    showDialog("Stickers and GIFs", (body) => {
      const pane = el("div", { class: "mw-manage-pane" });
      const tabs = [["Installed", installed], ["Archived", archived], ["Find sets", find], ["Saved GIFs", savedGifs]];
      const bar = el("div", { class: "mw-pick-tabs", role: "tablist" }, tabs.map(([label, run]) => el("button", { type: "button", role: "tab", text: label, onclick: (e) => {
        for (const t of bar.children) t.setAttribute("aria-selected", String(t === e.currentTarget));
        run(pane);
      } })));
      body.append(bar, pane);
      bar.firstChild.click();
    });
  }

  async function installed(pane) {
    pane.replaceChildren(muted("Loading…"));
    try {
      let sets = ((await client.call({ _: "messages.getAllStickers", hash: sdk.longZero })).sets || []).filter((s) => !s.archived);
      const draw = () => pane.replaceChildren(...(sets.length ? sets.map((s, i) => el("div", { class: "mw-privacy-row" },
        el("span", {}, el("b", { text: s.title }), el("small", { class: "mw-muted", text: ` · ${s.count} stickers` })),
        el("span", { class: "mw-row" },
          btn("↑", () => move(i, i - 1), "mw-ghost", { disabled: i === 0, "aria-label": `Move ${s.title} up` }),
          btn("↓", () => move(i, i + 1), "mw-ghost", { disabled: i === sets.length - 1, "aria-label": `Move ${s.title} down` }),
          btn("Archive", async () => { try { await client.call({ _: "messages.toggleStickerSets", archive: true, stickersets: [inputSet(s)] }); sets = sets.filter((x) => x !== s); draw(); } catch (e) { ctx.fail(e, "Not archived."); } }),
          btn("Remove", () => confirmRemove(s, () => { sets = sets.filter((x) => x !== s); draw(); }))))) : [muted("No sticker sets installed.")]));
      const move = async (from, to) => {
        const next = moveItem(sets, from, to);
        try { await client.call({ _: "messages.reorderStickerSets", order: next.map((s) => s.id) }); sets = next; draw(); } catch (e) { ctx.fail(e, "Order not saved."); }
      };
      draw();
    } catch (e) { pane.replaceChildren(muted(sdk.telegramError(e, "Sticker sets unavailable."))); }
  }

  function confirmRemove(set, done) {
    showDialog(`Remove “${set.title}”?`, (body, close) => body.append(el("p", { text: "The set is removed from all your Telegram apps. You can add it again later." }),
      el("div", { class: "mw-row" }, btn("Remove", async () => {
        close();
        try { await client.call({ _: "messages.uninstallStickerSet", stickerset: inputSet(set) }); done(); ctx.say("Sticker set removed."); } catch (e) { ctx.fail(e, "Not removed."); }
      }, "mw-danger"), btn("Cancel", close))));
  }

  async function archived(pane) {
    pane.replaceChildren(muted("Loading…"));
    try {
      const res = await client.call({ _: "messages.getArchivedStickers", offsetId: sdk.longZero, limit: 100 });
      const sets = (res.sets || []).map((c) => c.set).filter(Boolean);
      pane.replaceChildren(...(sets.length ? sets.map((s) => el("div", { class: "mw-privacy-row" },
        el("span", { text: s.title }),
        btn("Restore", async (e) => { try { await client.call({ _: "messages.toggleStickerSets", unarchive: true, stickersets: [inputSet(s)] }); e.target.closest(".mw-privacy-row").remove(); } catch (x) { ctx.fail(x, "Not restored."); } }))) : [muted("No archived sets.")]));
    } catch (e) { pane.replaceChildren(muted(sdk.telegramError(e, "Archived sets unavailable."))); }
  }

  function find(pane) {
    const q = el("input", { type: "search", class: "mw-search", placeholder: "Search sticker sets", "aria-label": "Search sticker sets" });
    const list = el("div", { class: "mw-members" });
    pane.replaceChildren(q, list);
    let timer;
    let seq = 0;
    q.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const mine = ++seq;
        if (q.value.trim().length < 2) { list.replaceChildren(); return; }
        list.replaceChildren(muted("Searching…"));
        try {
          const res = await client.call({ _: "messages.searchStickerSets", q: q.value.trim(), hash: sdk.longZero });
          if (mine !== seq) return;
          const found = (res.sets || []).filter((c) => c.set);
          list.replaceChildren(...(found.length ? found.map((c) => el("div", { class: "mw-privacy-row" },
            el("span", { class: "mw-row" }, c.cover ? tileFor(c.cover, "") : null, el("span", {}, el("b", { text: c.set.title }), el("small", { class: "mw-muted", text: ` · ${c.set.count}` }))),
            btn(c.set.installedDate ? "Added" : "Add", async (e) => {
              e.target.disabled = true;
              try { await client.call({ _: "messages.installStickerSet", stickerset: inputSet(c.set), archived: false }); e.target.textContent = "Added"; }
              catch (x) { e.target.disabled = false; ctx.fail(x, "Not added."); }
            }, "mw-primary", { disabled: Boolean(c.set.installedDate) }))) : [muted("No sets found.")]));
        } catch (e) { if (mine === seq) list.replaceChildren(muted(sdk.telegramError(e, "Search failed."))); }
      }, 400);
    });
    q.focus();
  }

  async function savedGifs(pane) {
    pane.replaceChildren(muted("Loading…"));
    try {
      const docs = ((await client.call({ _: "messages.getSavedGifs", hash: sdk.longZero })).gifs || []).filter((d) => d._ === "document");
      pane.replaceChildren(...(docs.length ? [el("div", { class: "mw-pick-grid mw-pick-gifs" }, docs.slice(0, 100).map((d) => el("div", { class: "mw-gif-cell" },
        tileFor(d, "GIF"),
        btn("Remove", async (e) => { try { await client.call({ _: "messages.saveGif", id: inputDoc(d), unsave: true }); e.target.closest(".mw-gif-cell").remove(); } catch (x) { ctx.fail(x, "Not removed."); } }))))]
        : [muted("No saved GIFs. Use “Save GIF” on a GIF in a chat.")]));
    } catch (e) { pane.replaceChildren(muted(sdk.telegramError(e, "Saved GIFs unavailable."))); }
  }

  /** Preview of a set from a t.me/addstickers link. */
  function openSet(shortName) {
    showDialog("Sticker set", async (body, close) => {
      body.append(muted("Loading…"));
      try {
        const res = await client.call({ _: "messages.getStickerSet", stickerset: { _: "inputStickerSetShortName", shortName }, hash: 0 });
        const set = res.set;
        const installedSet = Boolean(set.installedDate) && !set.archived;
        body.replaceChildren(el("b", { text: set.title }), muted(`${set.count} stickers`),
          el("div", { class: "mw-pick-grid" }, (res.documents || []).slice(0, 24).map((d) => tileFor(d, ""))),
          installedSet
            ? btn("Remove set", () => { close(); confirmRemove(set, () => {}); }, "mw-danger")
            : btn("Add stickers", async () => {
              try { await client.call({ _: "messages.installStickerSet", stickerset: inputSet(set), archived: false }); close(); ctx.say(`“${set.title}” added.`); }
              catch (e) { ctx.fail(e, "Not added."); }
            }, "mw-primary"));
      } catch (e) { body.replaceChildren(muted(sdk.telegramError(e, "That sticker set doesn't exist."))); }
    });
  }
  ctx.openStickerSet = openSet;
  ctx.addSetting?.("🎨 Stickers and GIFs", manager);

  return {
    messageMenu(message) {
      const doc = message.raw?.media?.document;
      const gif = doc?._ === "document" && (doc.attributes || []).some((a) => a._ === "documentAttributeAnimated");
      const sticker = doc?._ === "document" && (doc.attributes || []).find((a) => a._ === "documentAttributeSticker");
      const items = [];
      if (gif && !message.raw?.noforwards) items.push({ label: "Save GIF", run: async () => { try { await client.call({ _: "messages.saveGif", id: inputDoc(doc), unsave: false }); ctx.say("GIF saved."); } catch (e) { ctx.fail(e, "Not saved."); } } });
      const set = sticker?.stickerset;
      if (set?._ === "inputStickerSetID") items.push({ label: "View sticker set", run: async () => {
        try { const res = await client.call({ _: "messages.getStickerSet", stickerset: set, hash: 0 }); openSet(res.set.shortName); } catch (e) { ctx.fail(e, "Sticker set unavailable."); }
      } });
      return items;
    },
    dispose() { for (const u of thumbUrls) URL.revokeObjectURL(u); },
  };
}

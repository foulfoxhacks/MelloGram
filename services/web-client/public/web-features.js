// MelloGram Web: the same Telegram features as the desktop and Android apps,
// on mtcute in the browser:
//   • voice messages (🎤): recorded with MediaRecorder, remuxed to Ogg/Opus by
//     the shared Rust code (WebAssembly), sent with duration and waveform
//   • emoji, sticker and GIF picker (😊)
//   • polls and quizzes: vote, retract, results, create (📊)
//   • global search under the chat list
//   • New ▾: new group, contacts, Saved Messages; Privacy and blocked users
import { showDialog, showMenu } from "./message-tools.js";

const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid);
  return node;
};

const EMOJI = "😀 😃 😄 😁 😆 😅 🤣 😂 🙂 😉 😊 😇 🥰 😍 🤩 😘 😋 😛 😜 🤪 🤗 🤭 🤫 🤔 😐 😏 😒 🙄 😬 😌 😔 😴 😷 🤯 🥳 😎 🤓 😕 😮 😳 🥺 😢 😭 😱 😤 😡 💀 🤡 👻 🤖 👋 👌 ✌️ 🤞 🤟 🤙 👍 👎 👏 🙌 🤝 🙏 💪 👀 ❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 💯 🔥 ✨ ⭐ ⚡ 🎉 🎁 🏆 ☕ 🍕 🍔 🍺 🐶 🐱 🦊 🐻 🐼 🦄 🌈 ☀️ 🌙 ✅ ❌ ❓ ❗ ⚠️".split(" ");

export function installFeatures({ join, client, sdk, signal, selected, openPeer, refreshSoon, status, me }) {
  const composer = document.getElementById("compose");
  const draft = document.getElementById("compose-text");
  const tools = el("div", { class: "mw-compose-tools" });
  composer.prepend(tools);
  const say = (text) => { status.textContent = text; };
  const err = (e, fallback) => say(sdk.telegramError(e, fallback || String(e?.message || e)));

  // ---- voice messages ---------------------------------------------------------------

  let codec = null;
  const getCodec = async () => (codec ||= await import("./voice-codec.js").then((m) => m.loadVoiceCodec()));
  const OPUS = ["audio/webm;codecs=opus", "audio/webm"].find((t) => globalThis.MediaRecorder?.isTypeSupported?.(t));
  let rec = null;
  const mic = el("button", { type: "button", class: "mw-icon-btn mw-mic", title: "Record a voice message", "aria-label": "Record a voice message", text: "🎤" });
  const voiceBar = el("div", { class: "mw-voice-bar", hidden: true, role: "status" });

  async function startVoice() {
    const chat = selected();
    if (!chat) return;
    if (!OPUS || !navigator.mediaDevices?.getUserMedia) return say("This browser can't record Opus voice messages. Use Chrome, Edge or Firefox, or the MelloGram app.");
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch (e) { return say(`Microphone unavailable: ${e.message || e}`); }
    getCodec().catch(() => {});
    const recorder = new MediaRecorder(stream, { mimeType: OPUS, audioBitsPerSecond: 32000 });
    const parts = [];
    recorder.ondataavailable = (e) => e.data.size && parts.push(e.data);
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const levels = [];
    const clock = el("span", { class: "mw-voice-time", text: "0:00" });
    const meter = el("span", { class: "mw-voice-meter" });
    voiceBar.replaceChildren(el("span", { class: "mw-voice-dot", "aria-hidden": "true" }), clock, meter,
      el("button", { type: "button", class: "mw-btn mw-ghost", text: "Cancel", onclick: () => stopVoice(false) }),
      el("button", { type: "button", class: "mw-btn mw-primary", text: "Send", onclick: () => stopVoice(true) }));
    voiceBar.hidden = false;
    composer.classList.add("is-recording");
    const started = performance.now();
    rec = { recorder, stream, ctx, parts, levels, chat, started, timer: setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const s of samples) sum += s * s;
      const level = Math.sqrt(sum / samples.length);
      levels.push(level);
      const secs = (performance.now() - started) / 1000;
      clock.textContent = `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, "0")}`;
      meter.style.setProperty("--level", String(Math.min(1, level * 4)));
      if (secs >= 3600) stopVoice(true);
    }, 50) };
    recorder.start(1000);
  }

  async function stopVoice(send) {
    if (!rec) return;
    const r = rec;
    rec = null;
    clearInterval(r.timer);
    const stopped = new Promise((ok) => { r.recorder.onstop = ok; });
    if (r.recorder.state !== "inactive") r.recorder.stop();
    await stopped;
    r.stream.getTracks().forEach((t) => t.stop());
    r.ctx.close().catch(() => {});
    voiceBar.hidden = true;
    composer.classList.remove("is-recording");
    if (!send) return;
    if ((performance.now() - r.started) / 1000 < 0.7 || !r.parts.length) return say("Hold on a little longer to record a voice message.");
    say("Sending voice message…");
    try {
      const webm = new Uint8Array(await new Blob(r.parts).arrayBuffer());
      const voice = await getCodec();
      const { ogg, duration } = voice.webmToOgg(webm);
      await client.sendMedia(r.chat.inputPeer, { type: "voice", file: ogg, fileName: "voice.ogg", fileMime: "audio/ogg", duration, waveform: voice.waveform(r.levels) }, { abortSignal: AbortSignal.timeout(120000) });
      say("Voice message sent.");
      refreshSoon();
    } catch (e) { err(e, `Voice message not sent: ${e.message || e}`); }
  }
  mic.addEventListener("click", () => (rec ? stopVoice(true) : startVoice()));
  addEventListener("keydown", (e) => { if (rec && e.key === "Escape") stopVoice(false); }, { signal });
  composer.append(voiceBar);
  const syncMic = () => composer.classList.toggle("has-text", Boolean(draft.value.trim()));
  draft.addEventListener("input", syncMic, { signal });
  composer.addEventListener("reset", () => setTimeout(syncMic), { signal });

  // ---- emoji, sticker and GIF picker -------------------------------------------------

  let picker = null;
  let sets = null;
  let gifs = null;
  const thumbUrls = new Map();
  const closePicker = () => { picker?.remove(); picker = null; };
  async function thumbOf(doc) {
    const key = doc.fileId;
    if (!thumbUrls.has(key)) {
      thumbUrls.set(key, (async () => {
        const thumb = doc.thumbnails?.find((t) => t.type !== "i" && t.fileSize < 256 * 1024) || doc.thumbnails?.[0];
        if (!thumb) return null;
        const bytes = await client.downloadAsBuffer(thumb, { abortSignal: signal });
        return URL.createObjectURL(new Blob([bytes], { type: "image/webp" }));
      })().catch(() => null));
    }
    return thumbUrls.get(key);
  }
  function tile(doc, label) {
    const b = el("button", { type: "button", class: "mw-pick-tile", title: label || "", "aria-label": label ? `Sticker ${label}` : "GIF", text: label || "GIF" });
    const io = new IntersectionObserver(async (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      const url = await thumbOf(doc);
      if (url) b.replaceChildren(el("img", { src: url, alt: "" }));
    });
    io.observe(b);
    b.addEventListener("click", async () => {
      const chat = selected();
      if (!chat) return;
      closePicker();
      try { await client.sendMedia(chat.inputPeer, doc.fileId); refreshSoon(); } catch (e) { err(e, "Not sent."); }
    });
    return b;
  }
  async function pickerTab(name, body) {
    for (const t of picker.querySelectorAll("[role=tab]")) t.setAttribute("aria-selected", String(t.dataset.tab === name));
    if (name === "emoji") {
      body.replaceChildren(el("div", { class: "mw-emoji-grid" }, EMOJI.map((e) => el("button", { type: "button", class: "mw-emoji", text: e, onclick: () => {
        draft.setRangeText(e, draft.selectionStart, draft.selectionEnd, "end");
        draft.dispatchEvent(new Event("input"));
        draft.focus();
      } }))));
      return;
    }
    body.replaceChildren(el("p", { class: "mw-muted", text: "Loading…" }));
    try {
      if (name === "stickers") {
        sets ||= await Promise.all((await client.getInstalledStickers()).filter((s) => !s.isArchived).slice(0, 20).map((s) => client.getStickerSet(s.inputStickerSet).catch(() => null)));
        const full = sets.filter(Boolean);
        body.replaceChildren(...(full.length ? full.map((s) => el("section", {}, el("h5", { text: s.title }), el("div", { class: "mw-pick-grid" }, s.stickers.slice(0, 60).map((i) => tile(i.sticker, i.emoji))))) : [el("p", { class: "mw-muted", text: "No sticker sets yet." })]));
      } else {
        gifs ||= await client.call({ _: "messages.getSavedGifs", hash: 0 });
        const docs = (gifs.gifs || []).filter((d) => d._ === "document");
        if (!docs.length) return body.replaceChildren(el("p", { class: "mw-muted", text: "No saved GIFs." }));
        const { Document } = sdk;
        body.replaceChildren(el("div", { class: "mw-pick-grid mw-pick-gifs" }, docs.slice(0, 60).map((d) => tile(new Document(d), ""))));
      }
    } catch (e) { body.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Could not load.") })); }
  }
  function openPicker() {
    if (picker) return closePicker();
    const body = el("div", { class: "mw-pick-body" });
    picker = el("div", { class: "mw-picker", role: "dialog", "aria-label": "Emoji, stickers and GIFs" },
      el("div", { class: "mw-pick-tabs", role: "tablist" }, [["emoji", "Emoji"], ["stickers", "Stickers"], ["gifs", "GIFs"]].map(([k, t]) =>
        el("button", { type: "button", role: "tab", "data-tab": k, text: t, onclick: () => pickerTab(k, body) }))),
      body);
    composer.append(picker);
    pickerTab("emoji", body);
  }
  addEventListener("pointerdown", (e) => { if (picker && !picker.contains(e.target) && !e.target.closest(".mw-pick-open")) closePicker(); }, { signal });

  // ---- polls ----------------------------------------------------------------------------

  function renderPoll(message) {
    const poll = message.media;
    if (poll?.type !== "poll") return null;
    const answers = poll.answers;
    const voted = answers.some((a) => a.chosen);
    const results = voted || poll.isClosed;
    const total = answers.reduce((n, a) => n + (a.voters || 0), 0) || poll.voters || 0;
    const box = el("div", { class: `tg-poll${results ? " is-results" : ""}` },
      el("small", { class: "mw-muted", text: `${poll.isQuiz ? "Quiz" : "Poll"}${poll.isMultiple ? " · multiple answers" : ""}${poll.isClosed ? " · closed" : ""}` }),
      el("b", { text: poll.question }));
    const picked = new Set();
    const submit = el("button", { type: "button", class: "mw-btn mw-primary", text: "Vote", hidden: true });
    const vote = async (options) => {
      try { await client.sendVote({ chatId: message.chat.inputPeer, message: message.id, options }); refreshSoon(); } catch (e) { err(e, "Vote not counted."); }
    };
    submit.addEventListener("click", () => vote([...picked]));
    answers.forEach((a, i) => {
      if (results) {
        const pct = total ? Math.round(((a.voters || 0) * 100) / total) : 0;
        const bar = el("span", { class: "tg-poll-bar" }, el("i"));
        bar.firstChild.style.width = `${pct}%`;
        box.append(el("div", { class: `tg-poll-row${a.chosen ? " is-mine" : ""}${poll.isQuiz && a.correct ? " is-right" : ""}${poll.isQuiz && a.chosen && !a.correct ? " is-wrong" : ""}` },
          el("span", {}, el("b", { text: `${pct}% ` }), a.text, a.chosen ? " ✓" : ""), bar));
      } else {
        box.append(el("button", { type: "button", class: "tg-poll-choice", onclick: (e) => {
          if (!poll.isMultiple) return vote(i);
          picked.has(i) ? picked.delete(i) : picked.add(i);
          e.currentTarget.classList.toggle("is-picked", picked.has(i));
          submit.hidden = !picked.size;
        } }, a.text));
      }
    });
    box.append(el("div", { class: "tg-poll-foot" }, el("small", { class: "mw-muted", text: `${(poll.voters || total).toLocaleString()} votes` }), submit,
      voted && !poll.isClosed && !poll.isQuiz ? el("button", { type: "button", class: "mw-btn mw-ghost", text: "Retract", onclick: () => vote(null) }) : null));
    return box;
  }

  function createPoll() {
    const chat = selected();
    if (!chat) return;
    showDialog("New poll", (body, close) => {
      const question = el("input", { maxlength: "255", placeholder: "Question", "aria-label": "Question" });
      const list = el("div", { class: "tg-poll-edit" });
      const add = () => { if (list.children.length < 10) list.append(el("input", { maxlength: "100", placeholder: `Option ${list.children.length + 1}` })); };
      add(); add();
      const multiple = el("input", { type: "checkbox" });
      const quiz = el("input", { type: "checkbox" });
      const right = el("input", { type: "number", min: "1", max: "10", value: "1", "aria-label": "Right answer number" });
      const note = el("p", { class: "mw-muted", role: "status" });
      body.append(question, list, el("button", { type: "button", class: "mw-btn mw-ghost", text: "+ Option", onclick: add }),
        el("label", { class: "tg-check" }, multiple, " Multiple answers"),
        el("label", { class: "tg-check" }, quiz, " Quiz — right answer number ", right),
        note,
        el("button", { type: "button", class: "mw-btn mw-primary", text: "Send poll", onclick: async () => {
          const answers = [...list.children].map((i) => i.value.trim()).filter(Boolean);
          if (!question.value.trim() || answers.length < 2) return (note.textContent = "Write a question and at least two options.");
          const correct = Number(right.value) - 1;
          if (quiz.checked && !(correct >= 0 && correct < answers.length)) return (note.textContent = "The right answer must be one of the options.");
          try {
            await client.sendMedia(chat.inputPeer, quiz.checked
              ? { type: "quiz", question: question.value.trim(), answers, correct }
              : { type: "poll", question: question.value.trim(), answers, multiple: multiple.checked });
            close();
            refreshSoon();
          } catch (e) { note.textContent = sdk.telegramError(e, "Poll not sent."); }
        } }));
      question.focus();
    });
  }

  tools.append(
    el("button", { type: "button", class: "mw-icon-btn mw-pick-open", title: "Emoji, stickers and GIFs", "aria-label": "Emoji, stickers and GIFs", text: "😊", onclick: openPicker }),
    el("button", { type: "button", class: "mw-icon-btn", title: "Create a poll", "aria-label": "Create a poll", text: "📊", onclick: createPoll }));
  document.getElementById("send-message").before(mic);

  // ---- global search ---------------------------------------------------------------------

  const search = document.getElementById("chat-search");
  const found = el("div", { class: "mw-global", hidden: true, "aria-live": "polite" });
  document.getElementById("chat-list").after(found);
  let timer = 0;
  let seq = 0;
  const personButton = (p) => el("button", { type: "button", class: "tg-chat mw-person", onclick: () => openPeer(p) },
    el("span", { class: "tg-chat-meta" }, el("b", { text: p.name }), el("span", { class: "mw-muted", text: p.username ? `@${p.username}` : p.kind })));
  search.addEventListener("input", () => {
    clearTimeout(timer);
    const q = search.value.trim();
    timer = setTimeout(async () => {
      const mine = ++seq;
      if (q.length < 2) { found.hidden = true; return; }
      found.hidden = false;
      found.replaceChildren(el("p", { class: "mw-muted", text: "Searching Telegram…" }));
      try {
        const [people, messages] = await Promise.all([
          client.call({ _: "contacts.search", q, limit: 15 }),
          client.searchGlobal({ query: q, limit: 20 }),
        ]);
        if (mine !== seq) return;
        const peers = [...people.users.filter((u) => u._ === "user").map((u) => ({ id: u.id, name: [u.firstName, u.lastName].filter(Boolean).join(" ") || "Deleted account", username: u.username, kind: "user" })),
          ...people.chats.filter((c) => c._ === "channel" && c.megagroup || c._ === "chat").map((c) => ({ id: c._ === "chat" ? -c.id : -1000000000000 - c.id, name: c.title, username: c.username, kind: "group" }))];
        found.replaceChildren(...[
          peers.length ? el("h5", { text: "People and groups" }) : null, ...peers.map(personButton),
          messages.length ? el("h5", { text: "Messages" }) : null,
          ...messages.map((m) => el("button", { type: "button", class: "tg-chat mw-person", onclick: () => openPeer({ id: m.chat.id, name: m.chat.displayName, kind: m.chat.type === "user" ? "user" : "group", jump: m.id }) },
            el("span", { class: "tg-chat-meta" }, el("b", { text: m.chat.displayName }), el("span", { class: "mw-muted", text: (m.text || "Attachment").slice(0, 100) })))),
          !peers.length && !messages.length ? el("p", { class: "mw-muted", text: "Nothing else found on Telegram." }) : null,
        ].filter(Boolean));
      } catch (e) { if (mine === seq) found.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Search failed.") })); }
    }, 450);
  }, { signal });

  // ---- New ▾, contacts, privacy ------------------------------------------------------------

  async function contacts(pick) {
    showDialog(pick ? "New group" : "Contacts", async (body, close) => {
      const title = pick ? el("input", { maxlength: "128", placeholder: "Group name", "aria-label": "Group name" }) : null;
      const list = el("div", { class: "mw-contacts" }, el("p", { class: "mw-muted", text: "Loading…" }));
      const note = el("p", { class: "mw-muted", role: "status" });
      const chosen = new Set();
      body.append(...[title, list, note].filter(Boolean));
      try {
        const users = (await client.getContacts()).sort((a, b) => a.displayName.localeCompare(b.displayName));
        list.replaceChildren(...(users.length ? users.map((u) => pick
          ? el("label", { class: "tg-check" }, el("input", { type: "checkbox", onchange: (e) => (e.target.checked ? chosen.add(u.id) : chosen.delete(u.id)) }), ` ${u.displayName}`)
          : personButton({ id: u.id, name: u.displayName, username: u.username, kind: "user" })) : [el("p", { class: "mw-muted", text: "No contacts yet." })]));
        if (!pick) list.addEventListener("click", (e) => { if (e.target.closest("button")) close(); });
      } catch (e) { list.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Contacts unavailable.") })); }
      if (pick) body.append(el("button", { type: "button", class: "mw-btn mw-primary", text: "Create group", onclick: async () => {
        if (!title.value.trim()) return (note.textContent = "Give the group a name.");
        try {
          const chat = await client.createSupergroup({ title: title.value.trim() });
          if (chosen.size) await client.addChatMembers(chat.inputPeer, [...chosen], { forwardCount: 0 }).catch(() => {});
          close();
          openPeer({ id: chat.id, name: chat.displayName, kind: "group" });
        } catch (e) { note.textContent = sdk.telegramError(e, "Could not create the group."); }
      } }));
    });
  }

  const LEVELS = [["everybody", "Everybody", { _: "inputPrivacyValueAllowAll" }], ["contacts", "My contacts", { _: "inputPrivacyValueAllowContacts" }], ["nobody", "Nobody", { _: "inputPrivacyValueDisallowAll" }]];
  const KEYS = [["inputPrivacyKeyStatusTimestamp", "Last seen and online"], ["inputPrivacyKeyProfilePhoto", "Profile photos"], ["inputPrivacyKeyPhoneNumber", "Phone number"],
    ["inputPrivacyKeyForwards", "Forwarded messages"], ["inputPrivacyKeyPhoneCall", "Calls"], ["inputPrivacyKeyChatInvite", "Groups and channels"], ["inputPrivacyKeyAbout", "Bio"]];
  const levelOf = (rules) => (rules.some((r) => r._ === "privacyValueAllowAll") ? "everybody" : rules.some((r) => r._ === "privacyValueAllowContacts") ? "contacts" : "nobody");
  function privacy() {
    showDialog("Privacy and blocked users", async (body) => {
      const rows = el("div", { class: "mw-privacy" }, el("p", { class: "mw-muted", text: "Loading…" }));
      const blocked = el("div", { class: "mw-privacy" });
      body.append(el("p", { class: "mw-muted", text: "Your Telegram account's settings; they apply in every Telegram app. Exceptions for specific people are kept." }), rows, el("h4", { text: "Blocked users" }), blocked);
      try {
        const loaded = await Promise.all(KEYS.map(([key]) => client.call({ _: "account.getPrivacy", key: { _: key } })));
        rows.replaceChildren(...KEYS.map(([key, label], i) => {
          const keep = loaded[i].rules.filter((r) => /Users|ChatParticipants/.test(r._));
          const select = el("select", { "aria-label": label }, LEVELS.map(([v, t]) => el("option", { value: v, text: t })));
          select.value = levelOf(loaded[i].rules);
          select.addEventListener("change", async () => {
            const level = LEVELS.find(([v]) => v === select.value)[2];
            const users = new Map(loaded[i].users.map((u) => [String(u.id), u]));
            const exceptions = keep.filter((r) => (select.value === "everybody" ? /Disallow/ : select.value === "nobody" ? /Allow/ : /./).test(r._)).map((r) => r._.endsWith("Users")
              ? { _: `input${r._[0].toUpperCase()}${r._.slice(1)}`, users: r.users.map((id) => users.get(String(id))).filter((u) => u?.accessHash).map((u) => ({ _: "inputUser", userId: u.id, accessHash: u.accessHash })) }
              : { _: `input${r._[0].toUpperCase()}${r._.slice(1)}`, chats: r.chats });
            try { await client.call({ _: "account.setPrivacy", key: { _: key }, rules: [...exceptions, level] }); say(`${label}: saved.`); } catch (e) { err(e, "Not saved."); }
          });
          return el("label", { class: "mw-privacy-row" }, el("span", { text: label }), select);
        }));
        const list = await client.call({ _: "contacts.getBlocked", offset: 0, limit: 100 });
        const users = list.users.filter((u) => u._ === "user");
        blocked.replaceChildren(...(users.length ? users.map((u) => el("div", { class: "mw-privacy-row" }, el("span", { text: [u.firstName, u.lastName].filter(Boolean).join(" ") || "Deleted account" }),
          el("button", { type: "button", class: "mw-btn mw-ghost", text: "Unblock", onclick: async (e) => { try { await client.unblockUser(u.id); e.target.closest(".mw-privacy-row").remove(); } catch (x) { err(x, "Not unblocked."); } } }))) : [el("p", { class: "mw-muted", text: "You haven't blocked anyone." })]));
      } catch (e) { rows.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "Privacy settings unavailable.") })); }
    });
  }

  const newBtn = el("button", { type: "button", class: "mw-icon-btn", title: "New group, contacts, Saved Messages, privacy", "aria-label": "New group, contacts, Saved Messages, privacy", text: "✏️", onclick: (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    showMenu(r.left, r.bottom + 4, [
      { label: "👥 New group", run: () => contacts(true) },
      { label: "📇 Contacts", run: () => contacts(false) },
      { label: "🔗 Join by link", run: () => join() },
      { label: "🔖 Saved Messages", run: () => openPeer({ id: me.id, name: "Saved Messages", kind: "user" }) },
      { label: "🔒 Privacy and blocked users", run: privacy },
    ]);
  } });
  document.getElementById("reload-chats").before(newBtn);

  return {
    renderMedia: renderPoll,
    dispose() {
      stopVoice(false);
      closePicker();
      for (const p of thumbUrls.values()) p.then((u) => u && URL.revokeObjectURL(u));
      for (const node of [tools, mic, voiceBar, found, newBtn]) node.remove();
    },
  };
}

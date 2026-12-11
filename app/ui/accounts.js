// Several Telegram accounts on one device: a switcher next to the chat list
// header, an "Add account" path through the normal sign-in screen, and
// Settings → Accounts. Switching reloads the window so nothing from the
// previous account stays on screen.
"use strict";

(() => {
  const { Bridge, UI, h } = window.MelloGram;
  const fail = (e) => UI.toast(String(e?.message || e), "error");
  const label = (a) => (a.user_id ? `${a.name || "Account"}${a.username ? ` · @${a.username}` : ""}` : "New account (not signed in)");

  async function list() {
    return Bridge.invoke("list_accounts");
  }

  async function switchTo(slot) {
    try { await Bridge.invoke("switch_account", { slot }); location.reload(); } catch (e) { fail(e); }
  }

  async function add() {
    const { accounts, max } = await list();
    if (accounts.length >= max) return UI.toast(`MelloGram holds up to ${max} accounts.`, "info");
    try { await Bridge.invoke("add_account"); location.reload(); } catch (e) { fail(e); }
  }

  async function remove(a) {
    if (!(await UI.confirm(`Remove ${label(a)}?`, "MelloGram forgets this account and its media cache on this device. End the session in Telegram's Active sessions if you also want it closed on Telegram's side.", "Remove"))) return false;
    await Bridge.invoke("remove_account", { slot: a.slot });
    return true;
  }

  const btn = h("button", { class: "mg-icon-btn mg-accounts-btn", title: "Switch account", "aria-label": "Switch account", text: "👤", onclick: async (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    e.stopPropagation();
    let data;
    try { data = await list(); } catch (err) { return fail(err); }
    UI.contextMenu(r.left, r.bottom + 4, [
      ...data.accounts.map((a) => ({ label: `${a.slot === data.active ? "✓ " : "   "}${label(a)}`, onClick: () => a.slot !== data.active && switchTo(a.slot) })),
      ...(data.accounts.length < data.max ? [{ label: "➕ Add account", onClick: add }] : []),
      { label: "⚙ Manage accounts", onClick: () => window.MelloGram.Settings?.open?.("accounts") },
    ]);
  } });
  document.querySelector(".mg-sidebar-head")?.append(btn);

  // On the sign-in screen of a newly added account, offer the way back.
  async function loginBackLink() {
    const form = document.getElementById("login-form");
    if (!form || form.querySelector(".mg-accounts-back")) return;
    let data;
    try { data = await list(); } catch { return; }
    const others = data.accounts.filter((a) => a.slot !== data.active && a.user_id);
    if (!others.length) return;
    form.append(h("div", { class: "mg-accounts-back mg-login-actions" },
      h("span", { class: "mg-hint", text: "Adding another account." }), " ",
      h("button", { class: "mg-btn", type: "button", text: `Back to ${others[0].name || "your account"}`, onclick: () => switchTo(others[0].slot) })));
  }
  const login = document.getElementById("login");
  if (login) new MutationObserver(() => { if (!login.hidden) loginBackLink(); }).observe(login, { attributes: true, attributeFilter: ["hidden"] });

  async function page() {
    const box = h("div", { class: "mg-list" });
    const paint = async () => {
      const data = await list();
      box.replaceChildren(...data.accounts.map((a) => h("div", { class: "mg-list-item" },
        h("div", { class: "mg-list-main" }, h("b", { text: label(a) }), h("div", { class: "mg-hint", text: a.slot === data.active ? "Active" : a.user_id ? `ID ${a.user_id}` : "Waiting for sign-in" })),
        a.slot === data.active ? h("span", { class: "mg-tag", text: "active" }) : h("div", { class: "mg-toolbar" },
          h("button", { class: "mg-btn", text: "Switch", onclick: () => switchTo(a.slot) }),
          h("button", { class: "mg-btn mg-danger", text: "Remove", onclick: async () => { try { if (await remove(a)) paint(); } catch (e) { fail(e); } } })))));
      addBtn.disabled = data.accounts.length >= data.max;
      note.textContent = `Up to ${data.max} accounts. Each has its own Telegram session and encrypted media cache; MelloGram settings, themes and plugins are shared. To sign the active account out, use Settings → Telegram → Log out.`;
    };
    const addBtn = h("button", { class: "mg-btn mg-primary", text: "Add account", onclick: add });
    const note = h("p", { class: "mg-hint" });
    paint().catch(fail);
    return [h("h2", { text: "Accounts" }), box, h("div", { class: "mg-toolbar" }, addBtn), note];
  }

  // Each account comes back to the chat it had open. Kept for this window
  // session only (sessionStorage), so chat ids never reach the disk.
  const { Hooks } = window.MelloGram;
  const keyFor = () => { const me = window.MelloGram.App?.me(); return me?.id ? `mg-open-chat:${me.id}` : null; };
  const store = (fn) => { try { return fn(window.sessionStorage); } catch { return null; } };
  Hooks.chatOpen.add((chat) => { const k = keyFor(); if (k && chat?.id != null) store((s) => s.setItem(k, String(chat.id))); });
  document.getElementById("chat-back")?.addEventListener("click", () => { const k = keyFor(); if (k) store((s) => s.removeItem(k)); });
  let restored = false;
  Hooks.chatsRendered.add((chats) => {
    if (restored || !chats?.length) return;
    const k = keyFor();
    if (!k) return;
    restored = true;
    const id = store((s) => s.getItem(k));
    const App = window.MelloGram.App;
    if (id && !App.currentChat() && chats.some((c) => String(c.id) === id)) App.openChatById(id).catch(() => {});
  });

  window.MelloGram.Accounts = { page, add, switchTo, list };
})();

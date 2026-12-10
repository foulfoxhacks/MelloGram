// Chat flow details from Telegram's Android and Desktop apps: the jump-to-
// latest button with a count of messages that arrived while you were reading
// back, swipe a message left to reply, swipe right from the left edge to go
// back to the chat list, and pinned chats.
"use strict";

(() => {
  const { Bridge, UI, Hooks, h } = window.MelloGram;
  const App = () => window.MelloGram.App;
  const $ = (id) => document.getElementById(id);
  const body = document.body;
  const box = $("messages");
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

  // ---- jump to latest ---------------------------------------------------------------

  const badge = h("span", { class: "mg-jump-count", hidden: true });
  const jump = h("button", { class: "mg-jump-latest", title: "Jump to latest", "aria-label": "Jump to latest message", hidden: true,
    onclick: () => box.scrollTo({ top: box.scrollHeight, behavior: reduceMotion.matches ? "auto" : "smooth" }) }, "⌄", badge);
  document.querySelector(".mg-composer").append(jump);

  let unseen = 0;
  let newest = 0;
  const fromBottom = () => box.scrollHeight - box.scrollTop - box.clientHeight;
  function update() {
    const away = fromBottom() > 320;
    if (!away) unseen = 0;
    jump.hidden = !away;
    badge.hidden = unseen === 0;
    badge.textContent = unseen > 99 ? "99+" : String(unseen);
  }
  let ticking = false;
  box.addEventListener("scroll", () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => { ticking = false; update(); });
  }, { passive: true });
  // Count incoming messages newer than anything seen so far, while scrolled up.
  new MutationObserver(() => {
    let top = newest;
    for (const el of box.querySelectorAll(".mg-message[data-id]")) {
      const id = Number(el.dataset.id);
      if (id > newest && newest && !el.classList.contains("mg-out") && fromBottom() > 320) unseen++;
      if (id > top) top = id;
    }
    newest = top;
    update();
  }).observe(box, { childList: true });
  Hooks.chatOpen.add(() => { unseen = 0; newest = 0; requestAnimationFrame(update); });

  // ---- swipe a message left to reply (touch) ----------------------------------------------

  let swipe = null;
  box.addEventListener("touchstart", (e) => {
    const el = e.target.closest(".mg-message[data-id]");
    if (!el || e.touches.length !== 1 || e.target.closest("a, button, input, .mg-poll, .mg-media")) { swipe = null; return; }
    const t = e.touches[0];
    swipe = { el, x: t.clientX, y: t.clientY, dx: 0, locked: null };
  }, { passive: true });
  box.addEventListener("touchmove", (e) => {
    if (!swipe) return;
    const t = e.touches[0];
    const dx = t.clientX - swipe.x;
    const dy = t.clientY - swipe.y;
    if (swipe.locked === null && Math.hypot(dx, dy) > 10) swipe.locked = Math.abs(dx) > Math.abs(dy) * 1.5 && dx < 0;
    if (!swipe.locked) return;
    swipe.dx = Math.max(-90, Math.min(0, dx));
    swipe.el.style.transform = `translateX(${swipe.dx}px)`;
    swipe.el.classList.toggle("mg-swipe-ready", swipe.dx <= -60);
  }, { passive: true });
  const endSwipe = () => {
    if (!swipe) return;
    const { el, dx, locked } = swipe;
    swipe = null;
    if (!locked) return;
    el.classList.add("mg-swipe-back");
    el.style.transform = "";
    el.classList.remove("mg-swipe-ready");
    setTimeout(() => el.classList.remove("mg-swipe-back"), 200);
    if (dx <= -60) {
      const m = App().message(el.dataset.id);
      if (m && !m.deleted) { App().reply(m); navigator.vibrate?.(10); }
    }
  };
  box.addEventListener("touchend", endSwipe, { passive: true });
  box.addEventListener("touchcancel", endSwipe, { passive: true });

  // ---- swipe right from the edge to leave a chat (phone, one page at a time) ---------------

  let back = null;
  const main = document.querySelector(".mg-main");
  main.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    const single = body.classList.contains("mg-phone") && body.classList.contains("mg-mobile");
    back = single && $("app").classList.contains("mg-show-chat") && t && t.clientX < 28 ? { x: t.clientX, y: t.clientY, dx: 0 } : null;
  }, { passive: true });
  main.addEventListener("touchmove", (e) => {
    if (!back) return;
    const t = e.touches[0];
    back.dx = t.clientX - back.x;
    if (Math.abs(t.clientY - back.y) > 60 && back.dx < 40) { back = null; main.style.transform = ""; return; }
    main.style.transform = `translateX(${Math.max(0, back.dx)}px)`;
  }, { passive: true });
  const endBack = () => {
    if (!back) return;
    const go = back.dx > Math.min(120, innerWidth * 0.3);
    back = null;
    main.classList.add("mg-swipe-back");
    main.style.transform = "";
    setTimeout(() => main.classList.remove("mg-swipe-back"), 200);
    if (go) $("chat-back").click(); // mobile.js drops the history entry
  };
  main.addEventListener("touchend", endBack, { passive: true });
  main.addEventListener("touchcancel", endBack, { passive: true });

  // ---- pinned chats -------------------------------------------------------------------------

  Hooks.chatActions.set("flow-pin", {
    label: (c) => (c.pinned ? "Unpin" : "Pin to top"),
    onClick: async (c) => {
      try {
        await Bridge.invoke("pin_chat", { chatId: c.id, pinned: !c.pinned });
        c.pinned = !c.pinned;
        // Telegram keeps pinned chats first, in pin order; the next refresh
        // brings the server's order, this keeps the list steady until then.
        const list = App().chats();
        const i = list.indexOf(c);
        if (i >= 0) {
          list.splice(i, 1);
          const at = c.pinned ? 0 : list.filter((x) => x.pinned).length;
          list.splice(at, 0, c);
        }
        App().renderChats();
        App().refreshChats?.();
      } catch (e) {
        const msg = String(e?.message || e);
        UI.toast(/PINNED_DIALOGS_TOO_MUCH/.test(msg) ? "You can't pin more chats. Unpin one first." : msg, "error");
      }
    },
  });
})();

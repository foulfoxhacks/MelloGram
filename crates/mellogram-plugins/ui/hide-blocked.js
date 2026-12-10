// Collapses messages from people you have blocked, in groups you share with
// them. A click shows the message; nothing is deleted.
let blocked = new Set();
async function load() {
  try {
    const people = await MG.invoke("list_blocked");
    blocked = new Set(people.map((p) => String(p.id)));
    MG.messages.rerender();
  } catch (e) {
    console.debug("hide-blocked: could not load the blocked list", e);
  }
}
const off = MG.messages.onRender((m, el) => {
  if (m.outgoing || m.sender_id == null || !blocked.has(String(m.sender_id))) return;
  if (MG.chats.current()?.kind === "user") return; // a one-to-one chat you opened on purpose
  el.classList.add("mg-blocked-hidden");
  if (MG.settings.mode === "remove") { el.hidden = true; return; }
  el.title = "Message from someone you blocked — click to show";
  el.addEventListener("click", () => { el.classList.remove("mg-blocked-hidden"); el.title = ""; }, { once: true });
});
load();
const timer = setInterval(load, 10 * 60 * 1000);
return () => { clearInterval(timer); off(); };

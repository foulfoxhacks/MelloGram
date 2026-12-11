// Double-click and Shift+click on a message do what you choose.
const App = () => window.MelloGram.App;
const msgOf = (e) => {
  if (e.target.closest("a, button, input, textarea, video, audio, .mg-spoiler, .mg-quick-react")) return null;
  const el = e.target.closest("#messages .mg-message[data-id]");
  return el ? App().message(el.dataset.id) : null;
};
const copy = (m) => navigator.clipboard.writeText(m.text || "").then(() => MG.toast("Copied", "info"), () => MG.toast("Could not copy", "error"));
function run(action, m) {
  switch (action) {
    case "reply": return App().reply(m);
    case "edit":
      if (m.outgoing && !m.deleted && !m.media) return App().edit(m);
      return App().reply(m);
    case "react": return window.MelloGram.Parity?.react(m, "👍");
    case "copy": return copy(m);
    case "delete":
      if (!m.outgoing) return MG.toast("You can only delete your own messages here", "info");
      return App().remove(m, !MG.settings.no_confirm);
  }
}
const onDouble = (e) => {
  const m = msgOf(e);
  if (!m || m.deleted) return;
  e.stopPropagation();
  window.getSelection()?.removeAllRanges();
  run(MG.settings.double || "edit", m);
};
const onClick = (e) => {
  if (!e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
  const action = MG.settings.shift || "delete";
  if (action === "none") return;
  const m = msgOf(e);
  if (!m || m.deleted) return;
  e.preventDefault();
  e.stopPropagation();
  window.getSelection()?.removeAllRanges();
  run(action, m);
};
// Shift+click would otherwise start a text selection.
const onDown = (e) => { if (e.shiftKey && MG.settings.shift !== "none" && msgOf(e)) e.preventDefault(); };
document.addEventListener("dblclick", onDouble, true);
document.addEventListener("click", onClick, true);
document.addEventListener("mousedown", onDown, true);
return () => {
  document.removeEventListener("dblclick", onDouble, true);
  document.removeEventListener("click", onClick, true);
  document.removeEventListener("mousedown", onDown, true);
};

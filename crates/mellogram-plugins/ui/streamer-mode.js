// Streamer mode: hides personal details while the screen is shared.
// Ctrl+Shift+S toggles it; a badge in the corner shows when it is on.
const body = document.body;
const flags = () => [
  [MG.settings.previews !== false, "mg-sm-previews"],
  [MG.settings.phones !== false, "mg-sm-phones"],
  [!!MG.settings.usernames, "mg-sm-usernames"],
];
const badge = MG.h("button", { class: "mg-sm-badge", type: "button", text: "● Streamer mode", title: "Streamer mode is on. Click or press Ctrl+Shift+S to turn it off." });
let on = false;
function set(next) {
  on = next;
  body.classList.toggle("mg-streamer", on);
  for (const [want, cls] of flags()) body.classList.toggle(cls, on && want);
  badge.hidden = !on;
}
badge.addEventListener("click", () => { set(false); MG.toast("Streamer mode off", "info"); });
body.append(badge);
const onKey = (e) => {
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "s") {
    e.preventDefault();
    set(!on);
    MG.toast(on ? "Streamer mode on" : "Streamer mode off", "info");
  }
};
document.addEventListener("keydown", onKey);
set(MG.settings.on_start !== false);
return () => {
  document.removeEventListener("keydown", onKey);
  badge.remove();
  body.classList.remove("mg-streamer", ...flags().map(([, c]) => c));
};

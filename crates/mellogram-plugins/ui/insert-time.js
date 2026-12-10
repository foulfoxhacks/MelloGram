// Insert a date or time in your own locale. Telegram has no timestamp
// markup that shows in each reader's time zone, so the text names the zone.
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const formats = (d) => [
  ["Time", d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })],
  ["Date", d.toLocaleDateString([], { year: "numeric", month: "long", day: "numeric" })],
  ["Date and time", `${d.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} (${zone})`],
  ["ISO 8601", d.toISOString().replace(/\.\d{3}Z$/, "Z")],
  ["Relative to now", "in 1 hour"],
];
const btn = MG.composer.addButton({
  id: "insert-time",
  label: "🕒",
  title: "Insert a date or time",
  onClick() {
    const input = MG.h("input", { type: "datetime-local" });
    const pad = (n) => String(n).padStart(2, "0");
    const now = new Date();
    input.value = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const list = MG.h("div", { class: "mg-toolbar mg-wrap" });
    const draw = () => {
      const d = input.value ? new Date(input.value) : new Date();
      const mins = Math.round((d - Date.now()) / 60000);
      const rel = new Intl.RelativeTimeFormat([], { numeric: "auto" });
      const relText = Math.abs(mins) < 60 ? rel.format(mins, "minute") : Math.abs(mins) < 2880 ? rel.format(Math.round(mins / 60), "hour") : rel.format(Math.round(mins / 1440), "day");
      list.replaceChildren(...formats(d).map(([label, text]) => {
        const value = label === "Relative to now" ? relText : text;
        return MG.h("button", { class: "mg-btn", title: label, text: value, onclick: () => { close(); MG.composer.insert(value); } });
      }));
    };
    input.addEventListener("input", draw);
    draw();
    const close = MG.modal("Insert a date or time", [input, list]);
  },
});
return () => btn.remove();

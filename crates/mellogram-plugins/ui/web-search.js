// "Search the web" for a message's text (or the selected part of it), with the
// search engine of your choice. Nothing is sent anywhere until you pick it.
const ENGINES = {
  duckduckgo: "https://duckduckgo.com/?q=%s",
  google: "https://www.google.com/search?q=%s",
  bing: "https://www.bing.com/search?q=%s",
  startpage: "https://www.startpage.com/do/search?q=%s",
  brave: "https://search.brave.com/search?q=%s",
};
function template() {
  const custom = String(MG.settings.custom || "").trim();
  if (MG.settings.engine === "custom" && /^https:\/\/[^\s]+%s/.test(custom)) return custom;
  return ENGINES[MG.settings.engine] || ENGINES.duckduckgo;
}
const off = MG.messages.addAction({
  id: "search",
  label: "🔎 Search the web",
  onClick(m) {
    const picked = String(getSelection() || "").trim();
    const q = (picked || m.text || "").trim().slice(0, 500);
    if (!q) return MG.toast("Nothing to search for", "info");
    MG.h("a", { href: template().replace("%s", encodeURIComponent(q)), target: "_blank", rel: "noopener noreferrer" }).click();
  },
});
return off;

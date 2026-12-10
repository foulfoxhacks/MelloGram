// Blurs photos, videos and stickers in the chats you choose until you hover
// or tap them. Toggle a chat from its menu in the chat list.
const chosen = () => new Set((MG.settings.chats || []).map(String));
const apply = () => {
  const c = MG.chats.current();
  document.body.classList.toggle("mg-blur-media", !!c && chosen().has(String(c.id)));
};
const offOpen = MG.chats.onOpen(apply);
const offAction = MG.chats.addAction({
  id: "blur-media",
  label: (c) => (chosen().has(String(c.id)) ? "Stop blurring media" : "Blur media in this chat"),
  async onClick(c) {
    const set = chosen();
    set.has(String(c.id)) ? set.delete(String(c.id)) : set.add(String(c.id));
    await MG.setSetting("chats", [...set]);
    apply();
  },
});
// Tap to reveal on touch screens (no hover there).
const onTap = (e) => {
  const media = document.body.classList.contains("mg-blur-media") && e.target.closest?.(".mg-photo, .mg-video, .mg-sticker, .mg-album");
  if (media && !media.classList.contains("mg-unblurred")) { e.preventDefault(); e.stopPropagation(); media.classList.add("mg-unblurred"); }
};
document.addEventListener("click", onTap, true);
apply();
return () => { offOpen(); offAction(); document.removeEventListener("click", onTap, true); document.body.classList.remove("mg-blur-media"); };

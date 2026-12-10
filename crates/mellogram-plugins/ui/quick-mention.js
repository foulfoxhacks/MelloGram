// "Mention" in the message menu puts @username (or the sender's name) in the
// composer, ready to send.
const off = MG.messages.addAction({
  id: "mention",
  label: "@ Mention",
  onClick(m) {
    if (m.outgoing) return MG.toast("That's your own message", "info");
    const who = m.sender_username ? `@${m.sender_username}` : (m.sender_name || "").trim();
    if (!who) return MG.toast("This sender has no name to mention", "info");
    const el = MG.composer.el;
    const lead = el.value && !/\s$/.test(el.value) ? " " : "";
    MG.composer.insert(`${lead}${who} {cursor}`);
  },
});
return off;

// A row of your favourite reactions on each message: hover (or long-press on
// touch, through the menu) and tap one. The set is yours to choose.
const emojis = () => (MG.settings.emojis || []).map(String).filter(Boolean).slice(0, 8);
const react = (m, e) => window.MelloGram.Parity?.react(m, e);
const off = MG.messages.onRender((m, el) => {
  if (m.deleted || !emojis().length) return;
  const bar = MG.h("div", { class: "mg-quick-react", "aria-label": "Quick reactions" },
    ...emojis().map((e) => MG.h("button", { text: e, title: `React ${e}`, onclick: (ev) => { ev.stopPropagation(); react(m, e); } })));
  el.append(bar);
});
const offAction = MG.messages.addAction({
  id: "quick",
  label: `${emojis()[0] || "👍"} Quick react`,
  onClick: (m) => react(m, emojis()[0] || "👍"),
});
return () => { off(); offAction(); MG.messages.rerender(); };

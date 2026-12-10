// Shows how **bold**, __italic__, `code`, ||spoilers|| and [links](https://…)
// will look before you send, using the same parser as sending.
const box = MG.h("div", { class: "mg-format-preview", hidden: true });
MG.composer.footer.append(box);
const MARKERS = /(\*\*|__|~~|\|\||`|\[[^\]]+\]\()/;
let seq = 0;
let timer = null;
const off = MG.composer.onInput((text) => {
  clearTimeout(timer);
  if (!MARKERS.test(text)) { box.hidden = true; return; }
  timer = setTimeout(async () => {
    const mine = ++seq;
    try {
      const r = await MG.invoke("preview_format", { text });
      if (mine !== seq) return;
      const render = window.MelloGram.Parity?.renderEntities;
      if (!r.entities.length || !render) { box.hidden = true; return; }
      box.replaceChildren(MG.h("small", { class: "mg-hint", text: "Preview" }), render(r.text, r.entities));
      box.hidden = false;
    } catch { box.hidden = true; }
  }, 150);
});
const offSent = MG.composer.onSent(() => { box.hidden = true; });
return () => { clearTimeout(timer); off(); offSent(); box.remove(); };

// Gives every sender a steady colour picked from their user id, so busy
// groups are easier to follow. Your own messages are left alone.
const PALETTE = ["#e17076", "#faa774", "#a695e7", "#7bc862", "#6ec9cb", "#65aadd", "#ee7aae", "#e5b84c"];
const off = MG.messages.onRender((m, el) => {
  if (m.outgoing || m.sender_id == null) return;
  const id = Math.abs(Number(m.sender_id)) || 0;
  el.style.setProperty("--mg-name-color", PALETTE[id % PALETTE.length]);
  el.classList.add("mg-name-colored");
});
return () => { off(); MG.messages.rerender(); };

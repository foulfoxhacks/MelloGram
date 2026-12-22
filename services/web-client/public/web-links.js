// t.me and tg:// links open inside MelloGram Web, as in Telegram's apps:
// usernames, posts (jumping to the message), topics, comments, invite links
// (with a preview before joining), sticker sets, private channel posts,
// stories, phone numbers and bot start links. Proxy and login-code links are
// never followed from a message. Anything else opens as a normal link.
import { el } from "./web-actions.js";
import { showDialog } from "./message-tools.js";
import { parseTmeLink } from "./link-parse.js";

export function installLinks(ctx) {
  const { client, sdk } = ctx;
  const btn = (text, run, cls = "mw-ghost") => el("button", { type: "button", class: `mw-btn ${cls}`, text, onclick: run });

  /** A conversation row for openPeer from an mtcute User or Chat. */
  function infoOf(peer) {
    if (peer.type === "user") return { id: peer.id, name: peer.displayName, username: peer.username, kind: "user", bot: peer.isBot, inputPeer: peer.inputPeer };
    const channel = peer.chatType === "channel";
    return {
      id: peer.id, name: peer.displayName, username: peer.username, inputPeer: peer.inputPeer,
      kind: channel ? "channel" : "group", supergroup: peer.raw?._ === "channel", forum: Boolean(peer.raw?.forum),
      canPost: !channel || Boolean(peer.raw?.creator || peer.raw?.adminRights?.postMessages),
    };
  }

  async function openUser(target) {
    const peer = await client.getPeer(target.name);
    const info = infoOf(peer);
    if (target.thread && info.forum) {
      await ctx.openPeer(info);
      ctx.openThread({ kind: "topic", peer: info.inputPeer, topId: target.thread, title: "Topic" });
      return;
    }
    if (target.comment && target.post) {
      await ctx.openPeer(info);
      const [post] = await client.getMessages(info.inputPeer, [target.post]);
      if (post) await ctx.openComments(post);
      return;
    }
    await ctx.openPeer({ ...info, jump: target.post });
    if (info.bot && target.start != null) startBot(info, target.start);
  }

  function startBot(info, param) {
    showDialog(`Start ${info.name}?`, (body, close) => body.append(
      el("p", { text: param ? "The link passes a start code to the bot." : "The bot will get /start from you." }),
      el("div", { class: "mw-row" }, btn("Start", async () => {
        close();
        try {
          await client.call({ _: "messages.startBot", bot: { _: "inputUser", userId: info.inputPeer.userId, accessHash: info.inputPeer.accessHash }, peer: info.inputPeer, randomId: sdk.randomLong(), startParam: param || "" });
          ctx.refreshSoon();
        } catch (e) { ctx.fail(e, "The bot did not start."); }
      }, "mw-primary"), btn("Cancel", close))));
  }

  function invite(target) {
    const link = `https://t.me/+${target.hash}`;
    showDialog("Invite link", async (body, close) => {
      body.append(el("p", { class: "mw-muted", text: "Loading…" }));
      try {
        const p = await client.getChatPreview(link);
        const n = p.memberCount ?? p.membersCount;
        body.replaceChildren(el("b", { text: p.title || p.displayName || "Chat" }), el("p", { class: "mw-muted", text: n ? `${Number(n).toLocaleString()} members` : "" }),
          el("div", { class: "mw-row" }, btn(p.withApproval ? "Request to join" : "Join", async () => {
            try { await client.joinChat(link); close(); ctx.say("Joined."); await ctx.reloadChats(); }
            catch (e) { close(); ctx.say(/INVITE_REQUEST_SENT/.test(String(e?.text || e)) ? "Request sent. An admin has to approve it." : sdk.telegramError(e, "Could not join.")); }
          }, "mw-primary"), btn("Cancel", close)));
      } catch (e) {
        // Already a member: the preview fails with the chat itself.
        if (/ALREADY_PARTICIPANT|USER_ALREADY/.test(String(e?.text || ""))) { close(); ctx.say("You're already a member."); return; }
        body.replaceChildren(el("p", { class: "mw-muted", text: sdk.telegramError(e, "This invite link is invalid or has expired.") }));
      }
    });
  }

  async function run(target) {
    switch (target.kind) {
      case "user": return openUser(target);
      case "invite": return invite(target);
      case "stickers": case "emoji": return ctx.openStickerSet?.(target.name);
      case "private-post": {
        const id = -1e12 - target.channelId;
        const chat = ctx.chat(id);
        if (!chat) { ctx.say("That post is in a private chat you're not a member of."); return; }
        if (target.thread && chat.forum) { ctx.choose(id); ctx.openThread({ kind: "topic", peer: chat.inputPeer, topId: target.thread, title: "Topic" }); return; }
        await ctx.openPeer({ id, name: chat.displayName, kind: chat.kind, jump: target.post });
        return;
      }
      case "story": {
        const peer = await client.getPeer(target.name);
        return ctx.openStories?.(peer.inputPeer, target.id);
      }
      case "phone": {
        const user = await client.resolvePhoneNumber(target.phone).then((p) => client.getUser(p)).catch(() => null);
        if (!user) { ctx.say("Nobody on Telegram uses that number, or they hide it."); return; }
        return ctx.openPeer(infoOf(user));
      }
      case "share":
        if (!ctx.selected()) { ctx.say("Open a chat first, then use the share link."); return; }
        ctx.insertText([target.url, target.text].filter(Boolean).join("\n"));
        return;
      case "proxy":
        ctx.say("Proxy links are not used here: MelloGram Web always connects through its own relay.");
        return;
      case "login-code":
        ctx.say("MelloGram never opens login codes from links. Never share a Telegram login code with anyone.");
        return;
      default:
        return false;
    }
  }

  ctx.handleLink = (target) => {
    if (!target || target.kind === "folder") return false;
    Promise.resolve(run(target)).catch((e) => ctx.fail(e, "That link could not be opened."));
    return true;
  };

  /** "Open link…" accepts any Telegram link typed or pasted by the user. */
  function openDialog() {
    showDialog("Open a Telegram link", (body, close) => {
      const input = el("input", { type: "text", class: "mw-search", placeholder: "https://t.me/… or @username", "aria-label": "Link" });
      const note = el("p", { class: "mw-muted", role: "status" });
      body.append(input, note, btn("Open", () => {
        const raw = input.value.trim();
        const target = parseTmeLink(raw.startsWith("@") ? `https://t.me/${raw.slice(1)}` : raw);
        if (!target || !ctx.handleLink(target)) { note.textContent = "That is not a Telegram link MelloGram can open."; return; }
        close();
      }, "mw-primary"));
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") body.querySelector(".mw-primary").click(); });
    });
  }
  ctx.addSetting?.("🔗 Open a t.me link", openDialog);

  // A link handed to the page as #tg=<link> (e.g. from a bookmark) opens once signed in.
  const fromHash = new URLSearchParams(location.hash.slice(1)).get("tg");
  if (fromHash) {
    history.replaceState(null, "", location.pathname + location.search);
    const target = parseTmeLink(fromHash);
    if (target && target.kind !== "login-code" && target.kind !== "proxy") setTimeout(() => ctx.handleLink(target), 1500);
  }

  return {};
}

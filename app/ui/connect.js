// MelloConnect: every service MelloGram can talk to besides Telegram, in one
// place. Each card says what the integration is, whether it is on, exactly
// what it can see or send, how to change it, and what to try when it fails.
// Also runs the WakaTime heartbeat loop when a key is saved.
"use strict";

(() => {
  const { Bridge, UI, h } = window.MelloGram;
  const Settings = () => window.MelloGram.Settings;
  const MELLOID = "https://id.mellogram.foulfoxhacks.dev";

  const CATEGORIES = ["Community", "Development", "Productivity", "Gaming", "Cloud services"];

  // ---- WakaTime heartbeats --------------------------------------------------------------
  // At most one every two minutes, only while the window has focus and you
  // touched the keyboard or mouse in that time. Heartbeats name the app, never
  // a chat, contact or message (see activity.rs).

  const WAKA_EVERY = 120_000;
  let wakaOn = false;
  let wakaError = "";
  let wakaLastSent = 0;
  let lastInput = 0;
  for (const ev of ["keydown", "pointerdown", "wheel"]) addEventListener(ev, () => { lastInput = Date.now(); }, { passive: true, capture: true });

  async function refreshWaka() {
    try { wakaOn = !!(await Bridge.invoke("wakatime_status")).configured; } catch { wakaOn = false; }
    return wakaOn;
  }

  async function wakaTick() {
    if (!wakaOn || !document.hasFocus() || Date.now() - lastInput > WAKA_EVERY || Date.now() - wakaLastSent < WAKA_EVERY) return;
    wakaLastSent = Date.now();
    try {
      await Bridge.invoke("wakatime_heartbeat");
      wakaError = "";
    } catch (e) {
      wakaError = String(e);
      // A rejected key will not start working by itself: stop until it changes.
      if (/rejected/i.test(wakaError)) { wakaOn = false; UI.toast(`WakaTime: ${wakaError} Heartbeats are paused until you save a new key in MelloConnect.`, "error"); }
    }
  }
  refreshWaka();
  setInterval(wakaTick, 15_000);

  // ---- cards ----------------------------------------------------------------------------

  const STATUS = { on: ["Connected", "mg-connect-on"], off: ["Not connected", "mg-connect-off"], ask: ["On demand", "mg-connect-ask"], warn: ["Needs attention", "mg-connect-warn"] };

  function card(it) {
    const [label, cls] = STATUS[it.status];
    const details = h("details", { class: "mg-connect-more" },
      h("summary", { text: "Permissions and troubleshooting" }),
      h("h5", { text: "What it can access" }),
      h("ul", {}, ...it.permissions.map((p) => h("li", { text: p }))),
      h("h5", { text: "How it connects" }),
      h("p", { class: "mg-hint", text: it.method }),
      h("h5", { text: "If it isn't working" }),
      h("ul", {}, ...it.troubleshooting.map((p) => h("li", { text: p }))));
    return h("article", { class: "mg-connect-card", "data-integration": it.id },
      h("div", { class: "mg-connect-head" },
        h("span", { class: "mg-connect-icon", "aria-hidden": "true", text: it.icon }),
        h("div", {}, h("h3", { text: it.name }), h("p", { class: "mg-hint", text: `${it.category} · ${it.description}` })),
        h("span", { class: `mg-connect-status ${cls}`, text: it.statusText || label })),
      it.config || null,
      it.actions?.length ? h("div", { class: "mg-toolbar" }, ...it.actions) : null,
      details);
  }

  const btn = (text, onclick, extra = "") => h("button", { class: `mg-btn${extra}`, text, onclick });
  const link = (text, href) => h("a", { class: "mg-btn", href, target: "_blank", rel: "noopener noreferrer", text });

  async function integrations() {
    const [settings, net, profile] = await Promise.all([
      Bridge.invoke("get_settings"),
      Bridge.invoke("get_network_settings").catch(() => null),
      Bridge.invoke("get_melloid_profile").catch(() => null),
      refreshWaka(),
    ]);
    const rerender = () => Settings().show("connect");
    const list = [];

    const links = (profile?.connections || []);
    const verified = links.filter((c) => c.verified_at).length;
    const hasProfile = !!profile?.slug && profile.slug !== "your-melloid"; // the untouched default
    list.push({
      id: "melloid", icon: "🪪", name: "MelloID", category: "Community",
      description: "Your public profile page with bio, badges, widgets and linked accounts.",
      status: hasProfile ? "on" : "off",
      statusText: hasProfile ? `Profile @${profile.slug}` : "Not set up",
      config: links.length ? h("p", { class: "mg-hint", text: `${links.length} linked account${links.length === 1 ? "" : "s"} (${verified} verified): ${links.map((c) => c.provider).join(", ")}.` }) : null,
      permissions: ["Your Telegram ID, name, username and photo, through Telegram's login widget (never your phone number or session).", "Only the profile sections you mark visible are public."],
      method: "Sign in on the MelloID site with Telegram's official login widget. GitHub, Discord and Steam are verified by signing in to each of them from the MelloID dashboard.",
      troubleshooting: ["\"Reference: signature\" on sign-in means the site's bot token was changed; try again later or tell the MelloGram team.", "A linked account shows unverified until you finish its sign-in from the dashboard."],
      actions: [btn(hasProfile ? "Edit profile" : "Set up profile", () => { Settings().close(); window.MelloGram.MelloID?.open(); }), link("Dashboard ↗", `${MELLOID}/dashboard`)],
    });

    list.push({
      id: "mellozone", icon: "🏘️", name: "MelloZone", category: "Community",
      description: "Community directory for public groups and channels.",
      status: "ask",
      permissions: ["When you press \"Find on MelloZone\" in a chat's info, that chat's public @username is sent. Nothing is sent for private chats or by itself."],
      method: "Plain HTTPS lookups to MelloID. Listing your own groups happens on the website, where the Telegram Bot API confirms you are the chat's owner or an admin.",
      troubleshooting: ["A chat is only found if its owner listed it and the community is public.", "Lookups go through your proxy if you set one; check Network & Tunnels if they time out."],
      actions: [link("Browse communities ↗", `${MELLOID}/communities`), link("Manage yours ↗", `${MELLOID}/dashboard#communities`)],
    });

    const keyInput = h("input", { type: "password", placeholder: "waka_xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx", autocomplete: "off", spellcheck: false, "aria-label": "WakaTime API key" });
    list.push({
      id: "wakatime", icon: "⏱️", name: "WakaTime", category: "Productivity",
      description: "Counts time spent in MelloGram as \"communicating\" on your WakaTime dashboard.",
      status: wakaError ? "warn" : wakaOn ? "on" : "off",
      statusText: wakaError ? "Error" : null,
      config: h("div", { class: "mg-field" },
        h("label", { text: wakaOn ? "Replace API key" : "API key" }), keyInput,
        h("div", { class: "mg-hint", text: "Find it at wakatime.com → Settings → API Key. It is kept in MelloGram's sealed secret store, never in settings or backups." }),
        wakaError ? h("p", { class: "mg-error", text: wakaError }) : null),
      permissions: ["Sends: the app name \"MelloGram\", the category \"communicating\" and a timestamp.", "Never sends chat names, contacts or message content.", "Only while MelloGram has focus and you used it in the last two minutes."],
      method: "HTTPS to api.wakatime.com with your API key. Every request appears in Diagnostics → traffic log.",
      troubleshooting: ["\"Rejected the API key\": copy the key again from wakatime.com; heartbeats pause until you save a new one.", "Time shows up on WakaTime after a few minutes, not instantly."],
      actions: [
        btn("Save key", async () => {
          try { await Bridge.invoke("wakatime_set_key", { key: keyInput.value }); wakaError = ""; UI.toast("WakaTime key saved", "success"); rerender(); }
          catch (e) { UI.toast(String(e), "error"); }
        }, " mg-primary"),
        wakaOn ? btn("Send a test heartbeat", async () => {
          try { await Bridge.invoke("wakatime_heartbeat"); wakaError = ""; wakaLastSent = Date.now(); UI.toast("WakaTime accepted the heartbeat", "success"); }
          catch (e) { wakaError = String(e); UI.toast(wakaError, "error"); }
          rerender();
        }) : null,
        wakaOn ? btn("Disconnect", async () => { await Bridge.invoke("wakatime_set_key", { key: null }); wakaOn = false; wakaError = ""; UI.toast("WakaTime disconnected", "success"); rerender(); }, " mg-danger") : null,
      ].filter(Boolean),
    });

    const rpc = settings.rpc || {};
    const rpcOn = rpc.native_enabled || rpc.discord_compat_enabled;
    list.push({
      id: "mellorpc", icon: "🎮", name: "MelloRPC Presence", category: "Gaming",
      description: "Lets games and apps on this computer set your \"now playing\" status, including ones made for Discord Rich Presence.",
      status: rpcOn ? "on" : "off",
      statusText: rpcOn ? [rpc.native_enabled && "MelloRPC", rpc.discord_compat_enabled && "Discord-compatible"].filter(Boolean).join(" + ") : null,
      permissions: ["Apps on this computer can set an activity (name, details, timestamps). They cannot read your chats.", "Activity is shown on your MelloID profile only if you allow presence there."],
      method: "A local pipe or socket on this computer only; nothing listens on the network.",
      troubleshooting: ["Changes need a restart of MelloGram.", "If Discord is also running, it may claim the Discord pipe first; close it or use the native endpoint."],
      actions: [btn("Configure", () => Settings().show("mellorpc"))],
    });

    const tunnel = net?.proxy_url;
    list.push({
      id: "tunnel", icon: "🛡️", name: "Proxy or tunnel", category: "Cloud services",
      description: "Route MelloGram through Tor, a SOCKS5 proxy, or a WireGuard / Tailscale exit.",
      status: tunnel ? "on" : "off",
      statusText: tunnel ? tunnel.replace(/\/\/[^@/]*@/, "//•••@") : "Direct",
      permissions: ["The proxy sees which servers MelloGram connects to and how much data flows. Telegram traffic stays encrypted.", "A proxy password is kept in the sealed secret store."],
      method: "SOCKS5 (socks5:// or socks5h://). System VPNs need no setting here.",
      troubleshooting: ["Restart MelloGram after changing the route.", "Use socks5h:// so names are resolved through the tunnel too.", "If nothing connects, choose Direct connection and check the proxy is running."],
      actions: [btn("Configure", () => Settings().show("network")), tunnel ? btn("Use direct connection", async () => {
        try { await Bridge.invoke("set_network_settings", { network: { obfuscated_transport: net.obfuscated_transport, proxy_url: null } }); UI.toast("Direct connection saved — restart to apply", "success"); rerender(); }
        catch (e) { UI.toast(String(e), "error"); }
      }, " mg-danger") : null].filter(Boolean),
    });

    list.push({
      id: "updates", icon: "⬇️", name: "Updates", category: "Development",
      description: "Checks GitHub Releases for new MelloGram versions.",
      status: "ask",
      permissions: ["Sends your MelloGram version and platform to GitHub when it checks. Updates are signed and verified before install."],
      method: "HTTPS to github.com.",
      troubleshooting: ["If the check fails behind a proxy, try again with a direct connection."],
      actions: [btn("Check now", () => Settings().show("about"))],
    });
    return list;
  }

  async function page() {
    const list = await integrations();
    const filter = h("div", { class: "mg-toolbar", role: "group", "aria-label": "Filter integrations" });
    const grid = h("div", { class: "mg-connect-grid" });
    const draw = (cat) => {
      grid.replaceChildren(...list.filter((i) => !cat || i.category === cat).map(card));
      for (const b of filter.children) b.classList.toggle("mg-active", b.dataset.cat === (cat || ""));
    };
    filter.append(...["", ...CATEGORIES.filter((c) => list.some((i) => i.category === c))].map((c) =>
      h("button", { class: "mg-btn mg-btn-small", "data-cat": c, text: c || "All", onclick: () => draw(c) })));
    draw("");
    const connected = list.filter((i) => i.status === "on").length;
    return [
      h("h2", { text: "MelloConnect" }),
      h("p", { class: "mg-hint", text: `${connected} of ${list.length} integrations connected. Telegram itself isn't listed: it's always on. Every request these make shows up in Diagnostics → traffic log.` }),
      filter, grid,
    ];
  }

  window.MelloGram.Pages = window.MelloGram.Pages || {};
  window.MelloGram.Pages.connect = page;
  window.MelloGram.Connect = { page, integrations };
})();

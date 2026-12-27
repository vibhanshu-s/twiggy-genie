import { mountVoice } from "./voice.js";

const $ = (id) => document.getElementById(id);
const ALLERGENS = { peanut: "Peanuts", tree_nut: "Tree nuts", dairy: "Dairy", gluten: "Gluten", egg: "Egg", soy: "Soy", shellfish: "Shellfish" };
const DIETS = { veg: "Vegetarian", jain: "Jain", eggetarian: "Eggetarian", nonveg: "Non-veg" };
const STEPS = { PLACED: "Placed", ACCEPTED: "Accepted", PREPARING: "Preparing", OUT_FOR_DELIVERY: "On the way", DELIVERED: "Delivered" };
let token = localStorage.getItem("twiggy_token"), me = null, busy = false;

// ---------- helpers ----------
/** Builds an element. Text always goes in as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const { on, attrs, ...rest } = props;
  const node = Object.assign(document.createElement(tag), rest);
  for (const [k, v] of Object.entries(attrs ?? {})) node.setAttribute(k, v);
  for (const [k, fn] of Object.entries(on ?? {})) node.addEventListener(k, fn);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}
const rupees = (n) => "₹" + n.toLocaleString("en-IN");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const request = (path, { body, ...opts } = {}) => fetch(path, { ...opts, body: body && JSON.stringify(body),
  headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) } });
async function api(path, opts) {
  const r = await request(path, opts).catch(() => { throw new Error("Can't reach Twiggy. Check your connection and try again."); });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && token) signOut();
  if (!r.ok) throw new Error(data.error ?? "Something went wrong. Please try again.");
  return data;
}
/** Reads server-sent events from a fetch, so the token stays in a header and out of the URL. */
async function readEvents(res, onEvent) {
  let buffer = "";
  for (const reader = res.body.pipeThrough(new TextDecoderStream()).getReader(); ;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    const events = buffer.split("\n\n");
    buffer = events.pop();
    for (const e of events) if (e.startsWith("data: ")) onEvent(JSON.parse(e.slice(6)));
  }
}
const show = (view) => {
  if (view !== "app") cancelVoice();
  for (const v of ["welcome", "join", "profile", "app"]) $(v).hidden = v !== view;
};

// ---------- sign in ----------
function signOut() { token = null; localStorage.removeItem("twiggy_token"); location.reload(); }
function signedIn(t) { token = t; localStorage.setItem("twiggy_token", t); }
$("authForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const kind = e.submitter.value;
  $("authError").textContent = "";
  try {
    const r = await api(`/api/${kind}`, { method: "POST", body: { email: $("email").value, password: $("password").value } });
    signedIn(r.token);
    if (kind === "signup") openProfile(r.user, true); else await start();
  } catch (err) { $("authError").textContent = err.message; }
});
$("demo").addEventListener("click", async (e) => {
  const button = e.currentTarget;
  button.disabled = true;
  button.textContent = "Opening Genie…";
  $("demoError").textContent = "";
  try {
    signedIn((await api("/api/eval/token", { method: "POST", body: { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 } })).token);
    await start();
  } catch (err) { $("demoError").textContent = err.message; }
  finally { button.disabled = false; button.textContent = "Try it without an account"; }
});
$("signOut").addEventListener("click", async () => { await api("/api/logout", { method: "POST" }).catch(() => {}); signOut(); });

// ---------- profile ----------
for (const box of document.querySelectorAll(".allergens")) box.append(...Object.entries(ALLERGENS).map(([value, label]) =>
  el("label", { className: "choice" }, el("input", { type: "checkbox", name: "allergens", value }), el("span", { textContent: label }))));
for (const box of document.querySelectorAll(".diets")) box.append(...Object.entries(DIETS).map(([value, label]) =>
  el("label", { className: "choice" }, el("input", { type: "radio", name: "diet", value }), el("span", { textContent: label }))));

function openProfile(u, isNew = false) {
  const f = $("profileForm").elements;
  f.city.value = u.city; f.diet.value = isNew ? "veg" : u.diet; f.budget.value = u.budget; f.address.value = u.address;
  for (const box of f.allergens) box.checked = u.allergens.includes(box.value);
  $("profileTitle").textContent = isNew ? "What should Genie know?" : "Your profile";
  $("cancelProfile").hidden = isNew;
  // In a friend's group order the city and address shown are the host's, so they aren't ours to save.
  for (const field of ["city", "address"]) f[field].disabled = !!u.group;
  $("addressField").hidden = !!u.group;
  $("profileError").textContent = "";
  show("profile");
}
$("profileForm").elements.city.addEventListener("change", (e) => { $("profileForm").elements.address.value = `${e.target.value} city centre`; });
$("openProfile").addEventListener("click", () => openProfile(me));
$("cancelProfile").addEventListener("click", () => show("app"));
$("profileForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  // Keep allergies that aren't one of the seven boxes (set through the API) instead of silently dropping them.
  const other = (me?.allergens ?? []).filter((a) => !(a in ALLERGENS));
  try {
    await api("/api/me", { method: "PUT", body: { city: f.get("city") ?? undefined, diet: f.get("diet"), budget: Number(f.get("budget")),
      address: f.get("address") || undefined, allergens: [...f.getAll("allergens"), ...other] } });
    await start();
  } catch (err) { $("profileError").textContent = err.message; }
});

// ---------- cart and order panel ----------
let cartShown = "", editableCart = false;
function renderCart(cart) {
  cartShown = JSON.stringify(cart.items);
  editableCart = !!cart.items?.some((item) => item.yours !== false);
  refreshSuggestion();
  const count = cart.items?.reduce((s, i) => s + i.quantity, 0) ?? 0;
  $("cartToggle").textContent = count ? `Cart: ${plural(count, "item")}, ${rupees(cart.total)}` : "Cart";
  if (!count) return $("cart").replaceChildren(el("div", { className: "cart-empty" },
    el("p", { textContent: "Your cart is empty" }),
    el("p", { className: "muted", textContent: "Ask Genie to find a dish and it’ll appear here." })));
  const change = (item, quantity) => async () => {
    try { renderCart(await api("/api/cart", { method: "POST", body: { dish_id: item.dish_id, quantity, set: true } })); retirePreview("Cart changed. Ask Genie to preview it again."); }
    catch (err) { notice(err.message); }
  };
  const step = (sign, item, q) => el("button", { type: "button", className: "step", textContent: sign, on: { click: change(item, q) }, disabled: q > 20,
    attrs: { "aria-label": `${sign === "+" ? "Add one" : "Remove one"} ${item.name}` } });
  $("cart").replaceChildren(
    el("p", { className: "from", textContent: cart.restaurant.name }),
    el("ul", { className: "lines" }, ...cart.items.map((i) => el("li", {},
      el("span", { className: "name", textContent: i.name }), el("span", { className: "num", textContent: rupees(i.line_total) }),
      i.yours === false ? el("span", { className: "by", textContent: `${i.quantity} for ${i.added_by}` }) : el("span", { className: "qty" }, step("−", i, i.quantity - 1), el("span", { textContent: i.quantity }), step("+", i, i.quantity + 1))))),
    el("p", { className: "total" }, el("span", { textContent: "Total" }), el("span", { textContent: rupees(cart.total) })),
    el("p", { className: "muted", textContent: `About ${cart.eta_minutes} min to ${me.address}` }),
    ...cart.warnings.map((w) => el("p", { className: "warn", textContent: w })));
}

// ---------- group order ----------
let group = null, groupTimer;
function renderGroup() {
  const act = (label, run, className = "") => el("button", { type: "button", className, textContent: label,
    on: { click: async () => { try { await run(); } catch (err) { notice(err.message); } } } });
  if (!group) return $("group").replaceChildren(act("Order with friends", async () => { group = await api("/api/group", { method: "POST" }); renderGroup(); watchGroup(); }));
  const host = group.role === "host", link = `${location.origin}/index.html#join=${group.code}`;
  $("group").replaceChildren(
    el("h2", { textContent: host ? "Group order" : `${group.host}'s group order` }),
    el("p", { className: "muted", textContent: host
      ? "Friends with this link can add their own dishes. Only you can place the order. The link lasts 24 hours."
      : `Tell Genie what you'd like. ${group.host} places the order for everyone.` }),
    ...(host ? [el("input", { value: link, readOnly: true, attrs: { "aria-label": "Group order link" }, on: { focus: (e) => e.target.select() } })] : []),
    el("p", { textContent: group.guests.length ? `Joined: ${group.guests.join(", ")}` : "Nobody has joined yet." }),
    el("div", { className: "actions" },
      host && act("Copy link", async () => { await navigator.clipboard.writeText(link); notice("Link copied. Send it to your friends."); }, "primary"),
      act(host ? "End group order" : "Leave", async () => { await api("/api/group", { method: "DELETE" }); await start(); }, "quiet")));
}
/** Keeps everyone's cart in step while a group order is open. */
function watchGroup() {
  clearTimeout(groupTimer);
  if (!group) return;
  groupTimer = setTimeout(async () => {
    if (!busy && !document.hidden) try {
      const [next, cart] = await Promise.all([api("/api/group"), api("/api/cart")]);
      if (!busy) {
        if (!next) { const { host, role } = group; await start(); if (role === "guest") notice(`${host}'s group order has closed.`); return; }
        const changed = JSON.stringify(cart.items) !== cartShown;
        if (JSON.stringify(next) !== JSON.stringify(group)) { group = next; renderGroup(); }
        if (changed) { renderCart(cart); retirePreview("Cart changed. Ask Genie to preview it again."); }
      }
    } catch { /* try again on the next tick */ }
    watchGroup();
  }, 4000);
}
const joinCode = () => location.hash.match(/^#join=([\w-]+)$/)?.[1];
const leaveJoin = () => { history.replaceState(null, "", location.pathname); return start(); };
async function openJoin() {
  const { host } = await api(`/api/group/${joinCode()}`);
  if (token) me = await api("/api/me");
  const f = $("joinForm").elements;
  $("joinTitle").textContent = `Join ${host}'s group order`;
  f.name.value = me?.name ?? ""; f.diet.value = me?.diet ?? "veg";
  for (const box of f.allergens) box.checked = !!me?.allergens.includes(box.value);
  show("join");
}
$("skipJoin").addEventListener("click", leaveJoin);
$("joinForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target), other = (me?.allergens ?? []).filter((a) => !(a in ALLERGENS));
  try {
    signedIn((await api(`/api/group/${joinCode()}/join`, { method: "POST", body: { name: f.get("name"), diet: f.get("diet"), allergens: [...f.getAll("allergens"), ...other] } })).token);
    await leaveJoin();
  } catch (err) { $("joinError").textContent = err.message; }
});
window.addEventListener("hashchange", () => { if (joinCode()) start(); });

let tracking = 0;
async function track(id) {
  const run = ++tracking;
  let last;
  for (let errors = 0; run === tracking && errors < 5;) {
    try {
      const res = await request(`/api/orders/${encodeURIComponent(id)}/stream`);
      if (!res.ok) return;
      errors = 0;
      await readEvents(res, (o) => {
        if (run !== tracking) return;
        renderOrder(o);
        if (last && last !== o.status) notice(o.status === "CANCELLED" ? "Your order was cancelled." : `${o.restaurant}: ${STEPS[o.status].toLowerCase()}.`);
        last = o.status;
      });
      if (last === "DELIVERED" || last === "CANCELLED") return;
    } catch { errors++; }
    await new Promise((r) => setTimeout(r, 1500));
  }
}
function renderOrder(o) {
  const keys = Object.keys(STEPS), at = keys.indexOf(o.status), cancelled = o.status === "CANCELLED";
  const cancel = async (e) => {
    if (!e.target.dataset.sure) { e.target.dataset.sure = 1; e.target.textContent = "Tap again to cancel it"; return; }
    try { await api(`/api/orders/${encodeURIComponent(o.order_id)}/cancel`, { method: "POST" }); track(o.order_id); } catch (err) { notice(err.message); }
  };
  $("order").replaceChildren(...[
    el("p", { className: "from", textContent: o.restaurant }),
    el("p", { className: "muted", textContent: `${o.items.map((i) => `${i.quantity}× ${i.name}`).join(", ")}, ${rupees(o.total)}` }),
    cancelled ? el("p", { className: "warn", textContent: "Cancelled" })
      : el("ol", { className: "steps" }, ...keys.map((k, i) => el("li", { className: i < at ? "done" : i === at ? "now" : "", textContent: STEPS[k],
        attrs: i === at ? { "aria-current": "step" } : {} }))),
    o.status !== "DELIVERED" && !cancelled && el("p", { className: "eta", textContent: `Arriving in about ${o.eta_minutes_remaining} min` }),
    o.can_cancel && el("button", { type: "button", className: "quiet", textContent: "Cancel order", on: { click: cancel } }),
  ].filter(Boolean));
  $("orderSection").hidden = false;
}

// ---------- chat ----------
const log = $("log");
const message = $("message");
const ghost = $("messageGhost");
const acceptSuggestion = $("acceptSuggestion");
let completion = "", dismissedValue, composing = false;

function refreshSuggestion() {
  const draft = message.value;
  const prefix = draft.trimStart();
  let match;
  if (me && prefix.trim().length >= 2 && draft !== dismissedValue && !busy && !composing
      && message.parentElement.contains(document.activeElement)
      && message.selectionStart === draft.length && message.selectionEnd === draft.length) {
    const budget = Math.min(me.budget, 300);
    const prompts = [
      ...(editableCart ? ["Make it two", "Make it less spicy", "Swap this for something milder", "Preview my cart"] : []),
      ...(hasOrders ? ["My usual order", "Track my order"] : []),
      `Something spicy under ₹${budget}`, `Lunch under ₹${budget}`, `Dinner under ₹${budget}`,
      "Dosa in 30 minutes", "Paneer biryani for two", "A light vegetarian lunch", "A light Jain lunch",
      "Order a vegetarian dinner", "Get me something light", "Find me a quick snack", "I want a masala dosa",
      "Something for this weather", `Kuch teekha, ${budget} ke andar`,
    ];
    const lowerPrefix = prefix.toLowerCase();
    match = prompts.find((p) => p.length > prefix.length && p.toLowerCase().startsWith(lowerPrefix));
  }
  completion = match?.slice(prefix.length) ?? "";
  ghost.hidden = acceptSuggestion.hidden = !completion;
  const status = $("suggestionStatus");
  const announcement = match ? `Suggested message: ${match}. Press Tab or use the suggestion button to accept.` : "";
  if (status.textContent !== announcement) status.textContent = announcement;
  if (!match) return;
  $("ghostPrefix").textContent = draft;
  $("ghostSuffix").textContent = completion;
  acceptSuggestion.setAttribute("aria-label", `Use suggestion: ${match}`);
  ghost.scrollLeft = message.scrollLeft;
}

function insertSuggestion() {
  if (!completion) return;
  const end = message.value.length;
  message.setRangeText(completion, end, end, "end");
  dismissedValue = message.value;
  message.focus();
  refreshSuggestion();
}

message.addEventListener("input", () => { dismissedValue = undefined; refreshSuggestion(); });
message.addEventListener("focus", refreshSuggestion);
message.addEventListener("click", refreshSuggestion);
message.addEventListener("selectionchange", refreshSuggestion);
message.addEventListener("scroll", () => { ghost.scrollLeft = message.scrollLeft; });
message.addEventListener("compositionstart", () => { composing = true; refreshSuggestion(); });
message.addEventListener("compositionend", () => { composing = false; refreshSuggestion(); });
message.parentElement.addEventListener("focusout", (e) => {
  if (!message.parentElement.contains(e.relatedTarget)) {
    completion = "";
    ghost.hidden = acceptSuggestion.hidden = true;
    $("suggestionStatus").textContent = "";
  }
});
message.addEventListener("keydown", (e) => {
  if (!completion || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  if (e.key === "Tab") { e.preventDefault(); insertSuggestion(); }
  if (e.key === "Escape") { e.preventDefault(); dismissedValue = message.value; refreshSuggestion(); }
});
acceptSuggestion.addEventListener("click", insertSuggestion);
acceptSuggestion.addEventListener("pointerdown", (e) => { e.preventDefault(); });

function add(node) { log.append(node); log.scrollTop = log.scrollHeight; return node; }
const notice = (text) => add(el("p", { className: "notice", textContent: text }));

/** One readable line per tool call; the raw input and output are one click away. */
function describeTool({ name, args, ok, result }) {
  if (!ok) return `${name.replaceAll("_", " ")}: ${String(result).replace(/^[A-Z_]+: /, "")}`;
  if (name === "search_restaurants") {
    const filters = [args.query, args.cuisine, args.min_spice && `spice ${args.min_spice}+`, args.max_spice && `spice up to ${args.max_spice}`,
      args.max_price && `up to ${rupees(args.max_price)}`, args.max_eta_minutes && `within ${args.max_eta_minutes} min`, args.min_rating && `rated ${args.min_rating}+`].filter(Boolean);
    return `Searched ${filters.join(", ") || "restaurants"}: ${plural(result.count, "place")} found`;
  }
  return { get_menu: () => `Read the menu at ${result.restaurant.name}`,
    add_to_cart: () => (args.quantity === 0 ? "Removed a dish" : `Updated the cart: ${plural(result.items.reduce((s, i) => s + i.quantity, 0), "item")}`),
    view_cart: () => "Checked the cart", preview_order: () => "Prepared the order preview", place_order: () => "Placed the order",
    track_order: () => `Checked the order: ${STEPS[result.status]?.toLowerCase() ?? "cancelled"}`, cancel_order: () => "Cancelled the order" }[name]?.() ?? name;
}
const traceLine = (e) => el("details", { className: e.ok ? "trace" : "trace failed" },
  el("summary", {}, el("span", { textContent: describeTool(e) }), el("span", { className: "ms", textContent: `${e.ms} ms` })),
  el("pre", { textContent: `${e.name}(${JSON.stringify(e.args)})\n\n${JSON.stringify(e.result, null, 2)}` }));

let livePreview = null;
function retirePreview(note) {
  if (!livePreview) return;
  livePreview.querySelector(".actions").replaceChildren(note ? el("span", { className: "muted", textContent: note }) : "");
  livePreview = null;
}
const previewCard = (p) => el("section", { className: "preview", attrs: { "aria-label": "Order preview" } },
  el("h3", { textContent: p.restaurant.name }),
  el("ul", { className: "lines" }, ...p.items.map((i) => el("li", {}, el("span", { className: "name", textContent: `${i.quantity} × ${i.name}${i.yours === false ? ` (${i.added_by})` : ""}` }), el("span", { className: "num", textContent: rupees(i.line_total) })))),
  el("p", { className: "total" }, el("span", { textContent: "Total" }), el("span", { textContent: rupees(p.total) })),
  el("p", { className: "muted", textContent: `About ${p.eta_minutes} min to ${p.delivery_address}` }),
  ...p.warnings.map((w) => el("p", { className: "warn", textContent: w })),
  el("div", { className: "actions" },
    el("button", { type: "button", className: "primary", textContent: "Yes, place it", on: { click: () => send("yes") } }),
    el("button", { type: "button", textContent: "Change something", on: { click: () => { $("message").focus(); } } })));

async function send(text) {
  text = text.trim();
  if (busy || !text) return;
  busy = true;
  cancelVoice();
  $("mic").disabled = true;
  $("sendButton").disabled = true;
  message.value = "";
  dismissedValue = undefined;
  refreshSuggestion();
  $("chatIntro").hidden = true;
  retirePreview();
  add(el("div", { className: "msg user", textContent: text }));
  const thinking = add(el("p", { className: "thinking", textContent: "Genie is looking", attrs: { role: "status" } }));
  let bubble = null, spoken = "", preview = null;
  try {
    const res = await request("/api/chat", { method: "POST", body: { message: text } });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error);
    await readEvents(res, (e) => {
      if (e.type === "text") {
        if (!bubble && !e.delta.trim()) return;
        bubble ??= log.insertBefore(el("div", { className: "msg genie" }), thinking);
        bubble.textContent = (bubble.textContent + e.delta).trimStart();
        spoken += e.delta;
      }
      if (e.type === "tool") { bubble = null; log.insertBefore(traceLine(e), thinking); }
      if (e.type === "preview") { preview = e.preview; renderCart(preview); }
      if (e.type === "cart") renderCart(e.cart);
      if (e.type === "order") { track(e.order.order_id); group = null; renderGroup(); }
      if (e.type === "error") notice(e.message);
      log.scrollTop = log.scrollHeight;
    });
    if (preview) livePreview = add(previewCard(preview));
  } catch (err) { notice(err.message || "Genie couldn't answer just now. Please try again."); }
  thinking.remove();
  if (spoken && $("speak").checked && window.speechSynthesis)
    speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(spoken), { lang: "en-IN" }));
  busy = false;
  $("mic").disabled = false;
  $("sendButton").disabled = false;
  refreshSuggestion();
}
$("composer").addEventListener("submit", (e) => { e.preventDefault(); if (!composing) send(message.value); });
$("newChat").addEventListener("click", async () => { if (busy) return; await api("/api/chat/reset", { method: "POST" }).catch((e) => notice(e.message)); greet(); });
const mobileCart = matchMedia("(max-width: 860px)");
function setCartOpen(show, restoreFocus = true) {
  const open = show && mobileCart.matches;
  $("side").classList.toggle("open", open);
  $("cartToggle").setAttribute("aria-expanded", String(open));
  $("closeCart").hidden = $("cartBackdrop").hidden = !open;
  $("appBar").inert = $("chat").inert = open;
  if (open) {
    $("side").setAttribute("role", "dialog");
    $("side").setAttribute("aria-modal", "true");
    $("closeCart").focus();
  } else {
    $("side").removeAttribute("role");
    $("side").removeAttribute("aria-modal");
    if (restoreFocus && mobileCart.matches) $("cartToggle").focus();
  }
}
$("cartToggle").addEventListener("click", () => setCartOpen(true));
$("closeCart").addEventListener("click", () => setCartOpen(false));
$("cartBackdrop").addEventListener("click", () => setCartOpen(false));
mobileCart.addEventListener("change", () => setCartOpen(false, false));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && $("side").classList.contains("open")) setCartOpen(false);
});

// ---------- voice ----------
async function transcribe(samples, signal) {
  const response = await fetch("/api/transcribe", {
    method: "POST",
    headers: { "content-type": "application/octet-stream", authorization: `Bearer ${token}` },
    body: samples,
    signal,
  });
  if (response.status === 401) return { error: "Sign in again to use voice input." };
  const result = await response.json().catch(() => ({}));
  return response.ok ? result : { error: result.error ?? "Voice transcription is unavailable. Try again or type your message." };
}

const cancelVoice = mountVoice($("mic"), $("voiceStatus"), transcribe, (text) => {
  const draft = message.value.trimEnd();
  const prefix = draft ? draft + " " : "";
  const remaining = message.maxLength - prefix.length;
  if (remaining <= 0) return false;
  message.value = prefix + text.slice(0, remaining);
  dismissedValue = message.value;
  message.focus();
  refreshSuggestion();
  return true;
});

// ---------- start ----------
let hasOrders = false, weather = null;
function greet() {
  cancelVoice();
  livePreview = null;
  log.replaceChildren();
  const avoid = me.allergens.map((a) => (ALLERGENS[a] ?? a).toLowerCase());
  $("chatLocation").textContent = `${me.city} · ${DIETS[me.diet]}`;
  $("chatPreferences").textContent = avoid.length
    ? `I’ll keep ${avoid.join(" and ")} out and use your usual budget of ${rupees(me.budget)}.`
    : `Your usual budget is ${rupees(me.budget)}. Tell me what you’d like or choose an idea below.`;
  const hour = new Date().getHours();
  const meal = hour < 11 ? "A light breakfast" : hour < 16 ? `Lunch under ₹${Math.min(me.budget, 300)}` : hour < 19 ? "An evening snack" : "Something spicy for dinner";
  const ideas = [weather?.idea ?? meal, "Kuch teekha, 300 ke andar", hasOrders ? "My usual" : "Dosa in 30 minutes"];
  $("ideas").replaceChildren(...ideas.map((t) => el("button", { type: "button", textContent: t, on: { click: () => send(t) } })));
  $("chatIntro").hidden = false;
  if (mobileCart.matches && $("side").classList.contains("open")) setCartOpen(false, false);
}
async function start() {
  clearTimeout(groupTimer);
  if (joinCode()) try { return await openJoin(); } catch (err) {
    history.replaceState(null, "", location.pathname);
    await start();
    return token ? notice(err.message) : void ($("authError").textContent = err.message);
  }
  if (!token) return show("welcome");
  try {
    me = await api("/api/me");
    let cart, orders;
    [cart, orders, group, weather] = await Promise.all([api("/api/cart"), api("/api/orders"), api("/api/group"), api("/api/weather").catch(() => null)]);
    hasOrders = orders.length > 0;
    show("app");
    renderCart(cart);
    renderGroup();
    watchGroup();
    greet();
    const live = orders.find((o) => o.status !== "DELIVERED" && o.status !== "CANCELLED");
    if (live) track(live.order_id);
  } catch (err) { show("welcome"); $("authError").textContent = err.message; }
}
start();

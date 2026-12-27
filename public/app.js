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
const show = (view) => { for (const v of ["welcome", "profile", "app"]) $(v).hidden = v !== view; };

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
$("demo").addEventListener("click", async () => {
  try {
    signedIn((await api("/api/eval/token", { method: "POST", body: { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 } })).token);
    await start();
  } catch (err) { $("authError").textContent = err.message; }
});
$("signOut").addEventListener("click", async () => { await api("/api/logout", { method: "POST" }).catch(() => {}); signOut(); });

// ---------- profile ----------
$("allergens").append(...Object.entries(ALLERGENS).map(([value, label]) =>
  el("label", { className: "choice" }, el("input", { type: "checkbox", name: "allergens", value }), el("span", { textContent: label }))));
$("diets").append(...Object.entries(DIETS).map(([value, label]) =>
  el("label", { className: "choice" }, el("input", { type: "radio", name: "diet", value }), el("span", { textContent: label }))));

function openProfile(u, isNew = false) {
  const f = $("profileForm").elements;
  f.city.value = u.city; f.diet.value = isNew ? "veg" : u.diet; f.budget.value = u.budget; f.address.value = u.address;
  for (const box of f.allergens) box.checked = u.allergens.includes(box.value);
  $("profileTitle").textContent = isNew ? "What should Genie know?" : "Your profile";
  $("cancelProfile").hidden = isNew;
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
    await api("/api/me", { method: "PUT", body: { city: f.get("city"), diet: f.get("diet"), budget: Number(f.get("budget")),
      address: f.get("address") || undefined, allergens: [...f.getAll("allergens"), ...other] } });
    await start();
  } catch (err) { $("profileError").textContent = err.message; }
});

// ---------- cart and order panel ----------
function renderCart(cart) {
  const count = cart.items?.reduce((s, i) => s + i.quantity, 0) ?? 0;
  $("cartToggle").textContent = count ? `Cart: ${plural(count, "item")}, ${rupees(cart.total)}` : "Cart";
  if (!count) return $("cart").replaceChildren(el("p", { className: "muted", textContent: "Nothing here yet. Tell Genie what you're craving and it fills up as you chat." }));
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
      el("span", { className: "qty" }, step("−", i, i.quantity - 1), el("span", { textContent: i.quantity }), step("+", i, i.quantity + 1))))),
    el("p", { className: "total" }, el("span", { textContent: "Total" }), el("span", { textContent: rupees(cart.total) })),
    el("p", { className: "muted", textContent: `About ${cart.eta_minutes} min to ${me.address}` }),
    ...cart.warnings.map((w) => el("p", { className: "warn", textContent: w })));
}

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
function add(node) { log.append(node); log.scrollTop = log.scrollHeight; return node; }
const notice = (text) => add(el("p", { className: "notice", textContent: text }));
const genie = (text) => add(el("div", { className: "msg genie", textContent: text }));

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
  el("ul", { className: "lines" }, ...p.items.map((i) => el("li", {}, el("span", { className: "name", textContent: `${i.quantity} × ${i.name}` }), el("span", { className: "num", textContent: rupees(i.line_total) })))),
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
  $("sendButton").disabled = true;
  $("message").value = "";
  $("ideas").hidden = true;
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
      if (e.type === "order") track(e.order.order_id);
      if (e.type === "error") notice(e.message);
      log.scrollTop = log.scrollHeight;
    });
    if (preview) livePreview = add(previewCard(preview));
  } catch (err) { notice(err.message || "Genie couldn't answer just now. Please try again."); }
  thinking.remove();
  if (spoken && $("speak").checked) speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(spoken), { lang: "en-IN" }));
  busy = false;
  $("sendButton").disabled = false;
}
$("composer").addEventListener("submit", (e) => { e.preventDefault(); send($("message").value); });
$("newChat").addEventListener("click", async () => { if (busy) return; await api("/api/chat/reset", { method: "POST" }).catch((e) => notice(e.message)); greet(); });
$("cartToggle").addEventListener("click", () => { const open = $("side").classList.toggle("open"); $("cartToggle").setAttribute("aria-expanded", open); });

// ---------- voice ----------
const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
$("mic").hidden = !Recognition;
$("mic").addEventListener("click", () => {
  const r = Object.assign(new Recognition(), { lang: "en-IN" });
  $("mic").classList.add("listening");
  r.onresult = (e) => send(e.results[0][0].transcript);
  r.onerror = (e) => { if (e.error === "not-allowed") notice("Allow the microphone in your browser to speak to Genie."); };
  r.onend = () => $("mic").classList.remove("listening");
  r.start();
});

// ---------- start ----------
let hasOrders = false;
function greet() {
  livePreview = null;
  log.replaceChildren();
  const avoid = me.allergens.map((a) => (ALLERGENS[a] ?? a).toLowerCase());
  genie(`Hi! What are you craving? I'll stick to ${DIETS[me.diet].toLowerCase()} food in ${me.city}${avoid.length ? `, with no ${avoid.join(" or ")}` : ""}.`);
  const hour = new Date().getHours();
  const meal = hour < 11 ? "A light breakfast" : hour < 16 ? `Lunch under ₹${Math.min(me.budget, 300)}` : hour < 19 ? "An evening snack" : "Something spicy for dinner";
  const ideas = [meal, "Kuch teekha, 300 ke andar", hasOrders ? "My usual" : "Dosa in 30 minutes"];
  $("ideas").replaceChildren(...ideas.map((t) => el("button", { type: "button", textContent: t, on: { click: () => send(t) } })));
  $("ideas").hidden = false;
}
async function start() {
  if (!token) return show("welcome");
  try {
    me = await api("/api/me");
    const [cart, orders] = await Promise.all([api("/api/cart"), api("/api/orders")]);
    hasOrders = orders.length > 0;
    show("app");
    renderCart(cart);
    greet();
    const live = orders.find((o) => o.status !== "DELIVERED" && o.status !== "CANCELLED");
    if (live) track(live.order_id);
  } catch (err) { show("welcome"); $("authError").textContent = err.message; }
}
start();

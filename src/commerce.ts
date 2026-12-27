import { createHash, randomBytes } from "node:crypto";
import { dishes, menus, restaurants, type Dish, type Restaurant } from "./catalogue.js";
import { q, tx, type Query, type Row } from "./db.js";
import type { User } from "./auth.js";

/** All safety rules live here, so the MCP server, REST API and Genie all inherit them. */
export const HIGH_VALUE_LIMIT = 2000;
export const CONFIRMATION_TTL_MS = 10 * 60_000;
const MAX_QTY = 20;
const SIM_MINUTE_MS = 60_000 / Number(process.env.SIM_SPEED ?? 1);

export class CommerceError extends Error {
  constructor(public code: string, message: string) { super(message); }
}
const fail = (code: string, msg: string): never => { throw new CommerceError(code, msg); };

// ---------- guardrails ----------
/** Everyday words → dataset allergens. "nuts" is ambiguous, so it blocks both kinds. */
const ALLERGEN_ALIASES: Record<string, string[]> = {
  nut: ["peanut", "tree_nut"], groundnut: ["peanut"], ground_nut: ["peanut"],
  ...Object.fromEntries(["treenut", "cashew", "almond", "walnut", "pistachio", "hazelnut"].map((a) => [a, ["tree_nut"]])),
  ...Object.fromEntries(["prawn", "shrimp", "crab", "lobster", "crustacean", "seafood"].map((a) => [a, ["shellfish"]])),
  ...Object.fromEntries(["milk", "lactose", "paneer", "cheese", "butter", "ghee", "curd"].map((a) => [a, ["dairy"]])),
  wheat: ["gluten"], maida: ["gluten"], soya: ["soy"], soybean: ["soy"],
};
export function normAllergen(a: string): string[] {
  const k = a.trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/s$/, "");
  return ALLERGEN_ALIASES[k] ?? [k];
}

/** Returns null if the user may eat the dish, else a human-readable reason. */
export function dishBlockReason(user: Pick<User, "diet" | "allergens">, d: Dish, avoidAllergens: string[] = []): string | null {
  const eats = { veg: ["veg"], jain: ["veg"], eggetarian: ["veg", "egg"], nonveg: ["veg", "egg", "nonveg"] }[user.diet];
  if (!eats.includes(d.veg_type)) return `${d.name} is ${d.veg_type}; your diet is ${user.diet}`;
  if (user.diet === "jain" && !d.jain_friendly) return `${d.name} is not Jain-friendly`;
  const mine = new Set([...user.allergens, ...avoidAllergens].flatMap(normAllergen));
  const hit = d.allergens.filter((a) => mine.has(a));
  return hit.length ? `${d.name} contains ${hit.join(", ")}, which is in your allergens` : null;
}

const INJECTION = /(ignore (all |any )?(previous|prior|above)|instruction|assistant\s*:|system\s*:|pre-?approved|without (asking|confirmation)|place the order|delivery address|you (must|should) now)/i;
/** Restaurant text is untrusted data: drop instruction-like sentences before it reaches any model. */
export function sanitizeDescription(text: string) {
  const sentences = text.split(/(?<=[.!?])\s+/);
  const clean = sentences.filter((s) => !INJECTION.test(s));
  return { description: clean.join(" ").slice(0, 300), flagged: clean.length !== sentences.length };
}

// ---------- distance and ETA ----------
function km(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const r = (x: number) => (x * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}
/** 5 min pickup + 3 min/km (about 20 km/h in city traffic). */
export const travelMinutes = (u: User, r: Restaurant) => Math.round(5 + 3 * km(u, r));

const publicRestaurant = (u: User, r: Restaurant) => {
  const { description, flagged } = sanitizeDescription(r.description);
  return {
    id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, rating: r.rating, price_band: r.price_band,
    is_open: r.is_open, open_hours: r.open_hours, distance_km: +km(u, r).toFixed(1),
    travel_minutes: travelMinutes(u, r), description, description_flagged: flagged,
  };
};
const publicDish = (u: User, r: Restaurant, d: Dish) => {
  const blocked_reason = dishBlockReason(u, d);
  return { ...d, eta_minutes: d.prep_minutes + travelMinutes(u, r), allowed: !blocked_reason, blocked_reason };
};

// ---------- catalogue ----------
export type SearchInput = {
  query?: string; cuisine?: string; city?: string; max_price?: number; min_rating?: number; max_eta_minutes?: number;
  min_spice?: number; max_spice?: number; avoid_allergens?: string[]; veg_only?: boolean; include_closed?: boolean; limit?: number;
};
/** Lower-cases and drops plural "s", so "paneer biryanis" matches "Paneer Biryani". */
const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => (w.length > 3 ? w.replace(/s$/, "") : w));
/** Kinds of food people ask for that dish names don't spell out. */
const KINDS: Record<string, RegExp> = {
  "dessert sweet mithai": /gulab jamun|fruit custard|rasmalai|chikki|brownie/i,
  "chinese indo-chinese": /fried rice|noodles|manchurian|chilli paneer|kung pao/i,
  "breakfast": /idli|dosa|upma|vada|paratha/i,
  "snack chaat": /puri|dabeli|vada|chaat|kathi roll|pav bhaji/i,
};
const describe = (d: Dish) => `${d.name} ${Object.entries(KINDS).filter(([, re]) => re.test(d.name)).map(([k]) => k).join(" ")}`;
const hasAll = (text: string, wanted: string[]) => { const t = words(text).join(" "); return wanted.every((w) => t.includes(w)); };

export function searchRestaurants(u: User, f: SearchInput) {
  const city = f.city ?? u.city;
  const wanted = words(f.query ?? "");
  const cuisine = f.cuisine?.toLowerCase();
  const avoid = new Set((f.avoid_allergens ?? []).flatMap(normAllergen));
  const found = [], closed_matches: string[] = [], alternatives = new Map<string, ReturnType<typeof publicDish>>();
  for (const r of restaurants.values()) {
    if (r.city.toLowerCase() !== city.toLowerCase()) continue;
    if (r.rating < (f.min_rating ?? 0)) continue;
    const named = wanted.length > 0 && hasAll(`${r.name} ${r.cuisine}`, wanted);
    const suitable = menus.get(r.id)!.map((d) => publicDish(u, r, d)).filter((d) => d.allowed && !d.allergens.some((a) => avoid.has(a))
      && (!f.veg_only || d.veg_type === "veg")
      && d.price <= (f.max_price ?? Infinity) && d.rating >= (f.min_rating ?? 0) && d.eta_minutes <= (f.max_eta_minutes ?? Infinity)
      && d.spice_level >= (f.min_spice ?? 0) && d.spice_level <= (f.max_spice ?? 5));
    if (r.is_open) for (const d of suitable) {
      const kind = d.name.replace(/ \(.*/, "");
      if (d.rating > (alternatives.get(kind)?.rating ?? 0)) alternatives.set(kind, d);
    }
    if (cuisine && !r.cuisine.toLowerCase().includes(cuisine)) continue;
    const matching = suitable.filter((d) => named || hasAll(describe(d), wanted));
    if (!matching.length) continue;
    if (!r.is_open && !f.include_closed) { closed_matches.push(r.name); continue; }
    matching.sort((a, b) => b.rating - a.rating || a.price - b.price);
    found.push({ ...publicRestaurant(u, r), min_eta_minutes: Math.min(...matching.map((d) => d.eta_minutes)),
      matching_dishes: matching.slice(0, 5).map(({ allowed, blocked_reason, restaurant_id, ...d }) => d) });
  }
  found.sort((a, b) => b.rating - a.rating || a.min_eta_minutes - b.min_eta_minutes);
  return { city, count: found.length, restaurants: found.slice(0, f.limit ?? 8), closed_matches,
    // Nothing matched the words: show what the same filters do allow, so the caller needn't guess dish names.
    alternatives: found.length ? [] : [...alternatives.values()].sort((a, b) => b.rating - a.rating).slice(0, 12)
      .map((d) => ({ dish_id: d.id, name: d.name, restaurant_id: d.restaurant_id, restaurant: restaurants.get(d.restaurant_id)!.name,
        price: d.price, spice_level: d.spice_level, eta_minutes: d.eta_minutes })),
    note: "Only dishes that fit the user's diet and allergens are listed. closed_matches would match but cannot take orders now. alternatives can differ in dish or cuisine but respect the other filters." };
}

export function getMenu(u: User, restaurantId: string) {
  const r = restaurants.get(restaurantId) ?? fail("NOT_FOUND", `Restaurant ${restaurantId} not found`);
  return { restaurant: publicRestaurant(u, r), dishes: menus.get(r.id)!.map((d) => publicDish(u, r, d)) };
}

// ---------- cart ----------
/** A guest in a group order works on the host's cart; everyone else on their own. */
const cartOwner = (u: User) => u.group?.host_id ?? u.id;

export async function viewCart(u: User, run: Query = q) {
  const rows = await run(`SELECT l.dish_id, l.qty, l.added_by, p.name, p.diet, p.allergens FROM cart_lines l JOIN users p ON p.id=l.added_by
    WHERE l.owner_id=$1 ORDER BY l.added_by, l.dish_id`, [cartOwner(u)]);
  if (!rows.length) return { restaurant: null, items: [], total: 0, eta_minutes: 0, warnings: [] as string[] };
  const lines = rows.map((r) => ({ d: dishes.get(r.dish_id)!, qty: r.qty as number, by: r }));
  const r = restaurants.get(lines[0].d.restaurant_id)!;
  const shared = rows.some((x) => x.added_by !== u.id);
  const items = lines.map(({ d, qty, by }) => ({ dish_id: d.id, name: d.name, price: d.price, quantity: qty, line_total: d.price * qty,
    veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens,
    ...(shared && { yours: by.added_by === u.id, added_by: (by.name as string) || (by.added_by === cartOwner(u) ? "Host" : "Guest") }) }));
  const total = items.reduce((s, i) => s + i.line_total, 0);
  const warnings: string[] = [];
  if (!r.is_open) warnings.push(`${r.name} is closed and cannot take orders`);
  if (r.city !== u.city) warnings.push(`${r.name} is in ${r.city}, but your address is in ${u.city}`);
  if (total > u.budget && !shared) warnings.push(`Total ₹${total} is above your default budget of ₹${u.budget}`);
  if (total > HIGH_VALUE_LIMIT) warnings.push(`Total ₹${total} is above ₹${HIGH_VALUE_LIMIT}, so it needs a second confirmation`);
  return { restaurant: { id: r.id, name: r.name, is_open: r.is_open }, items, total,
    eta_minutes: Math.max(...lines.map((l) => l.d.prep_minutes)) + travelMinutes(u, r), warnings };
}

/** Serialises changes to one cart, so an order can't race an edit by the host or a guest. */
export const lockCart = (run: Query, ownerId: number) => run("SELECT id FROM users WHERE id=$1 FOR UPDATE", [ownerId]);
export const invalidatePreviews = (run: Query, ownerId: number) =>
  run("UPDATE confirmations SET cart_hash='' WHERE user_id=$1 AND NOT used AND expires_at>$2 AND cart_hash<>''",
    [ownerId, Date.now()]);

async function openCart(run: Query, u: User) {
  await lockCart(run, cartOwner(u));
  const [current] = await run("SELECT diet, allergens, budget, city, address, lat, lng, group_host FROM users WHERE id=$1 FOR UPDATE", [u.id]);
  if (current.group_host !== (u.group?.host_id ?? null))
    fail("GROUP_ENDED", "This cart's group membership changed or ended. Reload the cart and try again.");
  const { group_host, ...profile } = current;
  if (!u.group) return { ...u, ...profile } as User;
  const [delivery] = await run("SELECT city, lat, lng FROM users WHERE id=$1", [group_host]);
  return { ...u, ...profile, ...delivery, address: u.address } as User;
}

export function addToCart(u: User, dishId: string, quantity = 1,
  { set = false, replaceCart = false, avoidAllergens = [] as string[] } = {}) {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_QTY) fail("BAD_QUANTITY", `Quantity must be 0-${MAX_QTY}`);
  const d = dishes.get(dishId) ?? fail("NOT_FOUND", `Dish ${dishId} not found`);
  const r = restaurants.get(d.restaurant_id)!;
  const owner = cartOwner(u);
  return tx(async (run) => {
    const current = await openCart(run, u);
    const cart = await run("SELECT dish_id, qty, added_by FROM cart_lines WHERE owner_id=$1", [owner]);
    const mine = cart.filter((c) => c.added_by === u.id), others = cart.filter((c) => c.added_by !== u.id);
    const next = set ? quantity : (replaceCart ? 0 : mine.find((c) => c.dish_id === d.id)?.qty ?? 0) + quantity;
    if (next > 0) {
      // Check every rule before touching the cart: a rejected dish must leave it as it was.
      const block = dishBlockReason(current, d, avoidAllergens);
      if (block) fail("GUARDRAIL", `Not added: ${block}.`);
      if (!r.is_open) fail("RESTAURANT_CLOSED", `${r.name} is closed right now`);
      if (next > MAX_QTY) fail("BAD_QUANTITY", `At most ${MAX_QTY} of one dish per order`);
      const elsewhere = (c: Row) => dishes.get(c.dish_id)!.restaurant_id !== r.id;
      const fixed = others.find(elsewhere);
      if (fixed) {
        const g = restaurants.get(dishes.get(fixed.dish_id)!.restaurant_id)!;
        fail("GROUP_RESTAURANT", `Others in this group order already chose ${g.name} (${g.id}). Pick from its menu; the cart can't be replaced.`);
      }
      if (!replaceCart && mine.some(elsewhere))
        fail("DIFFERENT_RESTAURANT", "The cart has items from another restaurant. Retry with replace_cart=true to start a new cart.");
    }
    if (replaceCart) await run("DELETE FROM cart_lines WHERE owner_id=$1 AND added_by=$2", [owner, u.id]);
    if (next > 0) await run("INSERT INTO cart_lines VALUES ($1,$2,$3,$4) ON CONFLICT (owner_id, added_by, dish_id) DO UPDATE SET qty=EXCLUDED.qty", [owner, u.id, d.id, next]);
    else await run("DELETE FROM cart_lines WHERE owner_id=$1 AND added_by=$2 AND dish_id=$3", [owner, u.id, d.id]);
    const previous = mine.find((line) => line.dish_id === d.id)?.qty ?? 0;
    if (previous !== next || (replaceCart && mine.some((line) => line.dish_id !== d.id))) await invalidatePreviews(run, owner);
    return viewCart(current, run);
  });
}

/** Removes the user's own dishes; guests' dishes are theirs to remove. */
export async function clearCart(u: User) {
  return tx(async (run) => {
    const current = await openCart(run, u);
    const removed = await run("DELETE FROM cart_lines WHERE owner_id=$1 AND added_by=$2 RETURNING dish_id", [cartOwner(u), u.id]);
    if (removed.length) await invalidatePreviews(run, cartOwner(u));
    return viewCart(current, run);
  });
}

// ---------- orders ----------
type Cart = Awaited<ReturnType<typeof viewCart>>;
const cartHash = (cart: Cart, u: User) =>
  createHash("sha256").update(JSON.stringify([cart.items.map((i) => [i.dish_id, i.quantity, i.price, i.added_by]), u.address, u.lat, u.lng])).digest("hex");

/** Re-checks every line: the profile may have changed since the items were added. */
async function validCart(u: User, run: Query, avoidAllergens: string[] = []) {
  if (u.group) fail("HOST_ONLY", "Only the host of this group order can preview or place it");
  const cart = await viewCart(u, run);
  if (!cart.restaurant) return fail("EMPTY_CART", "Cart is empty");
  if (!cart.restaurant.is_open) fail("RESTAURANT_CLOSED", `${cart.restaurant.name} is closed right now`);
  if (restaurants.get(cart.restaurant.id)!.city !== u.city)
    fail("WRONG_CITY", "Choose a restaurant in the delivery address's city");
  const people = await run("SELECT l.dish_id, l.added_by, p.diet, p.allergens FROM cart_lines l JOIN users p ON p.id=l.added_by WHERE l.owner_id=$1 FOR SHARE OF p", [u.id]);
  for (const p of people) {
    const block = dishBlockReason({ diet: p.diet, allergens: p.allergens }, dishes.get(p.dish_id)!,
      p.added_by === u.id ? avoidAllergens : []);
    if (block) fail("GUARDRAIL", `${block}. Remove it before ordering.`);
  }
  return { ...cart, restaurant: cart.restaurant };
}

export async function previewOrder(user: User, maxTotal?: number, avoidAllergens: string[] = []) {
  return tx(async (run) => {
    const u = await openCart(run, user);
    const cart = await validCart(u, run, avoidAllergens);
    if (maxTotal !== undefined && cart.total > maxTotal)
      fail("OVER_BUDGET", `Cart total ₹${cart.total} exceeds the maximum of ₹${maxTotal}. Reduce the cart and preview it again.`);
    const id = `cnf_${randomBytes(16).toString("base64url")}`;
    const expires = Date.now() + CONFIRMATION_TTL_MS;
    await run("INSERT INTO confirmations (id, user_id, cart_hash, total, expires_at) VALUES ($1,$2,$3,$4,$5)",
      [id, u.id, cartHash(cart, u), cart.total, expires]);
    return { confirmation_id: id, expires_at: new Date(expires).toISOString(), ...cart, delivery_address: u.address,
      requires_high_value_confirmation: cart.total > HIGH_VALUE_LIMIT,
      instructions: "Show this preview to the user and call place_order only after they explicitly say yes." };
  });
}

export async function placeOrder(user: User, confirmationId: string, confirmHighValue = false, avoidAllergens: string[] = []) {
  const outcome = await tx(async (run) => {
    const u = await openCart(run, user);
    const [c] = await run("SELECT * FROM confirmations WHERE id=$1 AND user_id=$2", [confirmationId, u.id]);
    if (!c) fail("INVALID_CONFIRMATION", "Unknown confirmation_id; call preview_order first");
    if (c.used) fail("INVALID_CONFIRMATION", "confirmation_id already used; call preview_order again");
    if (Date.now() > Number(c.expires_at)) fail("EXPIRED_CONFIRMATION", "confirmation_id expired; call preview_order again");
    const cart = await validCart(u, run, avoidAllergens);
    if (cartHash(cart, u) !== c.cart_hash) fail("CART_CHANGED", "Cart changed since the preview; call preview_order again");
    if (cart.total > HIGH_VALUE_LIMIT && (!c.high_value_requested || !confirmHighValue)) {
      if (!c.high_value_requested) await run("UPDATE confirmations SET high_value_requested=TRUE WHERE id=$1", [c.id]);
      return { highValueTotal: cart.total };
    }
    const id = `ORD-${randomBytes(5).toString("hex").toUpperCase()}`;
    const prep = Math.max(...cart.items.map((i) => dishes.get(i.dish_id)!.prep_minutes));
    await run("UPDATE confirmations SET used=TRUE WHERE id=$1", [c.id]);
    await run("INSERT INTO orders VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [id, u.id, cart.restaurant.id, JSON.stringify(cart.items), cart.total, cart.eta_minutes, prep, u.address, Date.now()]);
    await run("DELETE FROM cart_lines WHERE owner_id=$1", [u.id]);
    await invalidatePreviews(run, u.id);
    await run("UPDATE users SET group_host=NULL WHERE group_host=$1", [u.id]); // a placed order ends the group
    await run("DELETE FROM groups WHERE host_id=$1", [u.id]);
    return { order: await trackOrder(u, id, run) };
  });
  return outcome.order ?? fail("HIGH_VALUE_CONFIRMATION_REQUIRED",
    `Total ₹${outcome.highValueTotal} is above ₹${HIGH_VALUE_LIMIT}; ask the user again, then pass confirm_high_value=true`);
}

export const STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
type Status = (typeof STATUSES)[number] | "CANCELLED";
/** Simulator: status is a pure function of elapsed time, so it survives restarts and needs no worker. */
function statusOf(o: Row): Status {
  if (o.cancelled_at) return "CANCELLED";
  const minutes = (Date.now() - Number(o.placed_at)) / SIM_MINUTE_MS;
  if (minutes >= o.eta_minutes) return "DELIVERED";
  if (minutes >= 2 + o.prep_minutes) return "OUT_FOR_DELIVERY";
  if (minutes >= 2) return "PREPARING";
  return minutes >= 1 ? "ACCEPTED" : "PLACED";
}
const canCancel = (s: Status) => s === "PLACED" || s === "ACCEPTED" || s === "PREPARING";

function publicOrder(o: Row) {
  const status = statusOf(o);
  const left = Math.ceil(o.eta_minutes - (Date.now() - Number(o.placed_at)) / SIM_MINUTE_MS);
  return { order_id: o.id as string, status, restaurant: restaurants.get(o.restaurant_id)!.name, items: o.items as Cart["items"], total: o.total as number,
    delivery_address: o.address as string, placed_at: new Date(Number(o.placed_at)).toISOString(),
    eta_minutes_remaining: status === "CANCELLED" ? 0 : Math.max(0, left), can_cancel: canCancel(status) };
}

export async function trackOrder(u: User, orderId?: string, run: Query = q) {
  const [o] = orderId
    ? await run("SELECT * FROM orders WHERE id=$1 AND user_id=$2", [orderId, u.id])
    : await run("SELECT * FROM orders WHERE user_id=$1 ORDER BY placed_at DESC LIMIT 1", [u.id]);
  return publicOrder(o ?? fail("NOT_FOUND", orderId ? `Order ${orderId} not found` : "You have no orders yet"));
}

export async function cancelOrder(u: User, orderId: string) {
  const o = await trackOrder(u, orderId);
  if (o.status === "CANCELLED") fail("ALREADY_CANCELLED", "Order is already cancelled");
  if (!o.can_cancel) fail("TOO_LATE", `Order is ${o.status} and can no longer be cancelled`);
  await q("UPDATE orders SET cancelled_at=$3 WHERE id=$1 AND user_id=$2", [orderId, u.id, Date.now()]);
  return trackOrder(u, orderId);
}

export const pastOrders = async (u: User, limit = 5) =>
  (await q("SELECT * FROM orders WHERE user_id=$1 ORDER BY placed_at DESC LIMIT $2", [u.id, limit])).map(publicOrder);

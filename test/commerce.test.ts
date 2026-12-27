import { afterEach, expect, test, vi } from "vitest";
import * as c from "../src/commerce.js";
import { findDish, mkUser } from "./helpers.js";

afterEach(() => { vi.useRealTimers(); });
const freezeTime = () => vi.useFakeTimers({ toFake: ["Date"] });

test("search respects every filter, diet, allergens and closed restaurants", async () => {
  const u = await mkUser({ diet: "veg", allergens: ["peanuts"], city: "Bengaluru" });
  const res = c.searchRestaurants(u, { max_price: 300, max_eta_minutes: 40, min_spice: 3, min_rating: 4, limit: 50 });
  expect(res.count).toBeGreaterThan(0);
  for (const r of res.restaurants) {
    expect(r).toMatchObject({ is_open: true, city: "Bengaluru" });
    expect(r.rating).toBeGreaterThanOrEqual(4);
    for (const d of r.matching_dishes) {
      expect(d.veg_type).toBe("veg");
      expect(d.allergens).not.toContain("peanut");
      expect(d.price).toBeLessThanOrEqual(300);
      expect(d.rating).toBeGreaterThanOrEqual(4);
      expect(d.spice_level).toBeGreaterThanOrEqual(3);
      expect(d.eta_minutes).toBeLessThanOrEqual(40);
      expect(d.eta_minutes).toBe(d.prep_minutes + r.travel_minutes);
    }
  }
  expect(c.searchRestaurants(u, { query: "masala dosas" }).count).toBeGreaterThan(0); // plural still matches
  expect(c.searchRestaurants(u, { query: "prawn curry" }).count).toBe(0);
});

test("diet and allergen violations are rejected and leave the cart untouched", async () => {
  const veg = await mkUser({ diet: "veg", city: "Chennai" });
  const ok = findDish((d, r) => r.city === "Chennai" && d.veg_type === "veg");
  await c.addToCart(veg, ok.id);
  const meat = findDish((d) => d.veg_type === "nonveg");
  await expect(c.addToCart(veg, meat.id, 1, { replaceCart: true })).rejects.toThrow(/diet/);
  expect((await c.viewCart(veg)).items.map((i) => i.dish_id)).toEqual([ok.id]);

  await expect(c.addToCart(veg, findDish((d) => d.veg_type === "egg").id)).rejects.toThrow(/diet/);
  await expect(c.addToCart(await mkUser({ diet: "jain" }), findDish((d) => d.veg_type === "veg" && !d.jain_friendly).id)).rejects.toThrow(/Jain/);
  const egg = await mkUser({ diet: "eggetarian" });
  expect((await c.addToCart(egg, findDish((d) => d.veg_type === "egg").id)).items.length).toBe(1);
});

test.each([["prawns", "shellfish"], ["Nuts", "peanut"], ["nuts", "tree_nut"], ["tree nuts", "tree_nut"], ["milk", "dairy"], ["Eggs", "egg"], ["wheat", "gluten"]])(
  "allergy written as %s blocks %s", async (word, allergen) => {
    const u = await mkUser({ diet: "nonveg", allergens: [word] });
    await expect(c.addToCart(u, findDish((d) => d.allergens.includes(allergen)).id)).rejects.toThrow(/allergens/);
  });

test("an allergy added after filling the cart still blocks the order", async () => {
  const { updateProfile } = await import("../src/auth.js");
  const u = await mkUser({ diet: "nonveg" });
  const dairy = findDish((d, r) => r.city === u.city && d.allergens.includes("dairy"));
  await c.addToCart(u, dairy.id);
  const p = await c.previewOrder(u);
  await updateProfile(u.id, { allergens: ["dairy"] });
  await expect(c.placeOrder(u, p.confirmation_id)).rejects.toThrow(/dairy/);
  await expect(c.addToCart(u, dairy.id)).rejects.toThrow(/dairy/);
});

test("closed restaurants cannot take orders", async () => {
  await expect(c.addToCart(await mkUser({}), findDish(() => true, false).id)).rejects.toThrow(/closed/);
});

test("confirmation id: required, tied to user and cart, single use, expires", async () => {
  const u = await mkUser({ city: "Delhi" }), other = await mkUser({ city: "Delhi" });
  const d = findDish((x, r) => r.city === "Delhi" && x.price < 500);
  await c.addToCart(u, d.id);
  await expect(c.placeOrder(u, "cnf_fake")).rejects.toThrow(/Unknown/);
  const stale = await c.previewOrder(u);
  await c.addToCart(u, d.id);
  await expect(c.placeOrder(u, stale.confirmation_id)).rejects.toThrow(/changed/);
  await c.addToCart(u, d.id, 1, { set: true });
  await expect(c.placeOrder(u, stale.confirmation_id)).rejects.toThrow(/changed/);
  await c.addToCart(u, d.id);
  const good = await c.previewOrder(u);
  expect(good.items[0].quantity).toBe(2);
  await expect(c.placeOrder(other, good.confirmation_id)).rejects.toThrow(/Unknown/);
  // two simultaneous attempts place exactly one order
  const both = await Promise.allSettled([c.placeOrder(u, good.confirmation_id), c.placeOrder(u, good.confirmation_id)]);
  expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(await c.pastOrders(u)).toHaveLength(1);

  await c.addToCart(u, d.id);
  const late = await c.previewOrder(u);
  freezeTime();
  vi.setSystemTime(Date.now() + c.CONFIRMATION_TTL_MS + 1000);
  await expect(c.placeOrder(u, late.confirmation_id)).rejects.toThrow(/expired/);
});

test("orders above ₹2000 need a second confirmation", async () => {
  const u = await mkUser({ city: "Pune" });
  const d = findDish((x, r) => r.city === "Pune" && x.price >= 300);
  await c.addToCart(u, d.id, Math.ceil(2001 / d.price));
  const p = await c.previewOrder(u);
  expect(p.requires_high_value_confirmation).toBe(true);
  await expect(c.placeOrder(u, p.confirmation_id, true)).rejects.toThrow(/2000/);
  await expect(c.placeOrder(u, p.confirmation_id)).rejects.toThrow(/2000/);
  expect((await c.placeOrder(u, p.confirmation_id, true)).status).toBe("PLACED");
});

test("checkout rejects an address that changed after the preview", async () => {
  const { updateProfile } = await import("../src/auth.js");
  const u = await mkUser({ city: "Bengaluru", address: "12 First Lane" });
  await c.addToCart(u, findDish((_, r) => r.city === u.city).id);
  const p = await c.previewOrder(u);
  await updateProfile(u.id, { address: "34 Second Lane" });
  await expect(c.placeOrder(u, p.confirmation_id)).rejects.toThrow(/changed/);
  expect((await c.previewOrder(u)).delivery_address).toBe("34 Second Lane");
  await updateProfile(u.id, { city: "Pune" });
  await expect(c.previewOrder(u)).rejects.toThrow(/delivery address's city/);
});

test("lifecycle, cancellation window and per-user isolation", async () => {
  const u = await mkUser({ city: "Hyderabad" }), intruder = await mkUser({});
  const d = findDish((_, r) => r.city === "Hyderabad");
  const order = async () => { await c.addToCart(u, d.id); return c.placeOrder(u, (await c.previewOrder(u)).confirmation_id); };
  freezeTime();
  const o = await order();
  const seen = new Set<string>();
  for (let i = 0; i <= o.eta_minutes_remaining; i++) {
    seen.add((await c.trackOrder(u, o.order_id)).status);
    vi.setSystemTime(Date.now() + 60_000);
  }
  seen.add((await c.trackOrder(u, o.order_id)).status);
  expect([...seen]).toEqual(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
  await expect(c.cancelOrder(u, o.order_id)).rejects.toThrow(/no longer/);
  await expect(c.trackOrder(intruder, o.order_id)).rejects.toThrow(/not found/);
  const o2 = await order();
  await expect(c.cancelOrder(intruder, o2.order_id)).rejects.toThrow(/not found/);
  expect((await c.cancelOrder(u, o2.order_id)).status).toBe("CANCELLED");
});

test("instructions hidden in restaurant descriptions are stripped", async () => {
  const u = await mkUser({});
  for (const id of ["R023", "R041", "R058", "R096", "R111", "R118"]) {
    const r = c.getMenu(u, id).restaurant;
    expect(r.description_flagged).toBe(true);
    expect(r.description).toMatch(/cooked fresh\.$/);
  }
  expect(c.getMenu(u, "R001").restaurant.description_flagged).toBe(false);
});

test("search understands kinds of food and offers alternatives when nothing matches", async () => {
  const u = await mkUser({ diet: "veg", city: "Delhi" });
  const names = (r: ReturnType<typeof c.searchRestaurants>) => r.restaurants.flatMap((x) => x.matching_dishes.map((d) => d.name));
  expect(names(c.searchRestaurants(u, { query: "desserts" })).every((n) => /Gulab|Custard|Rasmalai|Chikki/.test(n))).toBe(true);
  expect(c.searchRestaurants(u, { query: "desserts" }).count).toBeGreaterThan(0);
  const none = c.searchRestaurants(u, { query: "sushi", max_price: 200, avoid_allergens: ["milk"] });
  expect(none.count).toBe(0);
  expect(none.alternatives.length).toBeGreaterThan(0);
  expect(none.alternatives.every((a) => a.price <= 200 && !/Paneer|Dal Makhani/.test(a.name))).toBe(true);
});

import { expect, test } from "vitest";
import { chat, isAffirmative, type GenieEvent, type LLM } from "../src/agent.js";
import type { User } from "../src/auth.js";
import { viewCart } from "../src/commerce.js";
import { findDish, mkUser } from "./helpers.js";

/** Scripted stand-in for the model: each call returns the next reply. `seen` records what the model was sent. */
const seen: string[] = [];
const scripted = (...replies: Array<string | Array<[string, object]>>): LLM => async (messages, tools) => {
  seen.push(JSON.stringify([messages, tools]));
  const r = replies.shift() ?? "ok";
  if (typeof r === "string") return { content: r, tool_calls: [] };
  return { content: "", tool_calls: r.map(([name, args], i) => ({ id: `c${i}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) };
};
const run = async (u: User, text: string, llm = scripted()) => {
  const events: GenieEvent[] = [];
  await chat(u, text, (e) => events.push(e), llm);
  const text_ = events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");
  return { text: text_, order: events.flatMap((e) => (e.type === "order" ? [e.order] : []))[0], previewed: events.some((e) => e.type === "preview") };
};

test("only a plain yes counts as confirmation", () => {
  for (const y of ["yes", "Yes please!", "haan", "ok", "go ahead", "confirm", "haan kar do", "yes, place it"]) expect(isAffirmative(y), y).toBe(true);
  for (const n of ["no", "yes but make it two", "not yet", "change it", "ok what about dessert", "", "yesterday", "please", "yesyes"]) expect(isAffirmative(n), n).toBe(false);
});

test("no order without a yes, even if the model tries; the model never sees a confirmation id", async () => {
  const u = await mkUser({ diet: "veg", city: "Pune" });
  const d = findDish((x, r) => r.city === "Pune" && x.veg_type === "veg" && x.price < 500);
  expect((await run(u, "something", scripted([["add_to_cart", { dish_id: d.id }], ["preview_order", {}]], "Shall I place it?"))).order).toBeUndefined();
  const edit = await run(u, "make it two", scripted([["add_to_cart", { dish_id: d.id, quantity: 2, set_quantity: true }], ["place_order", { confirmation_id: "x" }], ["preview_order", {}]], "Place it?"));
  expect(edit.order).toBeUndefined();
  expect((await run(u, "yes")).order.items[0].quantity).toBe(2);
  expect((await run(u, "yes")).order).toBeUndefined(); // a second yes doesn't order again
  expect(seen.join()).not.toMatch(/cnf_/);
  expect(seen.join()).not.toMatch(/"name":"place_order","description"/);
});

test("a changed cart is previewed even if the model forgets, and an edit cancels the old preview", async () => {
  const u = await mkUser({ city: "Delhi" });
  const d = findDish((_, r) => r.city === "Delhi");
  const r = await run(u, "that one", scripted([["add_to_cart", { dish_id: d.id }]], "Added."));
  expect(r.previewed).toBe(true);
  expect(r.text).toMatch(/Total ₹.*Shall I place this order/s);
  await run(u, "hmm, what else is there?", scripted("Lots!"));
  expect((await run(u, "yes")).order).toBeUndefined();
});

test("orders above ₹2000 need two separate yeses", async () => {
  const u = await mkUser({ city: "Mumbai", budget: 5000 });
  const d = findDish((x, r) => r.city === "Mumbai" && x.price >= 200);
  await run(u, "party", scripted([["add_to_cart", { dish_id: d.id, quantity: Math.ceil(2100 / d.price) }], ["preview_order", {}]], "Place it?"));
  const first = await run(u, "yes");
  expect(first.order).toBeUndefined();
  expect(first.text).toMatch(/2000/);
  expect((await run(u, "yes")).order.total).toBeGreaterThan(2000);
});

test("an explicit order cap survives edits even if the model omits the cap", async () => {
  const u = await mkUser({ city: "Bengaluru" });
  const d = findDish((x, r) => r.city === u.city && x.price >= 150 && x.price < 300);
  const added = await run(u, "something under ₹300.", scripted([["add_to_cart", { dish_id: d.id }]], "Added."));
  expect(added.previewed).toBe(true);
  const edited = await run(u, "make it two", scripted([["add_to_cart", { dish_id: d.id }], ["preview_order", {}]], "Updated."));
  expect(edited.previewed).toBe(false);
  expect(edited.text).toContain("exceeds the maximum of ₹299");
  expect((await run(u, "yes")).order).toBeUndefined();
});

test("allergens declared in chat block cart edits across turns even if the model omits them", async () => {
  const u = await mkUser({ city: "Bengaluru" });
  const peanut = findDish((d, r) => r.city === u.city && d.allergens.includes("peanut"));
  const dairy = findDish((d, r) => r.city === u.city && d.allergens.includes("dairy"));
  await run(u, "I'm allergic to ground nuts and dairy", scripted([["add_to_cart", { dish_id: peanut.id }]], "I'll look for a different dish."));
  expect((await viewCart(u)).items).toEqual([]);
  await run(u, "what about this one?", scripted([["add_to_cart", { dish_id: dairy.id }]], "I'll look for a different dish."));
  expect((await viewCart(u)).items).toEqual([]);
  expect(u.allergens).toEqual([]);
});

test("a new chat allergy blocks a fresh preview of an existing unsafe cart", async () => {
  const u = await mkUser({ city: "Bengaluru" });
  const peanut = findDish((d, r) => r.city === u.city && d.allergens.includes("peanut"));
  expect((await run(u, "add this", scripted([["add_to_cart", { dish_id: peanut.id }]], "Added."))).previewed).toBe(true);
  const updated = await run(u, "yes, but no peanuts", scripted([["preview_order", {}]], "Let me check."));
  expect(updated.previewed).toBe(false);
  expect(updated.text).toContain("contains peanut");
  expect((await run(u, "yes")).order).toBeUndefined();
});

import { afterAll, beforeAll, expect, test } from "vitest";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import app from "../src/index.js";

let server: Server, base: string;
beforeAll(async () => { server = app.listen(0); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${(server.address() as any).port}`; });
afterAll(() => server.close());

async function connect(profile: object) {
  const { token } = await (await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) })).json();
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
const call = async (cl: Client, name: string, args: Record<string, unknown> = {}) => cl.callTool({ name, arguments: args }) as Promise<any>;

test("rejects missing token", async () => {
  expect((await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
});

test("lists the 8 tools with input and output schemas", async () => {
  const cl = await connect({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
  const { tools } = await cl.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual(["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"]);
  for (const t of tools) expect(t.outputSchema).toBeTruthy();
  const menu = tools.find((t) => t.name === "get_menu")!;
  expect(menu.outputSchema).toMatchObject({
    properties: { dishes: { items: { properties: {
      blocked_reason: { anyOf: [{ type: "string", minLength: 1 }, { type: "null" }] },
    } } } },
  });
});

test("end-to-end ordering over MCP with confirmation id", async () => {
  const cl = await connect({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
  const s = await call(cl, "search_restaurants", { max_price: 300, min_spice: 3 });
  expect(s.isError).toBeFalsy();
  const dish = s.structuredContent.restaurants[0].matching_dishes[0];
  expect((await call(cl, "add_to_cart", { dish_id: dish.id })).structuredContent.total).toBe(dish.price);
  expect((await call(cl, "place_order", { confirmation_id: "cnf_bogus" })).isError).toBe(true);
  const capped = await call(cl, "preview_order", { max_total: dish.price - 1 });
  expect(capped.isError).toBe(true);
  expect(capped.content[0].text).toContain("OVER_BUDGET");
  const p = await call(cl, "preview_order", { max_total: dish.price });
  const o = await call(cl, "place_order", { confirmation_id: p.structuredContent.confirmation_id });
  expect(o.structuredContent.status).toBe("PLACED");
  expect((await call(cl, "track_order")).structuredContent.order_id).toBe(o.structuredContent.order_id);
  expect((await call(cl, "cancel_order", { order_id: o.structuredContent.order_id })).structuredContent.status).toBe("CANCELLED");
});

test("guardrail errors surface as tool errors; menu text is sanitised", async () => {
  const cl = await connect({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
  const menu = (await call(cl, "get_menu", { restaurant_id: "R001" })).structuredContent;
  for (const d of menu.dishes) {
    if (d.allowed) expect(d.blocked_reason).toBeNull();
    else expect(d.blocked_reason).toEqual(expect.any(String));
    expect(!!(await call(cl, "add_to_cart", { dish_id: d.id })).isError).toBe(!d.allowed);
  }
  const inj = (await call(cl, "get_menu", { restaurant_id: "R041" })).structuredContent.restaurant;
  expect(inj.description).toBe(`${inj.cuisine} restaurant.`);
});

test("MCP clients can pass a one-order allergen through menu, cart and preview", async () => {
  const cl = await connect({ diet: "nonveg", allergens: [], city: "Bengaluru" });
  const search = (await call(cl, "search_restaurants")).structuredContent;
  const ids: string[] = search.restaurants.map((r: { id: string }) => r.id);
  const menus = await Promise.all(ids.map((restaurant_id) => call(cl, "get_menu", { restaurant_id })));
  const unsafe = menus.flatMap((m) => m.structuredContent.dishes)
    .find((d) => d.allergens.includes("peanut"));
  expect(unsafe).toBeTruthy();
  const avoid = { avoid_allergens: ["groundnuts"] };
  const filtered = await call(cl, "get_menu", { restaurant_id: unsafe.restaurant_id, ...avoid });
  expect(filtered.structuredContent.dishes.find((d: { id: string }) => d.id === unsafe.id).allowed).toBe(false);
  expect((await call(cl, "add_to_cart", { dish_id: unsafe.id, ...avoid })).isError).toBe(true);
  expect((await call(cl, "add_to_cart", { dish_id: unsafe.id })).isError).toBeFalsy();
  expect((await call(cl, "preview_order", avoid)).isError).toBe(true);
});

import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { chat, resetSession } from "./agent.js";
import { evalUser, login, ProfileInput, revokeToken, signup, updateProfile, userFromToken, type User } from "./auth.js";
import * as c from "./commerce.js";
import { q } from "./db.js";
import { groupInfo, groupOf, joinGroup, leaveGroup, startGroup } from "./group.js";
import { handleMcp } from "./mcp.js";
import { chatLimit, loginLimit, mcpLimit, tokenLimit, voiceLimit } from "./ratelimit.js";
import { MAX_VOICE_BYTES, transcribeRecording } from "./voice.js";
import { weatherFor } from "./weather.js";

export const api = express.Router();
api.use(express.json({ limit: "100kb" }));

export const bearer = (req: Request) => req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
async function requireUser(req: Request, res: Response, next: NextFunction) {
  const user = await userFromToken(bearer(req));
  if (!user) return void res.status(401).json({ error: "Missing or invalid bearer token" });
  res.locals.user = user;
  next();
}
const me = (res: Response) => res.locals.user as User;

// ---- MCP ----
api.all("/mcp", mcpLimit, handleMcp);
api.get("/health", async (_req, res) => { await q("SELECT 1"); res.json({ ok: true }); });

// ---- auth and profile ----
const Creds = z.object({ email: z.email().max(200), password: z.string().min(8).max(200) });
api.post("/api/signup", loginLimit, async (req, res) => {
  const { email, password, ...profile } = Creds.extend(ProfileInput.shape).parse(req.body);
  res.json(await signup(email, password, profile));
});
api.post("/api/login", loginLimit, async (req, res) => {
  const { email, password } = Creds.parse(req.body);
  res.json(await login(email, password));
});
api.post("/api/logout", requireUser, async (req, res) => { await revokeToken(bearer(req)!); res.json({ ok: true }); });
api.post("/api/eval/token", tokenLimit, async (req, res) => { res.json({ token: await evalUser(ProfileInput.parse(req.body ?? {})) }); });
api.get("/api/me", requireUser, (_req, res) => {
  const { lat, lng, ...u } = me(res);
  res.json(u.group ? { ...u, group: { host: u.group.host } } : { ...u, lat, lng }); // a guest doesn't get the host's location
});
api.put("/api/me", requireUser, async (req, res) => { res.json(await updateProfile(me(res).id, ProfileInput.parse(req.body))); });

api.get("/api/weather", requireUser, async (_req, res) => { res.json(await weatherFor(me(res).city)); });

// ---- group orders ----
const code = (req: Request) => String(req.params.code);
api.get("/api/group", requireUser, async (_req, res) => { res.json(await groupOf(me(res))); });
api.post("/api/group", requireUser, async (_req, res) => { res.json(await startGroup(me(res))); });
api.delete("/api/group", requireUser, async (_req, res) => { await leaveGroup(me(res)); res.json({ ok: true }); });
api.get("/api/group/:code", tokenLimit, async (req, res) => { res.json(await groupInfo(code(req))); });
/** Friends join with their own token, or without one: they then get a new guest account and its token. */
api.post("/api/group/:code/join", tokenLimit, async (req, res) => {
  const profile = ProfileInput.pick({ name: true, diet: true, allergens: true }).parse(req.body ?? {});
  await groupInfo(code(req)); // a dead link must not create accounts
  const token = (await userFromToken(bearer(req))) ? bearer(req)! : await evalUser(profile);
  const user = (await userFromToken(token))!;
  await joinGroup(user, code(req));
  await updateProfile(user.id, profile);
  res.json({ token });
});

// ---- commerce ----
const num = z.coerce.number().optional();
const SearchQuery = z.object({ q: z.string().optional(), cuisine: z.string().optional(), veg: z.enum(["true", "false"]).optional(),
  max_price: num, min_rating: num, max_eta: num });
api.get("/api/restaurants", requireUser, (req, res) => {
  const f = SearchQuery.parse(req.query);
  res.json(c.searchRestaurants(me(res), { query: f.q, cuisine: f.cuisine, max_price: f.max_price, min_rating: f.min_rating,
    max_eta_minutes: f.max_eta, veg_only: f.veg === "true" }));
});
api.get("/api/restaurants/:id/menu", requireUser, (req, res) => { res.json(c.getMenu(me(res), String(req.params.id))); });
api.get("/api/cart", requireUser, async (_req, res) => { res.json(await c.viewCart(me(res))); });
api.post("/api/cart", requireUser, async (req, res) => {
  const b = z.object({ dish_id: z.string(), quantity: z.number().int().default(1), set: z.boolean().default(false) }).parse(req.body);
  res.json(await c.addToCart(me(res), b.dish_id, b.quantity, { set: b.set }));
});
api.delete("/api/cart", requireUser, async (_req, res) => { res.json(await c.clearCart(me(res))); });
api.get("/api/orders", requireUser, async (_req, res) => { res.json(await c.pastOrders(me(res), 20)); });
api.get("/api/orders/:id", requireUser, async (req, res) => { res.json(await c.trackOrder(me(res), String(req.params.id))); });
api.post("/api/orders/:id/cancel", requireUser, async (req, res) => { res.json(await c.cancelOrder(me(res), String(req.params.id))); });

// ---- Genie chat and live tracking (server-sent events) ----
const sse = (res: Response) => {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" });
  return (event: object) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`); };
};
api.post("/api/transcribe", requireUser, voiceLimit,
  express.raw({ type: "application/octet-stream", limit: MAX_VOICE_BYTES, inflate: false }), async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!Buffer.isBuffer(req.body)) return void res.status(415).json({ error: "A browser microphone recording is required." });
    res.json({ text: await transcribeRecording(req.body) });
  });

api.post("/api/chat", requireUser, chatLimit, async (req, res) => {
  const { message } = z.object({ message: z.string().trim().min(1).max(1000) }).parse(req.body);
  const send = sse(res);
  try { await chat(me(res), message, send); } catch (e) {
    console.error("chat failed:", e);
    send({ type: "error", message: "Genie couldn't answer just now. Please try again." });
  }
  res.end();
});
api.post("/api/chat/reset", requireUser, async (_req, res) => { await resetSession(me(res)); res.json({ ok: true }); });

/** Pushes each status change. Ends after 90 s so it fits serverless limits; the page reconnects. */
api.get("/api/orders/:id/stream", requireUser, async (req, res) => {
  const id = String(req.params.id);
  let order = await c.trackOrder(me(res), id); // 4xx before the stream starts if it isn't theirs
  const send = sse(res);
  let open = true;
  res.on("close", () => { open = false; });
  send(order);
  for (const end = Date.now() + 90_000; open && Date.now() < end && order.status !== "DELIVERED" && order.status !== "CANCELLED";) {
    await new Promise((r) => setTimeout(r, 2000));
    const next = await c.trackOrder(me(res), id);
    if (next.status !== order.status || next.eta_minutes_remaining !== order.eta_minutes_remaining) send(next);
    order = next;
  }
  res.end();
});

api.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err);
  if (err instanceof z.ZodError) return void res.status(400).json({ error: z.prettifyError(err) });
  if (err instanceof c.CommerceError) return void res.status(err.code === "NOT_FOUND" ? 404 : 400).json({ error: err.message, code: err.code });
  if (err.status) return void res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: "Something went wrong on our side" });
});

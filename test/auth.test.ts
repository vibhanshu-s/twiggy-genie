import { expect, test } from "vitest";
import request from "supertest";
import app from "../src/index.js";
import { q } from "../src/db.js";

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

test("eval token creates a fresh user with that profile", async () => {
  const profile = { diet: "jain", allergens: ["Peanut"], city: "Mumbai", budget: 400 };
  const a = await request(app).post("/api/eval/token").send(profile);
  const b = await request(app).post("/api/eval/token").send(profile);
  const me = await request(app).get("/api/me").set(auth(a.body.token));
  expect(me.body).toMatchObject({ diet: "jain", allergens: ["peanut"], city: "Mumbai", budget: 400, lat: 19.076 });
  expect(me.body.password_hash).toBeUndefined();
  expect((await request(app).get("/api/me").set(auth(b.body.token))).body.id).not.toBe(me.body.id);
  expect((await request(app).post("/api/eval/token").send({ diet: "keto" })).status).toBe(400);
});

test("signup, login, logout and expiry", async () => {
  const s = await request(app).post("/api/signup").send({ email: "a@b.co", password: "secret123", diet: "veg" });
  expect(s.body.user.diet).toBe("veg");
  expect((await request(app).post("/api/signup").send({ email: "A@b.co", password: "secret123" })).status).toBe(409);
  expect((await request(app).post("/api/login").send({ email: "a@b.co", password: "wrongpass" })).status).toBe(401);
  expect((await request(app).post("/api/login").send({ email: "no@b.co", password: "wrongpass" })).status).toBe(401);
  const { token } = (await request(app).post("/api/login").send({ email: "a@b.co", password: "secret123" })).body;
  expect((await q("SELECT 1 FROM tokens WHERE token_hash=$1", [token])).length).toBe(0); // only the hash is stored
  await request(app).post("/api/logout").set(auth(token));
  expect((await request(app).get("/api/me").set(auth(token))).status).toBe(401);
  await q("UPDATE tokens SET expires_at=0");
  expect((await request(app).get("/api/me").set(auth(s.body.token))).status).toBe(401);
  expect((await request(app).get("/api/me")).status).toBe(401);
});

test("changing city moves the default address; a custom address is kept", async () => {
  const { token } = (await request(app).post("/api/eval/token").send({ city: "Delhi" })).body;
  const put = (body: object) => request(app).put("/api/me").set(auth(token)).send(body);
  expect((await put({ city: "Pune" })).body).toMatchObject({ address: "Pune city centre", lat: 18.5204 });
  expect((await put({ address: "12 FC Road" })).body.address).toBe("12 FC Road");
  expect((await put({ budget: 900 })).body).toMatchObject({ address: "12 FC Road", budget: 900 });
});

test("chat is rate limited, so the model key can't be drained", async () => {
  const { token } = (await request(app).post("/api/eval/token").send({})).body;
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await request(app).post("/api/chat").set(auth(token)).send({ message: "" })).status);
  expect(codes).toEqual([400, 400, 400, 429]); // empty messages never reach the model but still count
});

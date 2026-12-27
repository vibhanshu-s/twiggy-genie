import request from "supertest";
import { test } from "vitest";
import app from "../src/index.js";
import { MAX_VOICE_BYTES } from "../src/voice.js";

test("voice endpoint authenticates users and rejects invalid recordings before inference", async () => {
  const quiet = Buffer.alloc(16_000 * Float32Array.BYTES_PER_ELEMENT);
  const audio = (buffer: Buffer) => request(app).post("/api/transcribe").type("application/octet-stream").send(buffer);
  await audio(quiet).expect(401);

  const { body: { token } } = await request(app).post("/api/eval/token").send({});
  const bearer = `Bearer ${token}`;
  await request(app).post("/api/transcribe").set("Authorization", bearer).send({}).expect(415);
  await audio(Buffer.alloc(MAX_VOICE_BYTES + 4)).set("Authorization", bearer).expect(413);
  await audio(Buffer.alloc(3)).set("Authorization", bearer).expect(400);
  await audio(quiet).set("Authorization", bearer).expect(422);
  quiet.writeFloatLE(NaN);
  await audio(quiet).set("Authorization", bearer).expect(400);
});

import type { NextFunction, Request, Response } from "express";
import { q } from "./db.js";

const env = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;

/** Counts one hit in a fixed window. Stored in Postgres, so it holds across server instances. */
export async function hit(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const [r] = await q(
    `INSERT INTO rate_limits VALUES ($1, $2, 1) ON CONFLICT (key) DO UPDATE SET
       hits = CASE WHEN rate_limits.window_start <= $3 THEN 1 ELSE rate_limits.hits + 1 END,
       window_start = CASE WHEN rate_limits.window_start <= $3 THEN $2 ELSE rate_limits.window_start END
     RETURNING hits, window_start`, [key, now, now - windowMs]);
  return { ok: r.hits <= max, retryAfter: Math.ceil((Number(r.window_start) + windowMs - now) / 1000) };
}

const limit = (rules: (req: Request) => Array<[key: string, max: number, windowMs: number]>, message: string) =>
  async (req: Request, res: Response, next: NextFunction) => {
    for (const [key, max, windowMs] of rules(req)) {
      const r = await hit(key, max, windowMs);
      if (!r.ok) return void res.status(429).set("Retry-After", String(r.retryAfter)).json({ error: message });
    }
    next();
  };

/**
 * Genie spends the LLM key, so it has three caps. Per-IP matters because anyone can mint users with
 * /api/eval/token; the global daily cap is the hard ceiling on spend.
 */
export const chatLimit = limit((req) => [
  [`chat:min:${req.ip}`, env("CHAT_PER_MINUTE", 10), MINUTE],
  [`chat:day:${req.ip}`, env("CHAT_PER_DAY", 100), DAY],
  ["chat:day:all", env("CHAT_PER_DAY_TOTAL", 1000), DAY],
], "Too many messages. Please wait a little and try again.");
export const voiceLimit = limit((req) => [
  [`voice:min:${req.ip}`, env("VOICE_PER_MINUTE", 6), MINUTE],
  ["voice:day:all", env("VOICE_PER_DAY_TOTAL", 300), DAY],
], "Voice transcription has reached its limit. You can still type your message.");
/** MCP calls never touch the LLM key, so these only stop floods. */
export const mcpLimit = limit((req) => [[`mcp:${req.ip}`, env("MCP_PER_MINUTE", 600), MINUTE]], "Too many requests. Slow down.");
export const tokenLimit = limit((req) => [[`token:${req.ip}`, env("TOKENS_PER_MINUTE", 120), MINUTE]], "Too many requests. Slow down.");
export const loginLimit = limit((req) => [[`login:${req.ip}`, env("LOGINS_PER_MINUTE", 10), MINUTE]], "Too many attempts. Wait a minute and try again.");

import { randomBytes } from "node:crypto";
import type { User } from "./auth.js";
import { CommerceError, invalidatePreviews, lockCart } from "./commerce.js";
import { q, tx, type Query } from "./db.js";

/**
 * Group orders: friends join the host's cart through a link. Each dish is checked against the profile of
 * the person who added it (see commerce.ts). Only the host can preview and place the order.
 */
const TTL_MS = 24 * 60 * 60_000;
const MAX_GUESTS = 20;
const fail = (code: string, message: string): never => { throw new CommerceError(code, message); };

const liveGroup = async (code: string, run: Query = q) =>
  (await run("SELECT g.host_id, u.name FROM groups g JOIN users u ON u.id=g.host_id WHERE g.code=$1 AND g.created_at>$2", [code, Date.now() - TTL_MS]))[0]
  ?? fail("NOT_FOUND", "This group link has ended or doesn't exist");

/** What anyone holding the link may see before joining. */
export async function groupInfo(code: string) {
  const g = await liveGroup(code);
  return { host: (g.name as string) ?? "Your friend" };
}

/** The group this user is in right now, or null. */
export async function groupOf(u: User) {
  const [g] = await q("SELECT code FROM groups WHERE host_id=$1 AND created_at>$2", [u.group?.host_id ?? u.id, Date.now() - TTL_MS]);
  if (!g) return null;
  const guests = await q("SELECT name FROM users WHERE group_host=$1 ORDER BY id", [u.group?.host_id ?? u.id]);
  return { code: g.code as string, role: u.group ? "guest" as const : "host" as const, host: u.group?.host ?? u.name ?? "You", guests: guests.map((x) => (x.name as string) ?? "Guest") };
}

export async function startGroup(u: User) {
  if (u.group) fail("IN_GROUP", "Leave the group order you're in first");
  const current = await groupOf(u);
  if (current) return current;
  await endGroup(u.id); // clears an expired one
  await q("INSERT INTO groups VALUES ($1,$2,$3) ON CONFLICT (host_id) DO NOTHING", [randomBytes(9).toString("base64url"), u.id, Date.now()]);
  return groupOf(u);
}

export function joinGroup(u: User, code: string) {
  return tx(async (run) => {
    const { host_id } = await liveGroup(code, run);
    if (host_id === u.id || u.group?.host_id === host_id) return;
    if (u.group || (await run("SELECT 1 FROM groups WHERE host_id=$1 AND created_at>$2", [u.id, Date.now() - TTL_MS])).length)
      fail("IN_GROUP", "Leave the group order you're in first");
    await lockCart(run, host_id);
    await liveGroup(code, run); // the order may have been placed while we waited for the lock
    const [{ n }] = await run("SELECT COUNT(*)::int AS n FROM users WHERE group_host=$1", [host_id]);
    if (n >= MAX_GUESTS) fail("GROUP_FULL", `A group order can have ${MAX_GUESTS} guests`);
    await run("UPDATE users SET group_host=$2 WHERE id=$1", [u.id, host_id]);
  });
}

/** A guest leaves with their dishes. When the host leaves, the group ends and only the host's dishes stay. */
export function leaveGroup(u: User) {
  if (!u.group) return endGroup(u.id);
  const { host_id } = u.group;
  return tx(async (run) => {
    await lockCart(run, host_id);
    const removed = await run("DELETE FROM cart_lines WHERE owner_id=$1 AND added_by=$2 RETURNING dish_id", [host_id, u.id]);
    if (removed.length) await invalidatePreviews(run, host_id);
    await run("UPDATE users SET group_host=NULL WHERE id=$1 AND group_host=$2", [u.id, host_id]);
  });
}
const endGroup = (hostId: number) => tx(async (run) => {
  await lockCart(run, hostId);
  const removed = await run("DELETE FROM cart_lines WHERE owner_id=$1 AND added_by<>$1 RETURNING dish_id", [hostId]);
  if (removed.length) await invalidatePreviews(run, hostId);
  await run("UPDATE users SET group_host=NULL WHERE group_host=$1", [hostId]);
  await run("DELETE FROM groups WHERE host_id=$1", [hostId]);
});

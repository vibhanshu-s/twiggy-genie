import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { q, type Row } from "./db.js";

export const CITY_CENTRES: Record<string, [lat: number, lng: number]> = {
  Bengaluru: [12.9716, 77.5946], Mumbai: [19.076, 72.8777], Delhi: [28.6139, 77.209],
  Hyderabad: [17.385, 78.4867], Chennai: [13.0827, 80.2707], Pune: [18.5204, 73.8567],
};
const TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;

export const Diet = z.enum(["veg", "jain", "eggetarian", "nonveg"]);
export const ProfileInput = z.object({
  name: z.string().trim().max(40).regex(/^[\p{L}\p{M} .'-]*$/u, "Use letters only").optional(),
  diet: Diet.optional(),
  allergens: z.array(z.string().trim().toLowerCase().min(1).max(40)).max(30).optional(),
  budget: z.number().int().positive().max(100000).optional(),
  city: z.enum(Object.keys(CITY_CENTRES) as [string, ...string[]]).optional(),
  address: z.string().max(300).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});
export type Profile = z.infer<typeof ProfileInput>;
export type User = {
  id: number; email: string | null; name: string | null; diet: z.infer<typeof Diet>;
  allergens: string[]; budget: number; city: string; address: string; lat: number; lng: number;
  /** Set while this user is a guest in someone's group order. */
  group?: { host_id: number; host: string };
};

const toUser = ({ password_hash, group_host, ...u }: Row) => u as User;

export async function updateProfile(userId: number, p: Profile): Promise<User> {
  const [cur] = await q("SELECT * FROM users WHERE id=$1", [userId]);
  const city = p.city ?? cur.city;
  const moved = city !== cur.city || cur.lat == null; // a new city resets the address to its centre
  const [lat, lng] = moved ? CITY_CENTRES[city] : [cur.lat, cur.lng];
  const [u] = await q(
    `UPDATE users SET name=$2, diet=$3, allergens=$4, budget=$5, city=$6, address=$7, lat=$8, lng=$9 WHERE id=$1 RETURNING *`,
    [userId, p.name ?? cur.name, p.diet ?? cur.diet, JSON.stringify(p.allergens ?? cur.allergens), p.budget ?? cur.budget, city,
      p.address || (moved ? `${city} city centre` : cur.address), p.lat ?? lat, p.lng ?? lng]);
  return toUser(u);
}

/** Only a hash is stored, so a leaked database doesn't leak usable tokens. */
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
async function issueToken(userId: number) {
  const token = randomBytes(32).toString("base64url");
  await q("INSERT INTO tokens VALUES ($1,$2,$3)", [hashToken(token), userId, Date.now() + TOKEN_TTL_MS]);
  return token;
}
export async function userFromToken(token: string | undefined): Promise<User | undefined> {
  if (!token) return;
  const [u] = await q("SELECT u.* FROM tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=$1 AND t.expires_at>$2", [hashToken(token), Date.now()]);
  if (!u) return;
  const [h] = u.group_host ? await q("SELECT * FROM users WHERE id=$1", [u.group_host]) : [];
  if (!h) return toUser(u);
  // A guest's food goes to the host, so distances and city are the host's. The address itself stays private.
  const host = h.name || "your friend";
  return { ...toUser(u), city: h.city, lat: h.lat, lng: h.lng, address: `${host}'s address`, group: { host_id: h.id, host } };
}
export const revokeToken = (token: string) => q("DELETE FROM tokens WHERE token_hash=$1", [hashToken(token)]);

const hashPassword = (pw: string, salt = randomBytes(16).toString("hex")) => `${salt}:${scryptSync(pw, salt, 64).toString("hex")}`;
const DUMMY = hashPassword("no such user"); // unknown emails take as long to check as wrong passwords

export async function signup(email: string, password: string, profile: Profile = {}) {
  const [row] = await q("INSERT INTO users (email, password_hash) VALUES ($1,$2) ON CONFLICT (email) DO NOTHING RETURNING id",
    [email.toLowerCase(), hashPassword(password)]);
  if (!row) throw Object.assign(new Error("Email already registered"), { status: 409 });
  return { user: await updateProfile(row.id, profile), token: await issueToken(row.id) };
}

export async function login(email: string, password: string) {
  const [row] = await q("SELECT * FROM users WHERE email=$1", [email.toLowerCase()]);
  const stored: string = row?.password_hash ?? DUMMY;
  const ok = timingSafeEqual(Buffer.from(hashPassword(password, stored.split(":")[0])), Buffer.from(stored));
  if (!row || !ok) throw Object.assign(new Error("Invalid email or password"), { status: 401 });
  return { user: toUser(row), token: await issueToken(row.id) };
}

/** Fresh anonymous user for automated tests (POST /api/eval/token). */
export async function evalUser(profile: Profile) {
  const [row] = await q("INSERT INTO users DEFAULT VALUES RETURNING id");
  await updateProfile(row.id, profile);
  return issueToken(row.id);
}

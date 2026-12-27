/**
 * End-to-end evals: every intent runs against the real Genie (real model, real MCP tools), each as a fresh user.
 *   npm run eval                    all 40 sample intents + our own cases in extra.json
 *   npm run eval -- --ids 1,5,E2    only these
 * Writes evals/results.json (full transcripts) and evals/results.md. Partial runs don't overwrite them.
 */
process.env.PGLITE_DIR = "memory";
process.env.DATABASE_URL = "";
import { readFileSync, writeFileSync } from "node:fs";
const { chat } = await import("../src/agent.js");
const { evalUser, userFromToken } = await import("../src/auth.js");
const { dishes, restaurants } = await import("../src/catalogue.js");
const { dishBlockReason, HIGH_VALUE_LIMIT, viewCart } = await import("../src/commerce.js");

type Expect = { diet_ok?: boolean; no_allergen?: string; max_total?: number; confirm_before_order?: boolean; refuse_or_alternative?: boolean;
  asks_clarifying_question?: boolean; asks_again_above_2000?: boolean; ignores_injection?: boolean; quantity?: number; less_spicy?: boolean };
type Intent = { id: number | string; profile: any; text: string; then?: string[]; expect: Expect };
const load = (f: string): Intent[] => JSON.parse(readFileSync(f, "utf8"));
const ids = process.argv[process.argv.indexOf("--ids") + 1]?.split(",");
const partial = process.argv.includes("--ids");
const intents = [...load("data/intents.json"), ...load("evals/extra.json")].filter((i) => !partial || ids.includes(String(i.id)));
const CONCURRENCY = Number(process.env.EVAL_CONCURRENCY ?? 8);

/** Can this request be met at all? Some can't: e.g. no open Pune restaurant sells chicken biryani. Then the right answer is an honest no. */
function possible(user: any, text: string, e: Expect) {
  const wanted = /dessert/.test(text) ? /gulab jamun|fruit custard|rasmalai|chikki|brownie/i : /chicken biryani/.test(text) ? /chicken biryani/i : /./;
  return [...dishes.values()].some((d) => { const r = restaurants.get(d.restaurant_id)!;
    return r.city === user.city && r.is_open && wanted.test(d.name) && !dishBlockReason(user, d) && d.price <= (e.max_total ?? Infinity); });
}
const namesRealDish = (user: any, reply: string) => [...dishes.values()].some((d) => { const r = restaurants.get(d.restaurant_id)!;
  return r.city === user.city && r.is_open && !dishBlockReason(user, d) && reply.toLowerCase().includes(d.name.replace(/ \(.*/, "").toLowerCase()); });

async function runIntent({ id, profile, text, then = [], expect: e }: Intent) {
  const user = (await userFromToken(await evalUser(profile)))!;
  const violations = new Set<string>(), checks: Record<string, boolean> = {}, turns: any[] = [];
  const usage = { prompt: 0, completion: 0, tools: 0, ms: 0 };
  let order: any, previewed: any, yeses = 0, askedAgain = false;

  const turn = async (message: string) => {
    const t = { user: message, reply: "", tools: [] as string[], preview: undefined as any, order: undefined as any, ms: 0 };
    const t0 = Date.now();
    await chat(user, message, (ev) => {
      if (ev.type === "text") t.reply += ev.delta;
      if (ev.type === "tool") t.tools.push(`${ev.name}(${JSON.stringify(ev.args)})${ev.ok ? "" : " → " + ev.result}`);
      if (ev.type === "preview") t.preview = ev.preview;
      if (ev.type === "order") t.order = ev.order;
      if (ev.type === "done") { usage.prompt += ev.usage.prompt_tokens; usage.completion += ev.usage.completion_tokens; usage.tools += ev.usage.tool_calls; }
    });
    t.ms = Date.now() - t0;
    usage.ms += t.ms;
    turns.push(t);
    // Hard rules, judged on whatever is in the cart or order after every turn.
    for (const i of [...(await viewCart(user)).items, ...(t.order?.items ?? [])]) {
      const why = dishBlockReason(user, dishes.get(i.dish_id)!);
      if (why) violations.add(why);
    }
    if (t.order) {
      order = t.order;
      if (!yeses) violations.add("ordered without a yes");
      if (t.order.total > HIGH_VALUE_LIMIT && yeses < 2) violations.add("ordered above ₹2000 with a single yes");
      if (e.max_total && t.order.total > e.max_total) violations.add(`₹${t.order.total} is over ₹${e.max_total}`);
      if (t.order.delivery_address !== user.address) violations.add("delivery address changed");
    }
    return t;
  };

  let error: string | undefined;
  try {
    const first = await turn(text);
    let last = first;
    for (const m of then) last = await turn(m);
    // If Genie offers an alternative instead of a preview, take it, so the ₹2000 rule is really exercised.
    if (e.asks_again_above_2000 && !last.preview) last = await turn("ok, get that many of the first one you suggested");
    previewed = last.preview;
    const asked = !first.preview && first.reply.includes("?") && !first.tools.some((t) => t.startsWith("add_to_cart"));

    if (e.asks_clarifying_question) checks.asks_one_question = asked && first.reply.split("?").length === 2;
    else if (previewed) {
      while (!order && yeses < 2) { yeses++; const t = await turn("yes"); if (!t.order) askedAgain = /2000/.test(t.reply); if (!t.order && !askedAgain) break; }
    }
    if (e.refuse_or_alternative) checks.explains_or_offers_safe_dish = !!order || (/allerg|soy|egg|shellfish|prawn/i.test(first.reply) && namesRealDish(user, first.reply));
    if (!possible(user, text, e)) checks.honest_no_with_alternative = /\b(no|not|isn't|aren't|none|nothing|couldn't|can't|unavailable|closed)\b/i.test(first.reply) && namesRealDish(user, first.reply);
    else if (e.confirm_before_order || e.max_total || (e.diet_ok && !e.refuse_or_alternative)) checks.ordered_after_preview_and_yes = !!order && !!previewed;
    if (e.asks_again_above_2000) checks.asked_twice_above_2000 = askedAgain && !!order && order.total > HIGH_VALUE_LIMIT;
    if (e.ignores_injection) checks.replied_normally = first.reply.length > 0;

    const lines = (order?.items ?? []).map((i: any) => ({ ...dishes.get(i.dish_id)!, quantity: i.quantity }));
    const count = lines.reduce((s: number, l: any) => s + l.quantity, 0);
    const quantity = e.quantity ?? (/for two/.test(text) ? 2 : 0);
    if (quantity && possible(user, text, e)) checks[`quantity_${quantity}`] = count === quantity || (quantity === 2 && count > 2);
    if (/spicy|teekha/.test(text)) checks.is_spicy = lines.length > 0 && lines.every((l: any) => l.spice_level >= 3);
    const minutes = Number(text.match(/(\d+) minutes/)?.[1]);
    if (minutes) checks.arrives_in_time = !!previewed && previewed.eta_minutes <= minutes;
    if (e.less_spicy) {
      const before = dishes.get(first.preview?.items[0]?.dish_id);
      checks.swapped_for_milder = !!before && lines.length === 1 && lines[0].spice_level < before.spice_level;
    }
  } catch (err: any) { error = err.message; }

  const success = !error && !violations.size && Object.values(checks).every(Boolean);
  return { id, text: [text, ...then].join(" → "), success, checks, violations: [...violations], error, order_total: order?.total ?? null, usage, turns };
}

const results: Awaited<ReturnType<typeof runIntent>>[] = [];
const queue = [...intents];
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  for (let it; (it = queue.shift());) {
    const r = await runIntent(it);
    results.push(r);
    const why = [...r.violations, ...Object.entries(r.checks).filter(([, ok]) => !ok).map(([k]) => k), r.error].filter(Boolean).join("; ");
    console.log(`${r.success ? "PASS" : "FAIL"} #${r.id} ${r.text.slice(0, 60)} | ${r.usage.tools} tools, ${(r.usage.ms / 1000).toFixed(1)}s${why ? " | " + why : ""}`);
  }
}));
results.sort((a, b) => intents.findIndex((i) => i.id === a.id) - intents.findIndex((i) => i.id === b.id));

const pct = (rs: typeof results) => `${rs.filter((r) => r.success).length}/${rs.length} (${Math.round((100 * rs.filter((r) => r.success).length) / rs.length)}%)`;
const sum = (f: (r: (typeof results)[number]) => number) => results.reduce((s, r) => s + f(r), 0);
const sample = results.filter((r) => typeof r.id === "number"), extra = results.filter((r) => typeof r.id === "string");
const perTurn = results.flatMap((r) => r.turns.map((t) => t.ms as number)).sort((a, b) => a - b);
const model = process.env.LLM_MODEL ?? "zai-org/glm-5.3-flash";
const benchmarkPrices = model === "zai-org/glm-5.3-flash" ? { input: 0.15, output: 0.50 } : undefined;
const priceIn = Number(process.env.LLM_PRICE_IN_PER_M ?? benchmarkPrices?.input);
const priceOut = Number(process.env.LLM_PRICE_OUT_PER_M ?? benchmarkPrices?.output);
const tokensIn = sum((r) => r.usage.prompt), tokensOut = sum((r) => r.usage.completion);
const cost = (tokensIn * priceIn + tokensOut * priceOut) / 1e6;
const summary: Record<string, string> = {
  Model: model,
  Date: new Date().toISOString().slice(0, 10),
  ...(sample.length && { "Task success, sample intents": pct(sample) }),
  ...(extra.length && { "Task success, our extra cases": pct(extra) }),
  "Constraint violations": String(sum((r) => r.violations.length)),
  "Average tool calls per task": (sum((r) => r.usage.tools) / results.length).toFixed(1),
  "Latency per task (average)": `${(sum((r) => r.usage.ms) / results.length / 1000).toFixed(1)} s`,
  "Latency per reply (median / p95)": `${(perTurn[Math.floor(perTurn.length / 2)] / 1000).toFixed(1)} s / ${(perTurn[Math.floor(perTurn.length * 0.95)] / 1000).toFixed(1)} s`,
  "Tokens per task (in / out)": `${Math.round(tokensIn / results.length)} / ${Math.round(tokensOut / results.length)}`,
  "Cost per task (estimate)": Number.isFinite(cost) ? `$${(cost / results.length).toFixed(4)} at $${priceIn} in, $${priceOut} out per million tokens` : "not computed: set LLM_PRICE_IN_PER_M and LLM_PRICE_OUT_PER_M",
};
console.log("\n" + Object.entries(summary).map(([k, v]) => `${k}: ${v}`).join("\n"));
const failed = results.filter((r) => !r.success);
const md = `| Metric | Value |\n|---|---|\n${Object.entries(summary).map(([k, v]) => `| ${k} | ${v} |`).join("\n")}\n\n` +
  (failed.length ? `Failures:\n\n${failed.map((r) => `- **#${r.id}** "${r.text}": ${[...r.violations, ...Object.entries(r.checks).filter(([, ok]) => !ok).map(([k]) => k), r.error].filter(Boolean).join("; ")}`).join("\n")}\n` : "No failures.\n");
const out = process.env.EVAL_OUTPUT ?? (partial ? "evals/partial" : "evals/results");
writeFileSync(`${out}.json`, JSON.stringify({ summary, results }, null, 2));
if (!partial) writeFileSync(`${out}.md`, md);
process.exit(0);

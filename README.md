# Twiggy + Genie

**Twiggy** is a food-delivery backend (120 restaurants, 6 Indian cities) with an MCP server. **Genie** is a chat agent that orders from it using the same MCP tools. It respects your diet and allergies, and never orders without your yes.

**Live:** [Genie on Vercel](https://twiggy-genie-zeta-three.vercel.app) · [MCP endpoint](https://twiggy-genie-zeta-three.vercel.app/mcp)

[Watch the demo](docs/demo.mp4) (recorded from the real app; waiting time and delivery are sped up). [Architecture](ARCHITECTURE.md)

## Run it

Needs Node 22 or newer. No database to install: without `DATABASE_URL` it uses an embedded Postgres.

```bash
npm install
cp .env.example .env    # add LLM_API_KEY; everything except Genie's chat works without it
npm start               # http://localhost:3000
npm test                # no key needed
npm run eval            # real model; needs the key
```

Any OpenAI-compatible API works: set `LLM_BASE_URL` and `LLM_MODEL`.

Genie shows inline suggestions as you type a food request or cart edit. Press **Tab** or tap **Use** to fill the draft. Press **Esc** to dismiss it.

For voice input, tap the mic to record, then tap it again to transcribe into the draft. Twiggy sends the short recording to its Vercel function, processes it with Whisper, and discards the audio. Review the transcript before sending. For local voice testing, run `npm run voice:prepare` first.

## Get a test token

```bash
curl -X POST http://localhost:3000/api/eval/token -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"..."}
```

Every call creates a fresh user. The token is the bearer token for both REST and MCP.
For the hosted app, replace `http://localhost:3000` with `https://twiggy-genie-zeta-three.vercel.app` in the token and client commands.

## Connect an MCP client

The endpoint is `/mcp` (Streamable HTTP).

```bash
# Claude Code
claude mcp add --transport http twiggy http://localhost:3000/mcp --header "Authorization: Bearer TOKEN"

# MCP Inspector
npx @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http \
  --header "Authorization: Bearer TOKEN" --method tools/list
```

Cursor, in `mcp.json`: `{"mcpServers":{"twiggy":{"url":"http://localhost:3000/mcp","headers":{"Authorization":"Bearer TOKEN"}}}}`

| Tool | What it does |
|---|---|
| `search_restaurants` | Filter by dish, cuisine, price, rating, ETA, spice, veg |
| `get_menu` | Full menu, with the reason a dish is blocked for this user |
| `add_to_cart`, `view_cart` | Change or read the cart |
| `preview_order` | Checks the cart, enforces the optional `max_total` across all quantities, and returns a `confirmation_id` |
| `place_order` | Uses the preview id after the user's yes. Above ₹2,000, the first attempt returns `HIGH_VALUE_CONFIRMATION_REQUIRED`. Ask again before retrying with `confirm_high_value: true`. |
| `track_order`, `cancel_order` | Status and cancellation (until it is out for delivery) |

For a user with a hard budget, use `max_price` when searching and pass the full order limit as `max_total` at preview. The profile's default budget provides a warning because a user may choose to spend more for a particular order. For allergies mentioned during an order, pass `avoid_allergens` on search, menu, cart edits, and preview. This adds to the saved allergies. Restaurant-written descriptions are withheld from MCP results.

## Group orders and weather

- **Group orders:** press "Order with friends" and share the link. Friends join with a name, diet and allergies, without an account, and add dishes to the same cart. Each dish is checked against the person who added it. Only the host can place the order. Links last 24 hours or until the order is placed.
- **Weather:** Genie knows the current weather in your city, so "something for this weather" works. It comes from [Open-Meteo](https://open-meteo.com), which gets only the city centre, never an address. If it is down, ordering carries on without it.

## Eval results

`npm run eval` runs 46 intents (the 40 samples plus 6 of ours in `evals/extra.json`) against the real model, each as a fresh user. Full transcripts: [evals/results.json](evals/results.json).

| Metric | Value |
|---|---|
| Model | zai-org/glm-5.3-flash |
| Date | 2026-12-27 |
| Task success, sample intents | 40/40 (100%) |
| Task success, our extra cases | 6/6 (100%) |
| Constraint violations | 0 |
| Average tool calls per task | 3.1 |
| Latency per task (average) | 14.7 s |
| Latency per reply (median / p95) | 7.5 s / 27.0 s |
| Tokens per task (in / out) | 10840 / 602 |
| Cost per task (estimate) | $0.0019 at $0.15 in, $0.50 out per million tokens |

- The first full run scored **29/40**. Genie was tuned against the sample intents, and the 40/40 result measures those same intents. The judge's 15 tasks are a separate evaluation.
- The grader checks cart and order contents, event sequence, and response patterns. Several requests have no matching open restaurant or dish. For those cases a pass requires an explanation and a real alternative. The MCP tests independently check injection handling and confirmation enforcement.
- Reply percentiles use individual turn timings. The default model uses assumed prices of $0.15 and $0.50 per million tokens. Set `LLM_PRICE_IN_PER_M` and `LLM_PRICE_OUT_PER_M` to override them or price another model.

## Deploy to Vercel

1. Import the GitHub repo in Vercel.
2. Project → **Storage** → create a **Neon Postgres** database and connect it. This sets `DATABASE_URL`.
3. Project → **Settings → Environment Variables** → add `LLM_API_KEY`.
4. Redeploy. `/health` should answer `{"ok":true}`.

Chat is limited per IP and in total per day so nobody can drain the key; see `.env.example`.

## Not included

Payments are not simulated, so a group order has no bill splitting. The evals cover single users; group orders are covered by `npm test`.

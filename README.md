# Twiggy + Genie

**Twiggy** is a food-delivery backend (120 restaurants, 6 Indian cities) with an MCP server. **Genie** is a chat agent that orders from it using the same MCP tools. It respects your diet and allergies, and never orders without your yes.

**Live:** https://twiggy-genie-singhvibhxnshu-6924.vercel.app (MCP at `/mcp`)

[Watch the demo](docs/demo.mp4) (recorded from the real app; waiting time and delivery are sped up). How it works: [ARCHITECTURE.md](ARCHITECTURE.md).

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

## Get a test token

```bash
curl -X POST http://localhost:3000/api/eval/token -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"..."}
```

Every call creates a fresh user. The token is the bearer token for both REST and MCP.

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
| `preview_order` | Checks the cart and returns a `confirmation_id` |
| `place_order` | Needs that `confirmation_id`; above ₹2000 also `confirm_high_value` |
| `track_order`, `cancel_order` | Status and cancellation (until it is out for delivery) |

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
| Average tool calls per task | 3.0 |
| Latency per task (average) | 10.6 s |
| Latency per reply (median / p95) | 5.8 s / 9.2 s |
| Tokens per task (in / out) | 9300 / 538 |
| Cost per task (estimate) | $0.0017 at $0.15 in, $0.5 out per million tokens |

No failures.

Read these honestly:

- The first full run scored **29/40**. We fixed Genie using those failures, so 40/40 is on intents we tuned against, not unseen ones. Three full runs since then gave 40/40. The model is not deterministic, so expect an occasional miss.
- We also corrected the grader. Some requests can't be met: no open restaurant in Pune sells chicken biryani, and Mumbai and Hyderabad have no nut-free vegetarian dessert under ₹150. There, a pass means saying so and naming a real alternative.
- Checks are code, not another LLM: they look at the cart, the order and the order of events. "Constraint violations" covers diet, allergens, price limit, address, and ordering without a yes.
- Cost uses the public GLM 5.3 Flash list price ($0.15 in, $0.50 out per million tokens), not a bill from our provider.

## Deploy to Vercel

1. Import the GitHub repo in Vercel.
2. Project → **Storage** → create a **Neon Postgres** database and connect it. This sets `DATABASE_URL`.
3. Project → **Settings → Environment Variables** → add `LLM_API_KEY`.
4. Redeploy. `/health` should answer `{"ok":true}`.

Chat is limited per IP and in total per day so nobody can drain the key; see `.env.example`.

## Not included

Payments are not simulated, so a group order has no bill splitting. The evals cover single users; group orders are covered by `npm test`.

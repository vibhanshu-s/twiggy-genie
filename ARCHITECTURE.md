# Architecture

```
Browser ── REST + SSE ──┐                         ┌── catalogue (JSON, in memory)
                        ├─► Express ─► commerce.ts┤
Claude, Cursor ─ /mcp ──┤              all rules  └── Postgres (users, carts, orders)
                        │                 ▲
        Genie (agent.ts)┴── MCP tools ────┘
              │
              └── LLM (any OpenAI-compatible API)
```

One Node service. `commerce.ts` holds every rule, so the web page, outside MCP clients and Genie can't bypass them. Genie is an MCP client too: it calls the same tools through an in-process transport.

| File | Job |
|---|---|
| `src/commerce.ts` | Search, cart, orders, guardrails, delivery simulator |
| `src/mcp.ts` | The eight tools, with typed inputs and outputs |
| `src/agent.ts` | Genie: LLM loop, confirmation gate, sessions |
| `src/group.ts`, `src/weather.ts` | Group orders, current weather |
| `src/auth.ts`, `src/ratelimit.ts` | Users, hashed tokens, limits |
| `src/routes.ts`, `src/index.ts` | HTTP |
| `src/catalogue.ts`, `src/db.ts` | Data |
| `src/voice.ts`, `public/voice.js` | Browser recording and hosted speech transcription |

## Data model

| Entity | Stored fields and ownership |
|---|---|
| Catalogue | IDs come from the supplied JSON. In-memory maps index restaurants, dishes, and menus. |
| Users and tokens | A user keeps a diet, allergies, city, address, coordinates, and default budget. Tokens store a hash, user ID, and expiry. |
| Groups and cart lines | The host owns the group cart. Each line is keyed by owner, contributor, and dish. The contributor controls their lines. |
| Confirmations | A preview stores a unique ID, user, cart fingerprint, total, expiry, used flag, and high-value challenge state. |
| Orders | Each order snapshots its items, total, preparation time, ETA, address, and placement time under the buyer's user ID. |
| Sessions and limits | Chat state is keyed by user ID. Rate-limit windows are stored in Postgres so instances share the same counters. |

## Why the confirmation id lives in code

A prompt that says "always ask first" is a request. A model can forget it, or restaurant text can talk it out of it. So:

- `place_order` only accepts an id created by `preview_order`. The id belongs to one user and one exact cart and address, works once, and expires in 10 minutes. Editing the cart invalidates the id even if a later edit restores the original items. Checkout locks the cart and consumes the id in the same transaction that creates the order.
- Genie's model is never given `place_order` and never sees the id. Our code places the order, and only when the user's whole message is a yes. "Yes but make it two" is an edit.
- Above ₹2,000, the first placement attempt returns a second-confirmation challenge even if the caller already passed `confirm_high_value: true`. Genie asks for a second yes. External clients receive the same challenge and retry with the same id after asking again.
- If the model changes the cart and forgets the preview, code adds it.

The server can prove an external client previewed this exact cart and completed the required confirmation exchange. The client controls what is shown to its user, so only Genie can verify the actual words the user typed.

## Ask or act

Genie searches when the request gives it a dish, cuisine, meal, budget, or craving. It asks one focused question when the request lacks a useful preference, conflicts with itself, or refers to a missing item. “Spicy under ₹300” is enough to search and show a preview. “Make it two” with an empty cart prompts “What would you like two of?” The model decides when to ask. The server decides when an order can be placed.

## Guardrails

- **Diet and allergens** are checked when a dish is added and again at preview and order, since the profile may have changed. “Nuts” blocks peanuts and tree nuts, and “prawns” means shellfish. Genie carries explicit exclusions such as “no peanuts” through the current order even if the model omits them. MCP clients can pass `avoid_allergens` on search, menus, cart edits, and preview for the same per-order checks.
- **Budget:** `preview_order.max_total` caps the entire cart. Genie carries explicit English or Hinglish numeric caps across quantity edits. A cap failure issues no confirmation id. The default profile budget serves as a warning.
- **Injected text:** Twiggy replaces restaurant-written descriptions with generated cuisine summaries on both MCP discovery tools. Genie omits the description field from model context. The REST catalogue sanitizes its display text separately.
- **Isolation:** every cart and order query includes the user id.

## Group orders

A guest's cart tools work on the host's cart, and each line remembers who added it. That one column decides everything:

- A dish is checked against the profile of the person who added it, when added and again at preview and order. A vegetarian host and a non-veg guest can share a cart.
- People can change only their own lines. Nobody can swap the restaurant once someone else has chosen from it.
- Only the host can preview and place. A guest's edit changes the cart, so it cancels the host's confirmation id like any other edit.
- Guests see "Asha's address", never the address or coordinates. Guest names never reach Genie's model, since a name could carry instructions; it sees only `yours: true` or `false`.

## Decisions

- **Delivery status is calculated from the clock**, not stored. It survives restarts and needs no background worker.
- **ETA** is prep time + 5 minutes + 3 minutes per km.
- **Postgres**, because serverless hosts have no lasting disk. Locally the same SQL runs on an embedded Postgres.
- **MCP is stateless**, so any server instance can answer any request.

## One eval failure and what changed

**"Chinese food, I am allergic to soy"** (#17). Genie searched for "chinese", "noodles manchurian", "Indo-Chinese", "Asian" and "Thai", found nothing each time, ran out of tool rounds, and then printed a raw `<tool_call>` to the user.

There were two causes. Search matched only literal dish names, so an empty result gave the model nothing to work with. And in the last round we removed the tools without telling the model.

We changed the tool, not only the prompt:

1. Search understands kinds of food such as "dessert" and "chinese".
2. When nothing matches, it returns `alternatives`: dishes that pass the same filters.
3. The last round tells the model to answer in words, and leftover tool-call text is removed.

Together with a clearer rule for asking questions and a grader fix (see the README), the sample score went from 29/40 to 40/40, and tool calls per task from 5.2 to 3.0.

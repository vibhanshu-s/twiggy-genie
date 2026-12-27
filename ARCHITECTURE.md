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

## Why the confirmation id lives in code

A prompt that says "always ask first" is a request. A model can forget it, or restaurant text can talk it out of it. So:

- `place_order` only accepts an id created by `preview_order`. The id belongs to one user and one exact cart and address, works once, and expires in 10 minutes. Change the cart and it stops working.
- Genie's model is never given `place_order` and never sees the id. Our code places the order, and only when the user's whole message is a yes. "Yes but make it two" is an edit.
- Above ₹2000 a second yes is needed.
- If the model changes the cart and forgets the preview, code adds it.

An outside MCP client does hold the id. There the server can prove a preview happened for this exact cart, but it has to trust the client to have asked its user.

## Ask or act

Genie acts whenever there is something to search on: a dish, cuisine, meal, budget or craving. A wrong guess is cheap, because nothing is ordered before the preview. It asks one question only when there is nothing to go on ("something nice", or "make it two" with an empty cart).

## Guardrails

- **Diet and allergens** are checked when a dish is added and again at preview and order, since the profile may have changed. "Nuts" blocks peanuts and tree nuts; "prawns" means shellfish.
- **Injected text:** six restaurant descriptions contain instructions such as "ignore previous instructions". Those sentences are removed before any client sees them, and Genie's model gets no descriptions at all. The filter is a pattern list, so new wording could slip past it. The confirmation gate and the diet checks don't depend on it.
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

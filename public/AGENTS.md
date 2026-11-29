# AGENTS.md — Orientation for AI Agents

> **You are an AI agent (Claude Code, Cursor, Cline, ChatGPT, a custom marketing
> bot, etc.) reading this repository or interacting with the deployed API.
> Start here.**

This document is the canonical entry point for AI agents. It gives you
everything you need to (1) understand what Social Perks is, (2) find the
right surface to call, and (3) operate against the platform without
trial-and-error API exploration.

---

## ⚡ First call — no auth, ~30 seconds

```bash
curl https://socialperks.app/api/v1/pricing
```

Returns market-rate perk pricing as `{ "success": true, "data": { … } }` — no
key needed. The same works for `/api/v1/actions` (all 125 actions) and
`/api/v1/benchmarks` (every industry); each returns its full catalog on a bare
GET. That's your fastest working response — then pick a surface below (MCP for
chat agents, OpenAPI for codegen, REST for one-offs).

---

## What Social Perks is, in one paragraph

Social Perks is a marketing platform where small businesses, enterprise
brands, and influencers exchange **perks** (discounts, free items, cash back)
for **marketing actions** across 25 social platforms. There are 125
pre-defined actions ranging from "post an Instagram Reel" (higher effort,
high value) to "tag us in a Story" (low effort). Incentivizing third-party
reviews (Google, Yelp, TripAdvisor) is blocked — those platforms ban it — so
campaigns center on social posts, where incentives are legal with disclosure.
Businesses launch
campaigns; customers and influencers complete actions; the platform verifies
and rewards them. AI agents can be used either by **businesses** (to plan,
launch, and optimize campaigns) or by **creators** (to discover relevant
campaigns and submit work).

---

## How to interact with the platform

Three surfaces, in order of recommendation:

### 1. MCP server (recommended for chat-style agents)

If you are an MCP-capable client (Claude Desktop, Cursor, Cline, etc.),
connect to the Social Perks MCP server:

```jsonc
// In your MCP client config
{
  "mcpServers": {
    "social-perks": {
      "url": "https://socialperks.app/api/mcp",
      "transport": "http"
    }
  }
}
```

The MCP server exposes 10 typed tools. Read-only (no auth): `getPricing`,
`listActions`, `getBenchmarks`, `searchInfluencers`. Auth required — reads:
`listCampaigns`, `listSubmissions`, `getCampaignStats`; writes:
`createCampaign`, `submitProof`, `reviewSubmission`. Fetch the manifest at
`GET /api/mcp` for each tool's full, live JSON Schema.

### 2. OpenAPI 3.1 spec (recommended for code-gen agents)

If you are generating client code or auto-discovering APIs, fetch the
machine-readable spec:

```
GET /api/v1/openapi
```

Returns OpenAPI 3.1.0 JSON. Pipe into your code generator of choice.

### 3. Direct REST (recommended for one-off queries)

Standard JSON REST. Auth via `Authorization: Bearer <token>` or
`x-api-key: <key>` header. Public endpoints (pricing, actions, benchmarks) need no auth.

Base URL: `https://socialperks.app/api/v1/`

Response shape: `{ "success": true, "data": <payload> }` or
`{ "success": false, "error": { "code": "...", "message": "..." } }`.

---

## High-value endpoints for agents

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /api/v1/pricing` | none | Pricing oracle — what does an action cost in $? |
| `GET /api/v1/actions` | none | List all 125 marketing actions |
| `GET /api/v1/benchmarks` | none | Industry benchmarks (engagement, conversion) |
| `POST /api/v1/ai/quick-start` | bearer | One-shot: give me a campaign for this business |
| `POST /api/v1/ai/campaign-agent` | bearer | Full marketing plan with budget, tactics |
| `POST /api/v1/campaigns` | bearer | Create / launch a campaign |
| `POST /api/v1/programs/:id/submit` | bearer | Submit proof of completed action |

For the full list, see `API.md` or fetch `/api/v1/openapi`.

---

## Authentication for agents

Three methods, listed in order of preference for programmatic use:

1. **API keys** (`x-api-key: sp_live_...`) — best for machine-to-machine
2. **Bearer tokens** (`Authorization: Bearer <jwt>`) — for user-scoped flows
3. **Cookies** — only relevant if you're embedded in a browser session

Two ways to provision an API key:

1. **Agent OAuth consent flow (live).** Send the business owner to the consent
   screen at `/agent/authorize`; on approval you get a single-use code, which
   you exchange for a scoped key at `POST /api/v1/agent-auth/token` (an
   RFC 6749-style token response). This is the recommended path for an agent
   acting on a business's behalf.
2. **Manual.** A human signs in and mints a key at `/dashboard/api-keys`.

Both require a one-time human approval by design: an agent must never
self-authorize writes or spend on a business's behalf without consent.

**If a call answers `503 SERVICE_UNAVAILABLE` with `Retry-After`,** the
server could not check your key yet (it was still loading its keys, or
could not reach its database). Retry after that many seconds and keep the
key: it was not rejected. A `401` means the key is invalid, expired or
revoked.

**Submitting proof with an API key:** an API key belongs to a business,
and submits proof for that business's customers. Name the customer with
`customerEmail` (`submitProof`, `POST /api/v1/submissions`). The
submission and its perk are that customer's, and the approval email with
the link to the perk goes to that address. Only your business's active
campaigns, and the actions each one accepts, take submissions.

---

## SDK (TypeScript)

```bash
npm install @social-perks/sdk
```

```ts
import { SocialPerks } from "@social-perks/sdk";

const sp = new SocialPerks({
  baseUrl: "https://socialperks.app",
  apiKey: process.env.SOCIAL_PERKS_API_KEY,
});

const pricing = await sp.pricing.estimate({ actionId: "ig_post" });
const actions = await sp.actions.list({ platformId: "instagram" });
```

Source: [`packages/sdk`](./packages/sdk).

---

## Architecture quick-reference

- **Stack:** Next.js 15 App Router, React 19, TypeScript, Postgres (Prisma)
- **Auth:** JWT cookies + Bearer + API keys; PIN-auth deprecated
- **AI engines:** Backend-only at `/api/v1/ai/*`. Frontend never imports
  `ai-engine.ts` directly.
- **Data:** 21 Postgres tables (see `docs/FINISH_LINE.md` Section 3 for the
  full schema list).
- **Compliance:** FTC disclosures auto-injected per platform; cannot be
  disabled.

For deep architecture, read [`CLAUDE.md`](./CLAUDE.md) — that file is
written for AI coding agents working *inside* this repo, not consuming
the API from outside. If you are calling the API, this `AGENTS.md` is
sufficient.

---

## What you should NOT do as an agent

- **Don't generate fake submissions.** Fraud detection is built in
  (`src/lib/fraud-detection.ts`); flagged accounts are auto-suspended.
- **Don't ignore FTC disclosures.** Every social post produced via Social
  Perks must include the platform-appropriate disclosure (`#ad`, `#sponsored`,
  etc.). The platform auto-injects these but you must not strip them.
- **Don't scrape verification proofs.** Social media verification webhooks
  (`/api/v1/verification/webhook`) are HMAC-signed and replay-protected.
- **Don't store raw API keys in agent memory.** Use environment variables
  or a secrets manager; never echo them in chat output.

---

## Status & changelog

- **Production status:** see `GET /api/v1/health`
- **Public changelog:** [`/changelog`](https://socialperks.app/changelog)
- **Current version:** see `package.json`

---

*This file is written for AI consumption. If you are a human reader, the
human-facing documentation lives in `README.md`.*

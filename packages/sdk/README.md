# @social-perks/sdk

TypeScript client for the Social Perks API. Wraps `/api/v1/*` with typed methods,
auth header handling, timeouts, and error envelope unwrapping.

## Install

```bash
npm install @social-perks/sdk
```

## Usage

```ts
import { SocialPerks } from "@social-perks/sdk";

const sp = new SocialPerks({
  baseUrl: "https://social-perks.example.com",
  apiKey: process.env.SOCIAL_PERKS_API_KEY,
});

// Public endpoints — no auth needed
const pricing = await sp.pricing.estimate({ actionId: "ig_st" });
const actions = await sp.actions.list({ platformId: "ig", maxEffort: 3 });

// Authenticated (an API key belongs to one business)
const { campaigns } = await sp.campaigns.list({ status: "active" });
const { campaign } = await sp.campaigns.create({
  businessId: "biz_...", // your business
  name: "Story tag for 15% off",
  actions: ["ig_st"], // action ids from sp.actions.list()
  discountValue: 15,
  discountType: "pct",
});

// File a customer's proof. With an API key, customerEmail names the
// customer: the submission and its perk are theirs.
const { submission } = await sp.submissions.create({
  campaignId: campaign.id,
  actionId: "ig_st",
  proofUrl: "https://example.com/proof.png",
  proofType: "screenshot",
  customerEmail: "customer@example.com",
});
```

## Configuration

```ts
new SocialPerks({
  baseUrl: "https://...",      // required
  apiKey: "sp_live_...",        // optional — alternative to bearerToken
  bearerToken: "...",           // optional — JWT
  fetch: customFetch,           // optional — defaults to globalThis.fetch
  timeoutMs: 30_000,            // optional — request timeout
});
```

## Errors

All methods throw `SocialPerksError` on API failure, with `.code`, `.message`,
`.status`, and `.requestId` populated. Use this for retries and observability.

```ts
import { SocialPerks, SocialPerksError } from "@social-perks/sdk";

try {
  await sp.campaigns.list();
} catch (e) {
  if (e instanceof SocialPerksError) {
    console.error(`[${e.code}] ${e.message} (request: ${e.requestId})`);
  }
}
```

## What's covered

- **Public reference**: `pricing`, `actions`, `benchmarks`
- **Auth required**: `campaigns`, `submissions`, `ai.*`
- **Infrastructure**: `health()`

For the full API surface, see [`/api/v1/openapi`](./../../src/app/api/v1/openapi/route.ts)
or fetch from a deployed instance.

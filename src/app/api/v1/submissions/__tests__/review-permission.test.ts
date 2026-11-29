/**
 * Approving or rejecting a submission with an API key needs the key's
 * "review" permission (Ben, 2026-11-29: "Whatever automates it").
 *
 * Key permissions were read, write and admin, and any key that could write
 * could also approve or reject, although the agent consent screen and the
 * published API docs list review.submissions as a permission of its own.
 * Since a key also files proof for customers, a key the owner gave only
 * write could file a submission and approve it. Now:
 *
 * - "review" (or "admin") approves and rejects. "write" alone does not: it is
 *   refused 403 API_KEY_CANNOT_REVIEW, and nothing changes.
 * - "review" needs no "write". A key that may read and review can approve
 *   and reject, and change nothing else.
 * - A key with "review" approves any of its own business's submissions,
 *   including one it filed for a customer, so an agent the owner allowed to
 *   review runs the whole loop with no person in it.
 * - The dashboard's key route accepts "review", and agent sign-in grants it
 *   for review.submissions, which no longer grants "write".
 *
 * People are not affected: an owner signed in to the dashboard approves as
 * before (agent-submissions.test.ts).
 *
 * All ids, names and emails here are made up.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { POST as submit } from "../route";
import { POST as submitPublic } from "../public/route";
import { POST as review } from "../review/route";
import { POST as mintKey } from "@/app/api/v1/api-keys/route";
import { POST as mcp } from "@/app/api/mcp/route";
import { signJWT } from "@/lib/auth";
import { createApiKey, _resetApiKeyStore } from "@/lib/auth/api-keys";
import { scopesToPermissions } from "@/lib/auth/agent-auth";
import { generateCsrfToken } from "@/lib/security/csrf";
import { campaignManager } from "@/lib/campaign-state-machine";
import { clearStore as clearSubmissions, getStore } from "@/lib/submissions";
import { getWallet, clearStore as clearWallets } from "@/lib/perk-wallet";
import { _resetUsage } from "@/lib/billing/enforcement";
import { subscriptions, type Subscription } from "@/lib/billing/store";
import { emailProvider, type EmailMessage } from "@/lib/email";

const BIZ = "biz_test_review_owner";
const CAMPAIGN = "camp_test_review";
const OWNER = "usr_test_review_owner";
const CUSTOMER_EMAIL = "riley.sample@example.test";
/** The public form's customer id for CUSTOMER_EMAIL, worked out here by hand. */
const CUSTOMER_ID = `cust_${createHash("sha256").update(CUSTOMER_EMAIL).digest("hex").slice(0, 24)}`;

let ip = 0;
let sent: EmailMessage[];

function post(
  handler: (req: NextRequest) => Promise<Response>,
  path: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<Response> {
  ip += 1;
  return handler(
    new NextRequest(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-nf-client-connection-ip": `10.7.0.${ip}`, ...headers },
      body: JSON.stringify(body),
    }),
  );
}

function keyWith(permissions: string[]): string {
  return createApiKey({ businessId: BIZ, agentName: `test agent ${permissions.join("+")}`, permissions }).plaintext;
}

/** A pending submission from the public /c form, as a customer sends it. Returns its id. */
async function customerSubmission(actionId = "ig_st"): Promise<string> {
  const res = await post(submitPublic, "/api/v1/submissions/public", {}, {
    campaignId: CAMPAIGN,
    actionId,
    email: CUSTOMER_EMAIL,
    name: "Riley Sample",
    proofUrl: `https://example.test/screenshots/${actionId}.png`,
    proofType: "screenshot",
  });
  expect(res.status).toBe(201);
  return (await res.json()).data.submission.id;
}

async function reviewWithKey(key: string, submissionId: string, decision: "approve" | "reject") {
  const res = await post(review, "/api/v1/submissions/review", { "x-api-key": key }, { submissionId, decision });
  return { status: res.status, json: await res.json() };
}

function ownerSignedIn(): Record<string, string> {
  const token = signJWT({ sub: OWNER, role: "business", email: "owner@example.test", businessId: BIZ, type: "access" });
  return { authorization: `Bearer ${token}`, "x-csrf-token": generateCsrfToken(OWNER) };
}

function proSubscription(businessId: string): Subscription {
  const now = new Date();
  return {
    id: `sub_${businessId}`,
    businessId,
    customerId: `cus_${businessId}`,
    plan: "professional",
    billingPeriod: "monthly",
    status: "active",
    currentPeriodStart: now.toISOString(),
    currentPeriodEnd: new Date(now.getTime() + 30 * 86_400_000).toISOString(),
    cancelAtPeriodEnd: false,
    createdAt: now.toISOString(),
  };
}

/** Answer the MCP tools' REST calls with the real handlers, as the deployed server does. */
function mcpCallsTheRealRoutes(): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const handler = { "/api/v1/submissions/review": review, "/api/v1/submissions": submit }[url.pathname];
    if (!handler) throw new Error(`unexpected request: ${url.pathname}`);
    ip += 1;
    const headers = new Headers(init?.headers);
    headers.set("x-nf-client-connection-ip", `10.7.1.${ip}`);
    return handler(new NextRequest(url, { method: init?.method ?? "GET", headers, body: init?.body as string }));
  });
}

/** Call an MCP tool with an API key; returns the REST body the tool passed back. */
async function mcpTool(key: string, name: string, args: Record<string, unknown>) {
  const res = await post(mcp, "/api/mcp", { "x-api-key": key }, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const rpc = await res.json();
  return JSON.parse(rpc.result.content[0].text);
}

beforeEach(() => {
  campaignManager._reset();
  clearSubmissions();
  clearWallets();
  _resetUsage();
  _resetApiKeyStore();
  subscriptions.clear();
  campaignManager.launch(CAMPAIGN, BIZ, {
    name: "Test campaign for reviews",
    budgetAllocated: 10,
    budgetType: "pct",
    maxCompletions: null,
    expiresInDays: 30,
    actions: ["ig_st", "ig_sl"],
  });
  sent = [];
  vi.spyOn(emailProvider, "send").mockImplementation(async (message) => {
    sent.push(message);
    return { success: true, messageId: "msg_test" };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("approving or rejecting with an API key", () => {
  it("is refused to a key that may write but not review (403 API_KEY_CANNOT_REVIEW), and nothing changes", async () => {
    const id = await customerSubmission();
    const emailsBefore = sent.length;

    const { status, json } = await reviewWithKey(keyWith(["read", "write"]), id, "approve");

    expect(status).toBe(403);
    expect(json.error.code).toBe("API_KEY_CANNOT_REVIEW");
    expect(getStore().get(id)!.status).toBe("pending");
    expect(getWallet(CUSTOMER_ID, BIZ).activeCount).toBe(0);
    expect(sent.length).toBe(emailsBefore);
  });

  it("refuses that key a rejection too, and the submission stays pending", async () => {
    const id = await customerSubmission();

    const { status, json } = await reviewWithKey(keyWith(["read", "write"]), id, "reject");

    expect(status).toBe(403);
    expect(json.error.code).toBe("API_KEY_CANNOT_REVIEW");
    expect(getStore().get(id)!.status).toBe("pending");
  });

  it("lets a key with review approve: the customer gets the perk and the approval email", async () => {
    const id = await customerSubmission();
    const emailsBefore = sent.length;

    const { status } = await reviewWithKey(keyWith(["read", "review"]), id, "approve");

    expect(status).toBe(200);
    expect(getStore().get(id)!.status).toBe("approved");
    expect(getWallet(CUSTOMER_ID, BIZ).activeCount).toBe(1);
    expect(sent.slice(emailsBefore).map((m) => m.to)).toEqual([CUSTOMER_EMAIL]);
  });

  it("lets a key with review reject", async () => {
    const id = await customerSubmission();

    const { status } = await reviewWithKey(keyWith(["read", "review"]), id, "reject");

    expect(status).toBe(200);
    expect(getStore().get(id)!.status).toBe("rejected");
  });

  it("does not let review stand in for write: a key that may read and review approves, but cannot file proof", async () => {
    const key = keyWith(["read", "review"]);
    const id = await customerSubmission();
    expect((await reviewWithKey(key, id, "approve")).status).toBe(200);

    const filed = await post(submit, "/api/v1/submissions", { "x-api-key": key }, {
      campaignId: CAMPAIGN,
      actionId: "ig_sl",
      proofUrl: "https://example.test/screenshots/link.png",
      proofType: "screenshot",
      customerEmail: CUSTOMER_EMAIL,
    });

    expect(filed.status).toBe(403);
    expect((await filed.json()).error.code).toBe("API_KEY_READ_ONLY");
  });

  it("lets an admin key approve, where a write key may not", async () => {
    const first = await customerSubmission("ig_st");
    const second = await customerSubmission("ig_sl");

    expect((await reviewWithKey(keyWith(["admin"]), first, "approve")).status).toBe(200);
    expect((await reviewWithKey(keyWith(["write"]), second, "approve")).status).toBe(403);
  });
});

describe("an agent with review runs the whole loop", () => {
  it("files a customer's proof and approves it itself, with a key the dashboard's route made with review", async () => {
    subscriptions.set(`sub_${BIZ}`, proSubscription(BIZ)); // API keys are a Pro feature
    const minted = await post(mintKey, "/api/v1/api-keys", ownerSignedIn(), {
      agentName: "Marketing bot",
      permissions: ["read", "write", "review"],
    });
    expect(minted.status).toBe(201);
    const { key, permissions } = (await minted.json()).data;
    expect(permissions).toEqual(["read", "write", "review"]);

    const filed = await post(submit, "/api/v1/submissions", { "x-api-key": key }, {
      campaignId: CAMPAIGN,
      actionId: "ig_st",
      proofUrl: "https://example.test/screenshots/story.png",
      proofType: "screenshot",
      customerEmail: CUSTOMER_EMAIL,
    });
    expect(filed.status).toBe(201);
    const id = (await filed.json()).data.submission.id;

    const { status } = await reviewWithKey(key, id, "approve");

    expect(status).toBe(200);
    expect(getWallet(CUSTOMER_ID, BIZ).activeCount).toBe(1);
    expect(sent.map((m) => m.to)).toContain(CUSTOMER_EMAIL);
  });
});

describe("who gets review", () => {
  it("agent sign-in grants review only for review.submissions, and review.submissions grants no write", () => {
    const sorted = (scopes: Parameters<typeof scopesToPermissions>[0]) => scopesToPermissions(scopes).sort();

    expect(sorted(["read.submissions", "review.submissions"])).toEqual(["read", "review"]);
    expect(sorted(["review.submissions"])).toEqual(["review"]);
    expect(sorted(["read.campaigns", "write.campaigns", "write.submissions"])).toEqual(["read", "write"]);
    expect(sorted(["write.submissions", "review.submissions"])).toEqual(["review", "write"]);
  });
});

describe("the MCP reviewSubmission tool", () => {
  it("passes back the refusal to a key without review", async () => {
    mcpCallsTheRealRoutes();
    const id = await customerSubmission();

    const body = await mcpTool(keyWith(["read", "write"]), "reviewSubmission", { submissionId: id, decision: "approve" });

    expect(body.success).toBe(false);
    expect(body.error.code).toBe("API_KEY_CANNOT_REVIEW");
    expect(getStore().get(id)!.status).toBe("pending");
  });

  it("approves with a key that has review", async () => {
    mcpCallsTheRealRoutes();
    const id = await customerSubmission();

    const body = await mcpTool(keyWith(["read", "review"]), "reviewSubmission", { submissionId: id, decision: "approve" });

    expect(body.success).toBe(true);
    expect(getStore().get(id)!.status).toBe("approved");
  });
});

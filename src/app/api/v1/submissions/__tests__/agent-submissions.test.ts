/**
 * An API key files proof for a customer: POST /api/v1/submissions.
 *
 * Every API key belongs to a business, and the agent consent screen describes
 * `write.submissions` as submitting proofs on behalf of customers. Until now
 * every key's submission failed 400 INVALID_USER_ID: the route made the
 * submitter the key's caller id, `agent:<key id>`, which the submission rules
 * refuse. The MCP submitProof tool forwards to this route, so it failed too.
 *
 * A key's submission now belongs to the customer the agent names in
 * `customerEmail`, under the same customer id the public /c form derives from
 * that email, so the perk and the emailed perk link reach that customer. The
 * server records the address the approval email goes to; the request cannot
 * choose another. A key files only on its own business's active campaigns,
 * for actions the campaign allows. A signed-in account still submits as
 * itself.
 *
 * All ids, names and emails here are made up.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { POST as submit } from "../route";
import { POST as submitPublic } from "../public/route";
import { POST as review } from "../review/route";
import { POST as mcp } from "@/app/api/mcp/route";
import { signJWT } from "@/lib/auth";
import { createApiKey } from "@/lib/auth/api-keys";
import { generateCsrfToken } from "@/lib/security/csrf";
import { verifyPerkToken } from "@/lib/security/perk-link";
import { campaignManager } from "@/lib/campaign-state-machine";
import { clearStore as clearSubmissions, getStore, __resetSubmissionsCacheForTests } from "@/lib/submissions";
import { getWallet, clearStore as clearWallets } from "@/lib/perk-wallet";
import { _resetUsage } from "@/lib/billing/enforcement";
import { emailProvider, type EmailMessage } from "@/lib/email";

const BIZ = "biz_test_agent_owner";
const OTHER_BIZ = "biz_test_agent_other";
const CAMPAIGN = "camp_test_agent";
const OTHER_CAMPAIGN = "camp_test_agent_other";
const PAUSED_CAMPAIGN = "camp_test_agent_paused";
const OWNER = "usr_test_agent_owner";
const CUSTOMER_EMAIL = "pat.sample@example.test";
/** The public form's customer id for CUSTOMER_EMAIL, worked out here by hand. */
const CUSTOMER_ID = `cust_${createHash("sha256").update(CUSTOMER_EMAIL).digest("hex").slice(0, 24)}`;

let ip = 0;
let key: ReturnType<typeof createApiKey>;
let sent: EmailMessage[];

function launch(id: string, businessId: string): void {
  campaignManager.launch(id, businessId, {
    name: `Test campaign ${id}`,
    budgetAllocated: 10,
    budgetType: "pct",
    maxCompletions: null,
    expiresInDays: 30,
    actions: ["ig_st", "ig_sl"],
  });
}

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
      headers: { "content-type": "application/json", "x-nf-client-connection-ip": `10.6.0.${ip}`, ...headers },
      body: JSON.stringify(body),
    }),
  );
}

/** A proof for CAMPAIGN's ig_st action, for CUSTOMER_EMAIL, with `overrides` applied. */
function proof(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    campaignId: CAMPAIGN,
    actionId: "ig_st",
    proofUrl: "https://example.test/screenshots/story-1.png",
    proofType: "screenshot",
    customerEmail: CUSTOMER_EMAIL,
    ...overrides,
  };
}

async function fileWithKey(body: Record<string, unknown>) {
  const res = await post(submit, "/api/v1/submissions", { "x-api-key": key.plaintext }, body);
  return { status: res.status, json: await res.json() };
}

function signedIn(sub: string, role: string, businessId: string | null): Record<string, string> {
  const token = signJWT({ sub, role, email: `${sub}@example.test`, businessId, type: "access" });
  return { authorization: `Bearer ${token}`, "x-csrf-token": generateCsrfToken(sub) };
}

beforeEach(() => {
  campaignManager._reset();
  clearSubmissions();
  clearWallets();
  _resetUsage();
  launch(CAMPAIGN, BIZ);
  launch(OTHER_CAMPAIGN, OTHER_BIZ);
  launch(PAUSED_CAMPAIGN, BIZ);
  campaignManager.pause(PAUSED_CAMPAIGN, OWNER, "Paused for the test");
  key = createApiKey({ businessId: BIZ, agentName: "test agent", permissions: ["read", "write"] });
  sent = [];
  vi.spyOn(emailProvider, "send").mockImplementation(async (message) => {
    sent.push(message);
    return { success: true, messageId: "msg_test" };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("an API key files proof for a customer", () => {
  it("files a submission that belongs to the customer it names (201)", async () => {
    const { status, json } = await fileWithKey(proof());
    expect(status).toBe(201);
    expect(json.data.submission.userId).toBe(CUSTOMER_ID);
    expect(json.data.submission.campaignId).toBe(CAMPAIGN);
  });

  it("files it under the id the public form gives the same customer, whatever the email's case", async () => {
    const viaForm = await post(submitPublic, "/api/v1/submissions/public", {}, {
      campaignId: CAMPAIGN,
      actionId: "ig_sl",
      email: "Pat.Sample@Example.TEST",
      proofUrl: "https://example.test/screenshots/link-1.png",
      proofType: "screenshot",
    });
    expect(viaForm.status).toBe(201);
    const formUserId = (await viaForm.json()).data.submission.userId;

    const { status, json } = await fileWithKey(proof());

    expect(status).toBe(201);
    expect(json.data.submission.userId).toBe(formUserId);
  });

  it("records the customer's email for the approval, whatever the request's metadata says", async () => {
    const { status, json } = await fileWithKey(
      proof({ metadata: { email: "someone.else@example.test", name: "Pat Sample", handle: "@pat.sample" } }),
    );
    expect(status).toBe(201);
    const stored = getStore().get(json.data.submission.id)!;
    expect(stored.metadata.email).toBe(CUSTOMER_EMAIL);
    expect(stored.metadata.name).toBe("Pat Sample");
    expect(stored.metadata.handle).toBe("@pat.sample");
    expect(stored.metadata.filedBy).toBe(`agent:${key.record.id}`);
  });

  it("once approved, puts the perk in the customer's wallet and emails the customer their perk link", async () => {
    const { status, json } = await fileWithKey(proof({ metadata: { name: "Pat Sample" } }));
    expect(status).toBe(201);
    const approved = await post(review, "/api/v1/submissions/review", signedIn(OWNER, "business", BIZ), {
      submissionId: json.data.submission.id,
      decision: "approve",
    });
    expect(approved.status).toBe(200);

    expect(getWallet(CUSTOMER_ID, BIZ).activeCount).toBe(1);
    expect(sent.map((m) => m.to)).toEqual([CUSTOMER_EMAIL]);
    const token = `${sent[0].html} ${sent[0].text ?? ""}`.match(/\/perk\/([A-Za-z0-9_-]+)/)?.[1];
    expect(token && verifyPerkToken(token)).toBe(CUSTOMER_ID);
  });

  it("is refused a second submission for the same customer and action (400 DUPLICATE_SUBMISSION)", async () => {
    expect((await fileWithKey(proof())).status).toBe(201);
    const { status, json } = await fileWithKey(proof({ proofUrl: "https://example.test/screenshots/story-2.png" }));
    expect(status).toBe(400);
    expect(json.error.code).toBe("DUPLICATE_SUBMISSION");
  });
});

describe("the one-submission-per-action rule on a new instance", () => {
  it("refuses a key's second submission when the first is only in storage", async () => {
    expect((await fileWithKey(proof())).status).toBe(201);
    __resetSubmissionsCacheForTests(); // a new instance: an empty cache, the stored rows kept

    const { status, json } = await fileWithKey(proof({ proofUrl: "https://example.test/screenshots/story-2.png" }));

    expect(status).toBe(400);
    expect(json.error.code).toBe("DUPLICATE_SUBMISSION");
  });

  it("refuses the public form's second submission when the first is only in storage", async () => {
    const body = {
      campaignId: CAMPAIGN,
      actionId: "ig_st",
      email: CUSTOMER_EMAIL,
      proofUrl: "https://example.test/screenshots/story-1.png",
      proofType: "screenshot",
    };
    expect((await post(submitPublic, "/api/v1/submissions/public", {}, body)).status).toBe(201);
    __resetSubmissionsCacheForTests();

    const res = await post(submitPublic, "/api/v1/submissions/public", {}, { ...body, proofUrl: "https://example.test/screenshots/story-2.png" });

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("DUPLICATE_SUBMISSION");
  });
});

describe("what an API key may not file", () => {
  it("is refused without a customer email (400 CUSTOMER_EMAIL_REQUIRED), and nothing is stored", async () => {
    const { status, json } = await fileWithKey(proof({ customerEmail: undefined }));
    expect(status).toBe(400);
    expect(json.error.code).toBe("CUSTOMER_EMAIL_REQUIRED");
    expect(getStore().size).toBe(0);
  });

  it("is refused a customer email that is not an address (400 INVALID_CUSTOMER_EMAIL)", async () => {
    const { status, json } = await fileWithKey(proof({ customerEmail: "pat.sample" }));
    expect(status).toBe(400);
    expect(json.error.code).toBe("INVALID_CUSTOMER_EMAIL");
  });

  it("is refused another business's campaign (403), and nothing is stored", async () => {
    const { status, json } = await fileWithKey(proof({ campaignId: OTHER_CAMPAIGN }));
    expect(status).toBe(403);
    expect(json.error.code).toBe("TENANT_ACCESS_DENIED");
    expect(getStore().size).toBe(0);
  });

  it("gets the same 403 for a campaign that does not exist", async () => {
    const { status, json } = await fileWithKey(proof({ campaignId: "camp_test_agent_unknown" }));
    expect(status).toBe(403);
    expect(json.error.code).toBe("TENANT_ACCESS_DENIED");
  });

  it("is refused a campaign of its own that is not active (409 CAMPAIGN_NOT_ACTIVE)", async () => {
    const { status, json } = await fileWithKey(proof({ campaignId: PAUSED_CAMPAIGN }));
    expect(status).toBe(409);
    expect(json.error.code).toBe("CAMPAIGN_NOT_ACTIVE");
  });

  it("is refused an action the campaign does not accept (400 ACTION_NOT_ALLOWED)", async () => {
    const { status, json } = await fileWithKey(proof({ actionId: "ig_rl" }));
    expect(status).toBe(400);
    expect(json.error.code).toBe("ACTION_NOT_ALLOWED");
  });
});

describe("a signed-in account", () => {
  it("still submits as itself, and a customerEmail it sends changes nothing", async () => {
    const creator = "usr_test_agent_creator";
    const res = await post(submit, "/api/v1/submissions", signedIn(creator, "influencer", null), proof());
    expect(res.status).toBe(201);
    const { submission } = (await res.json()).data;
    expect(submission.userId).toBe(creator);
    expect(getStore().get(submission.id)!.metadata.email).toBeUndefined();
  });
});

describe("who filed a submission", () => {
  it("cannot be claimed by a signed-in account: a filedBy in its metadata is dropped", async () => {
    const creator = "usr_test_agent_claimer";
    const res = await post(submit, "/api/v1/submissions", signedIn(creator, "influencer", null), proof({
      metadata: { filedBy: `agent:${key.record.id}`, handle: "@claimer" },
    }));
    expect(res.status).toBe(201);
    const stored = getStore().get((await res.json()).data.submission.id)!;
    expect(stored.metadata.filedBy).toBeUndefined();
    expect(stored.metadata.handle).toBe("@claimer");
  });

  it("cannot be claimed on the public form either", async () => {
    const res = await post(submitPublic, "/api/v1/submissions/public", {}, {
      campaignId: CAMPAIGN,
      actionId: "ig_st",
      email: "sam.sample@example.test",
      proofUrl: "https://example.test/screenshots/story-3.png",
      proofType: "screenshot",
      metadata: { filedBy: `agent:${key.record.id}` },
    });
    expect(res.status).toBe(201);
    expect(getStore().get((await res.json()).data.submission.id)!.metadata.filedBy).toBeUndefined();
  });

  it("is the key, when a key files it", async () => {
    const { json } = await fileWithKey(proof({ metadata: { filedBy: "agent:someone-else" } }));
    expect(getStore().get(json.data.submission.id)!.metadata.filedBy).toBe(`agent:${key.record.id}`);
  });
});

describe("the MCP submitProof tool with an API key", () => {
  it("files the proof for the customer it names", async () => {
    // Answer the tool's REST call with the real handler, as the deployed server does.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname !== "/api/v1/submissions") throw new Error(`unexpected request: ${url.pathname}`);
      ip += 1;
      const headers = new Headers(init?.headers);
      headers.set("x-nf-client-connection-ip", `10.6.1.${ip}`);
      return submit(new NextRequest(url, { method: init?.method ?? "GET", headers, body: init?.body as string }));
    });

    const res = await post(mcp, "/api/mcp", { "x-api-key": key.plaintext }, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "submitProof", arguments: proof() },
    });
    const rpc = await res.json();
    const body = JSON.parse(rpc.result.content[0].text);

    expect(body.success).toBe(true);
    expect(body.data.submission.userId).toBe(CUSTOMER_ID);
  });

  it("tells an agent, in the tool's schema, that it must name the customer", async () => {
    const res = await post(mcp, "/api/mcp", {}, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools: Array<{ name: string; inputSchema: { required: string[] } }> = (await res.json()).result.tools;
    expect(tools.find((t) => t.name === "submitProof")!.inputSchema.required).toContain("customerEmail");
  });
});

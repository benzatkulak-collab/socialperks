/**
 * What an MCP tool result says about the REST answer behind it.
 *
 * Each tool forwards to a REST route. The result's `_meta.downstreamStatus`
 * is what that route answered, for every tool that calls one, and
 * `_meta.retryAfterSeconds` is how long the route asked the caller to wait
 * (its Retry-After), or null. A 5xx answer is a failed call (`isError: true`):
 * the route could not answer, and an agent should retry rather than act on
 * the body. A 4xx answer stays a result, as before: its body names the
 * refusal. The content and the other `_meta` fields are unchanged.
 *
 * The tools' REST calls are answered by the real handlers. Only the database
 * (and monitoring) is faked. All ids, names and emails here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn() }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // A configured database, with no in-memory stand-in: every read goes to it.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) }, getInMemoryStore: () => null };
});
vi.mock("@/lib/monitoring", () => ({ captureError: vi.fn() }));

import { POST as mcp } from "../route";
import { GET as submissionsGet, POST as submissionsPost } from "@/app/api/v1/submissions/route";
import { POST as reviewPost } from "@/app/api/v1/submissions/review/route";
import { GET as campaignsGet, POST as campaignsPost } from "@/app/api/v1/campaigns/route";
import { createApiKey } from "@/lib/auth/api-keys";
import { campaignManager } from "@/lib/campaign-state-machine";
import { __resetCampaignHydrationForTests } from "@/lib/campaign-state-machine/persist";
import { clearStore as clearSubmissions } from "@/lib/submissions";

const BIZ = "biz_test_mcp_answer";
const CAMPAIGN = "camp_test_mcp_answer";

// ─── The database ───────────────────────────────────────────────────────────

let campaignReadFails = false;

async function fakeQuery(sql: string) {
  const s = sql.replace(/\s+/g, " ").trim();
  if (/^select/i.test(s) && /from launched_campaign_state where id = /i.test(s)) {
    if (campaignReadFails) throw new Error("connection terminated");
    return { rows: [campaignRow()], rowCount: 1, duration: 0 };
  }
  return { rows: [], rowCount: 0, duration: 0 };
}

function campaignRow() {
  return {
    id: CAMPAIGN,
    business_id: BIZ,
    name: "MCP answer test campaign",
    description: null,
    guidelines: null,
    actions: JSON.stringify(["ig_st"]),
    state: "active",
    budget_allocated: 10,
    budget_spent: 0,
    budget_type: "pct",
    discount_value: 10,
    discount_type: "pct",
    completions: 0,
    max_completions: null,
    ftc_disclosures: null,
    launched_at: "2026-11-01T00:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    transitions: "[]",
  };
}

// ─── The REST side: the real handlers, or a set answer ──────────────────────

type Handler = (req: NextRequest) => Promise<Response>;

const handlers: Record<string, Partial<Record<string, Handler>>> = {
  "/api/v1/submissions": { GET: submissionsGet, POST: submissionsPost },
  "/api/v1/submissions/review": { POST: reviewPost },
  "/api/v1/campaigns": { GET: campaignsGet, POST: campaignsPost },
};

/** When set, every REST call gets this answer instead of a handler's. */
let setAnswer: (() => Response) | null = null;
let ip = 0;

// ─── Calling a tool ─────────────────────────────────────────────────────────

let key: string;

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  isError: boolean;
  _meta: {
    durationMs: number;
    cost: unknown;
    rateLimit: unknown;
    downstreamStatus: number | null;
    retryAfterSeconds: number | null;
  };
}

async function callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const res = await mcp(
    new NextRequest("http://localhost/api/mcp", {
      method: "POST",
      headers: { "x-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  return (await res.json()).result as ToolResult;
}

const proof = (extra: Record<string, unknown> = {}) => ({
  campaignId: CAMPAIGN,
  actionId: "ig_st",
  customerEmail: "pat.sample@example.test",
  proofUrl: "https://example.test/proof/story-4",
  proofType: "screenshot",
  ...extra,
});

beforeEach(() => {
  campaignReadFails = false;
  setAnswer = null;
  dbQuery.mockReset();
  dbQuery.mockImplementation(fakeQuery);
  campaignManager._reset();
  __resetCampaignHydrationForTests();
  clearSubmissions();
  key = createApiKey({ businessId: BIZ, agentName: "test agent", permissions: ["read", "write"] }).plaintext;

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (setAnswer) return setAnswer();
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const handler = handlers[url.pathname]?.[method];
    if (!handler) throw new Error(`unexpected request: ${method} ${url.pathname}`);
    ip += 1;
    const headers = new Headers(init?.headers);
    headers.set("x-nf-client-connection-ip", `10.9.1.${ip}`);
    return handler(new NextRequest(url, { method, headers, body: init?.body as string | undefined }));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── Tests ──────────────────────────────────────────────────────────────────

describe("an MCP tool whose REST call answers 5xx", () => {
  it("is an error, and says how long to wait before retrying", async () => {
    campaignReadFails = true; // POST /api/v1/submissions answers 503, Retry-After: 5

    const result = await callTool("submitProof", proof());

    expect(result.isError).toBe(true);
    expect(result._meta.downstreamStatus).toBe(503);
    expect(result._meta.retryAfterSeconds).toBe(5);
    // The body is still there, as before.
    expect(JSON.parse(result.content[0].text).error.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("reads a Retry-After given as a date", async () => {
    const at = new Date(Date.now() + 30_000).toUTCString();
    setAnswer = () =>
      new Response(JSON.stringify({ success: false, error: { code: "SERVICE_UNAVAILABLE", message: "Retry shortly." } }), {
        status: 503,
        headers: { "content-type": "application/json", "retry-after": at },
      });

    const result = await callTool("listSubmissions", {});

    expect(result.isError).toBe(true);
    expect(result._meta.retryAfterSeconds).toBeGreaterThanOrEqual(28);
    expect(result._meta.retryAfterSeconds).toBeLessThanOrEqual(31);
  });
});

describe("an MCP tool whose REST call answers 4xx", () => {
  it("is still a result, not an error, with the refusal in its body", async () => {
    const result = await callTool("submitProof", proof({ customerEmail: undefined }));

    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text).error.code).toBe("CUSTOMER_EMAIL_REQUIRED");
  });

  it("reports the status, and no wait", async () => {
    const result = await callTool("submitProof", proof({ customerEmail: undefined }));

    expect(result._meta.downstreamStatus).toBe(400);
    expect(result._meta.retryAfterSeconds).toBeNull();
  });
});

describe("every MCP tool that calls the API", () => {
  it.each<[string, Record<string, unknown>]>([
    ["listCampaigns", {}],
    [
      "createCampaign",
      {
        businessId: BIZ,
        name: "MCP answer test: a new campaign",
        description: "Tag us in a story for 10% off.",
        actions: ["ig_st"],
        discountValue: 10,
        discountType: "pct",
        expiresInDays: 30,
      },
    ],
    ["submitProof", proof()],
    ["reviewSubmission", { submissionId: "sub_test_mcp_missing", decision: "reject" }],
    ["listSubmissions", {}],
    ["getCampaignStats", { campaignId: CAMPAIGN }],
  ])("%s reports the REST answer's status", async (name, args) => {
    const result = await callTool(name, args);
    expect(typeof result._meta.downstreamStatus).toBe("number");
  });

  it("keeps the result's existing fields", async () => {
    const result = await callTool("listCampaigns", {});

    expect(result.content[0].type).toBe("text");
    expect(result.isError).toBe(false);
    expect(typeof result._meta.durationMs).toBe("number");
    expect(result._meta.cost).toEqual({ type: "free" });
    expect(result._meta).toHaveProperty("rateLimit");
    expect(result._meta.downstreamStatus).toBe(200);
  });
});

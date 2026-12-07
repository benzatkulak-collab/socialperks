/**
 * Agent sign-in across instances.
 *
 * Production runs as serverless functions, and an instance runs one request
 * at a time. The owner approves an agent in the browser, and the agent then
 * exchanges the code it was given from its own server: the two requests
 * usually land on different instances. The approval used to live only in the
 * memory of the instance that took it, so the exchange failed elsewhere.
 *
 * What holds:
 *   - an approval is saved in the database, and answered with a code only
 *     once it is;
 *   - the exchange works on any instance, once, and only within 60 seconds of
 *     the approval;
 *   - the API key is made at the exchange, and handed out only once its row
 *     is saved; a key that could not be saved is not handed out, and the code
 *     keeps working until it expires;
 *   - neither the code nor the key is stored.
 *
 * Two instances share one fake database: api_keys statements are read the way
 * the key store's own tests read them, agent_authorizations statements are the
 * ones agent-auth.ts names, and a transaction is undone on rollback.
 * Everything else is the real code, loaded once per instance the way a new
 * instance loads it. All keys, ids, emails and URLs here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { readApiKeysStatement, pick, answer, type KeyRow } from "@/__tests__/helpers/fake-api-keys-sql";
import * as agentAuth from "@/lib/auth/agent-auth";

const { dbQuery, dbTransaction } = vi.hoisted(() => ({ dbQuery: vi.fn(), dbTransaction: vi.fn() }));

vi.mock("@/lib/monitoring", () => ({ captureError: () => {} }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // Not an InMemoryConnection, so every store treats this as a configured
  // database: every instance in a test talks to the same one.
  return {
    ...real,
    db: {
      query: (...args: unknown[]) => dbQuery(...args),
      transaction: (...args: unknown[]) => dbTransaction(...args),
    },
  };
});

/** Shaped like a real business id (biz_<user id>): not a uuid. */
const BIZ = "biz_usr_0f1e2d3c4b5a6978";
const OWNER = "usr_0f1e2d3c4b5a6978";

interface ApprovalRow {
  code_hash: string;
  business_id: string;
  approved_by: string;
  agent_name: string;
  scope: string[];
  redirect_uri: string;
  expires_at: number;
  used_at: number | null;
  api_key_id: string | null;
  created_at: number;
}

/** The tables every instance in a test reads and writes. */
let keys: KeyRow[] = [];
let approvals: ApprovalRow[] = [];
/** While true, the database refuses every write to api_keys. */
let keyWritesFail = false;
/** While true, the database refuses every write to agent_authorizations. */
let approvalWritesFail = false;
/** While true, a statement about agent_authorizations never answers. */
let approvalsHang = false;

const DAY_MS = 86_400_000;

/** The statements agent-auth.ts sends about agent_authorizations (none before it saved approvals). */
const AGENT_AUTH_SQL = (agentAuth as Partial<typeof agentAuth>).AGENT_AUTH_SQL ?? {
  save: "(not sent)",
  claim: "(not sent)",
  statementTimeout: "(not sent)",
};

/** Answer a statement as Postgres would, from the tables above; anything else finds nothing. */
async function database(sql: string, params: unknown[] = []) {
  if (sql === AGENT_AUTH_SQL.statementTimeout) return answer([]);
  if (sql === AGENT_AUTH_SQL.save) {
    if (approvalsHang) await new Promise(() => {});
    if (approvalWritesFail) throw new Error("connection terminated");
    const now = Date.now();
    approvals = approvals.filter((r) => r.created_at >= now - DAY_MS);
    const [codeHash, businessId, approvedBy, agentName, scope, redirectUri] = params as [
      string, string, string, string, string[], string,
    ];
    approvals.push({
      code_hash: codeHash,
      business_id: businessId,
      approved_by: approvedBy,
      agent_name: agentName,
      scope,
      redirect_uri: redirectUri,
      expires_at: now + 60_000,
      used_at: null,
      api_key_id: null,
      created_at: now,
    });
    return answer([]);
  }
  if (sql === AGENT_AUTH_SQL.claim) {
    if (approvalsHang) await new Promise(() => {});
    const [codeHash, keyId] = params as [string, string];
    const row = approvals.find((r) => r.code_hash === codeHash && r.used_at === null && r.expires_at > Date.now());
    if (!row) return answer([]);
    row.used_at = Date.now();
    row.api_key_id = keyId;
    return answer([{ business_id: row.business_id, agent_name: row.agent_name, scope: row.scope }]);
  }
  if (/\bagent_authorizations\b/i.test(sql)) throw new Error(`fake agent_authorizations: cannot read this statement: ${sql}`);

  const statement = readApiKeysStatement(sql, params);
  if ((statement.kind === "insert" || statement.kind === "update") && keyWritesFail) {
    throw new Error("connection terminated");
  }
  switch (statement.kind) {
    case "other":
      return answer([]);
    case "insert":
      if (!keys.some((r) => r.id === statement.row.id)) keys.push(statement.row);
      return answer([]);
    case "update": {
      const hit = keys.filter((r) => r.id === statement.id && r.business_id === statement.businessId);
      if (statement.setsInactive) for (const r of hit) r.active = false;
      return answer(hit.map((r) => pick(r, statement.returning)));
    }
    case "select":
      return answer(keys.filter((r) => r[statement.column] === statement.value).map((r) => pick(r, statement.columns)));
  }
}

/** A transaction: its statements go to the same tables, and a rollback undoes them. */
async function transaction() {
  const before = { keys: structuredClone(keys), approvals: structuredClone(approvals) };
  let ended = false;
  return {
    query: (sql: string, params?: unknown[]) => {
      if (ended) throw new Error("transaction already ended");
      return database(sql, params);
    },
    commit: async () => {
      ended = true;
    },
    rollback: async () => {
      ended = true;
      keys = before.keys;
      approvals = before.approvals;
    },
  };
}

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

let ip = 0;
function request(path: string, headers: Record<string, string>, method = "GET", body?: unknown): NextRequest {
  ip += 1;
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      "x-nf-client-connection-ip": `10.9.${Math.floor(ip / 250)}.${ip % 250}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

interface Instance {
  /** The owner clicks "Approve" on the consent page, signed in on this instance. */
  approve(): Promise<Response>;
  /** The agent's server exchanges a code on this instance. */
  exchange(code: string): Promise<Response>;
  /** GET /api/v1/webhooks with an API key: a route that needs a caller. */
  withKey(key: string): Promise<Response>;
}

/** A new instance: every module loads again. */
async function startInstance(): Promise<Instance> {
  vi.resetModules();
  const approveRoute = await import("../agent-auth/approve/route");
  const tokenRoute = await import("../agent-auth/token/route");
  const webhooksRoute = await import("../webhooks/route");
  const { signJWT } = await import("@/lib/auth");
  const { generateCsrfToken } = await import("@/lib/security/csrf");
  const { subscriptions } = await import("@/lib/billing/store");

  // The business is on Pro, so it may authorize agents.
  const now = new Date();
  subscriptions.set(`sub_${BIZ}`, {
    id: `sub_${BIZ}`,
    businessId: BIZ,
    customerId: `cus_${BIZ}`,
    plan: "professional",
    billingPeriod: "monthly",
    status: "active",
    currentPeriodStart: now.toISOString(),
    currentPeriodEnd: new Date(now.getTime() + 30 * 86_400_000).toISOString(),
    cancelAtPeriodEnd: false,
    createdAt: now.toISOString(),
  });

  const owner = () => ({
    authorization: `Bearer ${signJWT({ sub: OWNER, role: "business", email: "owner@example.test", businessId: BIZ, type: "access" })}`,
    "x-csrf-token": generateCsrfToken(OWNER),
  });

  // Whatever the instance reads as it starts has finished before the test goes on.
  await pause();

  return {
    approve: () =>
      approveRoute.POST(
        request("/api/v1/agent-auth/approve", owner(), "POST", {
          agentName: "made-up agent",
          scope: ["read.campaigns", "write.campaigns"],
          redirectUri: "https://agent.example.test/callback",
        }),
      ),
    exchange: (code) =>
      tokenRoute.POST(request("/api/v1/agent-auth/token", {}, "POST", { code, grant_type: "authorization_code" })),
    withKey: (key) => webhooksRoute.GET(request("/api/v1/webhooks", { "x-api-key": key })),
  };
}

/** Approve on `instance` and return the code it answered with. */
async function approveOn(instance: Instance): Promise<string> {
  const res = await instance.approve();
  expect(res.status).toBe(200);
  const code = (await res.json()).data.code as string;
  expect(code).toMatch(/^[0-9a-f]{64}$/);
  return code;
}

beforeEach(() => {
  keys = [];
  approvals = [];
  keyWritesFail = false;
  approvalWritesFail = false;
  approvalsHang = false;
  dbQuery.mockReset();
  dbQuery.mockImplementation(database);
  dbTransaction.mockReset();
  dbTransaction.mockImplementation(transaction);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("an agent approved on one instance", () => {
  it("exchanges its code on another, and its key works on both", async () => {
    const browser = await startInstance();
    const agent = await startInstance();
    const code = await approveOn(browser);

    const res = await agent.exchange(code);

    expect(res.status).toBe(200);
    const body = (await res.json()).data;
    expect(body.access_token).toMatch(/^sp_(live|test)_[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(body).toMatchObject({
      token_type: "bearer",
      scope: "read.campaigns write.campaigns",
      business_id: BIZ,
      agent_name: "made-up agent",
    });
    expect((await agent.withKey(body.access_token)).status).toBe(200);
    expect((await browser.withKey(body.access_token)).status).toBe(200);
  });

  it("gets the permissions its scopes map to", async () => {
    const browser = await startInstance();
    const agent = await startInstance();
    const code = await approveOn(browser);

    expect((await agent.exchange(code)).status).toBe(200);

    expect(keys).toHaveLength(1);
    expect([...(keys[0].permissions as string[])].sort()).toEqual(["read", "write"]);
    expect(keys[0]).toMatchObject({ business_id: BIZ, agent_name: "made-up agent", active: true });
  });

  it("can use its code once, on any instance", async () => {
    const browser = await startInstance();
    const agent = await startInstance();
    const code = await approveOn(browser);
    expect((await agent.exchange(code)).status).toBe(200);

    for (const instance of [agent, browser]) {
      const again = await instance.exchange(code);
      expect(again.status).toBe(400);
      expect((await again.json()).error.code).toBe("INVALID_GRANT");
    }
    expect(keys).toHaveLength(1);
  });

  it("cannot use its code 60 seconds after the approval", async () => {
    const browser = await startInstance();
    const agent = await startInstance();
    const code = await approveOn(browser);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);

    const res = await agent.exchange(code);

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("INVALID_GRANT");
    expect(keys).toHaveLength(0);
  });
});

describe("what is saved", () => {
  it("approving makes no API key; the exchange makes it", async () => {
    const browser = await startInstance();
    const agent = await startInstance();
    const code = await approveOn(browser);
    expect(keys).toHaveLength(0);
    expect(approvals).toHaveLength(1);

    expect((await agent.exchange(code)).status).toBe(200);

    expect(keys).toHaveLength(1);
    expect(approvals[0].used_at).not.toBeNull();
    expect(approvals[0].api_key_id).toBe(keys[0].id);
  });

  it("neither the code nor the key is stored, only the code's hash", async () => {
    const browser = await startInstance();
    const agent = await startInstance();
    const code = await approveOn(browser);
    const key = (await (await agent.exchange(code)).json()).data.access_token as string;

    expect(approvals[0].code_hash).toBe(createHash("sha256").update(code, "utf8").digest("hex"));
    const stored = JSON.stringify({ keys, approvals });
    expect(stored).not.toContain(code);
    expect(stored).not.toContain(key);
  });

  it("an approval saves the agent's name, scopes, return address and approver", async () => {
    const browser = await startInstance();
    await approveOn(browser);

    expect(approvals[0]).toMatchObject({
      business_id: BIZ,
      approved_by: OWNER,
      agent_name: "made-up agent",
      scope: ["read.campaigns", "write.campaigns"],
      redirect_uri: "https://agent.example.test/callback",
    });
  });
});

describe("writes the other instances depend on", () => {
  it("an approval the database refused hands out no code", async () => {
    const browser = await startInstance();
    approvalWritesFail = true;

    const res = await browser.approve();

    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await res.json()).data?.code).toBeUndefined();
  });

  it("a key the database refused is not handed out, and the code still works once it can be saved", async () => {
    const browser = await startInstance();
    const agent = await startInstance();
    const code = await approveOn(browser);
    keyWritesFail = true;

    const refused = await agent.exchange(code);

    expect(refused.status).toBe(503);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(JSON.stringify(await refused.json())).not.toMatch(/sp_(live|test)_/);
    expect(keys).toHaveLength(0);
    expect(approvals[0].used_at).toBeNull();

    keyWritesFail = false;
    const retried = await browser.exchange(code);
    expect(retried.status).toBe(200);
    expect(keys).toHaveLength(1);
  });

  it("an exchange the database does not answer within 5 seconds answers 503, inside the platform's own time limit", async () => {
    const browser = await startInstance();
    const agent = await startInstance();
    const code = await approveOn(browser);
    approvalsHang = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const pending = agent.exchange(code);
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await Promise.race([pending, new Promise<null>((resolve) => setImmediate(() => resolve(null)))]);

    expect(res?.status).toBe(503);
    expect(JSON.stringify(await res!.json())).not.toMatch(/sp_(live|test)_/);
  });

  it("an approval the database does not answer within 5 seconds answers 503", async () => {
    const browser = await startInstance();
    approvalsHang = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const pending = browser.approve();
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await Promise.race([pending, new Promise<null>((resolve) => setImmediate(() => resolve(null)))]);

    expect(res?.status).toBe(503);
    expect((await res!.json()).data?.code).toBeUndefined();
  });
});

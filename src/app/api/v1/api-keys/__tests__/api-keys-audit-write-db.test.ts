/**
 * POST /api/v1/api-keys and DELETE /api/v1/api-keys/[id] answer only once the
 * key's audit_log row is written, on production's path (Postgres, no
 * in-memory store).
 *
 * That row is the record of which business made or revoked which key, read
 * by the founder console on any instance. On Netlify a write still running
 * when the answer is sent may never reach Postgres.
 *
 * Only the database is faked: the audit row's write waits on a promise each
 * test releases. All ids, names and emails here are made up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

// Every query answers "no rows" from the start: the stores read Postgres when
// their modules load, and a read that fails there is not tried again at once.
const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn(async () => ({ rows: [], rowCount: 0, duration: 0 })) }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // A configured database, with no in-memory stand-in: every read and write goes to it.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) }, getInMemoryStore: () => null };
});
vi.mock("@/lib/monitoring", () => ({ captureError: vi.fn() }));

import { POST as createKey } from "../route";
import { DELETE as revokeKey } from "../[id]/route";
import { signJWT } from "@/lib/auth";
import { generateCsrfToken } from "@/lib/security/csrf";
import { subscriptions } from "@/lib/billing/store";

const BIZ = "biz_test_api_key_audit";
const OWNER = "usr_test_api_key_audit_owner";
const KEY_ID = "0f6b8a52-3c1d-4e7f-9a2b-5c6d7e8f9a0b";

/** Where each value sits in persistAuditEntry's INSERT parameters. */
const COL = { action: 0, resourceId: 3, ok: 4 } as const;

const ok = { rows: [], rowCount: 0, duration: 0 };

let ip = 0;

/** The row a revoke's UPDATE … RETURNING hands back: the business's key, now inactive. */
const revokedRow = {
  id: KEY_ID,
  business_id: BIZ,
  agent_name: "test-agent",
  key_hash: "not-a-real-hash",
  key_prefix: "sp_test_0f6b",
  permissions: ["read"],
  active: false,
  last_used_at: null,
  expires_at: null,
  created_at: "2026-03-01T15:00:00.000Z",
};

/**
 * Every query finds nothing (a revoke's UPDATE finds the business's key),
 * except that a write of audit_log waits until `release()` is called.
 * `writes` holds each audit write's parameters.
 */
function holdAuditWrites(): { writes: unknown[][]; release: () => void } {
  const writes: unknown[][] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  dbQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (/^\s*insert into audit_log\b/i.test(sql)) {
      writes.push(params ?? []);
      await held;
    }
    if (/^\s*update api_keys\b/i.test(sql)) return { rows: [revokedRow], rowCount: 1, duration: 0 };
    return ok;
  });
  return { writes, release };
}

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs a request while its audit row's write is held, and reports whether the
 * route answered before the write was released.
 */
async function answerWhileWriteHeld(
  send: () => Promise<Response>,
): Promise<{ answeredBeforeWrite: boolean; res: Response; writes: unknown[][] }> {
  const { writes, release } = holdAuditWrites();
  let answered = false;
  const pending = send().then((res) => {
    answered = true;
    return res;
  });
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  // The write has started and is held. Give the route time to answer anyway.
  await pause();
  const answeredBeforeWrite = answered;
  release();
  return { answeredBeforeWrite, res: await pending, writes };
}

function request(url: string, method: string, body?: unknown): NextRequest {
  ip += 1;
  const token = signJWT({
    sub: OWNER,
    role: "business",
    email: `${OWNER}@example.test`,
    businessId: BIZ,
    type: "access",
  });
  return new NextRequest(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "x-csrf-token": generateCsrfToken(OWNER),
      "content-type": "application/json",
      "x-nf-client-connection-ip": `10.9.8.${ip}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  dbQuery.mockReset();
  dbQuery.mockResolvedValue(ok);
  // API keys are a Pro feature: the business holds an active Pro subscription.
  subscriptions.clear();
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
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the API-key routes wait for the key's audit row to be written", () => {
  it("POST /api/v1/api-keys hands out a new key only after its audit row is written", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      createKey(request("http://localhost/api/v1/api-keys", "POST", { agentName: "test-agent" })),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(201);
    expect(writes[0][COL.action]).toBe("api_key.created");
    expect(writes[0][COL.ok]).toBe(true);
  });

  it("DELETE /api/v1/api-keys/[id] answers a revoke only after its audit row is written", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      revokeKey(request(`http://localhost/api/v1/api-keys/${KEY_ID}`, "DELETE"), {
        params: Promise.resolve({ id: KEY_ID }),
      }),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0][COL.action]).toBe("api_key.revoked");
    expect(writes[0][COL.resourceId]).toBe(KEY_ID);
  });
});

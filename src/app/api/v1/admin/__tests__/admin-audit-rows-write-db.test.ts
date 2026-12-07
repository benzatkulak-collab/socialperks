/**
 * The founder console's impersonation and audit-log routes answer only once
 * their audit_log row is written, on production's path (Postgres, no
 * in-memory store).
 *
 * That row is the record of who looked at or acted as whom, and the console
 * reads it on any instance. On Netlify a write still running when the answer
 * is sent may never reach Postgres.
 *
 * Only the database is faked: it holds the two accounts' auth_users rows, and
 * the audit row's write waits on a promise each test releases. All ids, names
 * and emails here are made up.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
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

import { POST as startImpersonating, DELETE as stopImpersonating } from "../impersonate/route";
import { GET as readAuditLog } from "../audit/route";
import { signJWT } from "@/lib/auth";
import { ensureUsersSeeded, type UserRecord } from "@/lib/auth/user-store";

const ADMIN_ID = "usr_test_audit_rows_admin";

/** Where each value sits in persistAuditEntry's INSERT parameters. */
const COL = { action: 0, ok: 4 } as const;

const ok = { rows: [], rowCount: 0, duration: 0 };

let ip = 0;

/** An account's auth_users row, for the route's read of it by email. */
function accountRow(email: unknown): Record<string, unknown> | undefined {
  const found = [customer, otherAdmin].find((a) => a.email === email);
  return found && {
    id: found.id,
    email: found.email,
    name: found.name,
    password_hash: found.passwordHash,
    role: found.role,
    business_id: found.businessId,
    suspended_at: found.suspendedAt,
    suspension_reason: found.suspensionReason,
    created_at: found.createdAt,
  };
}

/**
 * Every query finds nothing but the two accounts, and a write of audit_log
 * waits until `release()` is called. `writes` holds each write's parameters.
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
    // The audit viewer's count query reads a count.
    if (/count\(\*\)/i.test(sql)) return { rows: [{ count: "0" }], rowCount: 1, duration: 0 };
    const row = /^\s*select \* from auth_users where email = \$1/i.test(sql) ? accountRow(params?.[0]) : undefined;
    if (row) return { rows: [row], rowCount: 1, duration: 0 };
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

function signedIn(role: "admin" | "business", id = ADMIN_ID): string {
  return signJWT({
    sub: id,
    role,
    email: `${id}@example.test`,
    businessId: role === "business" ? `biz_${id}` : null,
    type: "access",
  });
}

function request(url: string, method: string, opts: { token?: string; body?: unknown; cookie?: string } = {}): NextRequest {
  ip += 1;
  const headers: Record<string, string> = { "x-nf-client-connection-ip": `10.9.6.${ip}` };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.cookie) headers.cookie = opts.cookie;
  return new NextRequest(url, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
}

function account(id: string, email: string, role: UserRecord["role"]): UserRecord {
  return {
    id,
    email,
    name: "Test Account",
    passwordHash: "not-a-real-hash",
    role,
    businessId: role === "business" ? `biz_${id}` : null,
    suspendedAt: null,
    suspensionReason: null,
    createdAt: "2026-03-01T15:00:00.000Z",
  };
}

const customer = account("usr_test_audit_rows_customer", "audit-rows-customer@example.test", "business");
const otherAdmin = account("usr_test_audit_rows_other_admin", "audit-rows-other-admin@example.test", "admin");

beforeAll(async () => {
  dbQuery.mockResolvedValue(ok);
  await ensureUsersSeeded();
});

beforeEach(() => {
  dbQuery.mockReset();
  dbQuery.mockResolvedValue(ok);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the founder console waits for its audit rows to be written", () => {
  it("POST /api/v1/admin/impersonate answers only after the impersonation's row is written", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      startImpersonating(
        request("http://localhost/api/v1/admin/impersonate", "POST", {
          token: signedIn("admin"),
          body: { email: customer.email },
        }),
      ),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0][COL.action]).toBe("admin.user.impersonated");
    expect(writes[0][COL.ok]).toBe(true);
  });

  it("POST /api/v1/admin/impersonate refuses another admin only after the refusal's row is written", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      startImpersonating(
        request("http://localhost/api/v1/admin/impersonate", "POST", {
          token: signedIn("admin"),
          body: { email: otherAdmin.email },
        }),
      ),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(403);
    expect(writes[0][COL.action]).toBe("admin.user.impersonated");
    expect(writes[0][COL.ok]).toBe(false);
  });

  it("DELETE /api/v1/admin/impersonate answers only after the end's row is written", async () => {
    const backref = encodeURIComponent(JSON.stringify({ id: ADMIN_ID, email: `${ADMIN_ID}@example.test` }));
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      stopImpersonating(
        request("http://localhost/api/v1/admin/impersonate", "DELETE", { cookie: `sp-imp-admin=${backref}` }),
      ),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0][COL.action]).toBe("admin.user.impersonation_ended");
  });

  it("GET /api/v1/admin/audit answers only after the read's own row is written", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      readAuditLog(request("http://localhost/api/v1/admin/audit", "GET", { token: signedIn("admin") })),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0][COL.action]).toBe("admin.audit_read");
  });

  it("GET /api/v1/admin/audit refuses a non-admin only after the refusal's row is written", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      readAuditLog(
        request("http://localhost/api/v1/admin/audit", "GET", {
          token: signedIn("business", "usr_test_audit_rows_business"),
        }),
      ),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(403);
    expect(writes[0][COL.action]).toBe("tenant.access_denied");
  });
});

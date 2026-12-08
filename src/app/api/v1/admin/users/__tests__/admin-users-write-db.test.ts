/**
 * PATCH /api/v1/admin/users answers a suspension, a lifted suspension, a role
 * change or a password reset only once the account's row in auth_users
 * carries it, on production's path (Postgres, no in-memory store).
 *
 * Other instances read accounts from that row. On Netlify a write still
 * running when the answer is sent may never reach Postgres, and a suspended
 * account would keep signing in on the other instances.
 *
 * Each change's audit_log row is waited for too: it is the record of which
 * admin did it, read by the founder console on any instance.
 *
 * Only the database is faked: it holds the target's auth_users row, answers
 * the route's read of it and its UPDATE, and the write under test waits on a
 * promise each test releases. All ids, names and emails here are made up.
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

import { PATCH } from "../route";
import { signJWT } from "@/lib/auth";
import { ensureUsersSeeded, getUserByEmail, type UserRecord } from "@/lib/auth/user-store";

const ADMIN_ID = "usr_test_users_admin";
const TARGET_EMAIL = "users-target@example.test";

const ok = { rows: [], rowCount: 0, duration: 0 };

let ip = 0;

/** A statement the fake database was sent. */
interface Sent {
  sql: string;
  params: unknown[];
}

/** The target's auth_users row, as the fake database holds it. */
let targetRow: Record<string, unknown>;

function rowOf(record: UserRecord): Record<string, unknown> {
  return {
    id: record.id,
    email: record.email,
    name: record.name,
    password_hash: record.passwordHash,
    role: record.role,
    business_id: record.businessId,
    suspended_at: record.suspendedAt,
    suspension_reason: record.suspensionReason,
    created_at: record.createdAt,
  };
}

/** The value an UPDATE of auth_users sets this column to, or undefined when it leaves it alone. */
function setTo({ sql, params }: Sent, column: string): unknown {
  const m = new RegExp(`\\b${column}\\s*=\\s*\\$(\\d+)`).exec(sql);
  return m ? params[Number(m[1]) - 1] : undefined;
}

/** The target's row read, or changed (each column the UPDATE sets), as Postgres would; anything else finds nothing. */
function answer(sql: string, params: unknown[] = []) {
  if (params[0] === TARGET_EMAIL && /^\s*select \* from auth_users where email = \$1/i.test(sql)) {
    return { rows: [{ ...targetRow }], rowCount: 1, duration: 0 };
  }
  if (params[0] === TARGET_EMAIL && /^\s*update auth_users\b/i.test(sql)) {
    for (const column of Object.keys(targetRow)) {
      const value = setTo({ sql, params }, column);
      if (value !== undefined) targetRow[column] = value;
    }
    return { rows: [{ ...targetRow }], rowCount: 1, duration: 0 };
  }
  return ok;
}

/** The target's auth_users row being changed. */
const targetRowWrite = (sql: string, params?: unknown[]) =>
  /^\s*update auth_users\b/i.test(sql) && params?.[0] === TARGET_EMAIL;
/** A row of audit_log. */
const auditRowWrite = (sql: string) => /^\s*insert into audit_log\b/i.test(sql);

/**
 * The database answers as `answer` does, except that each write `isHeld`
 * picks out waits until `release()` is called. `writes` holds each such write.
 */
function holdWrites(isHeld: (sql: string, params?: unknown[]) => boolean): {
  writes: Sent[];
  release: () => void;
} {
  const writes: Sent[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  dbQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (isHeld(sql, params)) {
      writes.push({ sql, params: params ?? [] });
      await held;
    }
    return answer(sql, params);
  });
  return { writes, release };
}

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs a request while a write is held (by default the target's row), and
 * reports whether the route answered before the write was released.
 */
async function answerWhileWriteHeld(
  send: () => Promise<Response>,
  isHeld: (sql: string, params?: unknown[]) => boolean = targetRowWrite,
): Promise<{ answeredBeforeWrite: boolean; res: Response; writes: Sent[] }> {
  const { writes, release } = holdWrites(isHeld);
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

function patch(body: Record<string, unknown>): Promise<Response> {
  ip += 1;
  const token = signJWT({
    sub: ADMIN_ID,
    role: "admin",
    email: "users-admin@example.test",
    businessId: null,
    type: "access",
  });
  return PATCH(
    new NextRequest("http://localhost/api/v1/admin/users", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-nf-client-connection-ip": `10.9.3.${ip}`,
      },
      body: JSON.stringify({ email: TARGET_EMAIL, ...body }),
    }),
  );
}

const target: UserRecord = {
  id: "usr_test_users_target",
  email: TARGET_EMAIL,
  name: "Test Target",
  passwordHash: "not-a-real-hash",
  role: "business",
  businessId: "biz_test_users_target",
  suspendedAt: null,
  suspensionReason: null,
  createdAt: "2026-03-01T15:00:00.000Z",
};

beforeAll(async () => {
  dbQuery.mockResolvedValue(ok);
  await ensureUsersSeeded();
});

beforeEach(() => {
  dbQuery.mockReset();
  dbQuery.mockResolvedValue(ok);
  targetRow = rowOf(target);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PATCH /api/v1/admin/users waits for the account's row to be written", () => {
  it("answers a suspension only after the row says suspended", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      patch({ action: "suspend", reason: "test reason" }),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(setTo(writes[0], "suspended_at")).toEqual(expect.any(String));
    expect(setTo(writes[0], "suspension_reason")).toBe("test reason");
  });

  it("answers a lifted suspension only after the row says active", async () => {
    targetRow = rowOf({ ...target, suspendedAt: "2026-03-02T09:00:00.000Z", suspensionReason: "earlier" });

    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() => patch({ action: "unsuspend" }));

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(setTo(writes[0], "suspended_at")).toBeNull();
  });

  it("answers a role change only after the row carries the new role", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      patch({ action: "change-role", role: "influencer" }),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(setTo(writes[0], "role")).toBe("influencer");
  });

  it("answers a password reset only after the row carries the new hash", async () => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() =>
      patch({ action: "reset-password", newPassword: "a-new-test-password" }),
    );

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(setTo(writes[0], "password_hash")).not.toBe(target.passwordHash);
    expect(setTo(writes[0], "password_hash")).toBe(getUserByEmail(TARGET_EMAIL)?.passwordHash);
  });
});

describe("PATCH /api/v1/admin/users waits for the change's audit row to be written", () => {
  it.each([
    ["suspend", { action: "suspend", reason: "test reason" }, "admin.user.suspended"],
    ["unsuspend", { action: "unsuspend" }, "admin.user.unsuspended"],
    ["change-role", { action: "change-role", role: "influencer" }, "admin.user.role_changed"],
    ["reset-password", { action: "reset-password", newPassword: "a-new-test-password" }, "admin.user.password_reset"],
  ])("answers %s only after its audit_log row is written", async (_name, body, action) => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(() => patch(body), auditRowWrite);

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0].params[0]).toBe(action);
  });
});

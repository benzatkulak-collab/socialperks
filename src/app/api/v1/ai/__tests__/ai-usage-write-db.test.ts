/**
 * The AI routes answer only once the business's monthly_usage row counts the
 * generation, on production's path (Postgres, no in-memory store).
 *
 * The plan's monthly AI limit is checked against that row on every other
 * instance and after a cold start. On Netlify a write still running when the
 * answer is sent may never reach Postgres, and the generation would never
 * count against the limit.
 *
 * Only the database is faked: the usage write waits on a promise each test
 * releases. All ids, names and emails here are made up.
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

import { POST as generate } from "../generate/route";
import { POST as quickStart } from "../quick-start/route";
import { POST as recommend } from "../recommend/route";
import { signJWT } from "@/lib/auth";
import { generateCsrfToken } from "@/lib/security/csrf";
import { _resetUsage } from "@/lib/billing/enforcement";

const OWNER = "usr_test_ai_usage_owner";
const BIZ = "biz_test_ai_usage";

const ok = { rows: [], rowCount: 0, duration: 0 };

let ip = 0;

/**
 * Every query finds nothing, except that a write of monthly_usage waits until
 * `release()` is called. `writes` holds each write's SQL and parameters.
 */
function holdUsageWrites(): { writes: Array<{ sql: string; params: unknown[] }>; release: () => void } {
  const writes: Array<{ sql: string; params: unknown[] }> = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  dbQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (/^\s*insert into monthly_usage\b/i.test(sql)) {
      writes.push({ sql, params: params ?? [] });
      await held;
    }
    return ok;
  });
  return { writes, release };
}

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs a request while its usage write is held, and reports whether the
 * route answered before the write was released.
 */
async function answerWhileWriteHeld(send: () => Promise<Response>): Promise<{
  answeredBeforeWrite: boolean;
  res: Response;
  writes: Array<{ sql: string; params: unknown[] }>;
}> {
  const { writes, release } = holdUsageWrites();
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

function request(path: string, body: Record<string, unknown>): NextRequest {
  ip += 1;
  const token = signJWT({
    sub: OWNER,
    role: "business",
    email: `${OWNER}@example.test`,
    businessId: BIZ,
    type: "access",
  });
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "x-csrf-token": generateCsrfToken(OWNER),
      "content-type": "application/json",
      "x-nf-client-connection-ip": `10.9.4.${ip}`,
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  _resetUsage();
  dbQuery.mockReset();
  dbQuery.mockResolvedValue(ok);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the AI routes wait for the generation to be counted", () => {
  it.each([
    ["generate", () => generate(request("/api/v1/ai/generate", { businessType: "coffee shop" }))],
    ["quick-start", () => quickStart(request("/api/v1/ai/quick-start", { businessType: "coffee shop" }))],
    ["recommend", () => recommend(request("/api/v1/ai/recommend", { businessType: "coffee shop" }))],
  ])("POST /api/v1/ai/%s answers only after monthly_usage counts it", async (_name, send) => {
    const { answeredBeforeWrite, res, writes } = await answerWhileWriteHeld(send);

    expect(answeredBeforeWrite).toBe(false);
    expect(res.status).toBe(200);
    expect(writes[0].sql).toMatch(/ai_generations/);
    expect(writes[0].params[0]).toBe(BIZ);
  });
});

/**
 * An API key's submission when its campaign cannot be read.
 *
 * A key files only on its own business's campaigns, so the route reads the
 * campaign first; on a new instance that read goes to Postgres. When the read
 * fails, the key must be told to retry (503 with Retry-After), not that the
 * campaign is another business's (403), which an agent would take as final.
 *
 * Only the database is faked. All ids, names and emails here are made up.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { dbQuery } = vi.hoisted(() => ({ dbQuery: vi.fn() }));

vi.mock("@/lib/db/connection", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/connection")>();
  // A configured database, with no in-memory stand-in: every read goes to it.
  return { ...real, db: { query: (...args: unknown[]) => dbQuery(...args) }, getInMemoryStore: () => null };
});
vi.mock("@/lib/monitoring", () => ({ captureError: vi.fn() }));

import { POST } from "../route";
import { createApiKey } from "@/lib/auth/api-keys";

const BIZ = "biz_test_unreadable";
let ip = 0;
let key: string;

/** Every query finds nothing; a read of the campaign table runs `campaignRead`. */
function database(campaignRead: () => Promise<unknown[]>): void {
  dbQuery.mockImplementation(async (sql: string) => {
    if (/\bfrom launched_campaign_state\b/i.test(sql)) {
      const rows = await campaignRead();
      return { rows, rowCount: rows.length, duration: 0 };
    }
    return { rows: [], rowCount: 0, duration: 0 };
  });
}

async function fileWithKey(campaignId: string): Promise<Response> {
  ip += 1;
  return POST(
    new NextRequest("http://localhost/api/v1/submissions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "x-nf-client-connection-ip": `10.5.0.${ip}` },
      body: JSON.stringify({
        campaignId,
        actionId: "ig_st",
        proofUrl: "https://example.test/screenshots/story-1.png",
        proofType: "screenshot",
        customerEmail: "pat.sample@example.test",
      }),
    }),
  );
}

beforeEach(() => {
  dbQuery.mockReset();
  database(async () => []);
  key = createApiKey({ businessId: BIZ, agentName: "test agent", permissions: ["read", "write"] }).plaintext;
});

describe("an API key's submission whose campaign cannot be read", () => {
  it("answers 503 with Retry-After, not 403", async () => {
    database(async () => {
      throw new Error("connection terminated");
    });

    const res = await fileWithKey("camp_test_unreadable");

    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("SERVICE_UNAVAILABLE");
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("still answers 403 when the read works and finds no such campaign", async () => {
    const res = await fileWithKey("camp_test_missing");

    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("TENANT_ACCESS_DENIED");
  });
});

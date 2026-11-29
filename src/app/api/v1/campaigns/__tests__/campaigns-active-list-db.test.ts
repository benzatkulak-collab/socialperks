/**
 * The active campaign list for an account with no business, read from
 * Postgres (production's path: no in-memory store).
 *
 * A read that fails is not "no campaigns": the portal would tell an
 * influencer that no business has a live campaign. It answers 503 with
 * Retry-After instead.
 *
 * Only the database is faked. All ids and names here are made up.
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

import { GET } from "../route";
import { signJWT } from "@/lib/auth";
import { campaignManager } from "@/lib/campaign-state-machine";

let ip = 0;

/** A row of launched_campaign_state as Postgres returns it. */
const ACTIVE_ROW = {
  id: "camp_test_db_active",
  business_id: "biz_test_db",
  name: "Test campaign from Postgres",
  description: "Not part of what the list shows",
  guidelines: null,
  actions: JSON.stringify(["ig_st", "go_ph"]),
  state: "active",
  budget_allocated: "12",
  budget_spent: "4",
  budget_type: "dol",
  discount_value: "12",
  discount_type: "dol",
  completions: "2",
  max_completions: "25",
  ftc_disclosures: null,
  launched_at: new Date("2026-11-20T15:00:00.000Z"),
  expires_at: new Date("2026-12-20T15:00:00.000Z"),
  transitions: "[]",
};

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

async function listAsInfluencer(path = "/api/v1/campaigns?state=active&perPage=100") {
  ip += 1;
  const token = signJWT({
    sub: "usr_test_influencer",
    role: "influencer",
    email: "usr_test_influencer@example.test",
    businessId: null,
    type: "access",
  });
  return GET(
    new NextRequest(`http://localhost${path}`, {
      headers: { authorization: `Bearer ${token}`, "x-nf-client-connection-ip": `10.8.0.${ip}` },
    }),
  );
}

beforeEach(() => {
  campaignManager._reset();
  dbQuery.mockReset();
  database(async () => []);
});

describe("GET /api/v1/campaigns, for an account with no business, read from Postgres", () => {
  it("lists an active row by its id, with its actions and reward", async () => {
    database(async () => [ACTIVE_ROW]);

    const res = await listAsInfluencer();
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.campaigns).toHaveLength(1);
    const [campaign] = json.data.campaigns;
    expect(campaign.id).toBe("camp_test_db_active");
    expect(campaign.name).toBe("Test campaign from Postgres");
    expect(campaign.actions).toEqual(["ig_st", "go_ph"]);
    expect(campaign.budget).toEqual({ allocated: 12, type: "dol" });
    expect(JSON.stringify(json)).not.toContain("Not part of what the list shows");
  });

  it("answers 503 with Retry-After when the read fails, not an empty list", async () => {
    database(async () => {
      throw new Error("connection terminated");
    });

    const res = await listAsInfluencer();

    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("SERVICE_UNAVAILABLE");
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("answers an empty list when the read works and finds no active campaign", async () => {
    const res = await listAsInfluencer();
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.campaigns).toEqual([]);
    expect(json.data.total).toBe(0);
  });
});

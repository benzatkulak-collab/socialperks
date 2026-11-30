/**
 * POST /api/v1/migrate says what the start-up fix-ups did (data.fixups),
 * whether the schema step succeeded or failed. A fix-up never fails the
 * migration and runs before the schema step, so a failed schema step must not
 * hide a fix-up that changed a column, or one that could not. Made-up values
 * only.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { runMigrations } = vi.hoisted(() => ({ runMigrations: vi.fn() }));

vi.mock("@/lib/db/migrate", () => ({
  runMigrations: () => runMigrations(),
  getMigrationState: vi.fn(),
  generateSQL: () => "",
}));

import { POST } from "../route";

const FIXUPS = [
  {
    column: "business_subscriptions.business_id",
    status: "failed",
    to: "text",
    error: "must be owner of table business_subscriptions",
  },
];

const RESULT = {
  migrationName: "schema_auto_0000abcd",
  version: 0,
  tablesCreated: [],
  indexesCreated: 0,
  durationMs: 5,
  fixups: FIXUPS,
};

function post(): NextRequest {
  return new NextRequest("http://localhost/api/v1/migrate", { method: "POST" });
}

beforeEach(() => {
  runMigrations.mockReset();
});

describe("POST /api/v1/migrate", () => {
  it("answers a failed schema step with the fix-ups' outcomes too", async () => {
    runMigrations.mockResolvedValue({
      ...RESULT,
      success: false,
      skipped: false,
      error: "canceling statement due to lock timeout",
    });

    const res = await POST(post());

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      success: false,
      error: { code: "MIGRATION_FAILED", message: "canceling statement due to lock timeout" },
      data: { fixups: FIXUPS },
    });
  });

  it("answers an applied schema, and one already applied, with the fix-ups' outcomes", async () => {
    for (const skipped of [false, true]) {
      runMigrations.mockResolvedValue({ ...RESULT, success: true, skipped });

      const res = await POST(post());

      expect(res.status).toBe(200);
      expect((await res.json()).data.fixups).toEqual(FIXUPS);
    }
  });
});

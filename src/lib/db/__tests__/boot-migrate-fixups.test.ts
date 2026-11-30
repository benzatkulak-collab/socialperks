/**
 * What a boot fix-up did is said at boot: a column it changed in the log, and
 * one it could not change loudly in the log and in an error report, while the
 * migration itself still counts as done. runMigrations never fails over a
 * fix-up, so without this a failed one would show up nowhere. Made-up values
 * only.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { runMigrations, captureError } = vi.hoisted(() => ({ runMigrations: vi.fn(), captureError: vi.fn() }));

vi.mock("../migrate", () => ({ runMigrations: () => runMigrations() }));
vi.mock("@/lib/monitoring", () => ({ captureError: (...args: unknown[]) => captureError(...args) }));

const saved = { runtime: process.env.NEXT_RUNTIME, url: process.env.DATABASE_URL };

const applied = {
  success: true,
  migrationName: "schema_auto_0000abcd",
  version: 0,
  tablesCreated: [],
  indexesCreated: 0,
  durationMs: 5,
  skipped: true,
};

beforeEach(() => {
  process.env.NEXT_RUNTIME = "nodejs";
  process.env.DATABASE_URL = "postgres://made-up:made-up@127.0.0.1:5432/made-up";
  runMigrations.mockReset();
  captureError.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  if (saved.runtime === undefined) delete process.env.NEXT_RUNTIME;
  else process.env.NEXT_RUNTIME = saved.runtime;
  if (saved.url === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = saved.url;
});

const lines = (spy: unknown) => (spy as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));

describe("a boot fix-up", () => {
  it("logs a column it changed", async () => {
    runMigrations.mockResolvedValue({
      ...applied,
      fixups: [{ column: "business_subscriptions.business_id", status: "changed", to: "text" }],
    });
    const { runBootMigrations } = await import("../boot-migrate");

    await runBootMigrations();

    const warned = lines(console.warn);
    expect(warned[0]).toContain("Schema migrations ok");
    expect(warned).toContainEqual(
      expect.stringContaining("Schema fix-up: changed business_subscriptions.business_id from uuid to text"),
    );
    expect(console.error).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
  });

  it("reports a column it could not change, in the log and as an error, without failing the migration", async () => {
    runMigrations.mockResolvedValue({
      ...applied,
      fixups: [
        {
          column: "business_subscriptions.business_id",
          status: "failed",
          to: "text",
          error: "must be owner of table business_subscriptions",
        },
      ],
    });
    const { runBootMigrations } = await import("../boot-migrate");

    await runBootMigrations();

    expect(lines(console.warn)[0]).toContain("Schema migrations ok");
    const failedLine = lines(console.error).find((l) => l.includes("business_subscriptions.business_id"));
    expect(failedLine).toContain("Schema fix-up FAILED");
    expect(failedLine).toContain("must be owner of table business_subscriptions");
    expect(captureError).toHaveBeenCalledTimes(1);
    const [reported, context] = captureError.mock.calls[0] as [Error, Record<string, unknown>];
    expect(reported.message).toContain("business_subscriptions.business_id");
    expect(reported.message).toContain("must be owner of table business_subscriptions");
    expect(context).toMatchObject({ source: "boot-migrate.fixup", column: "business_subscriptions.business_id" });
  });

  it("says nothing when the column needed no change", async () => {
    runMigrations.mockResolvedValue({
      ...applied,
      fixups: [{ column: "business_subscriptions.business_id", status: "not-needed" }],
    });
    const { runBootMigrations } = await import("../boot-migrate");

    await runBootMigrations();

    expect(lines(console.warn).filter((l) => l.includes("fix-up"))).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
  });
});

/**
 * A boot migration that fails says why, in the error it reports and in the
 * log line. runMigrations catches its own errors and returns them in
 * `result.error`, so before this the report named only the migration, and a
 * failure such as a lock timeout or a missing table ownership showed up
 * nowhere. Made-up values only.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { runMigrations, captureError } = vi.hoisted(() => ({ runMigrations: vi.fn(), captureError: vi.fn() }));

vi.mock("../migrate", () => ({ runMigrations: () => runMigrations() }));
vi.mock("@/lib/monitoring", () => ({ captureError: (...args: unknown[]) => captureError(...args) }));

const saved = { runtime: process.env.NEXT_RUNTIME, url: process.env.DATABASE_URL };

beforeEach(() => {
  process.env.NEXT_RUNTIME = "nodejs";
  process.env.DATABASE_URL = "postgres://made-up:made-up@127.0.0.1:5432/made-up";
  runMigrations.mockReset();
  captureError.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  if (saved.runtime === undefined) delete process.env.NEXT_RUNTIME;
  else process.env.NEXT_RUNTIME = saved.runtime;
  if (saved.url === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = saved.url;
});

describe("a boot migration that fails", () => {
  it("reports the error itself, not only the migration's name", async () => {
    runMigrations.mockResolvedValue({
      success: false,
      migrationName: "schema_auto_0000abcd",
      version: 0,
      tablesCreated: [],
      indexesCreated: 0,
      durationMs: 5,
      skipped: false,
      error: "canceling statement due to lock timeout",
    });
    const { runBootMigrations } = await import("../boot-migrate");

    await runBootMigrations();

    expect(captureError).toHaveBeenCalledTimes(1);
    const [reported] = captureError.mock.calls[0] as [Error];
    expect(reported.message).toContain("schema_auto_0000abcd");
    expect(reported.message).toContain("canceling statement due to lock timeout");
    expect(String(vi.mocked(console.warn).mock.calls[0]?.[0])).toContain("canceling statement due to lock timeout");
  });
});

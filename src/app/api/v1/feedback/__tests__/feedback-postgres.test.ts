/**
 * POST /api/v1/feedback saves to analytics_events, against a real Postgres.
 *
 * The route wrote columns analytics_events never had (event_type, properties,
 * occurred_at): every schema this repo has made gives it type, entity_id,
 * entity_type, data and timestamp. Postgres refused every write, the route
 * logged a warning and answered "recorded", and no feedback was ever saved. A
 * fake database takes any column, so no test saw it. Here the real statement
 * runs.
 *
 * Runs only when TEST_DATABASE_URL names a Postgres server where it may create,
 * and then drop, a database of its own; CI's test job sets one. Skipped
 * otherwise. All values here are made up.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import postgres from "postgres";
import { NextRequest } from "next/server";

const { captureError } = vi.hoisted(() => ({ captureError: vi.fn() }));
vi.mock("@/lib/monitoring", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/monitoring")>()),
  captureError: (...args: unknown[]) => captureError(...args),
}));

const SERVER = process.env.TEST_DATABASE_URL;
const DATABASE = `sp_feedback_test_${process.pid}`;

let admin: postgres.Sql;
let direct: postgres.Sql;
let closeDb: (() => Promise<void>) | undefined;
const previousUrl = process.env.DATABASE_URL;
let ip = 0;
let route: typeof import("@/app/api/v1/feedback/route");

function feedback(body: unknown): NextRequest {
  ip += 1;
  return new NextRequest("http://localhost/api/v1/feedback", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-nf-client-connection-ip": `10.9.7.${ip}`,
      "user-agent": "made-up-agent/1.0",
    },
    body: JSON.stringify(body),
  });
}

// In CI these tests must run: skipped there, the wrong columns would pass again.
it.runIf(process.env.CI)("runs in CI, where TEST_DATABASE_URL is set, so the tests below are not skipped", () => {
  expect(SERVER, "TEST_DATABASE_URL is not set in CI").toBeTruthy();
});

describe.skipIf(!SERVER)("POST /api/v1/feedback on a real Postgres", () => {
  beforeAll(async () => {
    admin = postgres(SERVER!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${DATABASE}`);
    const url = new URL(SERVER!);
    url.pathname = `/${DATABASE}`;
    process.env.DATABASE_URL = url.toString();
    direct = postgres(url.toString(), { max: 1, onnotice: () => {} });

    vi.resetModules();
    const connection = await import("@/lib/db/connection");
    closeDb = () => connection.db.close();
    const { generateSQL } = await import("@/lib/db/migrate");
    await direct.unsafe(generateSQL());
    route = await import("@/app/api/v1/feedback/route");
  });

  beforeEach(async () => {
    captureError.mockClear();
    await direct`delete from analytics_events`;
  });

  afterAll(async () => {
    await closeDb?.().catch(() => {});
    await direct?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });

  it("saves an NPS score as one analytics event, with its message, context and sender", async () => {
    const res = await route.POST(
      feedback({ type: "nps", score: 9, message: "Made-up praise", context: { page: "/dashboard" } }),
    );

    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ recorded: true });
    const rows = await direct`
      select id, type, entity_id, entity_type, data, source, ip_address, user_agent, user_id
        from analytics_events`;
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({
      type: "feedback.nps",
      entity_type: "feedback",
      source: "feedback",
      ip_address: `10.9.7.${ip}`,
      user_agent: "made-up-agent/1.0",
      user_id: null,
      data: { score: 9, message: "Made-up praise", context: { page: "/dashboard" } },
    });
    // The feedback is its own entity.
    expect(row.entity_id).toBe(row.id);
    // Saved as a JSON object, not as one JSON string holding it.
    const [{ kind }] = await direct`select jsonb_typeof(data) as kind from analytics_events`;
    expect(kind).toBe("object");
    expect(captureError).not.toHaveBeenCalled();
  });

  it("saves a bug report with no score", async () => {
    const res = await route.POST(feedback({ type: "bug", message: "Made-up bug" }));

    expect(res.status).toBe(200);
    const rows = await direct`select type, data from analytics_events`;
    expect(rows).toEqual([{ type: "feedback.bug", data: { score: null, message: "Made-up bug", context: null } }]);
  });

  it("a write that fails is reported and answered as not saved, never as recorded", async () => {
    await direct.unsafe(`ALTER TABLE analytics_events RENAME TO analytics_events_away`);
    try {
      const res = await route.POST(feedback({ type: "other", message: "Made-up note" }));

      expect(res.status).toBe(503);
      expect(captureError).toHaveBeenCalledWith(
        expect.objectContaining({ code: "42P01" }),
        expect.objectContaining({ source: "feedback.save", type: "other" }),
      );
    } finally {
      await direct.unsafe(`ALTER TABLE analytics_events_away RENAME TO analytics_events`);
    }
  });
});

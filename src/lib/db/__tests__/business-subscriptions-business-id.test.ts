/**
 * business_subscriptions.business_id holds the app's business ids
 * (biz_<user id>), which are not uuids. Production's first schema made it a
 * uuid with a foreign key to businesses, a table the app never fills, so
 * Postgres refused every subscription the Stripe webhook tried to store.
 *
 * A new database gets the column as text with no foreign key. An existing uuid
 * column is changed in place by the boot migration (migrate.ts), which
 * src/lib/billing/__tests__/subscription-business-id-postgres.test.ts runs
 * against a real Postgres.
 */

import { describe, it, expect } from "vitest";
import { generateSQL } from "../migrate";

function subscriptionsTable(ddl: string): string {
  const start = ddl.indexOf("CREATE TABLE IF NOT EXISTS business_subscriptions (");
  expect(start).toBeGreaterThanOrEqual(0);
  return ddl.slice(start, ddl.indexOf(");", start));
}

describe("business_subscriptions.business_id in a new database", () => {
  it("is text, so a business id such as biz_usr_0f1e2d3c4b5a6978 fits", () => {
    expect(subscriptionsTable(generateSQL())).toMatch(/^\s*business_id TEXT NOT NULL,$/m);
  });

  it("has no foreign key to businesses, which holds no row for the app's businesses", () => {
    expect(subscriptionsTable(generateSQL())).not.toMatch(/business_id[^\n]*REFERENCES/);
  });
});

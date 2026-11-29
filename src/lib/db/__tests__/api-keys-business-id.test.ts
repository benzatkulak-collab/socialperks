/**
 * api_keys.business_id holds the app's business ids (biz_<user id>), which
 * are not uuids. The column was a uuid with a foreign key to businesses, a
 * table the app never fills, so Postgres refused every key the store tried to
 * save, and the store only logged it: no key reached the database, and none
 * could be checked on another instance, or after a restart.
 *
 * A new database gets the column as text with no foreign key. An existing one
 * is changed in place by the boot migration (migrate.ts), which
 * src/lib/auth/__tests__/api-keys-postgres.test.ts runs against a real
 * Postgres.
 */

import { describe, it, expect } from "vitest";
import { generateSQL } from "../migrate";

function apiKeysTable(ddl: string): string {
  const start = ddl.indexOf("CREATE TABLE IF NOT EXISTS api_keys (");
  expect(start).toBeGreaterThanOrEqual(0);
  return ddl.slice(start, ddl.indexOf(");", start));
}

describe("api_keys.business_id in a new database", () => {
  it("is text, so a business id such as biz_usr_0f1e2d3c4b5a6978 fits", () => {
    expect(apiKeysTable(generateSQL())).toMatch(/^\s*business_id TEXT,$/m);
  });

  it("has no foreign key to businesses, which holds no row for the app's businesses", () => {
    expect(apiKeysTable(generateSQL())).not.toMatch(/business_id[^\n]*REFERENCES/);
  });
});

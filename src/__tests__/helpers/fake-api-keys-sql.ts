/**
 * Reading the statements the API-key store (src/lib/auth/api-keys.ts) sends
 * about the api_keys table, for tests that fake the database. Test-only.
 *
 * A fake that answers every api_keys query with the same rows cannot tell a
 * lookup from a revoke, so it can neither show a revoke that the database did
 * not record nor return the row a revoke changed. This reads each statement
 * the way Postgres would: which row an INSERT adds, which rows an UPDATE
 * changes and which columns it returns, and which column a SELECT filters on.
 * A statement about api_keys it cannot read throws, so a test notices a query
 * it did not expect; a statement about any other table is "other".
 */

/** One api_keys row, by column name, as Postgres returns it. */
export type KeyRow = Record<string, unknown>;

export type ApiKeysStatement =
  | { kind: "insert"; row: KeyRow }
  | { kind: "update"; id: unknown; businessId: unknown; setsInactive: boolean; returning: string[] }
  | { kind: "select"; columns: string[]; column: string; value: unknown }
  | { kind: "other" };

const columns = (list: string) => list.split(",").map((c) => c.trim().toLowerCase());

export function readApiKeysStatement(sql: string, params: unknown[] = []): ApiKeysStatement {
  const s = sql.replace(/\s+/g, " ").trim();
  if (!/\bapi_keys\b/i.test(s)) return { kind: "other" };
  let m: RegExpExecArray | null;

  if ((m = /^insert into api_keys \(([^)]*)\) values \((.*)\)$/i.exec(s.replace(/ on conflict .*$/i, "")))) {
    const cols = columns(m[1]);
    const values = m[2].split(",").map((v) => v.trim());
    const row: KeyRow = {};
    cols.forEach((c, i) => {
      const param = /^\$(\d+)$/.exec(values[i] ?? "");
      if (param) row[c] = params[Number(param[1]) - 1];
    });
    return { kind: "insert", row };
  }

  if ((m = /^update api_keys set (.*) where id = \$1 and business_id = \$2(?: returning (.*))?$/i.exec(s))) {
    return {
      kind: "update",
      id: params[0],
      businessId: params[1],
      setsInactive: /\bactive = false\b/i.test(m[1]),
      returning: m[2] ? columns(m[2]) : [],
    };
  }

  if ((m = /^select (.*) from api_keys where (\w+) = (\$1|true)$/i.exec(s))) {
    return {
      kind: "select",
      columns: columns(m[1]),
      column: m[2].toLowerCase(),
      value: m[3].toLowerCase() === "true" ? true : params[0],
    };
  }

  throw new Error(`fake api_keys: cannot read this statement: ${s}`);
}

/** The named columns of a row, as a SELECT or RETURNING list gives them. */
export function pick(row: KeyRow, cols: string[]): KeyRow {
  return Object.fromEntries(cols.map((c) => [c, row[c]]));
}

/** A query answer, shaped like the one src/lib/db/connection.ts returns. */
export function answer(rows: KeyRow[]): { rows: KeyRow[]; rowCount: number; duration: number } {
  return { rows, rowCount: rows.length, duration: 0 };
}

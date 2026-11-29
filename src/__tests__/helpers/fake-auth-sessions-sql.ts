/**
 * Reading the statements the session store (src/lib/auth/index.ts) sends
 * about the auth_sessions table, for tests that fake the database. Test-only.
 *
 * A fake that answers every auth_sessions query with the same rows cannot
 * tell a lookup of one token from a load of all of them, or a sign-out the
 * database recorded from one it refused. This reads each statement the way
 * Postgres would: which row an INSERT adds (its timestamps included), which
 * token a SELECT or DELETE names, and which columns come back. A statement
 * about auth_sessions it cannot read throws, so a test notices a query it did
 * not expect; a statement about any other table is "other".
 */

/** One auth_sessions row, by column name, as Postgres returns it (timestamps as ISO strings). */
export type SessionRow = Record<string, unknown>;

export type AuthSessionsStatement =
  | { kind: "insert"; row: SessionRow }
  | { kind: "select"; columns: string[]; token: unknown }
  | { kind: "select-unexpired"; columns: string[] }
  | { kind: "delete"; token: unknown; returning: string[] }
  | { kind: "other" };

const columns = (list: string) => list.split(",").map((c) => c.trim().toLowerCase());

/** The value one item of an INSERT's VALUES list stands for. */
function valueOf(item: string, params: unknown[]): unknown {
  let m: RegExpExecArray | null;
  if ((m = /^\$(\d+)$/.exec(item))) return params[Number(m[1]) - 1];
  // to_timestamp($n/1000.0): milliseconds since the epoch.
  if ((m = /^to_timestamp\(\$(\d+)\s*\/\s*1000(?:\.0)?\)$/i.exec(item))) {
    return new Date(Number(params[Number(m[1]) - 1])).toISOString();
  }
  if (/^now\(\)$/i.test(item)) return new Date().toISOString();
  throw new Error(`fake auth_sessions: cannot read this value: ${item}`);
}

export function readAuthSessionsStatement(sql: string, params: unknown[] = []): AuthSessionsStatement {
  const s = sql.replace(/\s+/g, " ").trim();
  if (!/\bauth_sessions\b/i.test(s)) return { kind: "other" };
  let m: RegExpExecArray | null;

  if ((m = /^insert into auth_sessions \(([^)]*)\) values \((.*)\)$/i.exec(s.replace(/ on conflict .*$/i, "")))) {
    const cols = columns(m[1]);
    const values = m[2].split(",").map((v) => v.trim());
    const row: SessionRow = {};
    cols.forEach((c, i) => {
      row[c] = valueOf(values[i] ?? "", params);
    });
    return { kind: "insert", row };
  }

  if ((m = /^select (.*) from auth_sessions where token = \$1$/i.exec(s))) {
    return { kind: "select", columns: columns(m[1]), token: params[0] };
  }

  // The session store no longer sends this (it read every session at start);
  // it is read so that tests run against older code fail for their own reason.
  if ((m = /^select (.*) from auth_sessions where expires_at > now\(\)$/i.exec(s))) {
    return { kind: "select-unexpired", columns: columns(m[1]) };
  }

  if ((m = /^delete from auth_sessions where token = \$1(?: returning (.*))?$/i.exec(s))) {
    return { kind: "delete", token: params[0], returning: m[1] ? columns(m[1]) : [] };
  }

  throw new Error(`fake auth_sessions: cannot read this statement: ${s}`);
}

/** The named columns of a row, as a SELECT or RETURNING list gives them. */
export function pick(row: SessionRow, cols: string[]): SessionRow {
  return Object.fromEntries(cols.map((c) => [c, row[c]]));
}

/** A query answer, shaped like the one src/lib/db/connection.ts returns. */
export function answer(rows: SessionRow[]): { rows: SessionRow[]; rowCount: number; duration: number } {
  return { rows, rowCount: rows.length, duration: 0 };
}

/**
 * jsonb columns: how a value goes in, and how one comes out.
 *
 * Writing. postgres.js turns a parameter that Postgres types as jsonb into
 * JSON with JSON.stringify. A writer that passes JSON text it already made
 * gets that text encoded a second time, and the column holds a JSON string
 * ("{\"theme\":\"dark\"}") instead of the object: jsonb_typeof says
 * 'string', -> and ->> find nothing, and a GIN index sees one scalar, with
 * no error anywhere. The writers here send JSON text and cast it twice:
 *
 *     INSERT INTO t (c) VALUES ($1::text::jsonb)    -- params: [JSON.stringify(value)]
 *
 * The parameter is then text, which postgres.js sends untouched, and
 * Postgres parses it into the object or array. Passing the object or array
 * itself to a plain $1 stores it correctly too. The cast is used because its
 * mistake is loud: a value sent without JSON.stringify is refused ("invalid
 * input syntax for type json"), where a plain $1 given JSON text stores the
 * string without a word.
 *
 * Reading. Rows written before every writer did that hold the string until
 * something rewrites them, so a reader takes the value through jsonbObject
 * or jsonbArray, which return the object or array either way.
 */

/** The JSON value a jsonb column's value stands for, undoing a second encoding. */
function decoded(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** The object a jsonb column holds, or null when it holds no object. */
export function jsonbObject(value: unknown): Record<string, unknown> | null {
  const v = decoded(value);
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** The array a jsonb column holds, or null when it holds no array. */
export function jsonbArray(value: unknown): unknown[] | null {
  const v = decoded(value);
  return Array.isArray(v) ? v : null;
}

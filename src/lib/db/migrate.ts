/**
 * Schema-Driven Migration System for Social Perks
 * ─────────────────────────────────────────────────
 * Generates DDL from the SCHEMA object in schema.ts and applies it
 * via the db.query() interface from connection.ts.
 *
 * This is the single, authoritative migration path: read the TypeScript schema
 * definition, emit CREATE TABLE / CREATE INDEX SQL, and run it idempotently.
 * Used by /api/v1/migrate and `npm run db:migrate`. (A legacy hand-written
 * migrations.ts + init.ts/seed-data.ts bootstrap once existed alongside this but
 * was dead and had drifted from the schema, so it was removed.)
 *
 * Usage:
 *   import { generateSQL, runMigrations, getMigrationState } from "./migrate";
 *   const ddl = generateSQL();             // inspect the SQL
 *   const result = await runMigrations();   // apply if not already done
 *   const state = await getMigrationState(); // check status
 */

import { SCHEMA, TABLE_NAMES } from "./schema";
import { db, InMemoryConnection } from "./connection";
import type { DatabaseConnection, TransactionClient } from "./connection";

// ─── Type Mapping ───────────────────────────────────────────────────────────

/**
 * Maps the TypeScript ColumnType strings from schema.ts to Postgres SQL types.
 */
const TYPE_MAP: Record<string, string> = {
  uuid: "UUID",
  text: "TEXT",
  "varchar(255)": "VARCHAR(255)",
  "varchar(50)": "VARCHAR(50)",
  "varchar(100)": "VARCHAR(100)",
  int: "INTEGER",
  bigint: "BIGINT",
  "decimal(10,2)": "DECIMAL(10,2)",
  "decimal(5,4)": "DECIMAL(5,4)",
  float: "DOUBLE PRECISION",
  boolean: "BOOLEAN",
  timestamptz: "TIMESTAMPTZ",
  jsonb: "JSONB",
  "text[]": "TEXT[]",
};

function mapType(columnType: string): string {
  const mapped = TYPE_MAP[columnType];
  if (!mapped) {
    // Handle any varchar(N) or decimal(P,S) patterns not in the static map
    const varcharMatch = columnType.match(/^varchar\((\d+)\)$/);
    if (varcharMatch) return `VARCHAR(${varcharMatch[1]})`;

    const decimalMatch = columnType.match(/^decimal\((\d+),(\d+)\)$/);
    if (decimalMatch) return `DECIMAL(${decimalMatch[1]},${decimalMatch[2]})`;

    // Fallback: return as-is (uppercase)
    return columnType.toUpperCase();
  }
  return mapped;
}

// ─── SQL Generation ─────────────────────────────────────────────────────────

/**
 * Topologically sort tables so that tables referenced by foreign keys are
 * created before the tables that reference them. Handles circular
 * dependencies (like users <-> influencers) by deferring the FK constraint
 * via ALTER TABLE statements emitted after all CREATE TABLEs.
 */
function getTableCreationOrder(): {
  ordered: string[];
  deferredFKs: Array<{
    table: string;
    column: string;
    refTable: string;
    refColumn: string;
    onDelete: string;
  }>;
} {
  const tables = Object.keys(SCHEMA);
  const deps = new Map<string, Set<string>>();

  // Build dependency graph: table -> set of tables it depends on
  for (const tableName of tables) {
    const tableDef = SCHEMA[tableName as keyof typeof SCHEMA];
    const tableDeps = new Set<string>();
    for (const [, col] of Object.entries(tableDef.columns)) {
      if (col.references && tables.includes(col.references.table)) {
        tableDeps.add(col.references.table);
      }
    }
    // Remove self-references (a table can reference itself)
    tableDeps.delete(tableName);
    deps.set(tableName, tableDeps);
  }

  // Kahn's algorithm for topological sort
  const ordered: string[] = [];
  const remaining = new Map(deps);
  const deferredFKs: Array<{
    table: string;
    column: string;
    refTable: string;
    refColumn: string;
    onDelete: string;
  }> = [];

  // Iteratively pick tables with no unresolved dependencies
  let changed = true;
  while (changed && remaining.size > 0) {
    changed = false;
    for (const [table, tableDeps] of remaining) {
      // Remove already-ordered tables from deps
      for (const dep of tableDeps) {
        if (ordered.includes(dep)) {
          tableDeps.delete(dep);
        }
      }
      if (tableDeps.size === 0) {
        ordered.push(table);
        remaining.delete(table);
        changed = true;
      }
    }
  }

  // Any remaining tables have circular dependencies.
  // Add them and defer their foreign keys.
  if (remaining.size > 0) {
    for (const [table] of remaining) {
      ordered.push(table);
    }

    // For circular-dependency tables, identify which FKs need deferral
    for (const [table] of remaining) {
      const tableDef = SCHEMA[table as keyof typeof SCHEMA];
      for (const [colName, col] of Object.entries(tableDef.columns)) {
        if (col.references) {
          const refTableIdx = ordered.indexOf(col.references.table);
          const thisTableIdx = ordered.indexOf(table);
          // If the referenced table comes after this table, defer the FK
          if (refTableIdx >= thisTableIdx && col.references.table !== table) {
            deferredFKs.push({
              table,
              column: colName,
              refTable: col.references.table,
              refColumn: col.references.column,
              onDelete: col.references.onDelete,
            });
          }
        }
      }
    }
  }

  return { ordered, deferredFKs };
}

/**
 * Generate the complete DDL (CREATE TABLE + CREATE INDEX statements)
 * from the SCHEMA object. Returns a single SQL string.
 *
 * Features:
 * - Proper column types via TYPE_MAP
 * - NOT NULL constraints
 * - DEFAULT values
 * - FOREIGN KEY inline references (where dependency order allows)
 * - Deferred ALTER TABLE ADD CONSTRAINT for circular FK dependencies
 * - CREATE [UNIQUE] INDEX statements
 * - IF NOT EXISTS for idempotent re-runs
 */
export function generateSQL(): string {
  const { ordered, deferredFKs } = getTableCreationOrder();
  const statements: string[] = [];

  // Enable UUID generation extension
  statements.push("CREATE EXTENSION IF NOT EXISTS \"pgcrypto\";");
  statements.push("");

  // Track which FKs are deferred so we skip them in CREATE TABLE
  const deferredSet = new Set(
    deferredFKs.map((fk) => `${fk.table}.${fk.column}`),
  );

  // ── CREATE TABLE statements ─────────────────────────────────────────────

  for (const tableName of ordered) {
    const tableDef = SCHEMA[tableName as keyof typeof SCHEMA];
    const colDefs: string[] = [];

    for (const [colName, col] of Object.entries(tableDef.columns)) {
      let def = `  ${colName} ${mapType(col.type)}`;

      // Primary key for id column
      if (colName === "id") {
        def += " PRIMARY KEY";
      }

      // NOT NULL
      if (!col.nullable) {
        // PRIMARY KEY implies NOT NULL, avoid duplication
        if (colName !== "id") {
          def += " NOT NULL";
        }
      }

      // DEFAULT
      if (col.default !== undefined) {
        // id defaults are handled by PRIMARY KEY DEFAULT
        if (colName === "id") {
          def = `  ${colName} ${mapType(col.type)} PRIMARY KEY DEFAULT ${col.default}`;
        } else {
          def += ` DEFAULT ${col.default}`;
        }
      }

      // Inline REFERENCES (only if not deferred)
      if (col.references && !deferredSet.has(`${tableName}.${colName}`)) {
        def += ` REFERENCES ${col.references.table}(${col.references.column}) ON DELETE ${col.references.onDelete}`;
      }

      colDefs.push(def);
    }

    statements.push(
      `CREATE TABLE IF NOT EXISTS ${tableName} (\n${colDefs.join(",\n")}\n);`,
    );
    statements.push("");
  }

  // ── Deferred FOREIGN KEY constraints (for circular dependencies) ────────

  for (const fk of deferredFKs) {
    const constraintName = `${fk.table}_${fk.column}_fkey`;
    statements.push(
      `DO $$ BEGIN\n` +
        `  IF NOT EXISTS (\n` +
        `    SELECT 1 FROM pg_constraint WHERE conname = '${constraintName}'\n` +
        `  ) THEN\n` +
        `    ALTER TABLE ${fk.table}\n` +
        `      ADD CONSTRAINT ${constraintName}\n` +
        `      FOREIGN KEY (${fk.column}) REFERENCES ${fk.refTable}(${fk.refColumn})\n` +
        `      ON DELETE ${fk.onDelete};\n` +
        `  END IF;\n` +
        `END $$;`,
    );
    statements.push("");
  }

  // ── CREATE INDEX statements ─────────────────────────────────────────────

  for (const tableName of ordered) {
    const tableDef = SCHEMA[tableName as keyof typeof SCHEMA] as { indexes: readonly { columns: readonly string[]; unique: boolean; name?: string }[] };

    for (const idx of tableDef.indexes) {
      // Skip primary key indexes (already handled by PRIMARY KEY constraint)
      if (
        idx.columns.length === 1 &&
        idx.columns[0] === "id" &&
        idx.unique &&
        idx.name?.endsWith("_pkey")
      ) {
        continue;
      }

      const indexName =
        idx.name ?? `${tableName}_${idx.columns.join("_")}_idx`;
      const uniqueStr = idx.unique ? "UNIQUE " : "";
      const colList = idx.columns.join(", ");

      statements.push(
        `CREATE ${uniqueStr}INDEX IF NOT EXISTS ${indexName} ON ${tableName} (${colList});`,
      );
    }
    statements.push("");
  }

  // ── updated_at trigger function ─────────────────────────────────────────
  //
  // Guarded create instead of CREATE OR REPLACE. On managed Postgres (Supabase)
  // the function can already exist from a prior migration and be owned by a
  // different role; CREATE OR REPLACE then fails with "must be owner of
  // function set_updated_at", aborting the whole idempotent migration. A
  // NOT EXISTS guard needs no ownership when the function is already present,
  // and the body is stable so there is nothing to replace.

  statements.push(
    `DO $$\n` +
      `BEGIN\n` +
      `  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'set_updated_at') THEN\n` +
      `    CREATE FUNCTION set_updated_at()\n` +
      `    RETURNS TRIGGER AS $fn$\n` +
      `    BEGIN\n` +
      `      NEW.updated_at = now();\n` +
      `      RETURN NEW;\n` +
      `    END;\n` +
      `    $fn$ LANGUAGE plpgsql;\n` +
      `  END IF;\n` +
      `END $$;`,
  );
  statements.push("");

  // Add updated_at triggers for tables that have an updated_at column
  for (const tableName of ordered) {
    const tableDef = SCHEMA[tableName as keyof typeof SCHEMA];
    if ("updated_at" in tableDef.columns) {
      const triggerName = `${tableName}_updated_at`;
      statements.push(
        `DO $$ BEGIN\n` +
          `  IF NOT EXISTS (\n` +
          `    SELECT 1 FROM pg_trigger WHERE tgname = '${triggerName}'\n` +
          `  ) THEN\n` +
          `    CREATE TRIGGER ${triggerName}\n` +
          `      BEFORE UPDATE ON ${tableName}\n` +
          `      FOR EACH ROW EXECUTE FUNCTION set_updated_at();\n` +
          `  END IF;\n` +
          `END $$;`,
      );
    }
  }
  statements.push("");

  // ── Row-Level Security (RLS) Policies ──────────────────────────────────

  statements.push("-- Row-Level Security for multi-tenant isolation");
  statements.push("");

  // Function to set the tenant context for the current transaction
  statements.push(
    `CREATE OR REPLACE FUNCTION set_tenant_context(tenant_id TEXT)\n` +
      `RETURNS VOID AS $$\n` +
      `BEGIN\n` +
      `  PERFORM set_config('app.tenant_id', tenant_id, true);\n` +
      `END;\n` +
      `$$ LANGUAGE plpgsql;`,
  );
  statements.push("");

  // Tables that require RLS with a direct business_id column.
  // (The v1 launched_campaigns / perk_wallets tables were dropped; their durable
  // replacements — launched_campaign_state / perk_wallet_entries — are TEXT-keyed
  // and tenant-scoped in application code, not via Postgres RLS.)
  const rlsTables = [
    "api_keys",
    "webhooks",
    "platform_connections",
    "agent_authorizations",
    "webhook_endpoints",
    "webhook_deliveries",
  ];

  for (const tableName of rlsTables) {
    // Only apply if the table exists in the schema
    if (!ordered.includes(tableName)) continue;

    // Enable RLS on the table
    statements.push(`ALTER TABLE ${tableName} ENABLE ROW LEVEL SECURITY;`);

    // Force RLS for table owners too (prevents bypasses)
    statements.push(
      `ALTER TABLE ${tableName} FORCE ROW LEVEL SECURITY;`,
    );

    // SELECT policy: only return rows belonging to the current tenant
    const selectPolicyName = `${tableName}_tenant_select`;
    statements.push(
      `DO $$ BEGIN\n` +
        `  IF NOT EXISTS (\n` +
        `    SELECT 1 FROM pg_policies WHERE policyname = '${selectPolicyName}'\n` +
        `  ) THEN\n` +
        `    CREATE POLICY ${selectPolicyName}\n` +
        `      ON ${tableName}\n` +
        `      FOR SELECT\n` +
        `      USING (business_id::text = current_setting('app.tenant_id', true));\n` +
        `  END IF;\n` +
        `END $$;`,
    );

    // INSERT policy: only allow inserting rows for the current tenant
    const insertPolicyName = `${tableName}_tenant_insert`;
    statements.push(
      `DO $$ BEGIN\n` +
        `  IF NOT EXISTS (\n` +
        `    SELECT 1 FROM pg_policies WHERE policyname = '${insertPolicyName}'\n` +
        `  ) THEN\n` +
        `    CREATE POLICY ${insertPolicyName}\n` +
        `      ON ${tableName}\n` +
        `      FOR INSERT\n` +
        `      WITH CHECK (business_id::text = current_setting('app.tenant_id', true));\n` +
        `  END IF;\n` +
        `END $$;`,
    );

    // UPDATE policy: only allow updating rows belonging to the current tenant
    const updatePolicyName = `${tableName}_tenant_update`;
    statements.push(
      `DO $$ BEGIN\n` +
        `  IF NOT EXISTS (\n` +
        `    SELECT 1 FROM pg_policies WHERE policyname = '${updatePolicyName}'\n` +
        `  ) THEN\n` +
        `    CREATE POLICY ${updatePolicyName}\n` +
        `      ON ${tableName}\n` +
        `      FOR UPDATE\n` +
        `      USING (business_id::text = current_setting('app.tenant_id', true))\n` +
        `      WITH CHECK (business_id::text = current_setting('app.tenant_id', true));\n` +
        `  END IF;\n` +
        `END $$;`,
    );

    // DELETE policy: only allow deleting rows belonging to the current tenant
    const deletePolicyName = `${tableName}_tenant_delete`;
    statements.push(
      `DO $$ BEGIN\n` +
        `  IF NOT EXISTS (\n` +
        `    SELECT 1 FROM pg_policies WHERE policyname = '${deletePolicyName}'\n` +
        `  ) THEN\n` +
        `    CREATE POLICY ${deletePolicyName}\n` +
        `      ON ${tableName}\n` +
        `      FOR DELETE\n` +
        `      USING (business_id::text = current_setting('app.tenant_id', true));\n` +
        `  END IF;\n` +
        `END $$;`,
    );

    statements.push("");
  }

  return statements.join("\n");
}

// ─── Migration Name ─────────────────────────────────────────────────────────

/**
 * Deterministic migration identifier based on the schema content.
 * Changes when tables, columns, indexes, or types change.
 */
function schemaMigrationName(): string {
  // Build a stable fingerprint from the schema structure
  const parts: string[] = [];
  for (const tableName of TABLE_NAMES) {
    const tableDef = SCHEMA[tableName] as { columns: Record<string, { type: string; nullable: boolean; default?: string; references?: { table: string; column: string } }>; indexes: readonly { columns: readonly string[]; unique: boolean; name?: string }[] };
    parts.push(`table:${tableName}`);
    for (const [colName, col] of Object.entries(tableDef.columns)) {
      parts.push(`  col:${colName}:${col.type}:${col.nullable}:${col.default ?? ""}:${col.references ? `${col.references.table}.${col.references.column}` : ""}`);
    }
    for (const idx of tableDef.indexes) {
      parts.push(`  idx:${idx.name ?? idx.columns.join("_")}:${idx.unique}:${idx.columns.join(",")}`);
    }
  }
  const content = parts.join("\n");

  // Simple hash: DJB2
  let hash = 5381;
  for (let i = 0; i < content.length; i++) {
    hash = ((hash << 5) + hash + content.charCodeAt(i)) & 0xffffffff;
  }
  const hashHex = (hash >>> 0).toString(16).padStart(8, "0");

  return `schema_auto_${hashHex}`;
}

// ─── Migrations Tracking ────────────────────────────────────────────────────

const TRACKING_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS _migrations (
  version     INT          PRIMARY KEY,
  name        VARCHAR(255) NOT NULL,
  applied_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  checksum    VARCHAR(64),
  duration_ms INT
);
`;

/**
 * Ensure the _migrations table exists.
 */
async function ensureTrackingTable(conn: DatabaseConnection): Promise<void> {
  if (conn instanceof InMemoryConnection) return;
  await conn.query(TRACKING_TABLE_DDL);
  // Add checksum and duration_ms columns if they don't exist (backwards compat)
  await conn.query(`
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = '_migrations' AND column_name = 'checksum'
      ) THEN
        ALTER TABLE _migrations ADD COLUMN checksum VARCHAR(64);
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = '_migrations' AND column_name = 'duration_ms'
      ) THEN
        ALTER TABLE _migrations ADD COLUMN duration_ms INT;
      END IF;
    END $$;
  `);
}

/**
 * Check if a schema migration with the given name has already been applied.
 */
async function isSchemaApplied(
  conn: DatabaseConnection,
  name: string,
): Promise<boolean> {
  if (conn instanceof InMemoryConnection) {
    return inMemoryMigrations.some((m) => m.name === name);
  }
  const result = await conn.query<{ name: string }>(
    "SELECT name FROM _migrations WHERE name = $1",
    [name],
  );
  return result.rows.length > 0;
}

/**
 * Get the next available version number.
 */
async function nextVersion(conn: DatabaseConnection): Promise<number> {
  if (conn instanceof InMemoryConnection) {
    if (inMemoryMigrations.length === 0) return 100;
    return Math.max(...inMemoryMigrations.map((m) => m.version)) + 1;
  }
  const result = await conn.query<{ max_version: number }>(
    "SELECT COALESCE(MAX(version), 99) as max_version FROM _migrations",
  );
  return (result.rows[0]?.max_version ?? 99) + 1;
}

// In-memory tracking for InMemoryConnection
const inMemoryMigrations: Array<{
  version: number;
  name: string;
  applied_at: string;
  checksum: string | null;
  duration_ms: number | null;
}> = [];

// ─── Changes to existing tables ─────────────────────────────────────────────

/**
 * api_keys.business_id was a uuid with a foreign key to businesses (the first
 * migrations made it so, and this schema did until 2026-11-29). The app's
 * business ids are text (biz_<user id>) and businesses holds no row for them,
 * so Postgres refused every API key the app tried to save. CREATE TABLE IF
 * NOT EXISTS leaves an existing table as it is, so this changes the column in
 * place, once: it takes a lock on the table (waiting 5 seconds at most) and
 * checks the column again under it, so instances starting together change it
 * once and the rest find it done. The foreign key goes. The table's
 * row-security policies, which Postgres will not let a column type change
 * run under, are dropped and re-created as they were.
 *
 * It does nothing where the column is already text, or where api_keys does
 * not exist yet (a new database gets the column as text from the schema).
 */
const API_KEYS_BUSINESS_ID_TO_TEXT = `
DO $api_keys_business_id$
DECLARE
  fk_name text;
  pol record;
  policy_names text[] := ARRAY[]::text[];
  policy_ddl text[] := ARRAY[]::text[];
  stmt text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = to_regclass('api_keys') AND attname = 'business_id'
       AND NOT attisdropped AND atttypid = 'uuid'::regtype
  ) THEN
    RETURN;
  END IF;

  PERFORM set_config('lock_timeout', '5s', true);
  LOCK TABLE api_keys IN ACCESS EXCLUSIVE MODE;

  -- Again, under the lock: another instance may have changed it while this one waited.
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = 'api_keys'::regclass AND attname = 'business_id'
       AND NOT attisdropped AND atttypid = 'uuid'::regtype
  ) THEN
    RETURN;
  END IF;

  FOR fk_name IN
    SELECT con.conname
      FROM pg_constraint con
      JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
     WHERE con.conrelid = 'api_keys'::regclass AND con.contype = 'f' AND att.attname = 'business_id'
  LOOP
    EXECUTE format('ALTER TABLE api_keys DROP CONSTRAINT %I', fk_name);
  END LOOP;

  FOR pol IN
    SELECT policyname, permissive, roles, cmd, qual, with_check
      FROM pg_policies
     WHERE schemaname = current_schema() AND tablename = 'api_keys'
  LOOP
    policy_names := policy_names || pol.policyname::text;
    policy_ddl := policy_ddl || format(
      'CREATE POLICY %I ON api_keys AS %s FOR %s TO %s%s%s',
      pol.policyname, pol.permissive, pol.cmd,
      (SELECT string_agg(CASE WHEN r = 'public' THEN 'PUBLIC' ELSE quote_ident(r) END, ', ')
         FROM unnest(pol.roles) AS r),
      CASE WHEN pol.qual IS NULL THEN '' ELSE ' USING (' || pol.qual || ')' END,
      CASE WHEN pol.with_check IS NULL THEN '' ELSE ' WITH CHECK (' || pol.with_check || ')' END);
  END LOOP;

  FOREACH stmt IN ARRAY policy_names LOOP
    EXECUTE format('DROP POLICY %I ON api_keys', stmt);
  END LOOP;

  ALTER TABLE api_keys ALTER COLUMN business_id TYPE text USING business_id::text;

  FOREACH stmt IN ARRAY policy_ddl LOOP
    EXECUTE stmt;
  END LOOP;
END
$api_keys_business_id$;
`;

/**
 * Change an existing api_keys.business_id from uuid to text (see
 * API_KEYS_BUSINESS_ID_TO_TEXT). A statement of its own, outside the schema
 * transaction: there, every statement reads the database as it was when the
 * transaction began, so the check under the lock could not see another
 * instance's change.
 */
export async function changeApiKeysBusinessIdToText(conn: DatabaseConnection = db): Promise<void> {
  if (conn instanceof InMemoryConnection) return;
  await conn.query(API_KEYS_BUSINESS_ID_TO_TEXT);
}

/**
 * Columns that hold one of the app's ids, which are text (a user is
 * usr_<16 hex>, a business biz_<user id>), but that an earlier schema made a
 * uuid with a foreign key to businesses or influencers, tables the app never
 * fills. CREATE TABLE IF NOT EXISTS never changed an existing column, so
 * Postgres refused every id written to one ("invalid input syntax for type
 * uuid"):
 * - business_subscriptions.business_id (production's first schema,
 *   2026-05-29): the Stripe webhook answered 500 and no paid checkout was
 *   stored;
 * - referral_codes and referral_attributions: no referral code was saved, the
 *   referral routes answered 500, and a signup through a code saved no
 *   attribution;
 * - influencer_earnings: a creator's earnings read failed, and read as $0.
 * changeUuidColumnsToText changes each to text in place. A table's columns
 * are next to each other here, and every instance takes the tables in this
 * order.
 */
const TEXT_ID_COLUMNS: ReadonlyArray<{ table: string; column: string }> = [
  { table: "business_subscriptions", column: "business_id" },
  { table: "referral_codes", column: "business_id" },
  { table: "referral_codes", column: "influencer_id" },
  { table: "referral_attributions", column: "attributed_business_id" },
  { table: "referral_attributions", column: "attributed_influencer_id" },
  { table: "influencer_earnings", column: "influencer_id" },
  { table: "influencer_earnings", column: "business_id" },
];

/** A lower-case SQL name, safe to put in a statement as a string literal. */
function plainName(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Not a plain SQL name: ${name}`);
  return name;
}

/**
 * Change the given columns of one table from uuid to text, in place, once:
 * under an ACCESS EXCLUSIVE lock on the table (waiting 5 seconds at most),
 * checked again under it, so instances starting together change each column
 * once and the rest find it done. The columns change in one ALTER TABLE, so
 * the table is rewritten once.
 *
 * The columns' foreign keys are dropped. Dropping one also takes an ACCESS
 * EXCLUSIVE lock on the table it points at (its triggers there go with it),
 * so they are dropped in the order of those tables' names: two instances
 * changing two tables then take businesses before influencers, and never wait
 * for each other in a circle. The table's row-security policies, which
 * Postgres will not let a column type change run under, are dropped and
 * re-created as they were.
 *
 * lock_timeout (5 seconds) applies to each lock wait, not to the whole
 * change, so one table can take about 15 seconds (itself, businesses,
 * influencers), and reads of it wait behind it meanwhile. The columns it
 * changed are left, comma-separated, in socialperks.columns_changed, for the
 * statement after it, in the same transaction, to read.
 *
 * It does nothing to a column that is not a uuid (a new database gets text; a
 * varchar column stays as it is), or where the table does not exist yet.
 */
function uuidColumnsToTextSql(table: string, columns: readonly string[]): string {
  const wanted = columns.map((c) => `'${plainName(c)}'`).join(", ");
  return `
DO $text_id_columns$
DECLARE
  target text := '${plainName(table)}';
  wanted text[] := ARRAY[${wanted}]::text[];
  changing text[];
  fk_name text;
  pol record;
  policy_names text[] := ARRAY[]::text[];
  policy_ddl text[] := ARRAY[]::text[];
  stmt text;
BEGIN
  PERFORM set_config('socialperks.columns_changed', '', true);

  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = to_regclass(target) AND attname::text = ANY (wanted)
       AND NOT attisdropped AND atttypid = 'uuid'::regtype
  ) THEN
    RETURN;
  END IF;

  PERFORM set_config('lock_timeout', '5s', true);
  EXECUTE format('LOCK TABLE %I IN ACCESS EXCLUSIVE MODE', target);

  -- Again, under the lock: another instance may have changed them while this one waited.
  SELECT coalesce(array_agg(attname::text ORDER BY attnum), ARRAY[]::text[]) INTO changing
    FROM pg_attribute
   WHERE attrelid = target::regclass AND attname::text = ANY (wanted)
     AND NOT attisdropped AND atttypid = 'uuid'::regtype;
  IF cardinality(changing) = 0 THEN
    RETURN;
  END IF;

  FOR fk_name IN
    SELECT con.conname
      FROM pg_constraint con
     WHERE con.conrelid = target::regclass AND con.contype = 'f'
       AND EXISTS (
         SELECT 1 FROM pg_attribute att
          WHERE att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
            AND att.attname::text = ANY (changing))
     ORDER BY con.confrelid::regclass::text, con.conname
  LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', target, fk_name);
  END LOOP;

  FOR pol IN
    SELECT policyname, permissive, roles, cmd, qual, with_check
      FROM pg_policies
     WHERE schemaname = current_schema() AND tablename::text = target
  LOOP
    policy_names := policy_names || pol.policyname::text;
    policy_ddl := policy_ddl || format(
      'CREATE POLICY %I ON %I AS %s FOR %s TO %s%s%s',
      pol.policyname, target, pol.permissive, pol.cmd,
      (SELECT string_agg(CASE WHEN r = 'public' THEN 'PUBLIC' ELSE quote_ident(r) END, ', ')
         FROM unnest(pol.roles) AS r),
      CASE WHEN pol.qual IS NULL THEN '' ELSE ' USING (' || pol.qual || ')' END,
      CASE WHEN pol.with_check IS NULL THEN '' ELSE ' WITH CHECK (' || pol.with_check || ')' END);
  END LOOP;

  FOREACH stmt IN ARRAY policy_names LOOP
    EXECUTE format('DROP POLICY %I ON %I', stmt, target);
  END LOOP;

  EXECUTE format('ALTER TABLE %I %s', target,
    (SELECT string_agg(format('ALTER COLUMN %I TYPE text USING %I::text', c, c), ', ')
       FROM unnest(changing) AS c));

  FOREACH stmt IN ARRAY policy_ddl LOOP
    EXECUTE stmt;
  END LOOP;

  PERFORM set_config('socialperks.columns_changed', array_to_string(changing, ','), true);
END
$text_id_columns$;
`;
}

/** The one catalog read every start makes: which of the columns are still a uuid, as table.column. */
function stillUuidSql(columns: ReadonlyArray<{ table: string; column: string }>): string {
  const values = columns.map((c) => `('${plainName(c.table)}', '${plainName(c.column)}')`).join(", ");
  return `
SELECT want.table_name || '.' || want.column_name AS name
  FROM (VALUES ${values}) AS want (table_name, column_name)
  JOIN pg_attribute att
    ON att.attrelid = to_regclass(want.table_name) AND att.attname::text = want.column_name
 WHERE NOT att.attisdropped AND att.atttypid = 'uuid'::regtype`;
}

/** What a start-up fix-up did to one column. */
export interface FixupOutcome {
  /** The column, as table.column. */
  column: string;
  /**
   * not-needed: the column is not a uuid (or its table does not exist yet).
   * changed: this call changed it. failed: it could not be changed and is as
   * it was; `error` says why, and the next start tries again.
   */
  status: "not-needed" | "changed" | "failed";
  /** The type it was changed to, or would have been. */
  to?: string;
  error?: string;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Change the given columns from uuid to text (see uuidColumnsToTextSql),
 * table by table, in the order given. Never throws: a failure comes back as a
 * "failed" outcome for each of the table's columns that is still a uuid.
 * Each table changes in a transaction of its own, READ COMMITTED, so its
 * check under the lock sees another instance's change, and a change that
 * fails leaves that table as it was (a dropped foreign key comes back) and
 * the other tables to go on.
 */
async function changeColumnsToText(
  conn: DatabaseConnection,
  columns: ReadonlyArray<{ table: string; column: string }>,
): Promise<FixupOutcome[]> {
  const names = columns.map((c) => `${c.table}.${c.column}`);
  if (conn instanceof InMemoryConnection) return names.map((column) => ({ column, status: "not-needed" }));

  let stillUuid: Set<string>;
  try {
    const { rows } = await conn.query<{ name: string }>(stillUuidSql(columns));
    stillUuid = new Set(rows.map((r) => r.name));
  } catch (err) {
    const error = errorText(err);
    return names.map((column) => ({ column, status: "failed", to: "text", error }));
  }

  const outcomes = new Map<string, FixupOutcome>();
  for (const table of new Set(columns.map((c) => c.table))) {
    const own = columns.filter((c) => c.table === table).map((c) => c.column);
    const uuid = own.filter((c) => stillUuid.has(`${table}.${c}`));
    if (uuid.length === 0) {
      for (const c of own) outcomes.set(`${table}.${c}`, { column: `${table}.${c}`, status: "not-needed" });
      continue;
    }

    let tx: TransactionClient | undefined;
    try {
      tx = await conn.transaction("read_committed");
      await tx.query(uuidColumnsToTextSql(table, own));
      const { rows } = await tx.query<{ changed: string | null }>(
        "SELECT current_setting('socialperks.columns_changed', true) AS changed",
      );
      await tx.commit();
      tx = undefined;
      const changed = new Set((rows[0]?.changed ?? "").split(",").filter(Boolean));
      for (const c of own) {
        const column = `${table}.${c}`;
        outcomes.set(column, changed.has(c) ? { column, status: "changed", to: "text" } : { column, status: "not-needed" });
      }
    } catch (err) {
      if (tx) await tx.rollback().catch(() => {});
      const error = errorText(err);
      for (const c of own) {
        const column = `${table}.${c}`;
        outcomes.set(
          column,
          uuid.includes(c) ? { column, status: "failed", to: "text", error } : { column, status: "not-needed" },
        );
      }
    }
  }
  return names.map((column) => outcomes.get(column)!);
}

/**
 * Change every column in TEXT_ID_COLUMNS that is still a uuid to text. Never
 * throws: a failure comes back as a "failed" outcome.
 *
 * Unlike changeApiKeysBusinessIdToText, it runs on every start, before the
 * schema check, and a failure never stops the migration:
 * - Every start until it has succeeded, whether or not the schema is already
 *   recorded: a start that could not change a column leaves it to the next
 *   one, not to the next release. Once every column is text, a start costs
 *   only the one catalog read, which finds nothing to do.
 * - Never fatal: a lock wait past 5 seconds (on the table, or on businesses
 *   or influencers for a foreign key), a role that does not own the table, or
 *   a view or rule on a column would otherwise hold back the release's whole
 *   schema over one column. The failure is returned for the caller to report
 *   (the boot log prints it and sends it to captureError).
 */
export async function changeUuidColumnsToText(conn: DatabaseConnection = db): Promise<FixupOutcome[]> {
  return changeColumnsToText(conn, TEXT_ID_COLUMNS);
}

/** changeUuidColumnsToText for business_subscriptions.business_id alone. */
export async function changeBusinessSubscriptionsBusinessIdToText(
  conn: DatabaseConnection = db,
): Promise<FixupOutcome> {
  const [outcome] = await changeColumnsToText(
    conn,
    TEXT_ID_COLUMNS.filter((c) => c.table === "business_subscriptions"),
  );
  return outcome;
}

// ─── Public API ─────────────────────────────────────────────────────────────

export interface MigrationResult {
  success: boolean;
  migrationName: string;
  version: number;
  tablesCreated: string[];
  indexesCreated: number;
  durationMs: number;
  skipped: boolean;
  error?: string;
  /**
   * What the start-up fix-ups did (changeUuidColumnsToText), one per column.
   * They never make `success` false: a failed one is listed here for the
   * caller to report, and runs again on the next start.
   */
  fixups?: FixupOutcome[];
}

/**
 * Run the schema migration.
 *
 * - Creates the _migrations tracking table if it doesn't exist
 * - Generates DDL from the SCHEMA object
 * - Wraps the DDL in a transaction
 * - Only runs if not already applied (checks by migration name)
 * - Returns the result
 *
 * @param conn - Optional database connection (defaults to the singleton `db`)
 */
export async function runMigrations(
  conn: DatabaseConnection = db,
): Promise<MigrationResult> {
  const migrationName = schemaMigrationName();
  const tableNames = Object.keys(SCHEMA);
  const totalIndexes = Object.values(SCHEMA).reduce(
    (sum, t) => sum + t.indexes.filter((idx) => !(idx.columns.length === 1 && idx.columns[0] === "id" && idx.unique)).length,
    0,
  );
  const start = performance.now();
  let fixups: FixupOutcome[] = [];

  try {
    await ensureTrackingTable(conn);

    // Every start, before the schema check, and never fatal, unlike the
    // api_keys change below (see changeUuidColumnsToText).
    fixups = await changeUuidColumnsToText(conn);

    // Check if already applied
    const alreadyApplied = await isSchemaApplied(conn, migrationName);
    if (alreadyApplied) {
      return {
        success: true,
        migrationName,
        version: 0,
        tablesCreated: [],
        indexesCreated: 0,
        durationMs: Math.round(performance.now() - start),
        skipped: true,
        fixups,
      };
    }

    // Before the schema: an existing api_keys table may still hold
    // business_id as a uuid. If this fails, the schema is not recorded as
    // applied, so the next start tries both again.
    await changeApiKeysBusinessIdToText(conn);

    const ddl = generateSQL();

    if (conn instanceof InMemoryConnection) {
      // InMemoryConnection cannot execute SQL; just record it
      const version = await nextVersion(conn);
      inMemoryMigrations.push({
        version,
        name: migrationName,
        applied_at: new Date().toISOString(),
        checksum: null,
        duration_ms: Math.round(performance.now() - start),
      });

      return {
        success: true,
        migrationName,
        version,
        tablesCreated: tableNames,
        indexesCreated: totalIndexes,
        durationMs: Math.round(performance.now() - start),
        skipped: false,
        fixups,
      };
    }

    // Run within a transaction for atomicity
    const tx: TransactionClient = await conn.transaction("serializable");
    try {
      await tx.query(ddl);

      // Record the migration
      const version = await nextVersion(conn);
      const durationMs = Math.round(performance.now() - start);
      await tx.query(
        "INSERT INTO _migrations (version, name, applied_at, checksum, duration_ms) VALUES ($1, $2, now(), $3, $4)",
        [version, migrationName, null, durationMs],
      );

      await tx.commit();

      return {
        success: true,
        migrationName,
        version,
        tablesCreated: tableNames,
        indexesCreated: totalIndexes,
        durationMs,
        skipped: false,
        fixups,
      };
    } catch (err) {
      await tx.rollback();
      throw err;
    }
  } catch (err) {
    const durationMs = Math.round(performance.now() - start);
    return {
      success: false,
      migrationName,
      version: 0,
      tablesCreated: [],
      indexesCreated: 0,
      durationMs,
      skipped: false,
      error: err instanceof Error ? err.message : String(err),
      fixups,
    };
  }
}

/**
 * Check the current migration state without running anything.
 *
 * @param conn - Optional database connection (defaults to the singleton `db`)
 */
export async function getMigrationState(
  conn: DatabaseConnection = db,
): Promise<{
  currentSchemaName: string;
  isApplied: boolean;
  appliedMigrations: Array<{
    version: number;
    name: string;
    applied_at: string;
    duration_ms: number | null;
  }>;
  tableCount: number;
  tableNames: string[];
}> {
  const migrationName = schemaMigrationName();

  try {
    await ensureTrackingTable(conn);

    let appliedMigrations: Array<{
      version: number;
      name: string;
      applied_at: string;
      duration_ms: number | null;
    }> = [];

    if (conn instanceof InMemoryConnection) {
      appliedMigrations = inMemoryMigrations.map((m) => ({
        version: m.version,
        name: m.name,
        applied_at: m.applied_at,
        duration_ms: m.duration_ms,
      }));
    } else {
      const result = await conn.query<{
        version: number;
        name: string;
        applied_at: string;
        duration_ms: number | null;
      }>(
        "SELECT version, name, applied_at, duration_ms FROM _migrations ORDER BY version",
      );
      appliedMigrations = result.rows;
    }

    const isApplied = appliedMigrations.some((m) => m.name === migrationName);

    return {
      currentSchemaName: migrationName,
      isApplied,
      appliedMigrations,
      tableCount: TABLE_NAMES.length,
      tableNames: [...TABLE_NAMES] as string[],
    };
  } catch {
    // If _migrations table doesn't exist yet, nothing is applied
    return {
      currentSchemaName: migrationName,
      isApplied: false,
      appliedMigrations: [],
      tableCount: TABLE_NAMES.length,
      tableNames: [...TABLE_NAMES] as string[],
    };
  }
}

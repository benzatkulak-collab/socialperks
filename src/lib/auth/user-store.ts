/**
 * Shared user store.
 *
 * The accounts are the auth_users table (when DATABASE_URL is set). Each
 * instance also keeps a copy in memory, loaded from that table once, on its
 * first use, with the seed accounts layered on top.
 *
 * That copy is this instance's alone. An account made, suspended or given a
 * new password on another instance after the copy was loaded is not in it, or
 * is in it as it was. So anything that decides who may do what reads the
 * table: findUserByEmail, findUserById and the business lookups below, which
 * also refresh the copy. Writes go to the table first: createUser never writes
 * over an account that is already there, and updateUser changes only the
 * columns it is given. Each throws when Postgres fails, so the caller reports
 * it rather than answering as if it had worked.
 *
 * The synchronous getters, listUsers and countUsers read the copy alone.
 */

import { hashPassword } from "./index";
import { createSeedData } from "@social-perks/shared/seed";
import { db, InMemoryConnection } from "@/lib/db/connection";

export type UserRole = "business" | "influencer" | "enterprise" | "admin";

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  role: UserRole;
  businessId: string | null;
  /** ISO timestamp when account was suspended. null = active. */
  suspendedAt: string | null;
  /** Reason from admin who suspended; null when not suspended. */
  suspensionReason: string | null;
  /** ISO timestamp of account creation. */
  createdAt: string;
}

// ─── In-Memory Store ────────────────────────────────────────────────────────

const users = new Map<string, UserRecord>();

const usingDb = !(db instanceof InMemoryConnection);

// ─── Postgres Write-Through Helpers ─────────────────────────────────────────

interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  role: string;
  business_id: string | null;
  suspended_at: string | null;
  suspension_reason: string | null;
  created_at: string;
}

/** A timestamp column as an ISO string: postgres.js reads timestamptz as a Date. */
function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return new Date(value as string | Date).toISOString();
}

/** The account an auth_users row holds. */
function recordFromRow(row: UserRow): UserRecord {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    passwordHash: row.password_hash,
    role: row.role as UserRole,
    businessId: row.business_id,
    suspendedAt: isoOrNull(row.suspended_at),
    suspensionReason: row.suspension_reason,
    createdAt: isoOrNull(row.created_at) ?? new Date(0).toISOString(),
  };
}

/** Keeps a row just read in this instance's copy, and returns its account. */
function rememberRow(row: UserRow): UserRecord {
  const record = recordFromRow(row);
  users.set(record.email.toLowerCase().trim(), record);
  return record;
}

/**
 * Writes the whole account, over any row with its email. Used by the seed
 * accounts and by putUser; failures are logged, never thrown. Route code
 * writes through createUser and updateUser instead, which never put back an
 * older copy of an account over a newer row.
 */
async function persistUser(record: UserRecord): Promise<void> {
  if (!usingDb) return;
  try {
    await db.query(
      `INSERT INTO auth_users (
         id, email, name, password_hash, role, business_id,
         suspended_at, suspension_reason, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (email) DO UPDATE SET
         name             = EXCLUDED.name,
         password_hash    = EXCLUDED.password_hash,
         role             = EXCLUDED.role,
         business_id      = EXCLUDED.business_id,
         suspended_at     = EXCLUDED.suspended_at,
         suspension_reason= EXCLUDED.suspension_reason`,
      [
        record.id,
        record.email,
        record.name,
        record.passwordHash,
        record.role,
        record.businessId,
        record.suspendedAt,
        record.suspensionReason,
        record.createdAt,
      ]
    );
  } catch (e) {
    console.error("[user-store] persist failed:", e instanceof Error ? e.message : e);
  }
}

/**
 * Hydrate the in-memory store from Postgres on boot. Idempotent; rows
 * already in the map are not overwritten so a fresh seed run can
 * layer in demo accounts after.
 */
async function hydrateFromDb(): Promise<void> {
  if (!usingDb) return;
  try {
    // Ensure the table exists with the columns we use. This is a
    // bootstrap convenience for dev — production should use a real
    // migration. IF NOT EXISTS makes it safe to run on every boot.
    await db.query(`
      CREATE TABLE IF NOT EXISTS auth_users (
        id                varchar(64) NOT NULL,
        email             varchar(255) NOT NULL UNIQUE,
        name              varchar(255) NOT NULL,
        password_hash     text NOT NULL,
        role              varchar(50) NOT NULL DEFAULT 'business',
        business_id       varchar(64),
        suspended_at      timestamptz,
        suspension_reason text,
        created_at        timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (id)
      );
    `);

    // Lock the table down: enable RLS so the anon/authenticated PostgREST
    // roles can't reach password hashes via the Supabase REST API. The
    // app_prod owner this runs as bypasses RLS, so the app is unaffected.
    // Idempotent — a no-op if RLS is already enabled.
    await db.query(`ALTER TABLE auth_users ENABLE ROW LEVEL SECURITY;`);

    const result = await db.query<UserRow>(`SELECT * FROM auth_users`);
    for (const row of result.rows) {
      // Skip if the in-memory store already has this user (seeded admin etc.)
      if (users.has(row.email)) continue;
      users.set(row.email, recordFromRow(row));
    }
  } catch (e) {
    console.error("[user-store] hydrate failed:", e instanceof Error ? e.message : e);
  }
}

// ─── Admin Bootstrap ────────────────────────────────────────────────────────

// Founder/admin account — configurable via env so it isn't hardcoded in source.
// Defaults to the original for backward compatibility (no behavior change unless set).
const ADMIN_EMAIL = process.env.FOUNDER_EMAIL ?? "benzatkulak@gmail.com";
const ADMIN_NAME = "Platform Admin";
const ADMIN_USER_ID = "usr_admin_root";

// ─── Seeding ────────────────────────────────────────────────────────────────

let seeded = false;
let seedingPromise: Promise<void> | null = null;

export async function ensureUsersSeeded(): Promise<void> {
  if (seeded) return;
  if (seedingPromise) return seedingPromise;

  seedingPromise = (async () => {
    // Hydrate from Postgres FIRST so persisted users (e.g. signups from
    // prior process) are restored before seed data layers on top. The
    // seed loop below uses `users.has()` to skip emails that already
    // came from DB — so a real user's password changes survive cold start.
    await hydrateFromDb();

    // Admin first. Only seeded when ADMIN_PASSWORD is set — no default
    // credential is bundled in source. Without it, the admin login is
    // simply unavailable (a warning is logged) instead of shipping a
    // known, hardcoded password.
    const adminPassword = process.env.ADMIN_PASSWORD;
    if (!adminPassword) {
      console.warn(
        `[AUTH] ADMIN_PASSWORD is not set — admin account (${ADMIN_EMAIL}) ` +
          `will not be seeded. Set ADMIN_PASSWORD to enable the admin login.`
      );
    } else {
      const passwordHash = await hashPassword(adminPassword);
      const now = new Date().toISOString();
      // If the admin row already came from DB, preserve its
      // passwordHash (it may have been rotated via admin reset).
      // The seed password is only used to bootstrap a fresh DB.
      const existing = users.get(ADMIN_EMAIL);
      const record: UserRecord = existing ?? {
        id: ADMIN_USER_ID,
        email: ADMIN_EMAIL,
        name: ADMIN_NAME,
        passwordHash,
        role: "admin",
        businessId: null,
        suspendedAt: null,
        suspensionReason: null,
        createdAt: now,
      };
      users.set(ADMIN_EMAIL, record);
      if (!existing) await persistUser(record);
    }

    // SECURITY: demo accounts (yoga@demo.com … seeded with the public PIN
    // "1234" as their password) must never exist in production. PIN login is
    // already blocked in prod, but password login is not — so a seeded demo
    // account is a known-credentials backdoor. Only the admin is seeded here.
    if (process.env.NODE_ENV === "production") {
      seeded = true;
      return;
    }

    const seed = createSeedData();
    const now = new Date().toISOString();

    for (const biz of seed.businesses) {
      if (users.has(biz.email)) continue;
      const passwordHash = await hashPassword(biz.pin);
      const record: UserRecord = {
        id: biz.id,
        email: biz.email,
        name: biz.name,
        passwordHash,
        role: biz.size === "enterprise" ? "enterprise" : "business",
        businessId: biz.id,
        suspendedAt: null,
        suspensionReason: null,
        createdAt: now,
      };
      users.set(biz.email, record);
      await persistUser(record);
    }

    for (const inf of seed.influencers) {
      if (users.has(inf.email)) continue;
      const passwordHash = await hashPassword(inf.pin);
      const record: UserRecord = {
        id: inf.id,
        email: inf.email,
        name: inf.displayName,
        passwordHash,
        role: "influencer",
        businessId: null,
        suspendedAt: null,
        suspensionReason: null,
        createdAt: now,
      };
      users.set(inf.email, record);
      await persistUser(record);
    }

    seeded = true;
  })();

  return seedingPromise;
}

// ─── Read API ───────────────────────────────────────────────────────────────

export function getUserByEmail(email: string): UserRecord | undefined {
  return users.get(email.toLowerCase().trim());
}

export function getUserById(id: string): UserRecord | undefined {
  for (const user of users.values()) {
    if (user.id === id) return user;
  }
  return undefined;
}

/**
 * Find a user by their businessId (the `biz_<userId>` value set at signup
 * for business accounts). Public pages (/c, /b) use this to resolve a real
 * business's display name — real businesses live here in auth_users, NOT in
 * the seeded `businesses` table, so a businessRepo lookup would miss them and
 * render them as a nameless "Campaign". Synchronous map read; call
 * `ensureUsersSeeded()` first on a cold start so the map is hydrated from PG.
 */
export function getUserByBusinessId(businessId: string): UserRecord | undefined {
  for (const user of users.values()) {
    if (user.businessId === businessId) return user;
  }
  return undefined;
}

/** A business's account: who owns it (its user id), where its emails go, and the name it signed up with. */
export interface BusinessAccount {
  id: string;
  email: string;
  name: string;
}

/**
 * The account behind a business id, read from auth_users when it is asked
 * for, so a business that signed up on another instance a moment ago is found.
 * A business with more than one login is its first account. null: no account
 * has that business id. A failed read throws; it is never taken for "no
 * account", so the caller reports it.
 *
 * Not businessRepo.findById: the `businesses` table's id is a uuid, which
 * refuses a business id ("invalid input syntax for type uuid"), and the app
 * never writes a business there.
 */
export async function findBusinessAccount(businessId: string): Promise<BusinessAccount | null> {
  if (!usingDb) {
    await ensureUsersSeeded();
    const user = getUserByBusinessId(businessId);
    return user ? { id: user.id, email: user.email, name: user.name } : null;
  }
  const result = await db.query<BusinessAccount>(
    `SELECT id, email, name FROM auth_users WHERE business_id = $1 ORDER BY created_at, id LIMIT 1`,
    [businessId],
  );
  return result.rows[0] ?? null;
}

/**
 * Find a business user by the trailing chunk of their businessId — used by the
 * /b/[slug] profile page, whose slug encodes `…-{businessId.slice(-6)}`. Suffix
 * collisions are theoretically possible but vanishingly unlikely at current
 * scale; returns the first match. Call `ensureUsersSeeded()` first on a cold
 * start so the map is hydrated from Postgres.
 */
export function getUserByBusinessIdSuffix(suffix: string): UserRecord | undefined {
  for (const user of users.values()) {
    if (user.businessId && user.businessId.slice(-6) === suffix) return user;
  }
  return undefined;
}

export function hasUser(email: string): boolean {
  return users.has(email.toLowerCase().trim());
}

// ─── Reads From auth_users ──────────────────────────────────────────────────
//
// Each reads the table as it is now, keeps what it finds in this instance's
// copy, and rejects when Postgres cannot answer: a failed read is never taken
// for "no such account". Without a database, this instance's accounts are all
// there are, and they are read from the copy.

/** The account with this email, or undefined when there is none. */
export async function findUserByEmail(email: string): Promise<UserRecord | undefined> {
  await ensureUsersSeeded();
  const key = email.toLowerCase().trim();
  if (!usingDb) return users.get(key);
  const result = await db.query<UserRow>(`SELECT * FROM auth_users WHERE email = $1`, [key]);
  return result.rows[0] ? rememberRow(result.rows[0]) : undefined;
}

/** The account with this user id, or undefined when there is none. */
export async function findUserById(id: string): Promise<UserRecord | undefined> {
  await ensureUsersSeeded();
  if (!usingDb) return getUserById(id);
  const result = await db.query<UserRow>(`SELECT * FROM auth_users WHERE id = $1`, [id]);
  return result.rows[0] ? rememberRow(result.rows[0]) : undefined;
}

/**
 * The account behind each business id, for showing the business's name. A
 * business with more than one login is its first account, as in
 * findBusinessAccount. An id with no account is not in the map.
 */
export async function findUsersByBusinessIds(
  businessIds: readonly string[],
): Promise<Map<string, UserRecord>> {
  await ensureUsersSeeded();
  const ids = [...new Set(businessIds)];
  const found = new Map<string, UserRecord>();
  if (ids.length === 0) return found;
  if (!usingDb) {
    for (const id of ids) {
      const user = getUserByBusinessId(id);
      if (user) found.set(id, user);
    }
    return found;
  }
  const result = await db.query<UserRow>(
    `SELECT DISTINCT ON (business_id) * FROM auth_users
      WHERE business_id = ANY($1::text[])
      ORDER BY business_id, created_at, id`,
    [ids],
  );
  for (const row of result.rows) found.set(row.business_id as string, rememberRow(row));
  return found;
}

/**
 * The business account whose business id ends in these characters (the
 * /b/[slug] page's slug carries the last 6), the first made when several do.
 */
export async function findUserByBusinessIdSuffix(suffix: string): Promise<UserRecord | undefined> {
  await ensureUsersSeeded();
  if (!usingDb) return getUserByBusinessIdSuffix(suffix);
  const result = await db.query<UserRow>(
    `SELECT * FROM auth_users
      WHERE business_id IS NOT NULL AND right(business_id, $2::int) = $1
      ORDER BY created_at, id LIMIT 1`,
    [suffix, suffix.length],
  );
  return result.rows[0] ? rememberRow(result.rows[0]) : undefined;
}

/**
 * Loads every account from auth_users into this instance's copy, over what it
 * held, so listUsers and countUsers then show the accounts other instances
 * made or changed. Rejects when Postgres fails.
 */
export async function reloadUsers(): Promise<void> {
  await ensureUsersSeeded();
  if (!usingDb) return;
  const result = await db.query<UserRow>(`SELECT * FROM auth_users`);
  for (const row of result.rows) rememberRow(row);
}

// ─── Write API ──────────────────────────────────────────────────────────────

/**
 * Makes an account, unless auth_users already has one with its email (or its
 * id): then "exists", and the account on file is left exactly as it was.
 * Rejects when Postgres fails, and the account is then not made, here either.
 */
export async function createUser(record: UserRecord): Promise<"created" | "exists"> {
  await ensureUsersSeeded();
  const key = record.email.toLowerCase().trim();
  const account = { ...record, email: key };
  if (!usingDb) {
    if (users.has(key)) return "exists";
    users.set(key, account);
    return "created";
  }
  const result = await db.query<{ id: string }>(
    `INSERT INTO auth_users (
       id, email, name, password_hash, role, business_id,
       suspended_at, suspension_reason, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      account.id,
      account.email,
      account.name,
      account.passwordHash,
      account.role,
      account.businessId,
      account.suspendedAt,
      account.suspensionReason,
      account.createdAt,
    ],
  );
  if (result.rows.length === 0) return "exists";
  users.set(key, account);
  return "created";
}

/**
 * Writes the whole account, over any account with its email, in this
 * instance's copy at once and in auth_users by the time the promise resolves.
 * A failed write is logged, never thrown. For seed and test accounts: it
 * would put this instance's copy back over changes made elsewhere, so route
 * code uses createUser and updateUser.
 */
export function putUser(record: UserRecord): Promise<void> {
  users.set(record.email.toLowerCase().trim(), record);
  return persistUser(record);
}

/** The fields updateUser may change, and their auth_users columns. */
const COLUMN_OF = {
  name: "name",
  passwordHash: "password_hash",
  role: "role",
  businessId: "business_id",
  suspendedAt: "suspended_at",
  suspensionReason: "suspension_reason",
} as const satisfies Record<keyof Omit<UserRecord, "id" | "email" | "createdAt">, string>;

/**
 * Changes the fields given (null is a value; undefined leaves a field alone)
 * and nothing else, so a field changed on another instance meanwhile is kept.
 * Returns the account as it now is, or null when there is no account with
 * that email. The row is written by the time the promise resolves, so await
 * it before answering. Rejects when Postgres fails: the change was not made,
 * and the caller must not answer as if it was.
 */
export async function updateUser(
  email: string,
  patch: Partial<Omit<UserRecord, "id" | "email" | "createdAt">>
): Promise<UserRecord | null> {
  await ensureUsersSeeded();
  const key = email.toLowerCase().trim();
  const fields = (Object.keys(COLUMN_OF) as (keyof typeof COLUMN_OF)[]).filter(
    (field) => patch[field] !== undefined,
  );
  if (!usingDb) {
    const existing = users.get(key);
    if (!existing) return null;
    const updated = { ...existing, ...Object.fromEntries(fields.map((field) => [field, patch[field]])) };
    users.set(key, updated);
    return updated;
  }
  if (fields.length === 0) return (await findUserByEmail(key)) ?? null;
  const result = await db.query<UserRow>(
    `UPDATE auth_users SET ${fields.map((field, i) => `${COLUMN_OF[field]} = $${i + 2}`).join(", ")}
      WHERE email = $1
      RETURNING *`,
    [key, ...fields.map((field) => patch[field])],
  );
  return result.rows[0] ? rememberRow(result.rows[0]) : null;
}

// ─── Admin Query API ────────────────────────────────────────────────────────

export interface UserListFilter {
  role?: UserRole;
  search?: string;
  suspended?: boolean;
  page?: number;
  perPage?: number;
}

export interface UserListResult {
  users: Omit<UserRecord, "passwordHash">[];
  total: number;
  page: number;
  perPage: number;
}

export function listUsers(filter: UserListFilter = {}): UserListResult {
  const page = Math.max(1, filter.page ?? 1);
  const perPage = Math.min(100, Math.max(1, filter.perPage ?? 25));
  const search = filter.search?.toLowerCase().trim();

  let all = Array.from(users.values());

  if (filter.role) {
    all = all.filter((u) => u.role === filter.role);
  }
  if (filter.suspended !== undefined) {
    all = all.filter((u) =>
      filter.suspended ? u.suspendedAt !== null : u.suspendedAt === null
    );
  }
  if (search) {
    all = all.filter(
      (u) =>
        u.email.toLowerCase().includes(search) ||
        u.name.toLowerCase().includes(search) ||
        u.id.toLowerCase().includes(search)
    );
  }

  all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

  const total = all.length;
  const start = (page - 1) * perPage;
  const page_ = all.slice(start, start + perPage);

  // Strip passwordHash before returning.
  const sanitized = page_.map(({ passwordHash: _pw, ...rest }) => rest);

  return { users: sanitized, total, page, perPage };
}

export function countUsers(): { total: number; byRole: Record<UserRole, number>; suspended: number } {
  const byRole: Record<UserRole, number> = { business: 0, influencer: 0, enterprise: 0, admin: 0 };
  let suspended = 0;
  for (const u of users.values()) {
    byRole[u.role] += 1;
    if (u.suspendedAt) suspended += 1;
  }
  return { total: users.size, byRole, suspended };
}

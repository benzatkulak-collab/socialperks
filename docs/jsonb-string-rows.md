# jsonb columns that hold JSON strings: fixing existing rows

**Status: a plan, not run. Changing production data is Ben's call.**

## What happened

postgres.js turns a parameter that Postgres types as jsonb into JSON with
`JSON.stringify`. The writers below passed JSON text they had already made,
so it was encoded a second time and the column holds a JSON string
(`"{\"theme\":\"dark\"}"`) instead of the object. `jsonb_typeof` says
`string`, `->` and `->>` find nothing, and a GIN index sees one scalar.

| Column | Writer | Writes in production |
|---|---|---|
| `audit_log.meta` | `audit()` in `src/lib/audit-log.ts` | yes, on every audited action |
| `users.preferences` | `userRepo.create` / `update` | no caller today |
| `businesses.social_links` | `businessRepo.create` / `update` | no caller today |
| `influencers.rate_card`, `influencers.portfolio` | `influencerRepo.create` / `update` | no caller today |
| `analytics_events.data` | `POST /api/v1/feedback` | none stored: the insert named columns the table does not have |

`agent_queries.request_body` and `platform_connections.metadata` have no
writer, so they hold only their defaults and are left out below.

Every writer now sends `$n::text::jsonb` (see `src/lib/db/jsonb.ts`), and
every reader returns the object whether the row holds the object or the
string. So the app works with or without this cleanup. It is worth doing for
anything that reads these columns in SQL: `meta->>'keyId'`, a GIN index, an
export, a query in the Neon console.

## When

After the fix is deployed, so no new string rows are written. It can be run
again at any time: a second run changes nothing.

## Steps (Neon SQL editor, production branch)

Optional first: create a Neon branch of production as a restore point
(free, and it can be deleted afterwards).

1. Count the rows to change. Read-only.

   ```sql
   SELECT 'audit_log.meta' AS col, count(*) FROM audit_log WHERE jsonb_typeof(meta) = 'string'
   UNION ALL SELECT 'users.preferences', count(*) FROM users WHERE jsonb_typeof(preferences) = 'string'
   UNION ALL SELECT 'businesses.social_links', count(*) FROM businesses WHERE jsonb_typeof(social_links) = 'string'
   UNION ALL SELECT 'influencers.rate_card', count(*) FROM influencers WHERE jsonb_typeof(rate_card) = 'string'
   UNION ALL SELECT 'influencers.portfolio', count(*) FROM influencers WHERE jsonb_typeof(portfolio) = 'string'
   UNION ALL SELECT 'analytics_events.data', count(*) FROM analytics_events WHERE jsonb_typeof(data) = 'string';
   ```

   If every count is 0, stop: there is nothing to fix.

2. Rewrite each string as the JSON it holds, in one transaction.
   `c #>> '{}'` is the string's text, and `::jsonb` parses it. If any string
   is not valid JSON, its UPDATE fails, the transaction aborts, and nothing
   changes; then find those rows before going on (step 4).

   ```sql
   BEGIN;
   UPDATE audit_log SET meta = (meta #>> '{}')::jsonb WHERE jsonb_typeof(meta) = 'string';
   UPDATE users SET preferences = (preferences #>> '{}')::jsonb WHERE jsonb_typeof(preferences) = 'string';
   UPDATE businesses SET social_links = (social_links #>> '{}')::jsonb WHERE jsonb_typeof(social_links) = 'string';
   UPDATE influencers SET rate_card = (rate_card #>> '{}')::jsonb WHERE jsonb_typeof(rate_card) = 'string';
   UPDATE influencers SET portfolio = (portfolio #>> '{}')::jsonb WHERE jsonb_typeof(portfolio) = 'string';
   UPDATE analytics_events SET data = (data #>> '{}')::jsonb WHERE jsonb_typeof(data) = 'string';
   ```

   Each UPDATE reports how many rows it changed: they should match step 1.
   `users`, `businesses` and `influencers` have an `updated_at` trigger, so
   their changed rows get a new `updated_at`.

3. Check before committing, in the same transaction: no string left, and
   every value an object or an array where the code expects one.

   ```sql
   SELECT 'audit_log.meta' AS col, count(*) FROM audit_log WHERE meta IS NOT NULL AND jsonb_typeof(meta) <> 'object'
   UNION ALL SELECT 'users.preferences', count(*) FROM users WHERE jsonb_typeof(preferences) <> 'object'
   UNION ALL SELECT 'businesses.social_links', count(*) FROM businesses WHERE jsonb_typeof(social_links) <> 'array'
   UNION ALL SELECT 'influencers.rate_card', count(*) FROM influencers WHERE jsonb_typeof(rate_card) <> 'object'
   UNION ALL SELECT 'influencers.portfolio', count(*) FROM influencers WHERE jsonb_typeof(portfolio) <> 'array'
   UNION ALL SELECT 'analytics_events.data', count(*) FROM analytics_events WHERE jsonb_typeof(data) <> 'object';
   ```

   All 0: `COMMIT;`. Anything else: `ROLLBACK;` and look at those rows.

4. Only if step 2 failed on text that is not JSON (Postgres 16 or later):

   ```sql
   SELECT id, meta FROM audit_log
    WHERE jsonb_typeof(meta) = 'string' AND NOT pg_input_is_valid(meta #>> '{}', 'jsonb');
   ```

   and the same for the other columns. Those rows read as "no value" in the
   app (`jsonbObject` returns null for them); decide row by row, then add
   `AND pg_input_is_valid(<c> #>> '{}', 'jsonb')` to step 2's UPDATEs.

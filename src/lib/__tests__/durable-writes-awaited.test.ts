/**
 * The writes that make an account change, a month's usage, an audit entry
 * and a new submission durable are awaited (or handed to a caller that
 * awaits them).
 *
 * Each instance keeps its own in-memory copy; Postgres is what every other
 * instance and every cold start reads. On Netlify a function can be frozen
 * once its answer is sent, so a write still running then may never reach
 * Postgres. The routes calling these today each have a test that holds the
 * write and checks the answer waits for it; this check stops a new caller
 * from going back to calling one without waiting.
 */

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import path from "path";

const SRC = path.resolve(__dirname, "../..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "__tests__" || name === "node_modules") continue;
      out.push(...sourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** Each match of `call` in code (comments left out), with what comes before it on its line. */
function calls(call: RegExp, skip: string[] = []): { where: string; file: string; before: string }[] {
  const found: { where: string; file: string; before: string }[] = [];
  for (const full of sourceFiles(SRC)) {
    const file = path.relative(SRC, full);
    if (skip.includes(file)) continue;
    const lines = readFileSync(full, "utf8").split("\n");
    lines.forEach((line, i) => {
      const code = line.trim();
      if (code.startsWith("*") || code.startsWith("/*") || code.startsWith("//")) return;
      for (const m of line.matchAll(new RegExp(call.source, "g"))) {
        found.push({ where: `${file}:${i + 1}`, file, before: line.slice(0, m.index).trimEnd() });
      }
    });
  }
  return found;
}

/** Awaited, returned to the caller, or the function's own definition. */
const WAITED = /(?:\bawait|\breturn|\bfunction)$/;

interface Write {
  /** What is written. */
  what: string;
  /** A call of the function. */
  call: RegExp;
  /** At least this many matches, definitions included: finding fewer would mean the scan is wrong. */
  atLeast: number;
  /** Files whose matches are another function of the same name. */
  skip?: string[];
  /** Other ways a call may be waited for, with why. */
  alsoWaited?: RegExp;
  /** Files not yet covered, each with the reason. */
  notYet?: Record<string, string>;
}

const WRITES: Write[] = [
  { what: "an account's auth_users row (persistUser)", call: /(?<![\w.])persistUser\(/, atLeast: 6 },
  { what: "an account's change (updateUser)", call: /(?<![\w.])(?:mod\.)?updateUser\(/, atLeast: 6 },
  { what: "a month's usage row (persistUsageDelta)", call: /(?<![\w.])persistUsageDelta\(/, atLeast: 3 },
  {
    what: "a completion's usage (recordCompletion)",
    call: /(?<![\w.])recordCompletion\(/,
    atLeast: 2,
    // The campaign lifecycle's own recordCompletion counts in memory and writes nothing.
    skip: ["lib/campaign-state-machine.ts"],
  },
  { what: "an AI generation's usage (recordAiGeneration)", call: /(?<![\w.])recordAiGeneration\(/, atLeast: 3 },
  { what: "an AI generation's usage (recordAiUse)", call: /(?<![\w.])recordAiUse\(/, atLeast: 4 },
  {
    what: "a submission's row (persistSubmission)",
    call: /(?<![\w.])persistSubmission\(/,
    atLeast: 4,
    // createSubmission hands its write to the route as `saved`; expireStaleSubmissions collects its writes into one.
    alsoWaited: /(?:\bconst saved =|\bwrites\.push\()$/,
  },
  { what: "an audit_log row (persistAuditEntry)", call: /(?<![\w.])persistAuditEntry\(/, atLeast: 2 },
  {
    what: "an audit_log row (audit)",
    call: /(?<![\w.])audit\(/,
    atLeast: 22,
    // An agent run's decisions are audited together: pushed here, then awaited with Promise.all.
    alsoWaited: /\.push\($/,
    notYet: {
      "lib/auth/api-keys.ts":
        "createApiKey and revokeApiKey answer synchronously, and their own api_keys writes are not awaited " +
        "either; the API-key instance-sync work changes both functions, and these rows go with it.",
    },
  },
];

describe("durable writes", () => {
  it.each(WRITES.map((w) => [w.what, w] as const))("%s: every call is waited for", (_what, w) => {
    const all = calls(w.call, w.skip);
    const notWaited = all
      .filter(({ file }) => !(w.notYet && file in w.notYet))
      .filter(({ before }) => !WAITED.test(before) && !(w.alsoWaited?.test(before) ?? false))
      .map(({ where }) => where);

    expect(notWaited).toEqual([]);
    expect(all.length).toBeGreaterThanOrEqual(w.atLeast);
  });

  it("a route that creates a submission awaits its saved before answering", () => {
    const routes = calls(/(?<![\w.])createSubmission\(/)
      .filter(({ file }) => file.startsWith("app/"))
      .map(({ file }) => file);
    const notWaited = [...new Set(routes)].filter(
      (file) => !/\bawait\s+result\.saved\b/.test(readFileSync(path.join(SRC, file), "utf8")),
    );

    expect(notWaited).toEqual([]);
    // The signed-in and the public submission routes.
    expect(new Set(routes).size).toBeGreaterThanOrEqual(2);
  });
});

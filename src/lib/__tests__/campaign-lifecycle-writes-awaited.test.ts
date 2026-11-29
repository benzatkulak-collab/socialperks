/**
 * Every call of persistLifecycle is awaited.
 *
 * The campaign's row in launched_campaign_state is how every other instance
 * knows the campaign, and on serverless a write still running when the
 * response is sent may never reach Postgres (see persistLifecycle in
 * src/lib/campaign-state-machine/persist.ts). The routes calling it today
 * each have a test that holds the write and checks the answer waits for it;
 * this check stops a new caller from going back to `void persistLifecycle(...)`.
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

/** Each call of persistLifecycle in code (comments left out), with what comes before it on its line. */
function calls(): { where: string; before: string }[] {
  const found: { where: string; before: string }[] = [];
  for (const file of sourceFiles(SRC)) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      const code = line.trim();
      if (code.startsWith("*") || code.startsWith("/*") || code.startsWith("//")) return;
      for (const m of line.matchAll(/\bpersistLifecycle\(/g)) {
        found.push({
          where: `${path.relative(SRC, file)}:${i + 1}`,
          before: line.slice(0, m.index).trimEnd(),
        });
      }
    });
  }
  return found;
}

describe("persistLifecycle's callers", () => {
  it("await every call", () => {
    const all = calls();
    const notAwaited = all
      .filter(({ before }) => !/\bawait$/.test(before) && !/\bfunction$/.test(before))
      .map(({ where }) => where);

    expect(notAwaited).toEqual([]);
    // The scan sees the five route calls (and the definition); finding none would mean it scans nothing.
    expect(all.length).toBeGreaterThanOrEqual(6);
  });
});

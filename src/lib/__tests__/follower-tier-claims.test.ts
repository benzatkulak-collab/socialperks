/**
 * Every customer in a campaign gets the same perk. No campaign can turn on a
 * follower-tier bonus, and nothing collects a customer's follower count: the
 * review route prices every approval at the campaign's base perk
 * (src/app/api/v1/submissions/review/route.ts). So no public page may say the
 * perk grows with the customer's followers.
 *
 * This walks every string in the answers, blog and glossary content and fails
 * on the wording that makes that claim. If follower-tier bonuses are built,
 * change this test in the same PR.
 */

import { describe, it, expect } from "vitest";
import { ANSWERS, CATEGORY_META } from "@/lib/answers-data";
import { POSTS } from "@/lib/blog";
import { GLOSSARY_ENTRIES } from "@/lib/glossary-data";

/** Wording that says a perk changes with the customer's follower tier. */
const CLAIMS: RegExp[] = [
  /\b(follower[- ]tier|tiered)\s+(perk\s+)?(bonus(es)?|multipliers?|strategy)\b/i,
  /\btiers?\s+get\s+(different|bigger|more)\b/i,
];

interface Found {
  path: string;
  text: string;
}

function collectStrings(value: unknown, path: string, out: Found[]): Found[] {
  if (typeof value === "string") {
    out.push({ path, text: value });
  } else if (Array.isArray(value)) {
    value.forEach((item, i) => collectStrings(item, `${path}[${i}]`, out));
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) collectStrings(item, `${path}.${key}`, out);
  }
  return out;
}

describe.each([
  ["answers", ANSWERS],
  ["answer categories", CATEGORY_META],
  ["blog posts", POSTS],
  ["glossary", GLOSSARY_ENTRIES],
] as const)("public %s", (name, content) => {
  it("never says the perk grows with the customer's follower count", () => {
    const strings = collectStrings(content, name, []);
    expect(strings.length).toBeGreaterThan(0);
    const claims = strings
      .filter(({ text }) => CLAIMS.some((claim) => claim.test(text)))
      .map(({ path }) => path);
    expect(claims).toEqual([]);
  });
});

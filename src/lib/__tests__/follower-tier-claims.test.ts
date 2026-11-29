/**
 * Every customer in a campaign gets the same perk. No campaign can turn on a
 * follower-tier bonus, and no approval passes a follower count to
 * `calculatePerkValue`: the review route prices every approval at the
 * campaign's base perk (src/app/api/v1/submissions/review/route.ts). So no
 * public content may say the perk grows with the customer's followers.
 *
 * This walks every string in the site's content modules (answers and their
 * categories, blog posts, glossary, FAQ, guides, playbooks, comparisons, "vs"
 * pages, best-of lists) and fails on the wording that makes that claim. Copy
 * written inside page components is not scanned. If follower-tier bonuses are
 * built, change this test in the same PR.
 */

import { describe, it, expect } from "vitest";
import { ANSWERS, CATEGORY_META } from "@/lib/answers-data";
import { POSTS } from "@/lib/blog";
import { GLOSSARY_ENTRIES } from "@/lib/glossary-data";
import { FAQ_CATEGORIES, FAQ_ENTRIES } from "@/lib/faq-data";
import { GUIDES } from "@/lib/guides-data";
import { PLAYBOOKS } from "@/lib/playbook-data";
import { COMPARISONS } from "@/lib/comparison-data";
import { VS_ENTRIES } from "@/lib/vs-data";
import { BEST_LISTICLES } from "@/lib/best-data";

/** Wording that says a perk changes with the customer's follower count. */
const CLAIMS: RegExp[] = [
  // "follower-tier bonuses", "follower tier perk multiplier", "follower-tier strategy"
  /\bfollower[- ]tier(ed)?\s+(perk\s+)?(bonus(es)?|multipliers?|strategy|discounts?)\b/i,
  // "tiered bonuses", "a tiered-discount campaign"
  /\btiered[- ](discounts?|bonus(es)?)\b/i,
  // "Tiered discount (follower-based)"
  /\bfollower[- ]based\b/i,
  // "25%+ for customers with 10K+ followers", in either order
  /\b\d+(\.\d+)?K\+\s*followers?\b[^.\n]{0,80}\d+%|\d+%[^.\n]{0,80}\b\d+(\.\d+)?K\+\s*followers?\b/i,
  // "different tiers get different perk multipliers"
  /\btiers?\s+get\s+(different|bigger|more|higher)\s+(perk|discount|multiplier)/i,
  // "our follower-tier perk multiplier"
  /\bperk\s+multipliers?\b/i,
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

describe("the follower-claim patterns", () => {
  it.each([
    "Social Perks uses tiered bonuses (Anyone, 500+, 2K+, 10K+, 50K+) so a single campaign can give the right discount.",
    "Use follower-tier bonuses to reward higher-reach customers more",
    "That's the formula our follower-tier perk multiplier uses.",
    "Different tiers get different perk multipliers in incentivized campaigns.",
    "Launch a tiered-discount campaign →",
    "**Tiered discount (follower-based).** Default 10–15% for anyone, scaling to 25%+ for customers with 10K+ followers.",
  ])("catch %j", (text) => {
    expect(CLAIMS.some((claim) => claim.test(text))).toBe(true);
  });

  it.each([
    "Pair it with a bigger perk (free dessert, not just free appetizer) to match effort to reward.",
    "Social Perks gives every customer in a campaign the same perk.",
    "Higher plan tiers get more campaigns and seats.",
    "A typical micro-influencer (1K-10K followers) has 3-8% engagement.",
  ])("leave %j alone", (text) => {
    expect(CLAIMS.some((claim) => claim.test(text))).toBe(false);
  });
});

describe.each([
  ["answers", ANSWERS],
  ["answer categories", CATEGORY_META],
  ["blog posts", POSTS],
  ["glossary", GLOSSARY_ENTRIES],
  ["FAQ categories", FAQ_CATEGORIES],
  ["FAQ", FAQ_ENTRIES],
  ["guides", GUIDES],
  ["playbooks", PLAYBOOKS],
  ["comparisons", COMPARISONS],
  ["vs pages", VS_ENTRIES],
  ["best-of lists", BEST_LISTICLES],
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

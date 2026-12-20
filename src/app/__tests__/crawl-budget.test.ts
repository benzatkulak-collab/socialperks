import { describe, it, expect } from "vitest";
import robots from "../robots";
import sitemap from "../sitemap";

// Netlify Free bills every request and byte, and pauses the whole site when
// the month's credits run out (see docs/hosting-move.md).

describe("robots.txt on a metered host", () => {
  const rules = [robots().rules].flat();
  const ruleFor = (ua: string) =>
    rules.find((r) => [r.userAgent].flat().includes(ua));

  it.each(["Bytespider", "CCBot"])("turns %s away from the whole site", (ua) => {
    const rule = ruleFor(ua);
    expect(rule).toBeDefined();
    expect([rule!.disallow].flat()).toContain("/");
    expect(rule!.allow).toBeUndefined();
  });

  it("still welcomes the AI crawlers that answer questions", () => {
    for (const ua of ["GPTBot", "OAI-SearchBot", "ClaudeBot", "PerplexityBot"]) {
      expect([ruleFor(ua)!.allow].flat()).toContain("/");
    }
  });
});

describe("sitemap.xml dates", () => {
  it("doesn't stamp pages with the build time", async () => {
    const first = sitemap();
    await new Promise((r) => setTimeout(r, 5));
    const second = sitemap();
    const dates = (s: ReturnType<typeof sitemap>) =>
      s.map((e) => new Date(e.lastModified ?? 0).getTime());
    expect(dates(second)).toEqual(dates(first));
    const home = first.find((e) => new URL(e.url).pathname === "/");
    expect(new Date(home!.lastModified!).getTime()).toBeLessThan(Date.now() - 60_000);
  });
});

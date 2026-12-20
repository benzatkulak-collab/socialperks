import type { MetadataRoute } from "next";

const SITE_URL =
  process.env.NEXT_PUBLIC_SITE_URL ??
  (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : "https://socialperks.app");

// Public, GET-only API endpoints that agents and crawlers should be able to
// discover. Everything else under /api/ stays blocked because it either
// requires auth, mutates state, or returns user-specific data.
const AGENT_DISCOVERABLE_API_PATHS = [
  "/api/mcp",
  "/api/v1/openapi",
  "/api/v1/pricing",
  "/api/v1/actions",
  "/api/v1/benchmarks",
  "/api/v1/health",
  "/api/v1/legal",
  "/api/v1/stats/public",
  "/api/llm-context",
  "/api/feed.json",
];

/** Crawlers turned away from the whole site. See the rule in robots(). */
const BULK_SCRAPERS = ["Bytespider", "CCBot"];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      // ─── AI training / search crawlers — explicitly welcomed ────────────
      // We want LLMs and AI search products to know about Social Perks.
      // Listing them by name (rather than relying on the wildcard) makes
      // intent unambiguous to crawlers that look for explicit grants.
      ...["GPTBot", "ChatGPT-User", "OAI-SearchBot", "ClaudeBot", "Claude-Web", "anthropic-ai", "PerplexityBot", "Google-Extended", "Applebot-Extended", "cohere-ai", "DuckAssistBot"].map(
        (userAgent) => ({
          userAgent,
          allow: ["/", ...AGENT_DISCOVERABLE_API_PATHS, "/llms.txt", "/.well-known/ai-plugin.json", "/AGENTS.md"],
          disallow: ["/dashboard", "/programs", "/campaigns", "/admin", "/reset-password", "/confirm-reset"],
        })
      ),
      // ─── Bulk scrapers — kept out ───────────────────────────────────────
      // The site runs on Netlify Free, where every request and every byte
      // served spends credits, and the whole site pauses when the month's
      // 300 run out. Bytespider (ByteDance) and CCBot (Common Crawl) re-fetch
      // whole sites in bulk for training sets and send no visitors back, so
      // they cost credits for nothing. The AI crawlers above that answer
      // people's questions (and cite the page) stay welcome.
      ...BULK_SCRAPERS.map((userAgent) => ({ userAgent, disallow: ["/"] })),
      // ─── General crawlers (Googlebot, Bingbot, etc.) ────────────────────
      {
        userAgent: "*",
        // Allow public agent-discoverable API paths even though /api/ is
        // otherwise disallowed — agents and search engines need these to
        // find the OpenAPI spec, MCP server, and reference data.
        allow: [
          "/",
          ...AGENT_DISCOVERABLE_API_PATHS,
          "/llms.txt",
          "/.well-known/ai-plugin.json",
        ],
        // App + admin surfaces (auth-gated, no public content) and any
        // path that carries a one-time token in the URL — those must
        // never be indexed even if a user accidentally shares the link.
        // NOTE: /c/ (public campaign claim pages) is deliberately NOT here —
        // those are public marketing pages carrying the "Powered by Social
        // Perks" footer, i.e. the B2B2C discovery loop. Per-page metadata
        // noindexes the not-found / inactive ones (see src/app/c/[campaignId]).
        disallow: [
          "/dashboard",
          "/programs",
          "/campaigns",
          "/api/",
          "/admin",
          "/reset-password",
          "/confirm-reset",
        ],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}

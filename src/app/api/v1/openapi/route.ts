/**
 * GET /api/v1/openapi
 *
 * Public OpenAPI 3.1.0 specification for the Social Perks API.
 *
 * Agents and code-gen tools can fetch this to discover endpoints,
 * auth, and response schemas.
 *
 * Cached for 1 hour. Returns application/json.
 */

// NOTE: This route deliberately does NOT use the shared withTiming/rateLimit
// helpers. Those touch a metrics Map with private class fields, which trips
// over a Next.js prerender bug ("Cannot read private member #state from an
// object whose class did not declare it") when the route is statically
// generated. The OpenAPI spec is the same for every caller, has no auth
// branch, and can be aggressively CDN-cached, so we keep the handler trivial
// and let edge cache do the heavy lifting.

import { NextResponse } from "next/server";
import { z } from "zod";
import {
  partnerBusinessesResponse,
  partnerOverviewResponse,
  partnerWeekResponse,
} from "@/lib/partners/schemas";

const SITE_URL =
  process.env.NEXT_PUBLIC_SITE_URL ?? "https://socialperks.app";

// The routes parse their answers STRICTLY (so a mapping bug that adds a field
// fails loudly), but the published document is OPEN: a field added later must
// not be a documented contract break. Only `additionalProperties: false` goes;
// a record's value schema (`additionalProperties: {...}`) stays.
function openObjects(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(openObjects);
  if (node && typeof node === "object") {
    return Object.fromEntries(
      Object.entries(node as Record<string, unknown>)
        .filter(([k, v]) => !(k === "additionalProperties" && v === false))
        .map(([k, v]) => [k, openObjects(v)]),
    );
  }
  return node;
}

// Partner response schemas come from the same zod schemas the routes parse
// their answers with, so the document cannot drift from the routes.
function partnerJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _omit, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  void _omit;
  return openObjects(rest) as Record<string, unknown>;
}

function partnerEnvelope(schema: z.ZodType) {
  return {
    allOf: [
      { $ref: "#/components/schemas/SuccessEnvelope" },
      { type: "object", properties: { data: partnerJsonSchema(schema) } },
    ],
  };
}

function partnerError(description: string) {
  return {
    description,
    content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
  };
}

const partnerWindowParams = [
  {
    name: "from",
    in: "query",
    required: true,
    description: "Start of the window, inclusive (ISO-8601 instant).",
    schema: { type: "string", format: "date-time" },
  },
  {
    name: "to",
    in: "query",
    required: true,
    description: "End of the window, exclusive (ISO-8601 instant). Must be after `from`, at most 31 days later.",
    schema: { type: "string", format: "date-time" },
  },
];

const partnerCommonErrors = {
  "401": partnerError("Missing, unknown or revoked partner key"),
  "429": partnerError("Rate limit exceeded"),
  "500": partnerError("The request could not be completed (the failure is logged)"),
  "503": partnerError("The key could not be checked right now; retry later. The key is not refused"),
};

function buildSpec() {
  return {
    openapi: "3.1.0",
    info: {
      title: "Social Perks API",
      version: "1.0.0",
      summary: "Marketing actions in exchange for perks",
      description:
        "Social Perks is a marketing platform where businesses offer perks (discounts, free items, cash back) to customers and influencers in exchange for marketing actions across 25 social platforms (125 actions total). This API exposes pricing, action discovery, campaign management, submission tracking, and the OAuth-style agent key-issuance flow described at https://socialperks.app/AGENTS.md.",
      contact: {
        name: "Social Perks",
        url: SITE_URL,
      },
      license: {
        name: "Proprietary",
      },
    },
    servers: [{ url: `${SITE_URL}/api/v1`, description: "Production" }],
    tags: [
      { name: "Reference", description: "Public reference data — pricing, actions, benchmarks" },
      { name: "Campaigns", description: "Create, launch, and manage campaigns" },
      { name: "Submissions", description: "Submit and review proof of completed actions" },
      { name: "AI", description: "AI-powered campaign generation and recommendations" },
      { name: "Programs", description: "Multi-action perk programs" },
      { name: "Auth", description: "Authentication and session management" },
      { name: "Infrastructure", description: "Health, status, OpenAPI" },
      { name: "Partner", description: "Read-only numbers for the businesses granted to a partner key" },
    ],
    components: {
      securitySchemes: {
        ApiKey: {
          type: "apiKey",
          in: "header",
          name: "x-api-key",
          description:
            "API key (sp_live_... or sp_test_...). Recommended for agents. A request whose key cannot be checked yet gets 503 SERVICE_UNAVAILABLE with Retry-After: retry after that many seconds; the key was not rejected.",
        },
        BearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "JWT",
          description:
            "The access JWT, or the session token, that /api/v1/auth returns. A session token that cannot be checked yet gets 503 with Retry-After: retry, it was not rejected.",
        },
        PartnerKey: {
          type: "http",
          scheme: "bearer",
          description: "`spp_live_…` partner key, sent as `Authorization: Bearer <key>`.",
        },
      },
      schemas: {
        SuccessEnvelope: {
          type: "object",
          required: ["success", "data"],
          properties: {
            success: { type: "boolean", const: true },
            data: { description: "Endpoint-specific payload" },
          },
        },
        ErrorEnvelope: {
          type: "object",
          required: ["success", "error"],
          properties: {
            success: { type: "boolean", const: false },
            error: {
              type: "object",
              required: ["code", "message"],
              properties: {
                code: { type: "string", example: "VALIDATION_ERROR" },
                message: { type: "string" },
              },
            },
          },
        },
        Action: {
          type: "object",
          properties: {
            id: { type: "string", example: "ig_st" },
            label: { type: "string", example: "Story Tag" },
            type: { type: "string", enum: ["content", "review", "engage", "share", "referral"] },
            effort: { type: "integer", minimum: 0, maximum: 5 },
            value: { type: "number", description: "Estimated USD value" },
            incentivizable: { type: "boolean" },
            platformId: { type: "string", example: "ig" },
            platformName: { type: "string", example: "Instagram" },
            platformIcon: { type: "string", example: "📸" },
            platformColor: { type: "string", example: "#E1306C" },
          },
        },
        PricingEstimate: {
          type: "object",
          properties: {
            actionId: { type: "string" },
            platformId: { type: "string" },
            businessType: { type: "string" },
            estimatedValueUsd: { type: "number" },
            recommendedPerk: {
              type: "object",
              properties: {
                type: { type: "string", enum: ["pct", "amount", "free_item"] },
                value: { type: "number" },
              },
            },
          },
        },
        Campaign: {
          type: "object",
          properties: {
            id: { type: "string" },
            businessId: { type: "string" },
            tier: {
              type: "string",
              enum: ["essential", "high_impact", "growth", "premium", "starter"],
            },
            actionId: { type: "string" },
            platformId: { type: "string" },
            rewardType: { type: "string", enum: ["pct", "amount", "free_item"] },
            rewardValue: { type: "number" },
            status: {
              type: "string",
              enum: ["draft", "active", "paused", "completed"],
            },
          },
        },
      },
    },
    paths: {
      "/health": {
        get: {
          tags: ["Infrastructure"],
          summary: "Health check",
          description: "Returns server status, database connectivity, and uptime.",
          responses: {
            "200": {
              description: "Server healthy",
              content: { "application/json": { schema: { $ref: "#/components/schemas/SuccessEnvelope" } } },
            },
          },
        },
      },
      "/pricing": {
        get: {
          tags: ["Reference"],
          summary: "Pricing oracle",
          description:
            "Returns market-rate pricing for actions. Public endpoint, no auth required.",
          parameters: [
            { name: "actionId", in: "query", schema: { type: "string" } },
            { name: "platformId", in: "query", schema: { type: "string" } },
            { name: "businessType", in: "query", schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "Pricing estimate(s)",
              content: {
                "application/json": {
                  schema: {
                    allOf: [
                      { $ref: "#/components/schemas/SuccessEnvelope" },
                      {
                        type: "object",
                        properties: {
                          data: { $ref: "#/components/schemas/PricingEstimate" },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },
      "/actions": {
        get: {
          tags: ["Reference"],
          summary: "List marketing actions",
          description: "Returns all 125+ actions with effort, type, and platform metadata.",
          parameters: [
            { name: "platformId", in: "query", schema: { type: "string" } },
            { name: "type", in: "query", schema: { type: "string" } },
            { name: "maxEffort", in: "query", schema: { type: "integer", minimum: 0, maximum: 5 } },
            { name: "page", in: "query", schema: { type: "integer", default: 1 } },
            { name: "perPage", in: "query", schema: { type: "integer", default: 20, maximum: 100 } },
          ],
          responses: {
            "200": {
              description: "Action list",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      success: { type: "boolean" },
                      data: {
                        type: "object",
                        properties: {
                          actions: {
                            type: "array",
                            items: { $ref: "#/components/schemas/Action" },
                          },
                          total: { type: "integer" },
                          page: { type: "integer" },
                          perPage: { type: "integer" },
                          totalPages: { type: "integer" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/benchmarks": {
        get: {
          tags: ["Reference"],
          summary: "Industry benchmarks",
          responses: {
            "200": {
              description: "Benchmark data by industry",
              content: { "application/json": { schema: { $ref: "#/components/schemas/SuccessEnvelope" } } },
            },
          },
        },
      },
      "/campaigns": {
        get: {
          tags: ["Campaigns"],
          summary: "List campaigns",
          security: [{ BearerAuth: [] }, { ApiKey: [] }],
          parameters: [
            { name: "businessId", in: "query", schema: { type: "string" } },
            { name: "status", in: "query", schema: { type: "string" } },
          ],
          responses: { "200": { description: "Campaign list" } },
        },
        post: {
          tags: ["Campaigns"],
          summary: "Create or launch a campaign",
          security: [{ BearerAuth: [] }, { ApiKey: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["actionId", "platformId", "rewardType", "rewardValue"],
                  properties: {
                    actionId: { type: "string" },
                    platformId: { type: "string" },
                    rewardType: { type: "string", enum: ["pct", "amount", "free_item"] },
                    rewardValue: { type: "number" },
                  },
                },
              },
            },
          },
          responses: { "201": { description: "Campaign created" } },
        },
      },
      "/ai/quick-start": {
        post: {
          tags: ["AI"],
          summary: "Quick-start campaign recommendation",
          description:
            "Given a business profile, returns a single high-impact campaign recommendation.",
          security: [{ BearerAuth: [] }, { ApiKey: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    businessType: { type: "string" },
                    industry: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Recommended campaign" } },
        },
      },
      "/ai/campaign-agent": {
        post: {
          tags: ["AI"],
          summary: "Full AI marketing plan",
          security: [{ BearerAuth: [] }, { ApiKey: [] }],
          responses: { "200": { description: "Multi-step marketing plan" } },
        },
      },
      "/influencers": {
        get: {
          tags: ["Reference"],
          summary: "Search influencers",
          parameters: [
            { name: "platform", in: "query", schema: { type: "string" } },
            { name: "minFollowers", in: "query", schema: { type: "integer" } },
            { name: "maxFollowers", in: "query", schema: { type: "integer" } },
            { name: "page", in: "query", schema: { type: "integer", default: 1 } },
            { name: "perPage", in: "query", schema: { type: "integer", default: 20 } },
          ],
          responses: {
            "200": {
              description: "Paginated influencer list",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      success: { type: "boolean" },
                      data: {
                        type: "object",
                        properties: {
                          influencers: { type: "array", items: { type: "object" } },
                          total: { type: "integer" },
                          page: { type: "integer" },
                          perPage: { type: "integer" },
                          totalPages: { type: "integer" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/submissions": {
        get: {
          tags: ["Submissions"],
          summary: "List submissions",
          security: [{ BearerAuth: [] }, { ApiKey: [] }],
          responses: { "200": { description: "Submission list" } },
        },
        post: {
          tags: ["Submissions"],
          summary: "Submit proof of completed action",
          description:
            "A signed-in account submits its own proof, on any business's campaign; the campaign must exist (404 CAMPAIGN_NOT_FOUND otherwise), be active (409 CAMPAIGN_NOT_ACTIVE) and accept the action (400 ACTION_NOT_ALLOWED). An API key submits a customer's proof and must name the customer in customerEmail: the submission and its perk are that customer's (the same customer id the public campaign page gives that address), and the approval email with the link to the perk goes to that address. With an API key the campaign must be an active campaign of the key's business, and the action one it accepts.",
          security: [{ BearerAuth: [] }, { ApiKey: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["campaignId", "actionId", "proofUrl", "proofType"],
                  properties: {
                    campaignId: { type: "string" },
                    actionId: { type: "string" },
                    proofUrl: { type: "string", maxLength: 2048 },
                    proofType: { type: "string", enum: ["screenshot", "url", "video", "api_verified"] },
                    customerEmail: {
                      type: "string",
                      format: "email",
                      maxLength: 320,
                      description: "Required with an API key: the customer who completed the action. Ignored for a signed-in account.",
                    },
                    metadata: { type: "object", additionalProperties: true },
                  },
                },
              },
            },
          },
          responses: { "201": { description: "Submission accepted" } },
        },
      },
      "/submissions/review": {
        post: {
          tags: ["Submissions"],
          summary: "Approve or reject a submission",
          description:
            "Approve releases the perk and closes the submission. An optional reason (up to 1,000 characters) is saved with the decision and shown to the customer in the rejection email. Owner business, an API key with the review permission (agent sign-in scope review.submissions; a key with write alone is refused 403 API_KEY_CANNOT_REVIEW), or the founder (an admin account with no business of its own) for any business.",
          security: [{ BearerAuth: [] }, { ApiKey: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["submissionId", "decision"],
                  properties: {
                    submissionId: { type: "string" },
                    decision: { type: "string", enum: ["approve", "reject"] },
                    reason: { type: "string", maxLength: 1000 },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Decision recorded" } },
        },
      },
      "/agent-auth/token": {
        post: {
          tags: ["Auth"],
          summary: "Exchange an OAuth authorization code for an API key",
          description:
            "Step 4 of the agent OAuth flow (see /agent/authorize for steps 1–3). Single-use, 60-second TTL on the code. Response shape mirrors RFC 6749 token responses so off-the-shelf OAuth clients work.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["code"],
                  properties: {
                    code: { type: "string", description: "Authorization code from the /agent/authorize redirect." },
                    grant_type: {
                      type: "string",
                      enum: ["authorization_code"],
                      description: "Optional. If present, must be 'authorization_code'.",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "API key minted",
              content: {
                "application/json": {
                  schema: {
                    allOf: [
                      { $ref: "#/components/schemas/SuccessEnvelope" },
                      {
                        type: "object",
                        properties: {
                          data: {
                            type: "object",
                            properties: {
                              access_token: { type: "string", example: "sp_live_..." },
                              token_type: { type: "string", const: "bearer" },
                              scope: { type: "string", example: "read.campaigns write.campaigns" },
                              business_id: { type: "string" },
                              agent_name: { type: "string" },
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
            "400": { description: "Invalid or expired code" },
          },
        },
      },
      "/agent-activity": {
        get: {
          tags: ["Auth"],
          summary: "Per-agent activity rollup",
          description:
            "Returns each API key's activity for the calling business: campaigns created, submissions filed/reviewed, last-used timestamp. Used by /dashboard/agents.",
          security: [{ BearerAuth: [] }, { ApiKey: [] }],
          responses: { "200": { description: "Activity rollup" } },
        },
      },
      "/usage": {
        get: {
          tags: ["Auth"],
          summary: "Current-month usage vs. plan limits",
          description:
            "Returns campaigns / submissions / AI-generations usage for the calling business plus the limits for the active plan. Agents should call this before write tools to avoid PLAN_LIMIT_EXCEEDED.",
          security: [{ BearerAuth: [] }, { ApiKey: [] }],
          responses: { "200": { description: "Usage snapshot" } },
        },
      },
      "/stats/public": {
        get: {
          tags: ["Reference"],
          summary: "Platform aggregate counts",
          description:
            "Anonymous, cached, rounded aggregate platform counts (total campaigns, businesses, active campaigns). Below an activity floor the response is { show: false } and counts are zero. Cached server-side for 5 minutes.",
          responses: {
            "200": {
              description: "Aggregate counts",
              content: {
                "application/json": {
                  schema: {
                    allOf: [
                      { $ref: "#/components/schemas/SuccessEnvelope" },
                      {
                        type: "object",
                        properties: {
                          data: {
                            type: "object",
                            properties: {
                              show: { type: "boolean" },
                              campaigns: { type: "integer" },
                              businesses: { type: "integer" },
                              active: { type: "integer" },
                              updatedAt: { type: "string", format: "date-time" },
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },
      "/partner/businesses": {
        get: {
          tags: ["Partner"],
          summary: "Businesses granted to the calling partner",
          security: [{ PartnerKey: [] }],
          responses: {
            "200": {
              description: "Granted businesses",
              content: { "application/json": { schema: partnerEnvelope(partnerBusinessesResponse) } },
            },
            ...partnerCommonErrors,
          },
        },
      },
      "/partner/overview": {
        get: {
          tags: ["Partner"],
          summary: "Window numbers for every granted business",
          security: [{ PartnerKey: [] }],
          parameters: partnerWindowParams,
          responses: {
            "200": {
              description: "Numbers per granted business",
              content: { "application/json": { schema: partnerEnvelope(partnerOverviewResponse) } },
            },
            "400": partnerError("Invalid window"),
            ...partnerCommonErrors,
          },
        },
      },
      "/partner/businesses/{id}/week": {
        get: {
          tags: ["Partner"],
          summary: "Window numbers for one granted business",
          description: "A business that is not granted to the caller answers 404, exactly like one that does not exist.",
          security: [{ PartnerKey: [] }],
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            ...partnerWindowParams,
          ],
          responses: {
            "200": {
              description: "Numbers for the business",
              content: { "application/json": { schema: partnerEnvelope(partnerWeekResponse) } },
            },
            "400": partnerError("Invalid window"),
            "401": partnerCommonErrors["401"],
            "404": partnerError("Business not found for this partner"),
            "429": partnerCommonErrors["429"],
            "500": partnerCommonErrors["500"],
            "503": partnerCommonErrors["503"],
          },
        },
      },
    },
  } as const;
}

export async function GET(): Promise<Response> {
  return NextResponse.json(
    buildSpec(),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400",
      },
    }
  );
}

export const dynamic = "force-static";
export const revalidate = 3600;

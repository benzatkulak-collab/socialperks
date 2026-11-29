// Public types exposed by @social-perks/sdk.
// These mirror the response shapes documented at /api/v1/openapi.

export interface SocialPerksConfig {
  /**
   * Base URL of the Social Perks deployment.
   * @example "https://social-perks.example.com"
   */
  baseUrl: string;

  /** API key. Format: `sp_live_...` or `sp_test_...`. */
  apiKey?: string;

  /** Bearer JWT (alternative to apiKey). */
  bearerToken?: string;

  /** Custom fetch implementation. Defaults to global `fetch`. */
  fetch?: typeof fetch;

  /** Default request timeout in milliseconds. */
  timeoutMs?: number;
}

export type SuccessEnvelope<T> = { success: true; data: T };
export type ErrorEnvelope = {
  success: false;
  error: { code: string; message: string };
};
export type ApiResponse<T> = SuccessEnvelope<T> | ErrorEnvelope;

export interface Action {
  id: string;
  label: string;
  type: "content" | "review" | "engage" | "share" | "referral";
  effort: number;
  value: number;
  incentivizable: boolean;
  platformId: string;
  platformName: string;
  platformIcon: string;
  platformColor: string;
}

export interface PricingEstimate {
  actionId: string;
  platformId: string;
  businessType: string;
  estimatedValueUsd: number;
  recommendedPerk: {
    type: "pct" | "amount" | "free_item";
    value: number;
  };
}

/** A campaign's lifecycle state. */
export type CampaignState = "draft" | "active" | "paused" | "ended" | "expired";

/** A perk's kind: a percentage off, or a dollar amount off. */
export type DiscountType = "pct" | "dol";

/**
 * A campaign, as /api/v1/campaigns answers it. A business (or its API key)
 * and the founder get the full record. Any other account gets the public
 * view, which leaves out `budget.spent` and `transitions`.
 */
export interface Campaign {
  id: string;
  businessId: string;
  name?: string;
  state: CampaignState;
  /** The marketing actions (e.g. "ig_st") the campaign accepts. */
  actions?: string[];
  /** The perk: `allocated` is its value, `type` its kind. */
  budget: { allocated: number; type: DiscountType; spent?: number };
  completions: { current: number; max: number | null };
  expiry: { launchedAt: string; expiresAt: string };
  transitions?: Array<{ from: CampaignState; to: CampaignState; triggeredBy: string; reason: string; timestamp: string }>;
}

/** What POST /api/v1/campaigns needs to launch a campaign. */
export interface NewCampaign {
  /** The business the campaign is for: your own (an API key's business). */
  businessId: string;
  name: string;
  description?: string;
  guidelines?: string;
  /** Marketing-action ids from /api/v1/actions, e.g. ["ig_st"]. */
  actions: string[];
  discountValue: number;
  discountType: DiscountType;
  /** Most approved completions; null or absent means no limit. */
  maxCompletions?: number | null;
  expiresInDays?: number;
}

/** A launched campaign, with the disclosures and guidelines its compliance check added. */
export interface LaunchedCampaign extends Campaign {
  discountValue: number;
  discountType: DiscountType;
  ftcDisclosures?: string[];
  guidelines?: string;
}

/** A page of campaigns. */
export interface CampaignPage {
  campaigns: Campaign[];
  total: number;
  page: number;
  perPage: number;
  totalPages: number;
}

export type ProofType = "screenshot" | "url" | "video" | "api_verified";
export type SubmissionStatus = "pending" | "approved" | "rejected" | "expired";

/** What POST /api/v1/submissions needs to file proof of a completed action. */
export interface NewSubmission {
  campaignId: string;
  /** The action completed; one of the campaign's actions. */
  actionId: string;
  proofUrl: string;
  proofType: ProofType;
  /**
   * With an API key, required: the customer who completed the action. The
   * submission and its perk are theirs, and the approval email goes to this
   * address. Ignored for a signed-in account, which submits as itself.
   */
  customerEmail?: string;
  metadata?: Record<string, unknown>;
}

/** A submission, as /api/v1/submissions answers it. */
export interface Submission {
  id: string;
  campaignId: string;
  userId: string;
  actionId: string;
  proofUrl: string;
  proofType: ProofType;
  status: SubmissionStatus;
  submittedAt: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
  reviewNote: string | null;
  perkAwarded: boolean;
  metadata: Record<string, unknown>;
}

/**
 * Paginated list responses on this API are domain-keyed: each endpoint
 * returns its data under its own key (e.g. `actions`, `influencers`)
 * rather than a generic `items` field. The SDK's list methods normalize
 * to this shape using a generic key parameter.
 */
export interface PaginatedActions {
  actions: Action[];
  total: number;
  page: number;
  perPage: number;
  totalPages: number;
}

export class SocialPerksError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly requestId?: string
  ) {
    super(message);
    this.name = "SocialPerksError";
  }
}

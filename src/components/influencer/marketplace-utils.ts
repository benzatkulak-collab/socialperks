import { ALL_ACTIONS, findAction } from "@/lib/platforms";

/** One action a campaign allows, named as the platform catalogue names it. */
export interface MarketplaceAction {
  id: string;
  /** The platform and the action, e.g. "Instagram Story Tag". */
  label: string;
  /** The catalogue's platform id, e.g. "ig". */
  platformId: string;
  platformName: string;
  platformIcon: string;
  /** The catalogue's effort for the action, from 0 (a tap) to MAX_ACTION_EFFORT. */
  effort: number;
}

/** A launched, active campaign as the portal's Discover tab shows it. */
export interface MarketplaceCampaign {
  id: string;
  businessId: string;
  /** The business's name as its /c page shows it; null when none is known. */
  businessName: string | null;
  campaignName: string;
  perkValue: number;
  perkType: "pct" | "dol";
  /** The actions the campaign allows, in its own order. Never empty. */
  actions: MarketplaceAction[];
  /** The action a proof is filed for unless the influencer picks another. */
  actionId: string;
  /** The platform id of that action ("ig"); a submission sends it as metadata.platformId. */
  platform: string;
  /** The platforms its actions are on, for the platform filter. */
  platforms: string[];
  /** The least effort any of its actions takes, on the catalogue's scale. */
  effortLevel: number;
  expiresAt: string;
  /** Approvals left before the campaign is full; null when it has no limit. */
  spotsLeft: number | null;
}

/** A campaign as GET /api/v1/campaigns lists it for an account with no business. */
export interface ListedCampaign {
  id: string;
  businessId: string;
  businessName?: string | null;
  name?: string | null;
  actions?: string[] | null;
  budget: { allocated: number; type: string };
  completions?: { current: number; max: number | null } | null;
  expiry: { expiresAt: string };
}

/** The catalogue's hardest action's effort: the top of the effort scale. */
export const MAX_ACTION_EFFORT = Math.max(...ALL_ACTIONS.map((a) => a.effort));

export const TIER_COLORS: Record<string, string> = {
  micro: "#22D3EE",
  mid: "#A78BFA",
  macro: "#FBBF24",
  mega: "#F472B6",
};

/** "15% off" or "$5 off", as the campaign's /c page words the reward. */
export function perkLabel(c: Pick<MarketplaceCampaign, "perkValue" | "perkType">): string {
  return c.perkType === "pct" ? `${c.perkValue}% off` : `$${c.perkValue.toFixed(0)} off`;
}

/** The campaign with `actionId` as the action a proof is filed for. */
export function withChosenAction(c: MarketplaceCampaign, actionId: string): MarketplaceCampaign {
  const action = c.actions.find((a) => a.id === actionId);
  return action ? { ...c, actionId: action.id, platform: action.platformId } : c;
}

/**
 * The portal's card for a listed campaign, built only from what the
 * campaign's business launched: its id, name, actions and reward. Null for a
 * campaign the portal cannot offer (no action it allows is in the catalogue),
 * rather than one with made-up actions.
 */
export function toMarketplaceCampaign(listed: ListedCampaign): MarketplaceCampaign | null {
  const actions = (listed.actions ?? []).flatMap((id): MarketplaceAction[] => {
    const action = findAction(id);
    if (!action) return [];
    return [{
      id: action.id,
      label: `${action.platformName} ${action.label}`,
      platformId: action.platformId,
      platformName: action.platformName,
      platformIcon: action.platformIcon,
      effort: action.effort,
    }];
  });
  if (actions.length === 0) return null;
  if (listed.budget.type !== "pct" && listed.budget.type !== "dol") return null;

  const max = listed.completions?.max ?? null;
  return {
    id: listed.id,
    businessId: listed.businessId,
    businessName: listed.businessName ?? null,
    // No name: the code the campaign's /c page shows, never an invented title.
    campaignName: listed.name?.trim() || `Campaign CAMP-${listed.id.slice(-6).toUpperCase()}`,
    perkValue: listed.budget.allocated,
    perkType: listed.budget.type,
    actions,
    actionId: actions[0].id,
    platform: actions[0].platformId,
    platforms: [...new Set(actions.map((a) => a.platformName))],
    effortLevel: Math.min(...actions.map((a) => a.effort)),
    expiresAt: listed.expiry.expiresAt,
    spotsLeft: max === null ? null : Math.max(0, max - (listed.completions?.current ?? 0)),
  };
}

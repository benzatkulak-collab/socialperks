/**
 * The TypeScript SDK (packages/sdk) against the API it wraps.
 *
 * Each SDK method's input type must be what its route needs, and its return
 * type what the route answers (its `data`). Two checks:
 *   - the types: a snippet that uses the SDK as its docs describe is compiled
 *     against the SDK's sources, and must compile. The repository's own type
 *     check leaves test files out, so this test runs the compiler itself.
 *   - the calls: the same inputs go through the SDK's own HTTP client to the
 *     real route handlers, and work.
 *
 * All ids, names and emails here are made up.
 */

import path from "path";
import ts from "typescript";
import { describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { SocialPerks } from "../../../../../packages/sdk/src/index";
import { GET as campaignsGet, POST as campaignsPost } from "../campaigns/route";
import { POST as submissionsPost } from "../submissions/route";
import { createApiKey } from "@/lib/auth/api-keys";
import { campaignManager } from "@/lib/campaign-state-machine";
import { clearStore as clearSubmissions } from "@/lib/submissions";

// ─── The types ──────────────────────────────────────────────────────────────

const SDK_SRC = path.resolve(__dirname, "../../../../../packages/sdk/src");

/** Type errors from compiling `snippet` beside the SDK's sources. */
function typeErrors(snippet: string): string[] {
  const file = path.join(SDK_SRC, "__contract_check__.ts");
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile;
  host.getSourceFile = (name, languageVersion, ...rest) =>
    path.resolve(name) === file
      ? ts.createSourceFile(name, snippet, languageVersion)
      : getSourceFile.call(host, name, languageVersion, ...rest);
  const fileExists = host.fileExists;
  host.fileExists = (name) => path.resolve(name) === file || fileExists.call(host, name);
  const program = ts.createProgram([file], options, host);
  return ts
    .getPreEmitDiagnostics(program)
    .map((d) => `${d.file ? path.basename(d.file.fileName) : ""}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
}

describe("the SDK's types", () => {
  it("take what the routes need and give what they answer", () => {
    const errors = typeErrors(`
      import { SocialPerks, type Campaign, type CampaignState, type Submission } from "./index.js";

      declare const sp: SocialPerks;

      export async function usesTheSdk(): Promise<void> {
        const { submission } = await sp.submissions.create({
          campaignId: "camp_x",
          actionId: "ig_st",
          proofUrl: "https://example.test/proof",
          proofType: "screenshot",
          customerEmail: "pat.sample@example.test",
        });
        const filed: Submission = submission;
        const submissionId: string = filed.id;

        const { campaign } = await sp.campaigns.create({
          businessId: "biz_x",
          name: "A campaign",
          actions: ["ig_st"],
          discountValue: 10,
          discountType: "pct",
        });
        const created: Campaign = campaign;
        const state: CampaignState = created.state;

        const page = await sp.campaigns.list({ status: "ended" });
        const listed: Campaign[] = page.campaigns;
        const total: number = page.total;

        void [submissionId, state, listed, total];
      }

      export async function refusesWhatTheRoutesRefuse(): Promise<void> {
        // POST /api/v1/submissions needs actionId and proofType.
        // @ts-expect-error
        await sp.submissions.create({ campaignId: "camp_x", proofUrl: "https://example.test/proof" });
        // POST /api/v1/campaigns needs businessId, name, actions and the discount.
        // @ts-expect-error
        await sp.campaigns.create({ actionId: "ig_st", platformId: "instagram", rewardType: "pct", rewardValue: 10 });
      }
    `);
    expect(errors).toEqual([]);
  });
});

// ─── The calls ──────────────────────────────────────────────────────────────

const BIZ = "biz_test_sdk_contract";
const CAMPAIGN = "camp_test_sdk_contract";

type Handler = (req: NextRequest) => Promise<Response>;
const handlers: Record<string, Partial<Record<string, Handler>>> = {
  "/api/v1/campaigns": { GET: campaignsGet, POST: campaignsPost },
  "/api/v1/submissions": { POST: submissionsPost },
};

let ip = 0;

/** The SDK's requests, answered by the real handlers. */
const routeToHandlers: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const handler = handlers[url.pathname]?.[method];
  if (!handler) throw new Error(`unexpected request: ${method} ${url.pathname}`);
  ip += 1;
  const headers = new Headers(init?.headers);
  headers.set("x-nf-client-connection-ip", `10.10.0.${ip}`);
  return handler(new NextRequest(url, { method, headers, body: init?.body as string | undefined }));
};

let sp: SocialPerks;

function launchCampaign(): void {
  campaignManager.launch(CAMPAIGN, BIZ, {
    name: "SDK contract campaign",
    budgetAllocated: 10,
    budgetType: "pct",
    maxCompletions: null,
    expiresInDays: 30,
    actions: ["ig_st"],
  });
}

beforeEach(() => {
  campaignManager._reset();
  clearSubmissions();
  const key = createApiKey({ businessId: BIZ, agentName: "sdk test", permissions: ["read", "write"] }).plaintext;
  sp = new SocialPerks({ baseUrl: "http://localhost", apiKey: key, fetch: routeToHandlers });
});

describe("the SDK's calls", () => {
  it("submissions.create files a customer's proof", async () => {
    launchCampaign();
    const { submission } = await sp.submissions.create({
      campaignId: CAMPAIGN,
      actionId: "ig_st",
      proofUrl: "https://example.test/proof/story-5",
      proofType: "screenshot",
      customerEmail: "pat.sample@example.test",
    });

    expect(submission.campaignId).toBe(CAMPAIGN);
    expect(submission.status).toBe("pending");
  });

  it("campaigns.create makes a campaign and returns it", async () => {
    const { campaign } = await sp.campaigns.create({
      businessId: BIZ,
      name: "A campaign made through the SDK",
      description: "Tag us in a story for 10% off your next visit.",
      actions: ["ig_st"],
      discountValue: 10,
      discountType: "pct",
      expiresInDays: 30,
    });

    expect(campaign.id).toMatch(/^camp_/);
    expect(campaign.state).toBe("active");
    expect(campaign.businessId).toBe(BIZ);
  });

  it("campaigns.list returns a page of campaigns", async () => {
    launchCampaign();
    const page = await sp.campaigns.list({ status: "active" });

    expect(page.campaigns.map((c) => c.id)).toEqual([CAMPAIGN]);
    expect(page.total).toBe(1);
  });
});

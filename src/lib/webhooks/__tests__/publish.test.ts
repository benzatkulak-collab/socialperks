/**
 * publishEvent sends a business's webhooks after the response, through
 * Next's after(), so a slow receiver never holds up the route that published.
 * Outside a request (scripts, tests) after() throws, and the work starts at
 * once instead. Either way, nothing it does can make the publish throw.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const { afterCalls, dispatchEvent, captureError, insideRequest } = vi.hoisted(() => ({
  afterCalls: [] as Array<() => Promise<void>>,
  dispatchEvent: vi.fn(),
  captureError: vi.fn(),
  insideRequest: { value: true },
}));

vi.mock("next/server", () => ({
  after: (work: () => Promise<void>) => {
    if (!insideRequest.value) throw new Error("`after` was called outside a request scope");
    afterCalls.push(work);
  },
}));
vi.mock("@/lib/monitoring", () => ({ captureError }));
vi.mock("../index", () => ({ webhookStore: { dispatchEvent } }));

import { publishEvent, runAfterResponse, _webhookWorkSettled } from "../publish";
import { eventPublisher } from "@/lib/realtime/publisher";

beforeEach(() => {
  afterCalls.length = 0;
  dispatchEvent.mockReset();
  dispatchEvent.mockResolvedValue(undefined);
  captureError.mockReset();
  insideRequest.value = true;
});

describe("publishEvent inside a request", () => {
  it("tells the live stream at once, and hands the webhooks to after(), not starting them yet", () => {
    const heard: unknown[] = [];
    const unsubscribe = eventPublisher.subscribe((e) => heard.push(e));

    publishEvent("campaign.created", { campaignId: "c_1" }, "biz_1");

    unsubscribe();
    expect(heard).toEqual([{ type: "campaign.created", data: { campaignId: "c_1" }, businessId: "biz_1" }]);
    expect(afterCalls).toHaveLength(1);
    expect(dispatchEvent).not.toHaveBeenCalled();
  });

  it("sends the webhooks when after() runs the work", async () => {
    publishEvent("campaign.created", { campaignId: "c_1" }, "biz_1");

    await afterCalls[0]();

    expect(dispatchEvent).toHaveBeenCalledWith("campaign.created", { campaignId: "c_1" }, "biz_1");
  });

  it("hands nothing to after() for an event with no business", () => {
    publishEvent("user.created", { userId: "usr_1" });

    expect(afterCalls).toHaveLength(0);
    expect(dispatchEvent).not.toHaveBeenCalled();
  });
});

describe("runAfterResponse", () => {
  it("outside a request, starts the work at once", async () => {
    insideRequest.value = false;
    const work = vi.fn().mockResolvedValue(undefined);

    runAfterResponse(work);
    await _webhookWorkSettled();

    expect(work).toHaveBeenCalledTimes(1);
    expect(afterCalls).toHaveLength(0);
  });

  it("reports work that fails, and never rejects, inside a request or out", async () => {
    const work = () => Promise.reject(new Error("receiver gone"));

    expect(() => runAfterResponse(work)).not.toThrow();
    await expect(afterCalls[0]()).resolves.toBeUndefined();

    insideRequest.value = false;
    expect(() => runAfterResponse(work)).not.toThrow();
    await _webhookWorkSettled();

    expect(captureError).toHaveBeenCalledTimes(2);
  });
});

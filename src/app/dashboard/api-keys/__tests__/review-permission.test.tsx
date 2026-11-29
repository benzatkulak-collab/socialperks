// @vitest-environment happy-dom
/**
 * The dashboard's key form offers the review permission (Ben, 2026-11-29).
 *
 * A key approves or rejects submissions only with "review" (or "admin"), so
 * an owner who wants an agent to approve on its own ticks Review when making
 * the key. It is off unless ticked, like write. The route side is in
 * src/app/api/v1/submissions/__tests__/review-permission.test.ts.
 *
 * Test data only.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Answer, fakeApi, fakeSession, jsonResponse, okWith } from "@/__tests__/helpers/fake-api";

const owner = { id: "usr_test_1", email: "owner@example.test", role: "business", businessId: "biz_usr_test_1" };

/** `POST /api/v1/api-keys` once its checks pass: 201, echoing the permissions it was sent. */
const keyCreated: Answer = (req) =>
  jsonResponse(201, {
    success: true,
    data: {
      key: "sp_test_0123abcd_0123456789abcdef0123456789abcdef",
      id: "key_test_1",
      keyPrefix: "0123abcd",
      env: "test",
      agentName: "Marketing bot",
      permissions: (req.body as { permissions: string[] }).permissions,
      active: true,
      lastUsedAt: null,
      createdAt: "2026-03-02T10:00:00.000Z",
      expiresAt: null,
      warning: "This is the only time this key will be shown.",
    },
  });

/** The form in a freshly loaded tab: apiFetch keeps its CSRF token for as long as a tab is open. */
async function openForm(): Promise<void> {
  vi.resetModules();
  const { ApiKeysClient } = await import("../client");
  render(<ApiKeysClient />);
  await screen.findByLabelText("Agent name");
}

function reviewBox(): HTMLInputElement {
  return screen.getByRole("checkbox", { name: /review/i }) as HTMLInputElement;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the dashboard's key form", () => {
  it("leaves Review off unless the owner ticks it", async () => {
    fakeApi({ "GET /api/v1/api-keys": [okWith({ keys: [] })] });
    await openForm();

    expect(reviewBox().checked).toBe(false);
  });

  it("sends review when the owner ticks Review, so the key can approve and reject", async () => {
    const session = fakeSession(owner);
    const api = fakeApi({
      "GET /api/v1/api-keys": [okWith({ keys: [] }), okWith({ keys: [] })],
      "GET /api/v1/csrf": [session.csrf],
      "POST /api/v1/api-keys": [session.csrfThenSignedIn(keyCreated)],
    });
    await openForm();

    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "Marketing bot" } });
    fireEvent.click(reviewBox());
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));

    await waitFor(() => expect(api.sent("POST /api/v1/api-keys")).toHaveLength(1));
    expect(api.sent("POST /api/v1/api-keys")[0].body).toEqual({ agentName: "Marketing bot", permissions: ["read", "review"] });
  });
});

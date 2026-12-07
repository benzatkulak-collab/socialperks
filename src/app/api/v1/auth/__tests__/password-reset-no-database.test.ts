/**
 * A password reset with no database (local development): the link is kept in
 * this instance's memory, works once, and sets only the password.
 *
 * The route sends the reset email after it answers (next/server's after());
 * after() is replaced by a queue each test runs. All names, addresses and
 * passwords here are made up.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const { send, deferred } = vi.hoisted(() => ({
  send: vi.fn(async (_message: { to: string; subject: string; text: string }) => ({
    success: true,
    messageId: "msg_madeup",
  })),
  deferred: [] as Array<() => unknown>,
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    deferred.push(task);
  },
}));
vi.mock("@/lib/email", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/email")>();
  return { ...real, emailProvider: { send: (m: Parameters<typeof send>[0]) => send(m) } };
});

import { NextRequest } from "next/server";
import { POST } from "../route";
import { db, InMemoryConnection } from "@/lib/db/connection";

let ip = 0;
async function call(body: Record<string, unknown>): Promise<{ status: number; json: any }> {
  ip += 1;
  const res = await POST(
    new NextRequest("http://localhost/api/v1/auth", {
      method: "POST",
      headers: { "content-type": "application/json", "x-nf-client-connection-ip": `10.9.9.${ip % 250}` },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: await res.json() };
}

async function runDeferred(): Promise<void> {
  while (deferred.length > 0) await deferred.shift()!();
}

function lastResetToken(email: string): string {
  const sent = send.mock.calls.map(([m]) => m).filter((m) => m.to === email && /reset/i.test(m.subject));
  return /reset-password\?token=([a-f0-9]+)/.exec(sent.at(-1)?.text ?? "")?.[1] ?? "";
}

beforeEach(() => {
  send.mockClear();
  deferred.length = 0;
});

describe("password reset without a database", () => {
  it("runs with no database", () => {
    expect(db).toBeInstanceOf(InMemoryConnection);
  });

  it("a link sets the new password once, and a newer link replaces an older one", async () => {
    const email = "no.database.madeup@example.test";
    expect((await call({ action: "signup", email, password: "made-up-password-1", name: "Made-up Owner" })).status).toBe(201);

    await call({ action: "reset-password", email });
    await runDeferred();
    const older = lastResetToken(email);
    await call({ action: "reset-password", email });
    await runDeferred();
    const newer = lastResetToken(email);
    expect(newer).toMatch(/^[a-f0-9]{64}$/);
    expect(newer).not.toBe(older);

    expect((await call({ action: "confirm-reset", token: older, newPassword: "made-up-password-2" })).status).toBe(401);
    expect((await call({ action: "confirm-reset", token: newer, newPassword: "made-up-password-2" })).status).toBe(200);
    expect((await call({ action: "confirm-reset", token: newer, newPassword: "made-up-password-3" })).status).toBe(401);

    expect((await call({ action: "login", email, password: "made-up-password-2" })).status).toBe(200);
    expect((await call({ action: "login", email, password: "made-up-password-1" })).status).toBe(401);
  });
});

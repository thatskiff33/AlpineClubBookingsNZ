/**
 * The step-up route names its own path to the factor gate (INV-AUTH-008).
 *
 * Adding a factor needs a recent proof, so a session the gate holds on the
 * enrolment pages must still be able to confirm it's them here. The gate's
 * answer for that path is pinned in `two-factor-gate.test.ts` and
 * `officer-lockout-walk.test.ts`; this pins that the route asks with it.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  requireActiveSessionUser: vi.fn(),
  findUnique: vi.fn(),
  reauthFactorsFor: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth, updateSession: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { member: { findUnique: mocks.findUnique } } }));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn().mockReturnValue(null),
  rateLimiters: { twoFactorVerify: { id: "two-factor-verify" } },
}));
vi.mock("@/lib/session-guards", () => ({
  requireActiveSessionUser: mocks.requireActiveSessionUser,
}));
vi.mock("@/lib/session-reauth", () => ({
  proveSessionReauth: vi.fn(),
  reauthFactorsFor: mocks.reauthFactorsFor,
}));
vi.mock("@/lib/webauthn", () => ({ createPasskeyAuthenticationOptions: vi.fn() }));

import { GET, POST } from "@/app/api/auth/reauth/route";

describe("the step-up route and the factor gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ user: { id: "member-1" } });
    mocks.requireActiveSessionUser.mockResolvedValue(null);
    mocks.findUnique.mockResolvedValue({ id: "member-1", active: true });
    mocks.reauthFactorsFor.mockResolvedValue(["PASSWORD"]);
  });

  it.each([
    ["GET", () => GET(new NextRequest("http://localhost/api/auth/reauth"))],
    [
      "POST",
      () =>
        POST(
          new NextRequest("http://localhost/api/auth/reauth", {
            method: "POST",
            body: "{}",
            headers: { "Content-Type": "application/json" },
          }),
        ),
    ],
  ] as const)("%s asks the gate as the step-up route", async (method, call) => {
    await call();
    expect(mocks.requireActiveSessionUser).toHaveBeenCalledWith("member-1", {
      gateRoute: { pathname: "/api/auth/reauth", method },
    });
  });
});

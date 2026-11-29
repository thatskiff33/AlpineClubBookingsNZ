import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mocks = vi.hoisted(() => ({
  requireTwoFactorApiSession: vi.fn(),
  markTwoFactorSessionVerified: vi.fn().mockResolvedValue(undefined),
  applyRateLimit: vi.fn().mockReturnValue(null),
  sendTwoFactorCodeEmail: vi.fn().mockResolvedValue(undefined),
  createTwoFactorEmailCode: vi.fn().mockResolvedValue({
    code: "123456",
    expiresAt: new Date("2026-07-02T10:10:00.000Z"),
  }),
  enrollTwoFactor: vi.fn().mockResolvedValue(["ABCD-EFGH-IJKL"]),
  recordTwoFactorFailure: vi.fn().mockResolvedValue(null),
  verifyTwoFactorEmailCode: vi.fn().mockResolvedValue(true),
  claimStoredTotpCode: vi.fn().mockResolvedValue(true),
  consumeRecoveryCode: vi.fn().mockResolvedValue(true),
  replaceRecoveryCodes: vi.fn().mockResolvedValue(["WXYZ-WXYZ-WXYZ"]),
  verifyTotpEnrolmentCode: vi.fn().mockReturnValue({ secret: "BASE32SECRETBASE32", step: 59_428_800 }),
  generateTotpEnrollment: vi.fn().mockReturnValue({
    secret: "BASE32SECRET",
    otpauthUrl: "otpauth://totp/test",
    issuer: "Test Club",
    label: "member@example.test",
  }),
  createPasskeyRegistrationOptions: vi.fn(),
  verifyPasskeyRegistration: vi.fn(),
  verifyPasskeyAssertion: vi.fn(),
}));

vi.mock("@/lib/two-factor-api", () => ({
  requireTwoFactorApiSession: mocks.requireTwoFactorApiSession,
  markTwoFactorSessionVerified: mocks.markTwoFactorSessionVerified,
  passwordChangeRequiredResponse: vi.fn(() =>
    NextResponse.json({ error: "Password change required" }, { status: 403 }),
  ),
  twoFactorLockoutResponse: vi.fn((member: { twoFactorLockedUntil?: Date | null }) =>
    member.twoFactorLockedUntil &&
    member.twoFactorLockedUntil.getTime() > Date.now()
      ? NextResponse.json(
          {
            error: "Too many invalid two-factor attempts",
            lockedUntil: member.twoFactorLockedUntil.toISOString(),
          },
          { status: 429 },
        )
      : null,
  ),
  getTwoFactorStatusPayload: vi.fn((session, member) => ({
    required: session.user.twoFactorRequired,
    verified: session.user.twoFactorVerified,
    enrolled: member.twoFactorEnabled,
    method: member.twoFactorMethod,
    email: member.email,
  })),
  enrolmentSessionIssuedAt: (session: {
    user?: { sessionIssuedAt?: number | null } | null;
  }) => {
    const value = session.user?.sessionIssuedAt;
    return typeof value === "number" && Number.isFinite(value) ? new Date(value) : null;
  },
  factorResetEnrolmentResponse: () => null,
}));

vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: mocks.applyRateLimit,
  rateLimiters: { twoFactorVerify: { id: "two-factor-verify" } },
}));

vi.mock("@/lib/email", () => ({
  sendTwoFactorCodeEmail: mocks.sendTwoFactorCodeEmail,
}));

vi.mock("@/lib/two-factor", () => ({
  createTwoFactorEmailCode: mocks.createTwoFactorEmailCode,
  enrollTwoFactor: mocks.enrollTwoFactor,
  recordTwoFactorFailure: mocks.recordTwoFactorFailure,
  verifyTwoFactorEmailCode: mocks.verifyTwoFactorEmailCode,
  claimStoredTotpCode: mocks.claimStoredTotpCode,
  consumeRecoveryCode: mocks.consumeRecoveryCode,
  replaceRecoveryCodes: mocks.replaceRecoveryCodes,
  verifyTotpEnrolmentCode: mocks.verifyTotpEnrolmentCode,
  generateTotpEnrollment: mocks.generateTotpEnrollment,
}));

vi.mock("@/lib/webauthn", () => ({
  createPasskeyRegistrationOptions: mocks.createPasskeyRegistrationOptions,
  verifyPasskeyRegistration: mocks.verifyPasskeyRegistration,
  verifyPasskeyAssertion: mocks.verifyPasskeyAssertion,
}));

vi.mock("@/lib/audit", () => ({
  getAuditRequestContext: vi.fn(() => ({})),
}));

import { POST as sendEmailCode } from "@/app/api/auth/2fa/email/send/route";
import { POST as enrollEmail } from "@/app/api/auth/2fa/enroll/email/route";
import { POST as enrollTotp } from "@/app/api/auth/2fa/enroll/totp/route";
import { POST as verifyCode } from "@/app/api/auth/2fa/verify/route";
import { GET as setupTotp } from "@/app/api/auth/2fa/totp/setup/route";
import { POST as regenerateRecoveryCodes } from "@/app/api/auth/2fa/recovery/regenerate/route";
import { POST as passkeyRegisterOptions } from "@/app/api/auth/2fa/webauthn/register/options/route";
import { POST as passkeyRegisterVerify } from "@/app/api/auth/2fa/webauthn/register/verify/route";
import { POST as passkeyAuthenticateVerify } from "@/app/api/auth/2fa/webauthn/authenticate/verify/route";

function sessionGuard(overrides?: {
  required?: boolean;
  verified?: boolean;
  enrolled?: boolean;
  method?: "TOTP" | "EMAIL" | null;
}) {
  return {
    ok: true as const,
    session: {
      user: {
        id: "member-1",
        twoFactorRequired: overrides?.required ?? true,
        twoFactorVerified: overrides?.verified ?? false,
      },
    },
    member: {
      id: "member-1",
      email: "member@example.test",
      firstName: "Member",
      lastName: "Example",
      active: true,
      forcePasswordChange: false,
      twoFactorEnabled: overrides?.enrolled ?? false,
      twoFactorMethod: overrides?.method ?? null,
      totpSecret: null,
      twoFactorFailedAttempts: 0,
      twoFactorLockedUntil: null,
    },
  };
}

function request(path: string, body?: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("two-factor auth routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireTwoFactorApiSession.mockResolvedValue(sessionGuard());
    mocks.applyRateLimit.mockReturnValue(null);
  });

  it("sends email OTP codes for email enrollment", async () => {
    const response = await sendEmailCode(request("/api/auth/2fa/email/send"));

    expect(response.status).toBe(200);
    expect(mocks.createTwoFactorEmailCode).toHaveBeenCalledWith("member-1");
    expect(mocks.sendTwoFactorCodeEmail).toHaveBeenCalledWith({
      email: "member@example.test",
      firstName: "Member",
      code: "123456",
      expiresAt: new Date("2026-07-02T10:10:00.000Z"),
    });
  });

  it("replaces recovery codes as the member themself, with the request (#3454)", async () => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ enrolled: true, verified: true, method: "TOTP" }),
    );
    const response = await regenerateRecoveryCodes(
      request("/api/auth/2fa/recovery/regenerate"),
    );

    expect(response.status).toBe(200);
    expect(mocks.replaceRecoveryCodes).toHaveBeenCalledWith({
      memberId: "member-1",
      actor: { kind: "member", memberId: "member-1" },
      request: expect.any(Object),
      sessionIssuedAt: null,
    });
  });

  it("enrolls email 2FA and returns recovery codes", async () => {
    const response = await enrollEmail(
      request("/api/auth/2fa/enroll/email", { code: "123456" }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      recoveryCodes: ["ABCD-EFGH-IJKL"],
    });
    expect(mocks.verifyTwoFactorEmailCode).toHaveBeenCalledWith(
      "member-1",
      "123456",
    );
    expect(mocks.enrollTwoFactor).toHaveBeenCalledWith({
      memberId: "member-1",
      method: "EMAIL",
      // #3454: the member is the actor of their own enrolment.
      actor: { kind: "member", memberId: "member-1" },
      request: expect.any(Object),
      sessionIssuedAt: null,
    });
    expect(mocks.markTwoFactorSessionVerified).toHaveBeenCalledWith("EMAIL");
  });

  it("enrolls an authenticator app and records that proof", async () => {
    const response = await enrollTotp(
      request("/api/auth/2fa/enroll/totp", {
        secret: "BASE32SECRETBASE32",
        code: "123456",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.markTwoFactorSessionVerified).toHaveBeenCalledWith("TOTP");
    // #5610: the matched step travels into the enrolment write with the secret.
    expect(mocks.verifyTotpEnrolmentCode).toHaveBeenCalledWith("BASE32SECRETBASE32", "123456");
    expect(mocks.enrollTwoFactor).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "TOTP",
        authenticator: { secret: "BASE32SECRETBASE32", step: 59_428_800 },
      }),
    );
  });

  it("refuses an authenticator enrolment whose code matches no step, counting it, and enrols nothing", async () => {
    mocks.verifyTotpEnrolmentCode.mockReturnValueOnce(null);
    const response = await enrollTotp(
      request("/api/auth/2fa/enroll/totp", { secret: "BASE32SECRETBASE32", code: "000000" }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid code" });
    expect(mocks.recordTwoFactorFailure).toHaveBeenCalledWith("member-1");
    expect(mocks.enrollTwoFactor).not.toHaveBeenCalled();
    expect(mocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
  });

  // #5610: the claim answers false both for a wrong code and for one already
  // accepted (two-factor.test.ts proves which), and the route has one answer
  // for a refused claim: the wrong-code answer, counted.
  it("answers a refused authenticator claim, a used code included, as a wrong code, counting it", async () => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ enrolled: true, method: "TOTP" }),
    );
    mocks.claimStoredTotpCode.mockResolvedValueOnce(false);

    const response = await verifyCode(
      request("/api/auth/2fa/verify", { method: "TOTP", code: "123456" }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid code" });
    expect(mocks.claimStoredTotpCode).toHaveBeenCalledWith("member-1", "123456");
    expect(mocks.recordTwoFactorFailure).toHaveBeenCalledWith("member-1");
    expect(mocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
  });

  // #5610: a refused code that leaves a lock in force (set by this failure, or
  // written by another request since the route's check) is answered as the
  // check answers a locked member.
  it("answers a refused code with the lockout response when a lock is in force once it is counted", async () => {
    const lockedUntil = new Date(Date.now() + 15 * 60 * 1000);
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ enrolled: true, method: "TOTP" }),
    );
    mocks.claimStoredTotpCode.mockResolvedValueOnce(false);
    mocks.recordTwoFactorFailure.mockResolvedValueOnce(lockedUntil);

    const response = await verifyCode(
      request("/api/auth/2fa/verify", { method: "TOTP", code: "123456" }),
    );

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: "Too many invalid two-factor attempts",
      lockedUntil: lockedUntil.toISOString(),
    });
    expect(mocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
  });

  // #5610: a failed passkey that locks the member is answered with the
  // lockout response at once, as the code verify route answers it.
  it("MUTATION: answers the failed passkey that locks the member with the lockout response", async () => {
    const lockedUntil = new Date(Date.now() + 15 * 60 * 1000);
    mocks.verifyPasskeyAssertion.mockResolvedValueOnce({ ok: false, status: 400, error: "That passkey didn't work. Try again." });
    mocks.recordTwoFactorFailure.mockResolvedValueOnce(lockedUntil);

    const response = await passkeyAuthenticateVerify(
      request("/api/auth/2fa/webauthn/authenticate/verify", { response: {} }),
    );

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: "Too many invalid two-factor attempts",
      lockedUntil: lockedUntil.toISOString(),
    });
    expect(mocks.recordTwoFactorFailure).toHaveBeenCalledWith("member-1");
    expect(mocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
  });

  it("answers a failed passkey below the lockout with the passkey error, counted", async () => {
    mocks.verifyPasskeyAssertion.mockResolvedValueOnce({ ok: false, status: 400, error: "That passkey didn't work. Try again." });

    const response = await passkeyAuthenticateVerify(
      request("/api/auth/2fa/webauthn/authenticate/verify", { response: {} }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "That passkey didn't work. Try again." });
    expect(mocks.recordTwoFactorFailure).toHaveBeenCalledWith("member-1");
  });

  it("verifies recovery codes for enrolled accounts", async () => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ enrolled: true, method: "TOTP" }),
    );

    const response = await verifyCode(
      request("/api/auth/2fa/verify", {
        method: "RECOVERY",
        code: "ABCD-EFGH-IJKL",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.consumeRecoveryCode).toHaveBeenCalledWith(
      "member-1",
      "ABCD-EFGH-IJKL",
    );
    expect(mocks.markTwoFactorSessionVerified).toHaveBeenCalledWith("RECOVERY");
  });

  it("verifies an authenticator-app code and records that proof", async () => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ enrolled: true, method: "TOTP" }),
    );

    const response = await verifyCode(
      request("/api/auth/2fa/verify", { method: "TOTP", code: "123456" }),
    );

    expect(response.status).toBe(200);
    expect(mocks.claimStoredTotpCode).toHaveBeenCalledWith("member-1", "123456");
    expect(mocks.markTwoFactorSessionVerified).toHaveBeenCalledWith("TOTP");
  });

  it("verifies an emailed code and records that proof", async () => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ enrolled: true, method: "EMAIL" }),
    );

    const response = await verifyCode(
      request("/api/auth/2fa/verify", { method: "EMAIL", code: "123456" }),
    );

    expect(response.status).toBe(200);
    expect(mocks.markTwoFactorSessionVerified).toHaveBeenCalledWith("EMAIL");
  });

  // The lock-out walk's second exception (#4620): the flag without a method
  // has nothing to verify against, so the route refuses before any code is read.
  it("refuses to verify for a member with the flag on and no method stored", async () => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ enrolled: true, method: null }),
    );

    const response = await verifyCode(
      request("/api/auth/2fa/verify", { method: "TOTP", code: "123456" }),
    );

    expect(response.status).toBe(409);
    expect(mocks.claimStoredTotpCode).not.toHaveBeenCalled();
    expect(mocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
  });

  it("rejects mismatched enrolled methods", async () => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ enrolled: true, method: "EMAIL" }),
    );

    const response = await verifyCode(
      request("/api/auth/2fa/verify", { method: "TOTP", code: "123456" }),
    );

    expect(response.status).toBe(400);
    expect(mocks.claimStoredTotpCode).not.toHaveBeenCalled();
    expect(mocks.recordTwoFactorFailure).toHaveBeenCalledWith("member-1");
    expect(mocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
  });

  it("blocks verification during a persistent lockout", async () => {
    mocks.requireTwoFactorApiSession.mockResolvedValue({
      ...sessionGuard({ enrolled: true, method: "EMAIL" }),
      member: {
        ...sessionGuard({ enrolled: true, method: "EMAIL" }).member,
        twoFactorLockedUntil: new Date(Date.now() + 60_000),
      },
    });

    const response = await verifyCode(
      request("/api/auth/2fa/verify", { method: "EMAIL", code: "123456" }),
    );

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: "Too many invalid two-factor attempts",
      lockedUntil: expect.any(String),
    });
    expect(mocks.verifyTwoFactorEmailCode).not.toHaveBeenCalled();
  });

  it("does not run verification while rate limited", async () => {
    mocks.applyRateLimit.mockReturnValue(
      NextResponse.json({ error: "Too many requests" }, { status: 429 }),
    );

    const response = await verifyCode(
      request("/api/auth/2fa/verify", {
        method: "RECOVERY",
        code: "ABCD-EFGH-IJKL",
      }),
    );

    expect(response.status).toBe(429);
    expect(mocks.consumeRecoveryCode).not.toHaveBeenCalled();
  });

  it("returns TOTP setup for unenrolled required sessions", async () => {
    const response = await setupTotp();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      secret: "BASE32SECRET",
      otpauthUrl: "otpauth://totp/test",
      issuer: "Test Club",
      label: "member@example.test",
    });
  });
});

// The club-wide challenge refusal in `registrationAllowed`
// (`src/app/api/auth/2fa/webauthn/guard.ts`) holds whatever the officer
// sign-in switch says: a session still owing its sign-in challenge may not
// add a passkey, so a stolen password alone cannot plant one (#4620).
describe("passkey registration while the sign-in challenge is owed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.applyRateLimit.mockReturnValue(null);
    mocks.createPasskeyRegistrationOptions.mockResolvedValue({
      ok: true,
      options: { challenge: "challenge" },
    });
  });

  it.each([
    ["options", passkeyRegisterOptions, "/api/auth/2fa/webauthn/register/options"],
    ["verify", passkeyRegisterVerify, "/api/auth/2fa/webauthn/register/verify"],
  ] as const)("refuses %s before touching passkeys", async (_name, route, path) => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ required: true, verified: false, enrolled: true, method: "TOTP" }),
    );

    const response = await route(request(path, { response: {} }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Finish signing in before adding a passkey.",
    });
    expect(mocks.createPasskeyRegistrationOptions).not.toHaveBeenCalled();
    expect(mocks.verifyPasskeyRegistration).not.toHaveBeenCalled();
  });

  it.each([
    ["the challenge is passed", { required: true, verified: true }],
    ["no challenge is owed", { required: false, verified: false }],
  ])("issues options once %s", async (_name, flags) => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(sessionGuard(flags));

    const response = await passkeyRegisterOptions(
      request("/api/auth/2fa/webauthn/register/options"),
    );

    expect(response.status).toBe(200);
    expect(mocks.createPasskeyRegistrationOptions).toHaveBeenCalledWith(
      expect.objectContaining({ memberId: "member-1" }),
    );
  });
});

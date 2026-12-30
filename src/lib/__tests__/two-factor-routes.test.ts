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
  checkCodeAsCountedTry: vi.fn(),
  /** The lock `checkCodeAsCountedTry` reports beside a refused code. */
  lockAfterTry: { current: null as Date | null },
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
  memberHasStoredPasskey: vi.fn().mockResolvedValue(false),
  verifyPasskeyAssertion: vi.fn(),
}));

vi.mock("@/lib/two-factor-api", () => ({
  refusedTwoFactorCodeResponse: (lockedUntil: Date | null) =>
    lockedUntil
      ? NextResponse.json(
          { error: "Too many invalid two-factor attempts", lockedUntil: lockedUntil.toISOString() },
          { status: 429 },
        )
      : NextResponse.json({ error: "Invalid code" }, { status: 400 }),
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
  answersOfficerChallenge: (kind: unknown) =>
    kind === "TOTP" || kind === "TOTP_ENROLMENT" || kind === "PASSKEY" || kind === "RECOVERY",
  createTwoFactorEmailCode: mocks.createTwoFactorEmailCode,
  enrollTwoFactor: mocks.enrollTwoFactor,
  checkCodeAsCountedTry: mocks.checkCodeAsCountedTry,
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
  memberHasStoredPasskey: mocks.memberHasStoredPasskey,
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
import { authenticationAllowed } from "@/app/api/auth/2fa/webauthn/guard";
import { POST as passkeyAuthenticateVerify } from "@/app/api/auth/2fa/webauthn/authenticate/verify/route";

import { countedTry, countedTryDouble } from "./support/counted-two-factor-try";

function sessionGuard(overrides?: {
  required?: boolean;
  verified?: boolean;
  enrolled?: boolean;
  method?: "TOTP" | "EMAIL" | null;
  /** A required officer whose app or passkey satisfies the rule (ALP-810). */
  officerChallenge?: boolean;
  /**
   * A required officer whose factor does not yet satisfy the rule (an emailed
   * code, or none): required, with no officer challenge of their own.
   */
  officerRequiredOnly?: boolean;
}) {
  const officer = overrides?.officerChallenge === true;
  return {
    ok: true as const,
    session: {
      user: {
        id: "member-1",
        twoFactorRequired: overrides?.required ?? true,
        twoFactorVerified: overrides?.verified ?? false,
        officerTwoFactorRequired: officer || overrides?.officerRequiredOnly === true,
        twoFactorSatisfiesOfficer: officer,
        officerSignInChallenge: officer,
        // Adding a factor asks for a recent proof (#4620, INV-AUTH-008);
        // enrolment-step-up.test.ts owns that rule, so every session here
        // proved a factor just now and the routes reach their own checks.
        lastFactorProvedAt: Date.now(),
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
    mocks.memberHasStoredPasskey.mockResolvedValue(false);
    mocks.requireTwoFactorApiSession.mockResolvedValue(sessionGuard());
    mocks.applyRateLimit.mockReturnValue(null);
    mocks.lockAfterTry.current = null;
    mocks.checkCodeAsCountedTry.mockImplementation(countedTryDouble(() => mocks.lockAfterTry.current));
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
      countedTry("member-1"),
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
    // Enrolling an emailed code finishes sign-in but never starts the clock
    // (INV-AUTH-008), exactly as enrolling an app.
    expect(mocks.markTwoFactorSessionVerified).toHaveBeenCalledWith("EMAIL_ENROLMENT");
  });

  it("enrolls an authenticator app and records it as an enrolment, not a step-up proof", async () => {
    const response = await enrollTotp(
      request("/api/auth/2fa/enroll/totp", {
        secret: "BASE32SECRETBASE32",
        code: "123456",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.markTwoFactorSessionVerified).toHaveBeenCalledWith("TOTP_ENROLMENT");
    // #5610: the matched step travels into the enrolment write with the secret.
    expect(mocks.verifyTotpEnrolmentCode).toHaveBeenCalledWith(countedTry("member-1"), "BASE32SECRETBASE32", "123456");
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
    expect(mocks.checkCodeAsCountedTry).toHaveBeenCalledExactlyOnceWith("member-1", expect.any(Function));
    expect(mocks.recordTwoFactorFailure).not.toHaveBeenCalled();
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
    expect(mocks.claimStoredTotpCode).toHaveBeenCalledWith(countedTry("member-1"), "123456");
    expect(mocks.checkCodeAsCountedTry).toHaveBeenCalledExactlyOnceWith("member-1", expect.any(Function));
    expect(mocks.recordTwoFactorFailure).not.toHaveBeenCalled();
    expect(mocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
  });

  // A refused code with a lock in force (set by this try, or written by
  // another request since the route's check) is answered as the check answers a
  // locked member.
  it("answers a refused code with the lockout response when a lock is in force once it is counted", async () => {
    const lockedUntil = new Date(Date.now() + 15 * 60 * 1000);
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ enrolled: true, method: "TOTP" }),
    );
    mocks.claimStoredTotpCode.mockResolvedValueOnce(false);
    mocks.lockAfterTry.current = lockedUntil;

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

  // The enrolment doors answer the same way (INV-AUTH-018).
  it.each([
    ["an emailed code", () => mocks.verifyTwoFactorEmailCode.mockResolvedValueOnce(false), () => enrollEmail(
      request("/api/auth/2fa/enroll/email", { code: "000000" }),
    )],
    ["an authenticator app", () => mocks.verifyTotpEnrolmentCode.mockReturnValueOnce(null), () => enrollTotp(
      request("/api/auth/2fa/enroll/totp", { secret: "BASE32SECRETBASE32", code: "000000" }),
    )],
  ])("answers an enrolment of %s with the lockout response when its refused code locks the member", async (_name, refuse, enrol) => {
    const lockedUntil = new Date(Date.now() + 15 * 60 * 1000);
    refuse();
    mocks.lockAfterTry.current = lockedUntil;

    const response = await enrol();

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: "Too many invalid two-factor attempts",
      lockedUntil: lockedUntil.toISOString(),
    });
    expect(mocks.enrollTwoFactor).not.toHaveBeenCalled();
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
      countedTry("member-1"),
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
    expect(mocks.claimStoredTotpCode).toHaveBeenCalledWith(countedTry("member-1"), "123456");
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
    expect(mocks.checkCodeAsCountedTry).toHaveBeenCalledExactlyOnceWith("member-1", expect.any(Function));
    expect(mocks.recordTwoFactorFailure).not.toHaveBeenCalled();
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

// ALP-810 (INV-AUTH-012): with officer sign-in on and the module off, a required
// officer who has an app or a passkey owes it at sign-in. The module-only
// routes keep refusing that session, so it cannot swap in an emailed code.
describe("an officer's sign-in challenge", () => {
  const officerOnly = { required: false, verified: false, officerChallenge: true };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.memberHasStoredPasskey.mockResolvedValue(false);
    mocks.applyRateLimit.mockReturnValue(null);
  });

  it.each([
    ["an authenticator-app code", "TOTP", "TOTP"],
    ["a recovery code", "RECOVERY", "TOTP"],
    ["a recovery code beside an email method", "RECOVERY", "EMAIL"],
  ] as const)("accepts %s with the module off", async (_name, method, enrolledMethod) => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ ...officerOnly, enrolled: true, method: enrolledMethod }),
    );

    const response = await verifyCode(
      request("/api/auth/2fa/verify", { method, code: "ABCD-EFGH-IJKL" }),
    );

    expect(response.status).toBe(200);
    expect(mocks.markTwoFactorSessionVerified).toHaveBeenCalledWith(method);
  });

  it.each([
    ["module off", false],
    ["module on", true],
  ])("refuses an emailed code, %s, without counting a failure", async (_name, required) => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ required, officerChallenge: true, enrolled: true, method: "EMAIL" }),
    );

    const response = await verifyCode(
      request("/api/auth/2fa/verify", { method: "EMAIL", code: "123456" }),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Use your authenticator app or passkey",
    });
    expect(mocks.verifyTwoFactorEmailCode).not.toHaveBeenCalled();
    expect(mocks.recordTwoFactorFailure).not.toHaveBeenCalled();
    expect(mocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
  });

  it("still takes a member's emailed code when the module is on", async () => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ required: true, enrolled: true, method: "EMAIL" }),
    );

    const response = await verifyCode(
      request("/api/auth/2fa/verify", { method: "EMAIL", code: "123456" }),
    );

    expect(response.status).toBe(200);
  });

  it("lets the officer start a passkey assertion and refuses one once verified", () => {
    const pending = sessionGuard({ ...officerOnly, enrolled: false });
    // The stand-in session carries only the fields the guard reads.
    expect(
      authenticationAllowed({
        ...pending,
        request: request("/api/auth/2fa/webauthn/authenticate/options"),
      } as never),
    ).toBeNull();

    const verified = sessionGuard({ ...officerOnly, verified: true });
    expect(
      authenticationAllowed({
        ...verified,
        request: request("/api/auth/2fa/webauthn/authenticate/options"),
      } as never)?.status,
    ).toBe(400);
  });

  it("refuses passkey registration until the officer's challenge is passed", async () => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ ...officerOnly, enrolled: true, method: "TOTP" }),
    );

    const response = await passkeyRegisterOptions(
      request("/api/auth/2fa/webauthn/register/options"),
    );

    expect(response.status).toBe(403);
    expect(mocks.createPasskeyRegistrationOptions).not.toHaveBeenCalled();
  });

  it("refuses new recovery codes until the officer's challenge is passed", async () => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ ...officerOnly, enrolled: true, method: "TOTP" }),
    );

    const response = await regenerateRecoveryCodes(
      request("/api/auth/2fa/recovery/regenerate"),
    );

    expect(response.status).toBe(403);
    expect(mocks.replaceRecoveryCodes).not.toHaveBeenCalled();
  });

  it.each([
    ["send an emailed code", () => sendEmailCode(request("/api/auth/2fa/email/send"))],
    ["enrol an emailed code", () => enrollEmail(request("/api/auth/2fa/enroll/email", { code: "123456" }))],
    ["set up an authenticator app", () => setupTotp()],
    ["enrol an authenticator app", () => enrollTotp(request("/api/auth/2fa/enroll/totp", { secret: "BASE32SECRET", code: "123456" }))],
  ])("keeps refusing to %s for an officer-only session", async (_name, call) => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ ...officerOnly, enrolled: true, method: "TOTP" }),
    );

    const response = await call();

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(mocks.createTwoFactorEmailCode).not.toHaveBeenCalled();
    expect(mocks.sendTwoFactorCodeEmail).not.toHaveBeenCalled();
    expect(mocks.enrollTwoFactor).not.toHaveBeenCalled();
    expect(mocks.generateTotpEnrollment).not.toHaveBeenCalled();
  });

  // The officer's own refusal, which the every-member rule does not reach:
  // with an emailed code enrolled, a send is the challenge, not an enrolment.
  it("sends no emailed code to an officer who has one enrolled beside a passkey", async () => {
    mocks.memberHasStoredPasskey.mockResolvedValue(true);
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ required: true, officerChallenge: true, enrolled: true, method: "EMAIL" }),
    );

    const response = await sendEmailCode(request("/api/auth/2fa/email/send"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Use your authenticator app or passkey",
    });
    expect(mocks.createTwoFactorEmailCode).not.toHaveBeenCalled();
    expect(mocks.sendTwoFactorCodeEmail).not.toHaveBeenCalled();
  });

  // Under the module a passkey-only officer has no app or email enrolled, so
  // the module's own checks would let a password alone enrol a new factor and
  // mark the session verified with it.
  it.each([
    ["send an emailed code", () => sendEmailCode(request("/api/auth/2fa/email/send"))],
    ["enrol an emailed code", () => enrollEmail(request("/api/auth/2fa/enroll/email", { code: "123456" }))],
    ["set up an authenticator app", () => setupTotp()],
    ["enrol an authenticator app", () => enrollTotp(request("/api/auth/2fa/enroll/totp", { secret: "BASE32SECRET", code: "123456" }))],
  ])("refuses to %s for a passkey-only officer under the module", async (_name, call) => {
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ required: true, verified: false, officerChallenge: true, enrolled: false }),
    );

    const response = await call();

    expect(response.status).toBe(403);
    expect(mocks.createTwoFactorEmailCode).not.toHaveBeenCalled();
    expect(mocks.sendTwoFactorCodeEmail).not.toHaveBeenCalled();
    expect(mocks.verifyTwoFactorEmailCode).not.toHaveBeenCalled();
    expect(mocks.enrollTwoFactor).not.toHaveBeenCalled();
    expect(mocks.generateTotpEnrollment).not.toHaveBeenCalled();
    expect(mocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
  });
});

// ALP-810 (INV-AUTH-012): under the module, any member who already holds a
// factor answers the sign-in challenge with it. A passkey does not set
// `twoFactorEnabled`, so the module's own "already enrolled" checks miss a
// passkey-only member; the shared rule refuses them. A member with no factor
// still enrols, which is how they get one.
describe("enrolment while a member's sign-in challenge is open", () => {
  const appEnrolmentCalls = [
    ["set up an authenticator app", () => setupTotp()],
    ["enrol an authenticator app", () => enrollTotp(request("/api/auth/2fa/enroll/totp", { secret: "BASE32SECRETBASE32", code: "123456" }))],
  ] as const;
  const enrolmentCalls = [
    ["send an emailed code", () => sendEmailCode(request("/api/auth/2fa/email/send"))],
    ["enrol an emailed code", () => enrollEmail(request("/api/auth/2fa/enroll/email", { code: "123456" }))],
    ...appEnrolmentCalls,
  ] as const;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.applyRateLimit.mockReturnValue(null);
  });

  it.each(enrolmentCalls)("refuses to %s for a passkey-only member", async (_name, call) => {
    mocks.memberHasStoredPasskey.mockResolvedValue(true);
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ required: true, verified: false, enrolled: false }),
    );

    const response = await call();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Finish signing in before changing your authenticator.",
    });
    expect(mocks.createTwoFactorEmailCode).not.toHaveBeenCalled();
    expect(mocks.sendTwoFactorCodeEmail).not.toHaveBeenCalled();
    expect(mocks.verifyTwoFactorEmailCode).not.toHaveBeenCalled();
    expect(mocks.enrollTwoFactor).not.toHaveBeenCalled();
    expect(mocks.generateTotpEnrollment).not.toHaveBeenCalled();
    expect(mocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
  });

  it.each(enrolmentCalls)("lets a member with no factor %s", async (_name, call) => {
    mocks.memberHasStoredPasskey.mockResolvedValue(false);
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ required: true, verified: false, enrolled: false }),
    );

    const response = await call();

    expect(response.status).toBe(200);
  });

  it("still sends the emailed challenge to a member enrolled with email and a passkey", async () => {
    mocks.memberHasStoredPasskey.mockResolvedValue(true);
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ required: true, verified: false, enrolled: true, method: "EMAIL" }),
    );

    const response = await sendEmailCode(request("/api/auth/2fa/email/send"));

    expect(response.status).toBe(200);
    expect(mocks.sendTwoFactorCodeEmail).toHaveBeenCalled();
  });

  it("lets a passkey-only member enrol an authenticator app once the challenge is passed", async () => {
    mocks.memberHasStoredPasskey.mockResolvedValue(true);
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({ required: true, verified: true, enrolled: false }),
    );

    const response = await enrollTotp(
      request("/api/auth/2fa/enroll/totp", { secret: "BASE32SECRETBASE32", code: "123456" }),
    );

    expect(response.status).toBe(200);
    expect(mocks.enrollTwoFactor).toHaveBeenCalled();
    // Nothing waits on a passed challenge, so stored passkeys are not read.
    expect(mocks.memberHasStoredPasskey).not.toHaveBeenCalled();
  });

  it.each(enrolmentCalls.slice(1))(
    "asks a member who has an app to finish signing in before they %s",
    async (_name, call) => {
      mocks.memberHasStoredPasskey.mockResolvedValue(false);
      mocks.requireTwoFactorApiSession.mockResolvedValue(
        sessionGuard({ required: true, verified: false, enrolled: true, method: "TOTP" }),
      );

      const response = await call();

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: "Finish signing in before changing your authenticator.",
      });
      expect(mocks.enrollTwoFactor).not.toHaveBeenCalled();
      expect(mocks.generateTotpEnrollment).not.toHaveBeenCalled();
    },
  );

  // A required officer may replace an emailed code with an app, so the app
  // routes' own checks let them through. Only the shared rule holds that
  // back until the emailed code has answered the challenge.
  it.each(appEnrolmentCalls)(
    "asks a required officer with an emailed code to finish signing in before they %s",
    async (_name, call) => {
      mocks.memberHasStoredPasskey.mockResolvedValue(false);
      mocks.requireTwoFactorApiSession.mockResolvedValue(
        sessionGuard({
          required: true,
          verified: false,
          enrolled: true,
          method: "EMAIL",
          officerRequiredOnly: true,
        }),
      );

      const response = await call();

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: "Finish signing in before changing your authenticator.",
      });
      expect(mocks.enrollTwoFactor).not.toHaveBeenCalled();
      expect(mocks.generateTotpEnrollment).not.toHaveBeenCalled();
      expect(mocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
    },
  );

  it("lets that officer enrol an authenticator app once the challenge is passed", async () => {
    mocks.memberHasStoredPasskey.mockResolvedValue(false);
    mocks.requireTwoFactorApiSession.mockResolvedValue(
      sessionGuard({
        required: true,
        verified: true,
        enrolled: true,
        method: "EMAIL",
        officerRequiredOnly: true,
      }),
    );

    const response = await enrollTotp(
      request("/api/auth/2fa/enroll/totp", { secret: "BASE32SECRETBASE32", code: "123456" }),
    );

    expect(response.status).toBe(200);
    expect(mocks.enrollTwoFactor).toHaveBeenCalled();
  });
});

/**
 * Adding a factor needs a recent proof with an existing factor (#4620 owner
 * decision of 1 Dec 2026, lane decision of 2 Dec 2026, INV-AUTH-008).
 *
 * Without it, whoever holds a session left open could add their own passkey or
 * authenticator app and then pass "Confirm it's you" with it. An emailed code
 * the sign-in asked for is a factor; a recovery code or a password
 * confirmation never stands in for one. A member with no factor may instead
 * use a sign-in from the last five minutes, so an officer whose factors were
 * reset, or a passwordless member, can still enrol.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

import { frozenTestNow } from "@/lib/__tests__/helpers/clock";
import {
  enrolmentSignInAgainBody,
  RECENT_AUTH_WINDOW_MS,
  recentAuthRefusalBody,
  type SignInSecondStep,
} from "@/lib/recent-auth";

const mocks = vi.hoisted(() => ({
  switchOn: { value: true },
  requireTwoFactorApiSession: vi.fn(),
  markTwoFactorSessionVerified: vi.fn().mockResolvedValue(undefined),
  memberHasStoredPasskey: vi.fn().mockResolvedValue(false),
  createPasskeyRegistrationOptions: vi.fn(),
  verifyPasskeyRegistration: vi.fn(),
  deletePasskey: vi.fn(),
  enrollTwoFactor: vi.fn().mockResolvedValue(["ABCD-EFGH-IJKL"]),
  replaceRecoveryCodes: vi.fn().mockResolvedValue(["MNOP-QRST-UVWX"]),
}));

vi.mock("server-only", () => ({}));

vi.mock("@/lib/officer-sign-in-switch", () => ({
  get OFFICER_SIGN_IN_ENFORCED() {
    return mocks.switchOn.value;
  },
}));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

vi.mock("@/lib/two-factor-api", () => ({
  requireTwoFactorApiSession: mocks.requireTwoFactorApiSession,
  markTwoFactorSessionVerified: mocks.markTwoFactorSessionVerified,
  passwordChangeRequiredResponse: () =>
    NextResponse.json({ error: "Password change required" }, { status: 403 }),
  twoFactorLockoutResponse: () => null,
  enrolmentSessionIssuedAt: () => null,
  factorResetEnrolmentResponse: () => null,
}));

vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn().mockReturnValue(null),
  rateLimiters: { twoFactorVerify: { id: "two-factor-verify" } },
}));

vi.mock("@/lib/webauthn", () => ({
  memberHasStoredPasskey: mocks.memberHasStoredPasskey,
  createPasskeyRegistrationOptions: mocks.createPasskeyRegistrationOptions,
  verifyPasskeyRegistration: mocks.verifyPasskeyRegistration,
  deletePasskey: mocks.deletePasskey,
  verifyPasskeyAssertion: vi.fn(),
}));

vi.mock("@/lib/two-factor", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/two-factor")),
  checkCodeAsCountedTry: (await import("./support/counted-two-factor-try")).countedTryDouble(),
  enrollTwoFactor: mocks.enrollTwoFactor,
  replaceRecoveryCodes: mocks.replaceRecoveryCodes,
  verifyTwoFactorEmailCode: vi.fn().mockResolvedValue(true),
  verifyTotpEnrolmentCode: vi.fn().mockReturnValue({ secret: "BASE32SECRETBASE32", step: 59_428_800 }),
  generateTotpEnrollment: vi.fn().mockReturnValue({
    secret: "BASE32SECRET",
    otpauthUrl: "otpauth://totp/test",
  }),
}));

vi.mock("@/lib/audit", () => ({
  getAuditRequestContext: vi.fn(() => ({})),
}));

import { DELETE as deletePasskeyRoute } from "@/app/api/auth/2fa/webauthn/[id]/route";
import { POST as passkeyRegisterOptions } from "@/app/api/auth/2fa/webauthn/register/options/route";
import { POST as passkeyRegisterVerify } from "@/app/api/auth/2fa/webauthn/register/verify/route";
import { POST as enrollTotp } from "@/app/api/auth/2fa/enroll/totp/route";
import { POST as enrollEmail } from "@/app/api/auth/2fa/enroll/email/route";
import { POST as regenerateRecoveryCodes } from "@/app/api/auth/2fa/recovery/regenerate/route";
import { GET as setupTotp } from "@/app/api/auth/2fa/totp/setup/route";
import {
  enrolmentProofOutcome,
  requireEnrolmentProof,
} from "@/lib/require-recent-auth";

const NOW = frozenTestNow().getTime();
const FRESH = NOW - 60_000;
const STALE = NOW - RECENT_AUTH_WINDOW_MS - 1000;

/** `email`: the member's two-factor method is an emailed code. */
type Factors = { app?: boolean; passkey?: boolean; email?: boolean };
/**
 * `stampedAt` is the step-up time (a password sign-in or confirmation can
 * write it), `factorAt` the time an app or passkey was last proved,
 * `emailCodeAt` the time of an emailed-code sign-in, and `secondStep` how
 * this sign-in's second step was completed.
 */
type Clock = {
  stampedAt?: number;
  factorAt?: number;
  emailCodeAt?: number;
  signedInAt?: number;
  secondStep?: SignInSecondStep;
};
/** What the session says about the club-wide module and the officer rule. */
type Gates = {
  moduleRequired?: boolean;
  moduleVerified?: boolean;
  officerRequired?: boolean;
};

function member(factors: Factors) {
  return {
    id: "member-1",
    email: "member@example.test",
    firstName: "Member",
    lastName: "Example",
    active: true,
    forcePasswordChange: false,
    twoFactorEnabled: factors.app === true || factors.email === true,
    twoFactorMethod: factors.app
      ? ("TOTP" as const)
      : factors.email
        ? ("EMAIL" as const)
        : null,
    totpSecret: factors.app ? "encrypted-secret" : null,
    twoFactorFailedAttempts: 0,
    twoFactorLockedUntil: null,
  };
}

function session(clock: Clock, gates: Gates = {}) {
  return {
    user: {
      id: "member-1",
      twoFactorRequired: gates.moduleRequired === true,
      twoFactorVerified: gates.moduleVerified === true,
      officerTwoFactorRequired: gates.officerRequired === true,
      twoFactorSatisfiesOfficer: false,
      lastAuthenticatedAt: clock.stampedAt,
      lastFactorProvedAt: clock.factorAt,
      lastEmailCodeProvedAt: clock.emailCodeAt,
      sessionIssuedAt: clock.signedInAt ?? STALE,
      signInSecondStep: clock.secondStep,
    },
  };
}

function signedIn(factors: Factors, clock: Clock, gates: Gates = {}) {
  mocks.memberHasStoredPasskey.mockResolvedValue(factors.passkey === true);
  mocks.requireTwoFactorApiSession.mockResolvedValue({
    ok: true,
    session: session(clock, gates),
    member: member(factors),
  });
}

function request(path: string, method = "POST", body?: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const PASSKEY_HOLDER: Factors = { app: true, passkey: true };
// A required officer not yet on the app may set one up (here, one holding a
// passkey); enrolment is open once the module challenge is passed, which is
// how an open session could plant an app of its own choosing.
const SETUP_HOLDER: [Factors, Gates] = [{ passkey: true }, { officerRequired: true }];
const ENROL_HOLDER: [Factors, Gates] = [
  { passkey: true },
  { moduleRequired: true, moduleVerified: true },
];
// Emailed-code enrolment is open while the module is on and no app is stored;
// it needs the inbox but asks for the same proof as every other add.
const EMAIL_HOLDER: [Factors, Gates] = [
  { passkey: true },
  { moduleRequired: true, moduleVerified: true },
];

const ADD_FACTOR_ROUTES: Array<
  [string, Factors, Gates, () => Promise<Response>]
> = [
  [
    "passkey options",
    PASSKEY_HOLDER,
    {},
    () => passkeyRegisterOptions(request("/api/auth/2fa/webauthn/register/options")),
  ],
  [
    "passkey verify",
    PASSKEY_HOLDER,
    {},
    () => passkeyRegisterVerify(request("/api/auth/2fa/webauthn/register/verify", "POST", { response: {} })),
  ],
  [
    "passkey removal",
    PASSKEY_HOLDER,
    {},
    () =>
      deletePasskeyRoute(request("/api/auth/2fa/webauthn/pk-1", "DELETE"), {
        params: Promise.resolve({ id: "pk-1" }),
      }),
  ],
  ["authenticator setup", ...SETUP_HOLDER, () => setupTotp()],
  [
    "authenticator enrolment",
    ...ENROL_HOLDER,
    () =>
      enrollTotp(
        request("/api/auth/2fa/enroll/totp", "POST", {
          secret: "BASE32SECRETBASE32",
          code: "123456",
        }),
      ),
  ],
  [
    "emailed-code enrolment",
    ...EMAIL_HOLDER,
    () => enrollEmail(request("/api/auth/2fa/enroll/email", "POST", { code: "123456" })),
  ],
  // New recovery codes void the old ones and pass an officer's sign-in
  // challenge, so an open session must not mint them (#5585 review).
  [
    "recovery-code regeneration",
    PASSKEY_HOLDER,
    {},
    () => regenerateRecoveryCodes(request("/api/auth/2fa/recovery/regenerate")),
  ],
];

function nothingWritten() {
  expect(mocks.createPasskeyRegistrationOptions).not.toHaveBeenCalled();
  expect(mocks.verifyPasskeyRegistration).not.toHaveBeenCalled();
  expect(mocks.deletePasskey).not.toHaveBeenCalled();
  expect(mocks.enrollTwoFactor).not.toHaveBeenCalled();
  expect(mocks.replaceRecoveryCodes).not.toHaveBeenCalled();
  expect(mocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.switchOn.value = true;
  mocks.createPasskeyRegistrationOptions.mockResolvedValue({
    ok: true,
    options: { challenge: "challenge" },
  });
  mocks.verifyPasskeyRegistration.mockResolvedValue({ ok: true, passkey: { id: "pk-2" } });
  mocks.deletePasskey.mockResolvedValue({ ok: true });
});

afterEach(() => {
  mocks.switchOn.value = true;
});

describe("enrolmentProofOutcome", () => {
  type Held = { stepUp?: boolean; email?: boolean };
  const cases: Array<[string, Clock, Held, "ok" | "confirm" | "sign-in-again"]> = [
    ["a fresh factor proof, app or passkey held", { factorAt: FRESH }, { stepUp: true }, "ok"],
    ["a fresh emailed-code sign-in, emailed code held", { emailCodeAt: FRESH, secondStep: "EMAIL" }, { email: true }, "ok"],
    // Lane decision, 2 Dec 2026: once an app or passkey is held, an emailed
    // code no longer stands in for it.
    ["a fresh emailed-code sign-in, emailed code and passkey held", { emailCodeAt: FRESH, signedInAt: FRESH, secondStep: "EMAIL" }, { stepUp: true, email: true }, "confirm"],
    ["a fresh passkey confirmation, emailed code and passkey held", { factorAt: FRESH, emailCodeAt: STALE, secondStep: "EMAIL" }, { stepUp: true, email: true }, "ok"],
    ["a fresh emailed-code time, no factor (module off)", { emailCodeAt: FRESH, signedInAt: STALE, secondStep: "EMAIL" }, {}, "sign-in-again"],
    ["a fresh factor proof, no factor", { factorAt: FRESH }, {}, "ok"],
    ["a stale factor proof, app held, fresh stamp", { factorAt: STALE, stampedAt: FRESH }, { stepUp: true }, "confirm"],
    // The #4620 decision: a password sign-in stamps, but is not a factor.
    ["a fresh password stamp, app held, fresh sign-in", { stampedAt: FRESH, signedInAt: FRESH }, { stepUp: true }, "confirm"],
    ["no stamp, app held, fresh sign-in", { signedInAt: FRESH }, { stepUp: true }, "confirm"],
    // An emailed-code holder proves with the emailed code at sign-in only.
    ["a stale emailed-code sign-in, emailed code held", { emailCodeAt: STALE, signedInAt: STALE, secondStep: "EMAIL" }, { email: true }, "sign-in-again"],
    ["a fresh password confirmation, emailed code held", { stampedAt: FRESH, signedInAt: FRESH }, { email: true }, "sign-in-again"],
    ["a fresh recovery-code sign-in, emailed code held", { signedInAt: FRESH, secondStep: "RECOVERY" }, { email: true }, "sign-in-again"],
    ["a fresh recovery-code sign-in, app held", { signedInAt: FRESH, secondStep: "RECOVERY" }, { stepUp: true }, "confirm"],
    ["a fresh recovery-code sign-in, no factor", { signedInAt: FRESH, secondStep: "RECOVERY" }, {}, "sign-in-again"],
    // A member with no factor: a sign-in from the last five minutes, nothing else.
    ["no stamp, no factor, fresh sign-in", { signedInAt: FRESH }, {}, "ok"],
    ["a stale stamp, no factor, fresh sign-in", { stampedAt: STALE, signedInAt: FRESH }, {}, "ok"],
    ["a fresh password confirmation, no factor, stale sign-in", { stampedAt: FRESH, signedInAt: STALE }, {}, "sign-in-again"],
    ["no stamp, no factor, stale sign-in", { signedInAt: STALE }, {}, "sign-in-again"],
    ["no stamp, no factor, no sign-in time", {}, {}, "sign-in-again"],
  ];

  it.each(cases)("%s", (_name, clock, held, expected) => {
    expect(
      enrolmentProofOutcome({
        lastFactorProvedAt: clock.factorAt,
        lastEmailCodeProvedAt: clock.emailCodeAt,
        sessionIssuedAt: clock.signedInAt,
        signInSecondStep: clock.secondStep,
        holdsStepUpFactor: held.stepUp === true,
        holdsEmailCode: held.email === true,
        nowMs: NOW,
      }),
    ).toBe(expected);
  });

  it("holds the sign-in and the factor proof exactly to the five-minute window", () => {
    const input = {
      lastFactorProvedAt: undefined,
      lastEmailCodeProvedAt: undefined,
      signInSecondStep: undefined,
      holdsStepUpFactor: false,
      holdsEmailCode: false,
    };
    const edge = NOW - RECENT_AUTH_WINDOW_MS;
    expect(enrolmentProofOutcome({ ...input, sessionIssuedAt: edge, nowMs: NOW })).toBe("ok");
    expect(enrolmentProofOutcome({ ...input, sessionIssuedAt: edge - 1, nowMs: NOW })).toBe("sign-in-again");
    const email = { ...input, holdsEmailCode: true, sessionIssuedAt: edge };
    expect(enrolmentProofOutcome({ ...email, lastEmailCodeProvedAt: edge, nowMs: NOW })).toBe("ok");
    expect(enrolmentProofOutcome({ ...email, lastEmailCodeProvedAt: edge - 1, nowMs: NOW })).toBe("sign-in-again");
  });
});

describe("requireEnrolmentProof", () => {
  it("passes everything without reading factors while officer sign-in is off", async () => {
    mocks.switchOn.value = false;
    const result = await requireEnrolmentProof(null, member({ app: true }));
    expect(result.ok).toBe(true);
    expect(mocks.memberHasStoredPasskey).not.toHaveBeenCalled();
  });

  it("refuses a caller with no session", async () => {
    const result = await requireEnrolmentProof(null, member({}));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(401);
  });

  it("does not look up factors when a factor was proved lately", async () => {
    const result = await requireEnrolmentProof(session({ factorAt: FRESH }), member({ app: true }));
    expect(result.ok).toBe(true);
    expect(mocks.memberHasStoredPasskey).not.toHaveBeenCalled();
  });

  it.each([
    ["an authenticator app", { app: true }],
    ["a passkey", { passkey: true }],
  ] as const)("asks a member holding %s to confirm, even just signed in", async (_name, factors) => {
    mocks.memberHasStoredPasskey.mockResolvedValue("passkey" in factors);
    const result = await requireEnrolmentProof(
      session({ stampedAt: STALE, signedInAt: FRESH }),
      member(factors),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(403);
      await expect(result.response.json()).resolves.toEqual(recentAuthRefusalBody());
    }
  });
});

describe("adding a factor with officer sign-in on", () => {
  // Defect walk 1: an open session registers its own passkey, then would pass
  // step-up with it. Defect walk 2: it sets up its own authenticator app.
  it.each(ADD_FACTOR_ROUTES)(
    "refuses %s for a session that holds a factor and has not confirmed lately",
    async (_name, factors, gates, call) => {
      signedIn(factors, { stampedAt: STALE, signedInAt: FRESH }, gates);
      const response = await call();
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual(recentAuthRefusalBody());
      nothingWritten();
    },
  );

  // The #4620 owner decision (1 Dec 2026): a member who holds a factor, is not
  // a required officer, and signed in with a password a minute ago has a
  // fresh step-up stamp but has not proved the factor. Each add is refused
  // until a step-up with the app or passkey.
  it.each(ADD_FACTOR_ROUTES)(
    "refuses %s on a fresh password sign-in alone, and allows it after a factor step-up",
    async (_name, factors, gates, call) => {
      signedIn(factors, { stampedAt: FRESH, signedInAt: FRESH }, gates);
      const refused = await call();
      expect(refused.status).toBe(403);
      await expect(refused.json()).resolves.toEqual(recentAuthRefusalBody());
      nothingWritten();

      signedIn(factors, { stampedAt: FRESH, factorAt: FRESH, signedInAt: FRESH }, gates);
      expect((await call()).status).toBe(200);
    },
  );

  it("refuses a passkey to a stale session whose only factor is a passkey", async () => {
    signedIn({ passkey: true }, { signedInAt: STALE });
    const response = await passkeyRegisterOptions(request("/api/auth/2fa/webauthn/register/options"));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual(recentAuthRefusalBody());
    nothingWritten();
  });

  it("tells a member with no factor to sign in again once their sign-in is older than five minutes", async () => {
    // A password confirmation is not a sign-in (the owner decision of 1 Dec 2026).
    signedIn({}, { stampedAt: FRESH, signedInAt: STALE });
    const response = await passkeyRegisterOptions(request("/api/auth/2fa/webauthn/register/options"));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual(enrolmentSignInAgainBody(false));
    nothingWritten();
  });

  // Lane decision, 2 Dec 2026: an emailed code that sign-in asks for (the
  // club-wide module) is a factor. Its proof is an emailed-code sign-in inside
  // the window; a password confirmation or a recovery code is not.
  // A required officer on an emailed code may replace it with an app
  // (`officerMayEnrolAuthenticatorApp`), so every add route is reachable.
  const EMAIL_ONLY: Factors = { email: true };
  const MODULE_PASSED: Gates = {
    moduleRequired: true,
    moduleVerified: true,
    officerRequired: true,
  };
  const EMAIL_MEMBER_ROUTES = ADD_FACTOR_ROUTES.filter(
    ([name]) => name !== "emailed-code enrolment" && name !== "passkey removal",
  );

  it.each(EMAIL_MEMBER_ROUTES)(
    "lets an emailed-code member reach %s after an emailed-code sign-in inside the window",
    async (_name, _factors, _gates, call) => {
      signedIn(
        EMAIL_ONLY,
        { emailCodeAt: FRESH, signedInAt: FRESH, secondStep: "EMAIL" },
        MODULE_PASSED,
      );
      expect((await call()).status).toBe(200);
    },
  );

  it.each(EMAIL_MEMBER_ROUTES)(
    "refuses an emailed-code member %s once the emailed-code sign-in is outside the window",
    async (_name, _factors, _gates, call) => {
      signedIn(
        EMAIL_ONLY,
        { emailCodeAt: STALE, signedInAt: STALE, secondStep: "EMAIL" },
        MODULE_PASSED,
      );
      const response = await call();
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual(enrolmentSignInAgainBody(true));
      nothingWritten();
    },
  );

  it.each(EMAIL_MEMBER_ROUTES)(
    "refuses an emailed-code member %s after a password-only confirmation",
    async (_name, _factors, _gates, call) => {
      signedIn(EMAIL_ONLY, { stampedAt: FRESH, signedInAt: FRESH }, MODULE_PASSED);
      const response = await call();
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual(enrolmentSignInAgainBody(true));
      nothingWritten();
    },
  );

  // A recovery-code sign-in writes no factor time. These members hold an app
  // or passkey, so it is the held-factor rule that refuses (asking them to
  // confirm), whatever the recovery rule says; the recovery rule alone is
  // tested further down.
  it.each(ADD_FACTOR_ROUTES)(
    "asks an app or passkey holder to confirm before %s after a fresh recovery-code sign-in",
    async (_name, factors, gates, call) => {
      signedIn(factors, { signedInAt: FRESH, secondStep: "RECOVERY" }, gates);
      const response = await call();
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual(recentAuthRefusalBody());
      nothingWritten();
    },
  );

  // Here the emailed code the module asks for decides: no emailed-code
  // sign-in time is on the session.
  it.each(EMAIL_MEMBER_ROUTES)(
    "tells an emailed-code member to sign in again before %s after a fresh recovery-code sign-in",
    async (_name, _factors, _gates, call) => {
      signedIn(EMAIL_ONLY, { signedInAt: FRESH, secondStep: "RECOVERY" }, MODULE_PASSED);
      const response = await call();
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual(enrolmentSignInAgainBody(true));
      nothingWritten();
    },
  );

  // Lane decision, 2 Dec 2026 (#5585 security re-review): an emailed-code
  // member who has added an app or passkey still signs in with the emailed
  // code. That sign-in must not let the inbox holder remove the passkey,
  // register their own or replace the recovery codes; a confirmation with the
  // app or passkey must.
  it.each([
    ["a passkey", { email: true, passkey: true }],
    // An app replaces the emailed code as the method, so the code can only be
    // in play from a sign-in completed before the switch to the app.
    ["an authenticator app", { app: true }],
  ] as const)(
    "refuses an emailed-code sign-in that holds %s the passkey and recovery-code changes, and allows them after a confirmation with it",
    async (_name, factors) => {
      // The review's walk: delete the passkey, register one's own, replace
      // the recovery codes. The app and emailed-code enrolments already
      // refuse a member who holds an app.
      const walk = ADD_FACTOR_ROUTES.filter(
        ([name]) => name.startsWith("passkey") || name === "recovery-code regeneration",
      );
      expect(walk).toHaveLength(4);
      for (const [, , , call] of walk) {
        vi.clearAllMocks();
        signedIn(factors, { emailCodeAt: FRESH, signedInAt: FRESH, secondStep: "EMAIL" }, MODULE_PASSED);
        const refused = await call();
        expect(refused.status).toBe(403);
        await expect(refused.json()).resolves.toEqual(recentAuthRefusalBody());
        nothingWritten();
      }
      for (const [, , , call] of walk) {
        vi.clearAllMocks();
        signedIn(
          factors,
          { emailCodeAt: FRESH, factorAt: FRESH, signedInAt: FRESH, secondStep: "EMAIL" },
          MODULE_PASSED,
        );
        expect((await call()).status).toBe(200);
      }
    },
  );

  // The review's walk, where only the recovery rule decides: the member signed
  // in with password and recovery code, then the club turned the module off,
  // so the emailed code no longer counts as held and no app or passkey is.
  // Without the recovery rule the fresh sign-in would pass.
  it.each(EMAIL_MEMBER_ROUTES)(
    "refuses %s after a fresh recovery-code sign-in once the module is off, on the recovery rule alone",
    async (_name, _factors, _gates, call) => {
      signedIn(EMAIL_ONLY, { signedInAt: FRESH, secondStep: "RECOVERY" }, { officerRequired: true });
      const refused = await call();
      expect(refused.status).toBe(403);
      await expect(refused.json()).resolves.toEqual(enrolmentSignInAgainBody(false));
      nothingWritten();

      // The same session with any other second step passes.
      signedIn(EMAIL_ONLY, { signedInAt: FRESH }, { officerRequired: true });
      expect((await call()).status).toBe(200);
    },
  );

  it("treats an emailed code as no factor while the module does not ask for it", async () => {
    // With the module off sign-in never asks for the code, so the member
    // proves as one with no factor: a sign-in from the last five minutes.
    signedIn(EMAIL_ONLY, { signedInAt: FRESH });
    expect(
      (await passkeyRegisterOptions(request("/api/auth/2fa/webauthn/register/options"))).status,
    ).toBe(200);
    vi.clearAllMocks();
    signedIn(EMAIL_ONLY, { stampedAt: FRESH, signedInAt: STALE });
    const refused = await passkeyRegisterOptions(request("/api/auth/2fa/webauthn/register/options"));
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toEqual(enrolmentSignInAgainBody(false));
    nothingWritten();
  });

  it("lets a member who just confirmed with their app add a passkey", async () => {
    signedIn({ app: true }, { factorAt: FRESH });
    const response = await passkeyRegisterOptions(request("/api/auth/2fa/webauthn/register/options"));
    expect(response.status).toBe(200);
    expect(mocks.createPasskeyRegistrationOptions).toHaveBeenCalled();
  });

  it("lets a member with no factor enrol an app straight after signing in, with no stamp", async () => {
    // A Google or emailed-link sign-in writes no stamp; the fresh sign-in is the proof.
    signedIn({}, { signedInAt: FRESH }, { officerRequired: true });
    expect((await setupTotp()).status).toBe(200);
    const response = await enrollTotp(
      request("/api/auth/2fa/enroll/totp", "POST", {
        secret: "BASE32SECRETBASE32",
        code: "123456",
      }),
    );
    expect(response.status).toBe(200);
    // The enrolment finishes sign-in under a kind that never starts the clock.
    expect(mocks.markTwoFactorSessionVerified).toHaveBeenCalledWith("TOTP_ENROLMENT");
  });

  it("enrols an emailed code without starting the clock, so a passkey then needs a fresh sign-in", async () => {
    // Lane decision, 2 Dec 2026: as for an app, the enrolment finishes sign-in
    // under a kind that writes no proof time and no second step.
    signedIn({}, { signedInAt: FRESH }, { moduleRequired: true, moduleVerified: true });
    const enrolled = await enrollEmail(
      request("/api/auth/2fa/enroll/email", "POST", { code: "123456" }),
    );
    expect(enrolled.status).toBe(200);
    expect(mocks.markTwoFactorSessionVerified).toHaveBeenCalledWith("EMAIL_ENROLMENT");

    // The same session, now holding the emailed code it never signed in with.
    vi.clearAllMocks();
    signedIn({ email: true }, { signedInAt: FRESH }, { moduleRequired: true, moduleVerified: true });
    const refused = await passkeyRegisterOptions(request("/api/auth/2fa/webauthn/register/options"));
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toEqual(enrolmentSignInAgainBody(true));
    nothingWritten();
  });

  it("lets the same flows through while officer sign-in is off", async () => {
    mocks.switchOn.value = false;
    for (const [, factors, gates, call] of ADD_FACTOR_ROUTES) {
      signedIn(factors, { stampedAt: STALE }, gates);
      const response = await call();
      expect(response.status).toBe(200);
    }
    expect(mocks.createPasskeyRegistrationOptions).toHaveBeenCalled();
    expect(mocks.deletePasskey).toHaveBeenCalled();
    expect(mocks.enrollTwoFactor).toHaveBeenCalled();
    expect(mocks.replaceRecoveryCodes).toHaveBeenCalled();
  });

  it("lets a member who just confirmed replace their recovery codes", async () => {
    signedIn({ app: true }, { factorAt: FRESH });
    const response = await regenerateRecoveryCodes(request("/api/auth/2fa/recovery/regenerate"));
    expect(response.status).toBe(200);
    expect(mocks.replaceRecoveryCodes).toHaveBeenCalled();
  });
});

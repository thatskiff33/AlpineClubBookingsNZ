/**
 * The combined lock-out walk (#4620 §4 item 4).
 *
 * A required officer in every factor state, with the club-wide `twoFactor`
 * module on and off, is always sent to the enrolment or the verification
 * page, both of which the gate lets them open, and the officer gate never
 * refuses a forced password change that enrolment is waiting on. The claims
 * are built with the release on, as they are once officer sign-in is switched
 * on.
 *
 * This walks the gate's decisions: where it sends the officer and what it
 * lets them open. It does not run the pages or routes behind those paths. The
 * route guard, the enrol page and the signed-in layout each have their own
 * case for the same officer: `session-guards.test.ts`,
 * `two-factor-detour-landing.test.tsx` and
 * `authenticated-layout-officer-gated-onboarding.test.tsx`.
 *
 * Two states the gate alone cannot open:
 *
 * - An officer with no password who is being forced to change it. The change
 *   route asks for the current password, so their way through is "Forgot
 *   password", which sets one and clears the flag.
 * - `twoFactorEnabled` on with no method stored, while the club-wide module
 *   is on. The gate sends them to verify, and the verify route answers 409
 *   because there is nothing to verify against. No writer in the app leaves a
 *   member like that; the way out is a factor reset. Pinned at the bottom.
 */

import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The sign-in challenge walk (ALP-810) runs the real verify route and passkey
// guard over each session. Only the session load, the stored-code checks and
// the session stamp are stood in: every code is treated as correct, so a
// refusal can only be the route's rule about which method may finish.
const routeMocks = vi.hoisted(() => ({
  session: null as unknown,
  markTwoFactorSessionVerified: vi.fn(),
}));

// Off, as it is on main. The lost-factor case turns it on to ask
// `factorResetAvailable` about both releases, and the enrolment-after-reset
// walk turns it on because the step-up route's gate exception applies only then.
const releaseSwitch = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/officer-sign-in-switch", () => ({
  get OFFICER_SIGN_IN_ENFORCED() {
    return releaseSwitch.on;
  },
}));

vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn().mockReturnValue(null),
  rateLimiters: { twoFactorVerify: {} },
}));

vi.mock("@/lib/two-factor-api", () => ({
  requireTwoFactorApiSession: vi.fn(async () => routeMocks.session),
  markTwoFactorSessionVerified: routeMocks.markTwoFactorSessionVerified,
  passwordChangeRequiredResponse: () =>
    NextResponse.json({ error: "Password change required" }, { status: 403 }),
  twoFactorLockoutResponse: () => null,
  refusedTwoFactorCodeResponse: () => NextResponse.json({ error: "Invalid code" }, { status: 400 }),
}));

vi.mock("@/lib/two-factor", async () => ({
  checkCodeAsCountedTry: (await import("./support/counted-two-factor-try")).countedTryDouble(),
  answersOfficerChallenge: (kind: unknown) =>
    kind === "TOTP" || kind === "TOTP_ENROLMENT" || kind === "PASSKEY" || kind === "RECOVERY",
  consumeRecoveryCode: vi.fn().mockResolvedValue(true),
  claimStoredTotpCode: vi.fn().mockResolvedValue(true),
  verifyTwoFactorEmailCode: vi.fn().mockResolvedValue(true),
}));

import { POST as verifyCode } from "@/app/api/auth/2fa/verify/route";
import { authenticationAllowed } from "@/app/api/auth/2fa/webauthn/guard";

import { requireClubTimeZone } from "@/lib/club-time";
import { factorResetAvailable } from "@/lib/factor-reset-availability";
import {
  buildOfficerTwoFactorClaims,
  enrolmentWaitsForSignInChallenge,
  signInChallengeOwed,
} from "@/lib/officer-two-factor-claims";
import {
  RECENT_AUTH_WINDOW_MS,
  REAUTH_ROUTE_PATH,
  recordSignInSecondStep,
  type RecentAuthSignInProof,
} from "@/lib/recent-auth";
import {
  enrolmentProofOutcome,
  holdsEmailCodeFactor,
} from "@/lib/require-recent-auth";
import {
  authenticatorEnrolmentBlock,
  isSecondFactorEnrolled,
  PROFILE_SECURITY_HREF,
} from "@/lib/second-factor-enrolment";
import {
  factorGateRedirect,
  isOfficerEnrolmentPathAllowed,
  type TwoFactorSessionUser,
} from "@/lib/two-factor-gate";

const ZONE = requireClubTimeZone("Pacific/Auckland");
const NOW = new Date("2026-07-01T00:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const GRACE_DAYS = 14;
const LONG_AGO = new Date(NOW.getTime() - 30 * DAY_MS);
const AN_HOUR_AGO = new Date(NOW.getTime() - 60 * 60 * 1000);

type FactorState = {
  name: string;
  twoFactorEnabled: boolean;
  twoFactorMethod: "TOTP" | "EMAIL" | null;
  hasPasskey: boolean;
  graceStartedAt: Date | null;
  factorsResetAt: Date | null;
};

const IN_GRACE: FactorState = { name: "no factor, still inside grace", twoFactorEnabled: false, twoFactorMethod: null, hasPasskey: false, graceStartedAt: AN_HOUR_AGO, factorsResetAt: null };

// Every other state starts its grace long ago, so an unsatisfied officer is past it.
// An emailed-link, Google or recovery-code sign-in changes only the recent-proof
// stamp, never these claims, so those states share the rows below. "No password
// and no app" is the no-factor row: nothing in the gate reads a password.
const STATES: FactorState[] = [
  { name: "no factor", twoFactorEnabled: false, twoFactorMethod: null, hasPasskey: false, graceStartedAt: LONG_AGO, factorsResetAt: null },
  { name: "emailed code only", twoFactorEnabled: true, twoFactorMethod: "EMAIL", hasPasskey: false, graceStartedAt: LONG_AGO, factorsResetAt: null },
  { name: "authenticator app", twoFactorEnabled: true, twoFactorMethod: "TOTP", hasPasskey: false, graceStartedAt: LONG_AGO, factorsResetAt: null },
  { name: "passkey only", twoFactorEnabled: false, twoFactorMethod: null, hasPasskey: true, graceStartedAt: LONG_AGO, factorsResetAt: null },
  { name: "just reset (in the app or by auth:reset-factors)", twoFactorEnabled: false, twoFactorMethod: null, hasPasskey: false, graceStartedAt: LONG_AGO, factorsResetAt: AN_HOUR_AGO },
  { name: "reset before grace ever started", twoFactorEnabled: false, twoFactorMethod: null, hasPasskey: false, graceStartedAt: null, factorsResetAt: AN_HOUR_AGO },
  { name: "flag on with no method stored", twoFactorEnabled: true, twoFactorMethod: null, hasPasskey: false, graceStartedAt: LONG_AGO, factorsResetAt: null },
  { name: "authenticator app switched off, method left behind", twoFactorEnabled: false, twoFactorMethod: "TOTP", hasPasskey: false, graceStartedAt: LONG_AGO, factorsResetAt: null },
  IN_GRACE,
];

const ENROLMENT_PATHS: Array<[string, string]> = [
  ["/login/enroll", "GET"],
  ["/login/verify", "GET"],
  ["/profile", "GET"],
  ["/api/auth/2fa/status", "GET"],
  ["/api/auth/2fa/totp/setup", "POST"],
  ["/api/auth/2fa/enroll/totp", "POST"],
  ["/api/auth/2fa/webauthn/register/options", "POST"],
  ["/api/auth/2fa/webauthn/register/verify", "POST"],
  ["/api/auth/signout", "POST"],
];

function fullAdminSession(state: FactorState, module: { on: boolean; verified: boolean }) {
  const claims = buildOfficerTwoFactorClaims({
    releaseEnabled: true,
    policyEnabled: true,
    graceDays: GRACE_DAYS,
    kiosk: false,
    canLogin: true,
    assignments: [{ role: "ADMIN" }],
    twoFactorEnabled: state.twoFactorEnabled,
    twoFactorMethod: state.twoFactorMethod,
    hasPasskey: state.hasPasskey,
    graceStartedAt: state.graceStartedAt,
    factorsResetAt: state.factorsResetAt,
    zone: ZONE,
    now: NOW,
  });
  const enrolled = isSecondFactorEnrolled({
    twoFactorEnabled: state.twoFactorEnabled,
    hasPasskey: state.hasPasskey,
  });
  const sessionUser: TwoFactorSessionUser = {
    id: "officer-1",
    twoFactorRequired: module.on,
    twoFactorVerified: module.verified,
    twoFactorEnrolled: enrolled,
    hasPasskey: state.hasPasskey,
    officerTwoFactorRequired: claims.officerTwoFactorRequired,
    twoFactorSatisfiesOfficer: claims.twoFactorSatisfiesOfficer,
    officerTwoFactorGraceEndsAt: claims.officerTwoFactorGraceEndsAt,
    officerSignInChallenge: claims.officerSignInChallenge,
  };
  return { claims, sessionUser };
}

// Both answers to "has this session passed the module challenge", module on
// and off. That is more than sign-in can produce (nobody passes a challenge
// with nothing enrolled), and deliberately so: the walk holds for every
// session, without restating how the session refresh sets that claim.
const PHASES = [
  { label: "module off", on: false, verified: true },
  { label: "module off, session not marked verified", on: false, verified: false },
  { label: "module on, challenge still owed", on: true, verified: false },
  { label: "module on, challenge passed", on: true, verified: true },
];

describe("officer lock-out walk (#4620)", () => {
  for (const state of STATES) {
    for (const phase of PHASES) {
      describe(`${state.name}, ${phase.label}`, () => {
        const { claims, sessionUser } = fullAdminSession(state, phase);
        const member = {
          twoFactorEnabled: state.twoFactorEnabled,
          forcePasswordChange: false,
        };

        it("is sent to an enrolment or verification page it may open, from any admin page", () => {
          const destination = factorGateRedirect({
            sessionUser,
            member,
            pathname: "/admin",
            callbackPath: "/admin",
            now: NOW,
          });
          if (destination === null) {
            // Only an officer who already satisfies, or still has grace, passes.
            expect(
              claims.twoFactorSatisfiesOfficer ||
                claims.officerTwoFactorGraceEndsAt === null ||
                claims.officerTwoFactorGraceEndsAt > NOW.getTime(),
            ).toBe(true);
            return;
          }
          expect(destination).toMatch(/^\/login\/(enroll|verify)\?/);
          const target = destination.split("?")[0];
          expect(isOfficerEnrolmentPathAllowed(target, "GET")).toBe(true);
          // The page it lands on is not itself redirected elsewhere.
          const next = factorGateRedirect({
            sessionUser,
            member,
            pathname: target,
            callbackPath: "/admin",
            now: NOW,
          });
          expect(next === null || next.split("?")[0] === target).toBe(true);
        });

        it("reaches every enrolment page and route once any sign-in challenge is passed", () => {
          if (signInChallengeOwed(sessionUser) && !sessionUser.twoFactorVerified) return;
          for (const [path, method] of ENROLMENT_PATHS) {
            expect(
              factorGateRedirect({ sessionUser, member, pathname: path, method, now: NOW }),
            ).toBeNull();
          }
        });

        it("may enrol an authenticator app whenever it does not yet satisfy the rule", () => {
          if (claims.twoFactorSatisfiesOfficer) return;
          // The only refusal is "finish signing in first", and the gate sends
          // that session to the verify page, which is reachable.
          if (
            enrolmentWaitsForSignInChallenge({
              ...sessionUser,
              twoFactorEnabled: state.twoFactorEnabled,
              hasPasskey: state.hasPasskey,
            })
          ) {
            expect(
              factorGateRedirect({ sessionUser, member, pathname: "/profile", now: NOW }),
            ).toMatch(/^\/login\/verify\?/);
            return;
          }
          expect(
            authenticatorEnrolmentBlock({
              twoFactorRequired: sessionUser.twoFactorRequired,
              twoFactorVerified: sessionUser.twoFactorVerified,
              officerTwoFactorRequired: claims.officerTwoFactorRequired,
              twoFactorSatisfiesOfficer: claims.twoFactorSatisfiesOfficer,
              twoFactorEnabled: state.twoFactorEnabled,
              twoFactorMethod: state.twoFactorMethod,
            }),
          ).toBeNull();
        });

        it("can still change a forced password, which enrolment requires first", () => {
          // /api/auth/change-password reads the gate with no pathname.
          expect(
            factorGateRedirect({
              sessionUser,
              member: { ...member, forcePasswordChange: true },
              allowForcePasswordChange: true,
              pathname: null,
              callbackPath: null,
              now: NOW,
            }),
          ).toBeNull();
        });
      });
    }
  }

  it("still refuses a gated officer elsewhere while a password change is pending", () => {
    const { sessionUser } = fullAdminSession(STATES[0], PHASES[0]);
    expect(
      factorGateRedirect({
        sessionUser,
        member: { twoFactorEnabled: false, forcePasswordChange: true },
        pathname: null,
        callbackPath: null,
        now: NOW,
      }),
    ).toMatch(/^\/login\/enroll\?/);
  });

  it("does not exempt the password-change route when no change is pending", () => {
    const { sessionUser } = fullAdminSession(STATES[0], PHASES[0]);
    expect(
      factorGateRedirect({
        sessionUser,
        member: { twoFactorEnabled: false, forcePasswordChange: false },
        allowForcePasswordChange: true,
        pathname: null,
        callbackPath: null,
        now: NOW,
      }),
    ).toMatch(/^\/login\/enroll\?/);
  });

  it("lets an officer still inside grace through to the page they asked for", () => {
    const { claims, sessionUser } = fullAdminSession(IN_GRACE, PHASES[0]);
    expect(claims.officerTwoFactorRequired).toBe(true);
    expect(claims.twoFactorSatisfiesOfficer).toBe(false);
    expect(claims.officerTwoFactorGraceEndsAt).toBeGreaterThan(NOW.getTime());
    expect(
      factorGateRedirect({ sessionUser, pathname: "/admin", callbackPath: "/admin", now: NOW }),
    ).toBeNull();
  });

  it("keeps the profile security link on the gated officer's allowlist", () => {
    // The grace banner and the enrol page both link here to add a passkey.
    const path = PROFILE_SECURITY_HREF.split("#")[0];
    expect(isOfficerEnrolmentPathAllowed(path, "GET")).toBe(true);
    const { sessionUser } = fullAdminSession(STATES[0], PHASES[0]);
    expect(factorGateRedirect({ sessionUser, pathname: path, now: NOW })).toBeNull();
  });

  it("sends the flag-without-a-method officer to verify while the module is on", () => {
    // The header's second exception: the gate's answer is pinned here so a
    // change to it is seen. The verify route's 409 for this member is in
    // `two-factor-routes.test.ts`.
    const state = STATES.find((entry) => entry.name === "flag on with no method stored");
    expect(state).toBeDefined();
    if (!state) return;
    const { claims, sessionUser } = fullAdminSession(state, PHASES[2]);
    expect(claims.twoFactorSatisfiesOfficer).toBe(false);
    expect(
      factorGateRedirect({
        sessionUser,
        member: { twoFactorEnabled: true, forcePasswordChange: false },
        pathname: "/admin",
        callbackPath: "/admin",
        now: NOW,
      }),
    ).toBe("/login/verify?callbackUrl=%2Fadmin");
  });

  it("gates a past-grace officer with no factor (the walk is not vacuous)", () => {
    const { claims, sessionUser } = fullAdminSession(STATES[0], PHASES[0]);
    expect(claims.officerTwoFactorRequired).toBe(true);
    expect(
      factorGateRedirect({ sessionUser, pathname: "/admin", callbackPath: "/admin", now: NOW }),
    ).toBe("/login/enroll?callbackUrl=%2Fadmin");
  });
});

/**
 * Adding a factor needs a recent proof with an existing factor
 * (INV-AUTH-008). After a reset the officer holds no factor and every session
 * has ended, so the next sign-in must be able to enrol whatever it was proved
 * with. A session that has since gone stale is told to sign in again, which
 * is always open to them, so nobody is locked out.
 */
describe("officer enrolment after a factor reset (#4620 review)", () => {
  const reset = STATES.find((entry) => entry.name.startsWith("just reset"));
  if (!reset) throw new Error("the reset state is missing from STATES");
  const STALE = NOW.getTime() - RECENT_AUTH_WINDOW_MS - 1000;
  const SIGN_INS: RecentAuthSignInProof[] = ["password", "google", "magic-link"];

  beforeEach(() => {
    releaseSwitch.on = true;
  });
  afterEach(() => {
    releaseSwitch.on = false;
  });

  for (const phase of PHASES) {
    describe(phase.label, () => {
      const { claims, sessionUser } = fullAdminSession(reset, phase);
      const member = { twoFactorEnabled: false, forcePasswordChange: false };

      it("is gated, so the walk is not vacuous", () => {
        expect(claims.officerTwoFactorRequired).toBe(true);
        expect(claims.twoFactorSatisfiesOfficer).toBe(false);
      });

      it.each(SIGN_INS)("may enrol straight after a %s sign-in", () => {
        expect(
          enrolmentProofOutcome({
            lastFactorProvedAt: undefined,
            lastEmailCodeProvedAt: undefined,
            sessionIssuedAt: NOW.getTime(),
            signInSecondStep: undefined,
            holdsStepUpFactor: false,
            holdsEmailCode: holdsEmailCodeFactor(
              { twoFactorEnabled: false, twoFactorMethod: null },
              phase.on,
            ),
            nowMs: NOW.getTime(),
          }),
        ).toBe("ok");
      });

      it("is told to sign in again once stale, and may still reach step-up", () => {
        expect(
          enrolmentProofOutcome({
            lastFactorProvedAt: undefined,
            lastEmailCodeProvedAt: undefined,
            sessionIssuedAt: STALE,
            signInSecondStep: undefined,
            holdsStepUpFactor: false,
            holdsEmailCode: false,
            nowMs: NOW.getTime(),
          }),
        ).toBe("sign-in-again");
        for (const method of ["GET", "POST"]) {
          expect(
            factorGateRedirect({
              sessionUser,
              member,
              pathname: REAUTH_ROUTE_PATH,
              method,
              now: NOW,
            }),
          ).toBeNull();
        }
      });
    });
  }
});

/**
 * An officer whose only factor is an emailed code (lane decision, 2 Dec
 * 2026). Under the module the code is asked at sign-in and is their factor:
 * an emailed-code sign-in lets them replace it with an app, and a recovery
 * code never does. With the module off sign-in never asks for it, so they
 * enrol as an officer with no factor. Either way a fresh sign-in reaches it.
 */
describe("officer on an emailed code adding an app (#5585 review)", () => {
  const emailOnly = STATES.find((entry) => entry.name === "emailed code only");
  if (!emailOnly) throw new Error("the emailed-code state is missing from STATES");
  const factor = { twoFactorEnabled: true, twoFactorMethod: "EMAIL" };

  function afterSignIn(kind: string | null, moduleOn: boolean) {
    const token: Record<string, unknown> = { sessionIssuedAt: NOW.getTime() };
    recordSignInSecondStep(token, kind);
    return enrolmentProofOutcome({
      lastFactorProvedAt: token.lastFactorProvedAt,
      lastEmailCodeProvedAt: token.lastEmailCodeProvedAt,
      sessionIssuedAt: token.sessionIssuedAt,
      signInSecondStep: token.signInSecondStep,
      holdsStepUpFactor: false,
      holdsEmailCode: holdsEmailCodeFactor(factor, moduleOn),
      nowMs: NOW.getTime(),
    });
  }

  for (const phase of PHASES) {
    it(`${phase.label}: may replace it with an app after the sign-in the module asks for`, () => {
      const { claims } = fullAdminSession(emailOnly, phase);
      expect(claims.officerTwoFactorRequired).toBe(true);
      expect(afterSignIn(phase.on ? "EMAIL" : null, phase.on)).toBe("ok");
    });
  }

  it("module on: a password-only or recovery-code sign-in never adds a factor", () => {
    expect(afterSignIn(null, true)).toBe("sign-in-again");
    expect(afterSignIn("RECOVERY", true)).toBe("sign-in-again");
  });
});

/**
 * The sign-in challenge (ALP-810, INV-AUTH-012). With officer sign-in on, a
 * required officer who has an authenticator app or a passkey owes it at every
 * sign-in, module on or off, and an emailed code never finishes that
 * challenge. A password, an emailed link and a Google sign-in all reach the
 * same session (the refresh reads `signIn`, not the provider; one case each
 * in `auth-session-refresh.test.ts`), so the walk is over factor states and
 * the ways to finish: an app code, an emailed code, a passkey, a recovery
 * code. A recovery code finishes the challenge but never starts the
 * fresh-proof clock (INV-AUTH-008, `recent-auth`).
 */
describe("officer sign-in challenge walk (ALP-810)", () => {
  type Finish = "TOTP" | "EMAIL" | "PASSKEY" | "RECOVERY";
  type Who = { label: string; assignments: Array<{ role: string }>; kiosk: boolean };

  const OFFICER: Who = { label: "Full Admin", assignments: [{ role: "ADMIN" }], kiosk: false };
  const MEMBER: Who = { label: "member", assignments: [{ role: "USER" }], kiosk: false };
  const KIOSK: Who = { label: "lodge kiosk", assignments: [{ role: "ADMIN" }], kiosk: true };

  const FACTORS: FactorState[] = [
    { name: "authenticator app", twoFactorEnabled: true, twoFactorMethod: "TOTP", hasPasskey: false, graceStartedAt: LONG_AGO, factorsResetAt: null },
    { name: "passkey only", twoFactorEnabled: false, twoFactorMethod: null, hasPasskey: true, graceStartedAt: LONG_AGO, factorsResetAt: null },
    { name: "emailed code and a passkey", twoFactorEnabled: true, twoFactorMethod: "EMAIL", hasPasskey: true, graceStartedAt: LONG_AGO, factorsResetAt: null },
    { name: "emailed code only", twoFactorEnabled: true, twoFactorMethod: "EMAIL", hasPasskey: false, graceStartedAt: LONG_AGO, factorsResetAt: null },
    { name: "emailed code only, inside grace", twoFactorEnabled: true, twoFactorMethod: "EMAIL", hasPasskey: false, graceStartedAt: AN_HOUR_AGO, factorsResetAt: null },
    { name: "no factor", twoFactorEnabled: false, twoFactorMethod: null, hasPasskey: false, graceStartedAt: LONG_AGO, factorsResetAt: null },
  ];

  function signedIn(params: { state: FactorState; who: Who; moduleOn: boolean; release: boolean }) {
    const { state, who, moduleOn, release } = params;
    const claims = buildOfficerTwoFactorClaims({
      releaseEnabled: release,
      policyEnabled: true,
      graceDays: GRACE_DAYS,
      kiosk: who.kiosk,
      canLogin: true,
      assignments: who.assignments,
      twoFactorEnabled: state.twoFactorEnabled,
      twoFactorMethod: state.twoFactorMethod,
      hasPasskey: state.hasPasskey,
      graceStartedAt: state.graceStartedAt,
      factorsResetAt: state.factorsResetAt,
      zone: ZONE,
      now: NOW,
    });
    const owed = signInChallengeOwed({
      twoFactorRequired: moduleOn,
      officerSignInChallenge: claims.officerSignInChallenge,
    });
    // As the refresh stamps a fresh sign-in: verified only when nothing is owed.
    const sessionUser = {
      id: "officer-1",
      twoFactorRequired: moduleOn,
      twoFactorVerified: !owed,
      twoFactorEnrolled: isSecondFactorEnrolled(state),
      hasPasskey: state.hasPasskey,
      twoFactorMethod: state.twoFactorMethod,
      officerTwoFactorRequired: claims.officerTwoFactorRequired,
      twoFactorSatisfiesOfficer: claims.twoFactorSatisfiesOfficer,
      officerTwoFactorGraceEndsAt: claims.officerTwoFactorGraceEndsAt,
      officerSignInChallenge: claims.officerSignInChallenge,
    };
    const member = {
      id: "officer-1",
      email: "officer@example.test",
      firstName: "Officer",
      forcePasswordChange: false,
      twoFactorEnabled: state.twoFactorEnabled,
      twoFactorMethod: state.twoFactorMethod,
      twoFactorLockedUntil: null,
    };
    return { claims, owed, sessionUser, member };
  }

  async function finishes(session: ReturnType<typeof signedIn>, state: FactorState): Promise<Finish[]> {
    const guard = { ok: true as const, session: { user: session.sessionUser }, member: session.member };
    routeMocks.session = guard;
    const accepted: Finish[] = [];
    for (const method of ["TOTP", "EMAIL", "RECOVERY"] as const) {
      const response = await verifyCode(
        new NextRequest("http://localhost/api/auth/2fa/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ method, code: "123456" }),
        }),
      );
      if (response.status === 200) accepted.push(method);
    }
    const passkey = authenticationAllowed({
      ...guard,
      request: new NextRequest("http://localhost/api/auth/2fa/webauthn/authenticate/options"),
    } as never);
    if (passkey === null && state.hasPasskey) accepted.push("PASSKEY");
    return accepted.sort();
  }

  beforeEach(() => {
    routeMocks.markTwoFactorSessionVerified.mockClear();
    releaseSwitch.on = false;
  });

  // [factor state, module on] -> how a required officer may finish, or null
  // when no challenge is owed at sign-in.
  const EXPECTED: Record<string, { off: Finish[] | null; on: Finish[] | null }> = {
    "authenticator app": { off: ["RECOVERY", "TOTP"], on: ["RECOVERY", "TOTP"] },
    "passkey only": { off: ["PASSKEY"], on: ["PASSKEY"] },
    // Module on, this officer's emailed code stops counting (the plan's
    // called-out change); the passkey and a recovery code still do.
    "emailed code and a passkey": { off: ["PASSKEY", "RECOVERY"], on: ["PASSKEY", "RECOVERY"] },
    "emailed code only": { off: null, on: ["EMAIL", "RECOVERY"] },
    "emailed code only, inside grace": { off: null, on: ["EMAIL", "RECOVERY"] },
    // Nothing enrolled: the gate sends them to enrol, not to verify.
    "no factor": { off: null, on: [] },
  };

  for (const state of FACTORS) {
    for (const moduleOn of [false, true]) {
      it(`${state.name}, module ${moduleOn ? "on" : "off"}: who is challenged, how they finish, and that they get in`, async () => {
        const session = signedIn({ state, who: OFFICER, moduleOn, release: true });
        const expected = EXPECTED[state.name][moduleOn ? "on" : "off"];

        expect(session.owed).toBe(expected !== null);
        if (session.owed) {
          expect(await finishes(session, state)).toEqual(expected);
        }

        // Before finishing, the gate sends them somewhere they may open.
        const first = factorGateRedirect({
          sessionUser: session.sessionUser,
          member: session.member,
          pathname: "/admin",
          callbackPath: "/admin",
          now: NOW,
        });
        if (session.owed) {
          expect(first).toMatch(expected?.length ? /^\/login\/verify\?/ : /^\/login\/enroll\?/);
        }
        if (first !== null) {
          expect(isOfficerEnrolmentPathAllowed(first.split("?")[0], "GET")).toBe(true);
        }

        // After finishing (or with nothing owed), an officer who satisfies the
        // rule, or is still in grace, is let in; anyone else is sent to enrol.
        const after = factorGateRedirect({
          sessionUser: { ...session.sessionUser, twoFactorVerified: true },
          member: session.member,
          pathname: "/admin",
          callbackPath: "/admin",
          now: NOW,
        });
        const inGrace =
          session.claims.officerTwoFactorGraceEndsAt !== null &&
          session.claims.officerTwoFactorGraceEndsAt > NOW.getTime();
        expect(after).toBe(
          session.claims.twoFactorSatisfiesOfficer || inGrace
            ? null
            : "/login/enroll?callbackUrl=%2Fadmin",
        );
      });
    }
  }

  it("never lets an emailed code finish an officer's challenge, and never counts it as a miss", async () => {
    const state = FACTORS.find((entry) => entry.name === "emailed code and a passkey")!;
    const session = signedIn({ state, who: OFFICER, moduleOn: false, release: true });
    routeMocks.session = { ok: true, session: { user: session.sessionUser }, member: session.member };
    const response = await verifyCode(
      new NextRequest("http://localhost/api/auth/2fa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method: "EMAIL", code: "123456" }),
      }),
    );
    expect(response.status).toBe(403);
    expect(routeMocks.markTwoFactorSessionVerified).not.toHaveBeenCalled();
  });

  for (const who of [MEMBER, KIOSK]) {
    it(`does not challenge a ${who.label} with the module off, whatever they hold`, () => {
      for (const state of FACTORS) {
        expect(signedIn({ state, who, moduleOn: false, release: true }).owed).toBe(false);
      }
    });
  }

  it("a module-on club challenges the same people with officer sign-in off and on", () => {
    for (const who of [OFFICER, MEMBER, KIOSK]) {
      for (const state of FACTORS) {
        const off = signedIn({ state, who, moduleOn: true, release: false });
        const on = signedIn({ state, who, moduleOn: true, release: true });
        expect(on.owed).toBe(off.owed);
      }
    }
  });

  // A new factor waits for the sign-in challenge only when the member already
  // holds one that answers it; that member can always finish with it. A
  // member with nothing enrolled is never held back, so enrolment stays their
  // way in.
  it("holds enrolment back only from someone who can finish the challenge", async () => {
    for (const who of [OFFICER, MEMBER, KIOSK]) {
      for (const state of FACTORS) {
        for (const moduleOn of [false, true]) {
          for (const release of [false, true]) {
            const session = signedIn({ state, who, moduleOn, release });
            const factors = {
              twoFactorEnabled: state.twoFactorEnabled,
              hasPasskey: state.hasPasskey,
            };
            const waits = enrolmentWaitsForSignInChallenge({ ...session.sessionUser, ...factors });
            const label = `${who.label}, ${state.name}, module ${moduleOn}, release ${release}`;
            expect(waits, label).toBe(session.owed && isSecondFactorEnrolled(state));
            if (waits) {
              expect((await finishes(session, state)).length, label).toBeGreaterThan(0);
            }
            expect(
              enrolmentWaitsForSignInChallenge({
                ...session.sessionUser,
                ...factors,
                twoFactorVerified: true,
              }),
              label,
            ).toBe(false);
          }
        }
      }
    }
  });

  // Owner decision, 30 Nov 2026 (#4620). The rule above holds a member who
  // has lost their only factor at the challenge: they cannot finish it and
  // may not add another. Wherever that can happen the Full Admin reset is
  // open (the operator command asks the same rule), module on with officer
  // sign-in still off included. After it they hold nothing, so nothing holds
  // enrolment back and they set a factor up again.
  it("gives anyone who can be held at a challenge an admin reset, and enrolment after it", () => {
    let heldUnderModuleAlone = 0;
    for (const who of [OFFICER, MEMBER]) {
      for (const state of FACTORS) {
        for (const moduleOn of [false, true]) {
          for (const release of [false, true]) {
            releaseSwitch.on = release;
            const label = `${who.label}, ${state.name}, module ${moduleOn}, release ${release}`;
            const before = signedIn({ state, who, moduleOn, release });
            const held = enrolmentWaitsForSignInChallenge({
              ...before.sessionUser,
              twoFactorEnabled: state.twoFactorEnabled,
              hasPasskey: state.hasPasskey,
            });
            if (held) expect(factorResetAvailable(moduleOn), label).toBe(true);
            if (held && moduleOn && !release) heldUnderModuleAlone += 1;
            // Never open where nobody is made to hold a factor.
            expect(factorResetAvailable(moduleOn), label).toBe(moduleOn || release);

            const cleared: FactorState = {
              name: "after the reset",
              twoFactorEnabled: false,
              twoFactorMethod: null,
              hasPasskey: false,
              graceStartedAt: state.graceStartedAt,
              factorsResetAt: NOW,
            };
            const after = signedIn({ state: cleared, who, moduleOn, release });
            expect(
              enrolmentWaitsForSignInChallenge({
                ...after.sessionUser,
                twoFactorEnabled: false,
                hasPasskey: false,
              }),
              label,
            ).toBe(false);
            // Whoever must hold a factor may set one up again. Anyone else
            // is not asked to, exactly as before the reset.
            if (moduleOn || after.claims.officerTwoFactorRequired) {
              expect(
                authenticatorEnrolmentBlock({
                  twoFactorRequired: moduleOn,
                  twoFactorVerified: after.sessionUser.twoFactorVerified,
                  officerTwoFactorRequired: after.claims.officerTwoFactorRequired,
                  twoFactorSatisfiesOfficer: after.claims.twoFactorSatisfiesOfficer,
                  twoFactorEnabled: false,
                  twoFactorMethod: null,
                }),
                label,
              ).toBeNull();
            }
            if (moduleOn) {
              expect(
                factorGateRedirect({
                  sessionUser: after.sessionUser,
                  member: { twoFactorEnabled: false, forcePasswordChange: false },
                  pathname: "/admin",
                  callbackPath: "/admin",
                  now: NOW,
                }),
                label,
              ).toMatch(/^\/login\/enroll\?/);
            }
          }
        }
      }
    }
    // Not vacuous: the module alone does hold people, a passkey-only member
    // among them, and those are the cases the decision opened the reset for.
    expect(heldUnderModuleAlone).toBeGreaterThan(0);
  });

  it("is inert while officer sign-in is switched off: the module alone decides", () => {
    for (const state of FACTORS) {
      for (const moduleOn of [false, true]) {
        const session = signedIn({ state, who: OFFICER, moduleOn, release: false });
        expect(session.claims.officerSignInChallenge).toBe(false);
        expect(session.owed).toBe(moduleOn);
      }
    }
  });
});

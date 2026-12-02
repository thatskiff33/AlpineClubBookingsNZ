import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const officerSignIn = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/officer-sign-in-switch", () => ({
  get OFFICER_SIGN_IN_ENFORCED() {
    return officerSignIn.on;
  },
}));
import {
  buildTwoFactorGatePath,
  factorGateRedirect,
  isOfficerEnrolmentPathAllowed,
  isOfficerInGrace,
  isOfficerSessionGated,
  isTwoFactorSessionBlocked,
} from "@/lib/two-factor-gate";

describe("two-factor route gate", () => {
  it("blocks sessions that require 2FA but have not verified", () => {
    expect(
      isTwoFactorSessionBlocked({
        sessionUser: {
          twoFactorRequired: true,
          twoFactorVerified: false,
        },
        member: { twoFactorEnabled: true },
      }),
    ).toBe(true);
  });

  it("allows sessions when 2FA is not required or already verified", () => {
    expect(
      isTwoFactorSessionBlocked({
        sessionUser: {
          twoFactorRequired: false,
          twoFactorVerified: false,
        },
        member: { twoFactorEnabled: false },
      }),
    ).toBe(false);

    expect(
      isTwoFactorSessionBlocked({
        sessionUser: {
          twoFactorRequired: true,
          twoFactorVerified: true,
        },
        member: { twoFactorEnabled: true },
      }),
    ).toBe(false);
  });

  // ALP-810 (INV-AUTH-012): an officer's challenge blocks as the module's does.
  it("blocks an officer's unpassed sign-in challenge with the module off", () => {
    const officer = { twoFactorRequired: false, officerSignInChallenge: true };
    expect(
      isTwoFactorSessionBlocked({
        sessionUser: { ...officer, twoFactorVerified: false },
        member: { twoFactorEnabled: true },
      }),
    ).toBe(true);
    expect(
      isTwoFactorSessionBlocked({
        sessionUser: { ...officer, twoFactorVerified: true },
        member: { twoFactorEnabled: true },
      }),
    ).toBe(false);
    expect(
      buildTwoFactorGatePath({
        sessionUser: { ...officer, twoFactorVerified: false, hasPasskey: true },
        member: { twoFactorEnabled: false },
        callbackPath: "/admin",
      }),
    ).toBe("/login/verify?callbackUrl=%2Fadmin");
  });

  it("lets forced-password-change sessions reach the password change path", () => {
    expect(
      isTwoFactorSessionBlocked({
        allowForcePasswordChange: true,
        sessionUser: {
          twoFactorRequired: true,
          twoFactorVerified: false,
        },
        member: {
          forcePasswordChange: true,
          twoFactorEnabled: false,
        },
      }),
    ).toBe(false);
  });

  it("routes unenrolled users to enroll and enrolled users to verify", () => {
    expect(
      buildTwoFactorGatePath({
        sessionUser: { twoFactorEnrolled: false },
        member: { twoFactorEnabled: false },
        callbackPath: "/admin/dashboard",
      }),
    ).toBe("/login/enroll?callbackUrl=%2Fadmin%2Fdashboard");

    expect(
      buildTwoFactorGatePath({
        sessionUser: { twoFactorEnrolled: true },
        member: { twoFactorEnabled: true },
        callbackPath: "/bookings",
      }),
    ).toBe("/login/verify?callbackUrl=%2Fbookings");
  });

  describe("an officer inside grace (#4618, #4620)", () => {
    const now = new Date("2026-07-01T00:00:00.000Z");
    const later = now.getTime() + 60_000;
    const earlier = now.getTime() - 60_000;
    const cases = [
      { name: "required, not satisfied, deadline ahead", user: { officerTwoFactorRequired: true, twoFactorSatisfiesOfficer: false, officerTwoFactorGraceEndsAt: later }, inGrace: true, gated: false },
      { name: "required, not satisfied, deadline passed", user: { officerTwoFactorRequired: true, twoFactorSatisfiesOfficer: false, officerTwoFactorGraceEndsAt: earlier }, inGrace: false, gated: true },
      { name: "required, not satisfied, deadline is this instant", user: { officerTwoFactorRequired: true, twoFactorSatisfiesOfficer: false, officerTwoFactorGraceEndsAt: now.getTime() }, inGrace: false, gated: true },
      { name: "required and satisfied", user: { officerTwoFactorRequired: true, twoFactorSatisfiesOfficer: true, officerTwoFactorGraceEndsAt: null }, inGrace: false, gated: false },
      { name: "required, grace not started", user: { officerTwoFactorRequired: true, twoFactorSatisfiesOfficer: false, officerTwoFactorGraceEndsAt: null }, inGrace: false, gated: false },
      { name: "not required", user: { officerTwoFactorRequired: false, twoFactorSatisfiesOfficer: false, officerTwoFactorGraceEndsAt: later }, inGrace: false, gated: false },
      { name: "no officer claims at all", user: {}, inGrace: false, gated: false },
    ];

    for (const { name, user, inGrace, gated } of cases) {
      it(`${name}: reminded ${inGrace}, stopped ${gated}`, () => {
        expect(isOfficerInGrace(user, now)).toBe(inGrace);
        expect(isOfficerSessionGated(user, now)).toBe(gated);
      });
    }

    it("is never both reminded and stopped, and has no session to read", () => {
      for (const { user } of cases) {
        expect(isOfficerInGrace(user, now) && isOfficerSessionGated(user, now)).toBe(false);
      }
      expect(isOfficerInGrace(null, now)).toBe(false);
    });
  });

  // Enrolment needs a recent proof (INV-AUTH-008), so a session that may
  // enrol may also confirm it's them, with its password if it has no factor.
  describe("the step-up route while an enrolment is owed", () => {
    beforeEach(() => {
      officerSignIn.on = true;
    });
    afterEach(() => {
      officerSignIn.on = false;
    });

    it("keeps the old answer while officer sign-in is off", () => {
      officerSignIn.on = false;
      expect(
        factorGateRedirect({
          sessionUser: { twoFactorRequired: true, twoFactorVerified: false },
          member: { twoFactorEnabled: false },
          pathname: "/api/auth/reauth",
          method: "POST",
        }),
      ).toMatch(/^\/login\/enroll\?/);
    });

    it("is on the gated officer's allowlist for GET and POST only", () => {
      expect(isOfficerEnrolmentPathAllowed("/api/auth/reauth", "GET")).toBe(true);
      expect(isOfficerEnrolmentPathAllowed("/api/auth/reauth", "POST")).toBe(true);
      expect(isOfficerEnrolmentPathAllowed("/api/auth/reauth", "DELETE")).toBe(false);
      expect(isOfficerEnrolmentPathAllowed("/api/auth/reauth", null)).toBe(false);
    });

    it("passes the club-wide gate for a session owed an enrolment", () => {
      const owedEnrolment = { twoFactorRequired: true, twoFactorVerified: false };
      for (const method of ["GET", "POST"]) {
        expect(
          factorGateRedirect({
            sessionUser: owedEnrolment,
            member: { twoFactorEnabled: false },
            pathname: "/api/auth/reauth",
            method,
          }),
        ).toBeNull();
      }
      // Any other path, or no path, still goes to the enrol page.
      expect(
        factorGateRedirect({
          sessionUser: owedEnrolment,
          member: { twoFactorEnabled: false },
          pathname: null,
        }),
      ).toMatch(/^\/login\/enroll\?/);
    });

    it("does not let a session that owes its sign-in challenge step up instead", () => {
      for (const [sessionUser, member] of [
        [{ twoFactorRequired: true, twoFactorVerified: false }, { twoFactorEnabled: true }],
        [{ twoFactorRequired: true, twoFactorVerified: false, hasPasskey: true }, { twoFactorEnabled: false }],
      ] as const) {
        expect(
          factorGateRedirect({ sessionUser, member, pathname: "/api/auth/reauth", method: "POST" }),
        ).toMatch(/^\/login\/verify\?/);
      }
    });
  });
});

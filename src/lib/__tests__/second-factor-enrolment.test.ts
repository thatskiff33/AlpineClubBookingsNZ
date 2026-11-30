import { describe, expect, it } from "vitest";

import { enrolmentWaitsForSignInChallenge } from "@/lib/officer-two-factor-claims";
import {
  isSecondFactorEnrolled,
  officerSignInChallengePending,
  satisfiesOfficerSecondFactor,
} from "@/lib/second-factor-enrolment";
import { buildTwoFactorGatePath } from "@/lib/two-factor-gate";

describe("second-factor enrolment (#4617)", () => {
  it("is enrolled when any of the flag, a passkey or the session says so", () => {
    expect(
      isSecondFactorEnrolled({
        twoFactorEnabled: false,
        hasPasskey: false,
        sessionEnrolled: false,
      }),
    ).toBe(false);
    expect(isSecondFactorEnrolled({ twoFactorEnabled: true })).toBe(true);
    expect(isSecondFactorEnrolled({ hasPasskey: true })).toBe(true);
    expect(isSecondFactorEnrolled({ sessionEnrolled: true })).toBe(true);
  });

  it("accepts a passkey or an authenticator app, and never email, as an officer factor", () => {
    expect(satisfiesOfficerSecondFactor({ hasPasskey: true })).toBe(true);
    expect(
      satisfiesOfficerSecondFactor({
        twoFactorEnabled: true,
        twoFactorMethod: "TOTP",
      }),
    ).toBe(true);
    expect(
      satisfiesOfficerSecondFactor({
        twoFactorEnabled: true,
        twoFactorMethod: "EMAIL",
      }),
    ).toBe(false);
    expect(
      satisfiesOfficerSecondFactor({
        twoFactorEnabled: false,
        twoFactorMethod: "EMAIL",
        hasPasskey: false,
      }),
    ).toBe(false);
  });

  it("sends a passkey-only member to verify; the flag alone would send them to enrol", () => {
    const passkeyOnly = {
      twoFactorEnabled: false,
      hasPasskey: true,
      sessionEnrolled: false,
    };
    expect(isSecondFactorEnrolled(passkeyOnly)).toBe(true);
    // The predicate this change replaces: the flag, and nothing else.
    const flagAlone = passkeyOnly.twoFactorEnabled ? "/login/verify" : "/login/enroll";
    expect(flagAlone).toBe("/login/enroll");
    expect(
      buildTwoFactorGatePath({
        sessionUser: { twoFactorEnrolled: false, hasPasskey: true },
        member: { twoFactorEnabled: false },
        callbackPath: "/dashboard",
      }),
    ).toBe("/login/verify?callbackUrl=%2Fdashboard");
  });
});

describe("an open sign-in challenge (ALP-810)", () => {
  it("is pending for an officer only until the challenge is verified", () => {
    expect(
      officerSignInChallengePending({ officerSignInChallenge: true, twoFactorVerified: false }),
    ).toBe(true);
    expect(
      officerSignInChallengePending({ officerSignInChallenge: true, twoFactorVerified: true }),
    ).toBe(false);
    expect(
      officerSignInChallengePending({ officerSignInChallenge: false, twoFactorVerified: false }),
    ).toBe(false);
  });

  it("holds enrolment back only while a challenge is owed, unpassed, and a factor is held", () => {
    const moduleOn = { twoFactorRequired: true, twoFactorVerified: false };
    // A factor already held: a passkey, or an app or emailed code.
    expect(enrolmentWaitsForSignInChallenge({ ...moduleOn, hasPasskey: true })).toBe(true);
    expect(enrolmentWaitsForSignInChallenge({ ...moduleOn, twoFactorEnabled: true })).toBe(true);
    // No factor yet: enrolment is how the member gets one.
    expect(
      enrolmentWaitsForSignInChallenge({ ...moduleOn, twoFactorEnabled: false, hasPasskey: false }),
    ).toBe(false);
    // Challenge passed, or none owed.
    expect(
      enrolmentWaitsForSignInChallenge({ ...moduleOn, twoFactorVerified: true, hasPasskey: true }),
    ).toBe(false);
    expect(
      enrolmentWaitsForSignInChallenge({ twoFactorRequired: false, hasPasskey: true }),
    ).toBe(false);
    // A required officer's claim already proves an app or passkey, module off.
    expect(
      enrolmentWaitsForSignInChallenge({ twoFactorRequired: false, officerSignInChallenge: true }),
    ).toBe(true);
    expect(
      enrolmentWaitsForSignInChallenge({
        twoFactorRequired: false,
        officerSignInChallenge: true,
        twoFactorVerified: true,
      }),
    ).toBe(false);
  });
});

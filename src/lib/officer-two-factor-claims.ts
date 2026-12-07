/**
 * The officer claims a session refresh stamps (#4618, ALP-810).
 *
 * Pure: the refresh, the report and the tests all call this. Production
 * passes `OFFICER_SIGN_IN_ENFORCED`. `twoFactorRequired` (the
 * club-wide module) is not decided here.
 */

import {
  isOfficerTwoFactorRequired,
  isSecondFactorEnrolled,
  satisfiesOfficerSecondFactor,
  type OfficerTwoFactorAssignment,
} from "@/lib/second-factor-enrolment";
import type { ClubTimeZone } from "@/lib/club-time";
import type { TwoFactorChallengeProof } from "@/lib/two-factor";
import {
  officerGraceClosedByReset,
  officerGraceHasEnded,
  officerTwoFactorGraceEnd,
} from "@/lib/officer-two-factor-grace";

export type OfficerTwoFactorClaims = {
  officerTwoFactorRequired: boolean;
  twoFactorSatisfiesOfficer: boolean;
  /**
   * A required officer who has an authenticator app or a passkey owes it at
   * every sign-in, module on or off (INV-AUTH-012). An emailed code never
   * completes this challenge.
   */
  officerSignInChallenge: boolean;
  /** Epoch milliseconds, or null when they are not required or they already satisfy. */
  officerTwoFactorGraceEndsAt: number | null;
  /** A guarded set-if-null write is still needed. */
  shouldStampGrace: boolean;
};

export function buildOfficerTwoFactorClaims(input: {
  releaseEnabled: boolean;
  policyEnabled: boolean;
  graceDays: number;
  kiosk: boolean;
  canLogin?: boolean | null;
  assignments: ReadonlyArray<OfficerTwoFactorAssignment>;
  twoFactorEnabled?: boolean | null;
  twoFactorMethod?: string | null;
  hasPasskey?: boolean | null;
  graceStartedAt: Date | null;
  factorsResetAt: Date | null;
  zone: ClubTimeZone | null;
  now: Date;
}): OfficerTwoFactorClaims {
  const officerTwoFactorRequired = isOfficerTwoFactorRequired({
    releaseEnabled: input.releaseEnabled,
    policyEnabled: input.policyEnabled,
    kiosk: input.kiosk,
    canLogin: input.canLogin,
    assignments: input.assignments,
  });
  const twoFactorSatisfiesOfficer = satisfiesOfficerSecondFactor({
    twoFactorEnabled: input.twoFactorEnabled,
    twoFactorMethod: input.twoFactorMethod,
    hasPasskey: input.hasPasskey,
  });
  const officerSignInChallenge = officerTwoFactorRequired && twoFactorSatisfiesOfficer;
  if (!officerTwoFactorRequired || twoFactorSatisfiesOfficer) {
    return {
      officerTwoFactorRequired,
      twoFactorSatisfiesOfficer,
      officerSignInChallenge,
      officerTwoFactorGraceEndsAt: null,
      shouldStampGrace: false,
    };
  }

  const closedByReset = officerGraceClosedByReset({
    graceStartedAt: input.graceStartedAt,
    factorsResetAt: input.factorsResetAt,
  });
  if (closedByReset && input.factorsResetAt) {
    return {
      officerTwoFactorRequired,
      twoFactorSatisfiesOfficer,
      officerSignInChallenge,
      officerTwoFactorGraceEndsAt: input.factorsResetAt.getTime(),
      shouldStampGrace: false,
    };
  }

  if (!(input.graceStartedAt instanceof Date)) {
    return {
      officerTwoFactorRequired,
      twoFactorSatisfiesOfficer,
      officerSignInChallenge,
      officerTwoFactorGraceEndsAt: null,
      shouldStampGrace: true,
    };
  }

  if (!input.zone) {
    return {
      officerTwoFactorRequired,
      twoFactorSatisfiesOfficer,
      officerSignInChallenge,
      officerTwoFactorGraceEndsAt: null,
      shouldStampGrace: false,
    };
  }

  const end = officerTwoFactorGraceEnd({
    startedAt: input.graceStartedAt,
    graceDays: input.graceDays,
    zone: input.zone,
  });
  // Zero days ends at the stamp. The refresh that wrote it is already gated,
  // even if the database clock is a few milliseconds ahead of this process.
  const endsAt =
    input.graceDays <= 0
      ? Math.min(end.getTime(), input.now.getTime())
      : end.getTime();
  return {
    officerTwoFactorRequired,
    twoFactorSatisfiesOfficer,
    officerSignInChallenge,
    officerTwoFactorGraceEndsAt: endsAt,
    shouldStampGrace: false,
  };
}

export function officerClaimsAreGated(
  claims: Pick<
    OfficerTwoFactorClaims,
    "officerTwoFactorRequired" | "twoFactorSatisfiesOfficer" | "officerTwoFactorGraceEndsAt"
  >,
  now: Date,
): boolean {
  if (!claims.officerTwoFactorRequired || claims.twoFactorSatisfiesOfficer) return false;
  if (claims.officerTwoFactorGraceEndsAt == null) return false;
  return officerGraceHasEnded(now, new Date(claims.officerTwoFactorGraceEndsAt));
}

/**
 * Whether this session owes a second step at sign-in (ALP-810, INV-AUTH-012):
 * the club-wide module, or a required officer who has an app or a passkey.
 * Every "is a challenge owed" reader asks this, never `twoFactorRequired`
 * alone, which stays the module's own answer.
 */
export function signInChallengeOwed(user: {
  twoFactorRequired?: boolean | null;
  officerSignInChallenge?: boolean | null;
}): boolean {
  return user.twoFactorRequired === true || user.officerSignInChallenge === true;
}

/**
 * The session challenges that answer a required officer's challenge: their
 * app (including the code that sets one up), their passkey, or a recovery
 * code standing in for a lost one. An emailed code never does (INV-AUTH-012).
 */
const OFFICER_CHALLENGE_KINDS = [
  "TOTP",
  "TOTP_ENROLMENT",
  "PASSKEY",
  "RECOVERY",
] as const satisfies readonly TwoFactorChallengeProof[];

/**
 * Whether a challenge this session passed earlier still stands at a refresh
 * (#4620, INV-AUTH-012). The officer challenge can start mid-session: when
 * officer sign-in is switched on, or a member becomes a required officer. A
 * session that passed only the module's challenge with an emailed code, or
 * before the session recorded which challenge it passed, has not answered
 * it, so the refresh asks again rather than carrying the old pass forward.
 * An AI app connection has no kind: it carries `officerChallengeAnswered`,
 * recorded from the approving session (`McpGrant`).
 */
export function passedChallengeStillStands(input: {
  officerSignInChallenge?: boolean | null;
  twoFactorChallengeKind?: unknown;
  officerChallengeAnswered?: unknown;
}): boolean {
  if (input.officerSignInChallenge !== true) return true;
  if (input.officerChallengeAnswered === true) return true;
  return (OFFICER_CHALLENGE_KINDS as readonly unknown[]).includes(input.twoFactorChallengeKind);
}

/**
 * Whether a new sign-in factor must wait until this session has passed its
 * sign-in challenge (ALP-810, INV-AUTH-012). True when a challenge is owed
 * and not yet passed and the member already holds a factor that can answer
 * it: for a required officer their app or passkey, for anyone else under the
 * module any enrolled factor. A member with no factor yet may still enrol,
 * which is how they first get one. Enrolling a factor marks the session
 * verified, so without this a password alone would stand in for the factor
 * the member already has.
 */
export function enrolmentWaitsForSignInChallenge(input: {
  twoFactorRequired?: boolean | null;
  officerSignInChallenge?: boolean | null;
  twoFactorVerified?: boolean | null;
  twoFactorEnabled?: boolean | null;
  hasPasskey?: boolean | null;
}): boolean {
  if (!signInChallengeOwed(input) || input.twoFactorVerified === true) return false;
  return (
    input.officerSignInChallenge === true ||
    isSecondFactorEnrolled({
      twoFactorEnabled: input.twoFactorEnabled,
      hasPasskey: input.hasPasskey,
    })
  );
}

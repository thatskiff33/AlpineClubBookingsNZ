/**
 * The one enrolment rule for a second sign-in step (#4617, INV-AUTH-009).
 *
 * `twoFactorEnabled` stays what it was: an authenticator app or an emailed
 * code. A passkey does not set that flag. Callers that used to read the flag
 * alone now call this, so a passkey-only member is enrolled.
 */

/**
 * Where a signed-in member adds or removes a sign-in factor: the Security
 * section of their profile. The path stays on the gated officer's allowlist.
 */
export const PROFILE_SECURITY_HREF = "/profile#security";

/**
 * Said when a key cannot store a discoverable passkey (#4614), whether the
 * browser refuses it or the server does.
 */
export const NON_DISCOVERABLE_PASSKEY_ERROR =
  "That key can't save a passkey for signing in. Try a different device or key.";

/**
 * Said when a sign-in factor may not be enrolled until the session has
 * passed its sign-in challenge (ALP-810).
 */
export const FINISH_SIGN_IN_BEFORE_ENROLMENT_ERROR =
  "Finish signing in before changing your authenticator.";

export function isSecondFactorEnrolled(input: {
  twoFactorEnabled?: boolean | null;
  hasPasskey?: boolean | null;
  sessionEnrolled?: boolean | null;
}): boolean {
  return (
    input.twoFactorEnabled === true ||
    input.hasPasskey === true ||
    input.sessionEnrolled === true
  );
}

/**
 * What may stand as an officer's second factor (#4618, INV-AUTH-012).
 *
 * A stored passkey qualifies. An authenticator app qualifies only while the
 * flag is on and the method is the app. Email never does. This is the only
 * "does this factor count" check.
 */
export function satisfiesOfficerSecondFactor(input: {
  twoFactorEnabled?: boolean | null;
  twoFactorMethod?: string | null;
  hasPasskey?: boolean | null;
}): boolean {
  if (input.hasPasskey === true) return true;
  return input.twoFactorEnabled === true && input.twoFactorMethod === "TOTP";
}

/**
 * One assignment the officer rule reads. `requiresTwoFactor` null is Default.
 * Levels are the role definition's, or the seeded default when the row has
 * no definition yet.
 */
export type OfficerTwoFactorAssignment = {
  role: string | null;
  requiresTwoFactor?: boolean | null;
  financeLevel?: string | null;
  supportLevel?: string | null;
};

/**
 * Whether this member must use an authenticator app or a passkey (#4618).
 *
 * True only when the release is on, the club policy is on, the member is not
 * the lodge kiosk, they can still sign in, and any held role requires it.
 * Full Admin always does, whatever a definition says. Not required drops only
 * that role. The club-wide two-factor module is a separate fact and is not
 * an input here.
 */
export function isOfficerTwoFactorRequired(input: {
  releaseEnabled: boolean;
  policyEnabled: boolean;
  kiosk: boolean;
  canLogin?: boolean | null;
  assignments: ReadonlyArray<OfficerTwoFactorAssignment>;
}): boolean {
  if (!input.releaseEnabled || !input.policyEnabled || input.kiosk) return false;
  if (input.canLogin === false) return false;
  if (input.assignments.some((row) => row.role === "ADMIN")) return true;
  return input.assignments.some(assignmentRequiresOfficerTwoFactor);
}

function assignmentRequiresOfficerTwoFactor(row: OfficerTwoFactorAssignment): boolean {
  if (
    row.role === "ADMIN" ||
    row.role === "LODGE" ||
    row.role === "USER" ||
    row.role === "ORG"
  ) {
    return false;
  }
  if (row.requiresTwoFactor === false) return false;
  if (row.requiresTwoFactor === true) return true;
  return row.financeLevel === "EDIT" || row.supportLevel === "EDIT";
}

/**
 * A required officer may start authenticator-app enrolment from profile even
 * when the club-wide module is off. Someone already on the app may not start
 * it again. The module challenge, when one is still owed, is a separate gate.
 */
export function officerMayEnrolAuthenticatorApp(user: {
  officerTwoFactorRequired?: boolean | null;
  twoFactorSatisfiesOfficer?: boolean | null;
  twoFactorEnabled?: boolean | null;
  twoFactorMethod?: string | null;
}): boolean {
  if (user.officerTwoFactorRequired !== true) return false;
  if (user.twoFactorSatisfiesOfficer === true) return false;
  // Already on the authenticator app. Email may be replaced; a switched-off
  // app (method stored, flag off) may be enrolled again.
  return !(user.twoFactorEnabled === true && user.twoFactorMethod === "TOTP");
}

/**
 * A required officer's sign-in challenge is still open (ALP-810,
 * INV-AUTH-012). Only their app, passkey or a recovery code closes it, so no
 * route may enrol a new factor on this session and mark it verified with
 * that, module on or off.
 */
export function officerSignInChallengePending(user: {
  officerSignInChallenge?: boolean | null;
  twoFactorVerified?: boolean | null;
}): boolean {
  return user.officerSignInChallenge === true && user.twoFactorVerified !== true;
}

/**
 * Why authenticator-app setup or enrolment must stop, or null when it may
 * proceed. A required officer who is not already on the app proceeds even
 * when the club-wide module is off. Someone already on the app is refused.
 * A member the officer rule does not require keeps today's module answers.
 */
export function authenticatorEnrolmentBlock(input: {
  twoFactorRequired?: boolean | null;
  twoFactorVerified?: boolean | null;
  officerTwoFactorRequired?: boolean | null;
  twoFactorSatisfiesOfficer?: boolean | null;
  officerSignInChallenge?: boolean | null;
  twoFactorEnabled?: boolean | null;
  twoFactorMethod?: string | null;
  /** Setup refuses a session that has already finished the module challenge. */
  refuseVerifiedModuleSession?: boolean;
}): { status: 400 | 403 | 409; error: string } | null {
  // A passkey-only officer under the module would otherwise pass every check
  // below and swap a new app in for the passkey on a password alone.
  if (officerSignInChallengePending(input)) {
    return {
      status: 403,
      error: FINISH_SIGN_IN_BEFORE_ENROLMENT_ERROR,
    };
  }
  if (officerMayEnrolAuthenticatorApp(input)) {
    // An enrolled factor still owed at sign-in must be passed first, or a
    // password alone could replace it (as passkey registration refuses).
    if (
      input.twoFactorRequired === true &&
      input.twoFactorVerified !== true &&
      input.twoFactorEnabled === true
    ) {
      return {
        status: 403,
        error: FINISH_SIGN_IN_BEFORE_ENROLMENT_ERROR,
      };
    }
    return null;
  }
  if (input.twoFactorRequired !== true) {
    if (
      input.officerTwoFactorRequired === true &&
      input.twoFactorEnabled === true &&
      input.twoFactorMethod === "TOTP"
    ) {
      return {
        status: 409,
        error: "Two-factor authentication is already enrolled",
      };
    }
    return {
      status: 400,
      error: "Two-factor authentication is not required",
    };
  }
  if (input.refuseVerifiedModuleSession && input.twoFactorVerified === true) {
    return {
      status: 400,
      error: "Two-factor authentication is already verified",
    };
  }
  if (input.twoFactorEnabled === true) {
    return {
      status: 409,
      error: "Two-factor authentication is already enrolled",
    };
  }
  return null;
}

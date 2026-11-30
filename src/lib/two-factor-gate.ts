import { getSafeInternalReturnPath } from "@/lib/internal-return-path";
import { officerClaimsAreGated, signInChallengeOwed } from "@/lib/officer-two-factor-claims";
import { OFFICER_SIGN_IN_ENFORCED } from "@/lib/officer-sign-in-switch";
import { REAUTH_ROUTE_PATH } from "@/lib/recent-auth";
import { isSecondFactorEnrolled } from "@/lib/second-factor-enrolment";

export type TwoFactorSessionUser = {
  id?: string | null;
  twoFactorRequired?: boolean;
  twoFactorVerified?: boolean;
  twoFactorEnrolled?: boolean;
  hasPasskey?: boolean;
  /** Officer rule (#4618). Independent of the club-wide module flag. */
  officerTwoFactorRequired?: boolean;
  twoFactorSatisfiesOfficer?: boolean;
  /** Epoch ms. Null when they are not required or they already satisfy. */
  officerTwoFactorGraceEndsAt?: number | null;
  /** A required officer's app or passkey is owed at sign-in (ALP-810). */
  officerSignInChallenge?: boolean;
};

export type TwoFactorGateMember = {
  forcePasswordChange?: boolean | null;
  twoFactorEnabled?: boolean | null;
};

/**
 * A forced password change comes first (#4620): enrolment refuses until it is
 * done, so neither gate may refuse the route that makes the change.
 */
function isForcedPasswordChangeFirst(params: {
  member?: TwoFactorGateMember | null;
  allowForcePasswordChange?: boolean;
}): boolean {
  return params.allowForcePasswordChange === true && params.member?.forcePasswordChange === true;
}

export function isTwoFactorSessionBlocked(params: {
  sessionUser?: TwoFactorSessionUser | null;
  member?: TwoFactorGateMember | null;
  allowForcePasswordChange?: boolean;
}) {
  const { sessionUser } = params;

  if (!sessionUser || !signInChallengeOwed(sessionUser) || sessionUser.twoFactorVerified) {
    return false;
  }

  return !isForcedPasswordChangeFirst(params);
}

export function buildTwoFactorGatePath(params: {
  sessionUser?: TwoFactorSessionUser | null;
  member?: TwoFactorGateMember | null;
  callbackPath?: string | null;
}) {
  const callbackUrl = getSafeInternalReturnPath(params.callbackPath) ?? "/dashboard";
  const enrolled = isSecondFactorEnrolled({
    twoFactorEnabled: params.member?.twoFactorEnabled,
    hasPasskey: params.sessionUser?.hasPasskey,
    sessionEnrolled: params.sessionUser?.twoFactorEnrolled,
  });
  const destination = enrolled ? "/login/verify" : "/login/enroll";
  const query = new URLSearchParams({ callbackUrl });
  return `${destination}?${query.toString()}`;
}

/**
 * The step-up route ("Confirm it's you") answers GET and POST. Enrolment needs
 * a recent proof (INV-AUTH-008), so a session that may enrol may confirm too.
 */
function isStepUpMethod(method: string | null | undefined): boolean {
  const verb = (method ?? "").toUpperCase();
  return verb === "GET" || verb === "POST";
}

/**
 * A session the club-wide module sends to enrol (it holds no factor yet) may
 * still confirm with its password before enrolling. One that owes the
 * challenge for a factor it holds is not: it finishes signing in first.
 * Only while officer sign-in is on: with it off, enrolment asks for no proof,
 * so the gate keeps its old answer.
 */
function isModuleEnrolmentStepUp(params: {
  sessionUser?: TwoFactorSessionUser | null;
  member?: TwoFactorGateMember | null;
  pathname?: string | null;
  method?: string | null;
}): boolean {
  if (!OFFICER_SIGN_IN_ENFORCED) return false;
  const path = params.pathname?.split("?")[0];
  if (path !== REAUTH_ROUTE_PATH || !isStepUpMethod(params.method)) return false;
  return !isSecondFactorEnrolled({
    twoFactorEnabled: params.member?.twoFactorEnabled,
    hasPasskey: params.sessionUser?.hasPasskey,
    sessionEnrolled: params.sessionUser?.twoFactorEnrolled,
  });
}

/**
 * Pages and routes a required officer can still open after grace (#4618).
 * Sign-in assertion routes are not on this list. A sign-in challenge (the
 * module's or an officer's) is a separate gate and is not waived by being
 * listed here.
 */
export function isOfficerEnrolmentPathAllowed(
  pathname: string | null | undefined,
  method?: string | null,
): boolean {
  if (!pathname) return false;
  const path = pathname.split("?")[0] ?? "";
  if (path === "/login/enroll" || path === "/login/verify" || path === "/profile") {
    return true;
  }
  if (path === "/api/auth/signout") {
    return (method ?? "POST").toUpperCase() === "POST";
  }
  if (path === REAUTH_ROUTE_PATH) return isStepUpMethod(method);
  if (path.startsWith("/api/auth/2fa/enroll/")) return true;
  if (path === "/api/auth/2fa/totp/setup" || path === "/api/auth/2fa/status") {
    return true;
  }
  if (
    path === "/api/auth/2fa/webauthn/register/options" ||
    path === "/api/auth/2fa/webauthn/register/verify"
  ) {
    return true;
  }
  return (
    /^\/api\/auth\/2fa\/webauthn\/[^/]+$/.test(path) &&
    (method ?? "").toUpperCase() === "DELETE"
  );
}

/**
 * A required officer who does not satisfy and whose grace has ended (#4618).
 * A null deadline is "not started" and is not a lock-out.
 */
export function isOfficerSessionGated(
  sessionUser: TwoFactorSessionUser | null | undefined,
  now: Date = new Date(),
): boolean {
  return officerClaimsAreGated(
    {
      officerTwoFactorRequired: sessionUser?.officerTwoFactorRequired === true,
      twoFactorSatisfiesOfficer: sessionUser?.twoFactorSatisfiesOfficer === true,
      officerTwoFactorGraceEndsAt: sessionUser?.officerTwoFactorGraceEndsAt ?? null,
    },
    now,
  );
}

/**
 * A required officer who does not satisfy yet and still has grace left: the
 * one who is reminded rather than stopped. Never true together with
 * `isOfficerSessionGated`.
 */
export function isOfficerInGrace(
  sessionUser: TwoFactorSessionUser | null | undefined,
  now: Date = new Date(),
): boolean {
  return (
    sessionUser?.officerTwoFactorRequired === true &&
    sessionUser.twoFactorSatisfiesOfficer !== true &&
    sessionUser.officerTwoFactorGraceEndsAt != null &&
    !isOfficerSessionGated(sessionUser, now)
  );
}

/**
 * After the sign-in challenge is done (or when there is none): a gated
 * officer is blocked everywhere except the enrolment allowlist.
 */
export function isOfficerEnrolmentSessionBlocked(params: {
  sessionUser?: TwoFactorSessionUser | null;
  pathname?: string | null;
  method?: string | null;
  now?: Date;
}): boolean {
  if (!isOfficerSessionGated(params.sessionUser, params.now)) return false;
  return !isOfficerEnrolmentPathAllowed(params.pathname, params.method);
}

/**
 * One answer for every caller of the sign-in challenge: the existing
 * enrol-or-verify redirect, then the officer enrolment gate. Null means the
 * request proceeds. Allowlisted paths proceed through the officer gate; they
 * do not skip a sign-in challenge that is still owed, except the step-up
 * route for a session that is owed an enrolment.
 */
export function factorGateRedirect(params: {
  sessionUser?: TwoFactorSessionUser | null;
  member?: TwoFactorGateMember | null;
  callbackPath?: string | null;
  pathname?: string | null;
  method?: string | null;
  allowForcePasswordChange?: boolean;
  now?: Date;
}): string | null {
  if (isTwoFactorSessionBlocked(params) && !isModuleEnrolmentStepUp(params)) {
    return buildTwoFactorGatePath(params);
  }
  if (
    !isForcedPasswordChangeFirst(params) &&
    isOfficerEnrolmentSessionBlocked({
      sessionUser: params.sessionUser,
      pathname: params.pathname ?? params.callbackPath ?? null,
      method: params.method,
      now: params.now,
    })
  ) {
    const callbackUrl =
      getSafeInternalReturnPath(params.callbackPath ?? params.pathname) ?? "/dashboard";
    const query = new URLSearchParams({ callbackUrl });
    return `/login/enroll?${query.toString()}`;
  }
  return null;
}

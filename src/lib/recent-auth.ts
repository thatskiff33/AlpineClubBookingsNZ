/**
 * How recently a person must have proved who they are (#4616, INV-AUTH-008).
 *
 * One window and one refusal, shared by the server check and the confirm
 * dialog (`INV-SSOT`). Five minutes is a security floor, not a club setting.
 * Nothing here reads the database or the session, so the dialog can import it.
 */

import { satisfiesOfficerSecondFactor } from "@/lib/second-factor-enrolment";

export const RECENT_AUTH_WINDOW_MS = 5 * 60 * 1000;

/** Where the confirm dialog proves the person again. */
export const REAUTH_ROUTE_PATH = "/api/auth/reauth";

/** The refusal `requireRecentAuth` returns and the dialog recognises. */
export const REAUTH_REQUIRED_CODE = "REAUTH_REQUIRED";

/** Factors a step-up proof may use. An emailed code is not one of them. */
export const REAUTH_FACTORS = ["TOTP", "PASSKEY", "PASSWORD"] as const;

export type ReauthFactor = (typeof REAUTH_FACTORS)[number];

/**
 * The step-up factors a member can hold: an authenticator app and a passkey
 * (INV-SSOT, INV-AUTH-008). The one list behind "holds a step-up factor"
 * (`stepUpFactorsHeld`) and "this proof used an existing factor"
 * (`reauthChallengeUsedFactor`). The password is offered only to a member
 * who holds neither.
 */
export const STEP_UP_FACTORS = ["TOTP", "PASSKEY"] as const satisfies readonly ReauthFactor[];

export type StepUpFactor = (typeof STEP_UP_FACTORS)[number];

export function isReauthFactor(value: unknown): value is ReauthFactor {
  return (REAUTH_FACTORS as readonly unknown[]).includes(value);
}

export function isStepUpFactor(value: unknown): value is StepUpFactor {
  return (STEP_UP_FACTORS as readonly unknown[]).includes(value);
}

/**
 * The factor prefixed into a step-up token by `createSessionReauthChallenge`,
 * or null when it has none. A token minted before the prefix (two-minute
 * life) is null, so it never counts as a proof with a factor.
 */
export function sessionReauthChallengeFactor(token: string): ReauthFactor | null {
  const separator = token.indexOf(".");
  if (separator <= 0) return null;
  const prefix = token.slice(0, separator);
  return isReauthFactor(prefix) ? prefix : null;
}

/**
 * Whether a step-up token was minted for an app or passkey proof, so it also
 * writes the factor-proof time that adding a factor reads (#4620 owner
 * decision, INV-AUTH-008). A password step-up never satisfies a factor holder.
 */
export function reauthChallengeUsedFactor(token: string): boolean {
  return isStepUpFactor(sessionReauthChallengeFactor(token));
}

/**
 * Write the proof times after a server-checked proof: the step-up stamp
 * always, `lastFactorProvedAt` only when an existing app or passkey was used.
 */
export function stampProofTimes(
  token: Record<string, unknown>,
  usedFactor: boolean,
): void {
  const provedAt = Date.now();
  token.lastAuthenticatedAt = provedAt;
  if (usedFactor) token.lastFactorProvedAt = provedAt;
}

/** How a sign-in's second step was completed, kept on the session token. */
export type SignInSecondStep = "TOTP" | "PASSKEY" | "EMAIL" | "RECOVERY";

/**
 * Record a sign-in challenge consume on the token (INV-AUTH-008). The kind is
 * the hashed token's prefix, never a client field. Every kind, enrolment codes
 * included, is kept as `twoFactorChallengeKind`, which decides whether the pass
 * answers a required officer's challenge that starts later in the session
 * (`passedChallengeStillStands`, #4620, INV-AUTH-012). An app or passkey writes
 * both proof times. An emailed code writes only `lastEmailCodeProvedAt`, which
 * counts for changing factors only while the member holds no app and no
 * passkey (`enrolmentProofOutcome`), and is never a step-up. A recovery code
 * writes nothing, so it never adds a factor or replaces the codes. Anything
 * else (an enrolment code, an unprefixed token) changes nothing.
 */
export function recordSignInSecondStep(
  token: Record<string, unknown>,
  kind: string | null,
): void {
  token.twoFactorChallengeKind = kind;
  const proof = recentAuthSignInProofFromChallengeKind(kind);
  if (proof === null || !isSignInSecondStep(kind)) return;
  token.signInSecondStep = kind;
  if (recentAuthSignInCounts(proof, false)) stampProofTimes(token, true);
  else if (proof === "email") token.lastEmailCodeProvedAt = Date.now();
}

export function isSignInSecondStep(value: unknown): value is SignInSecondStep {
  return value === "TOTP" || value === "PASSKEY" || value === "EMAIL" || value === "RECOVERY";
}

/** Adding a factor was refused and the confirm dialog cannot help: sign in again. */
export const SIGN_IN_AGAIN_REQUIRED_CODE = "SIGN_IN_AGAIN_REQUIRED";

/**
 * The refusal for a member the confirm dialog cannot help (INV-AUTH-008): one
 * who holds no factor, or whose only factor is an emailed code.
 */
export function enrolmentSignInAgainBody(holdsEmailCode: boolean) {
  return {
    code: SIGN_IN_AGAIN_REQUIRED_CODE,
    error: holdsEmailCode
      ? "To change your sign-in factors, sign out and sign in again with your emailed code, then do it within five minutes. If you can't, ask a club administrator to reset your factors."
      : "To add a sign-in factor, sign out and sign in again, then add it within five minutes.",
  } as const;
}

/**
 * The way back for someone who cannot use the app or passkey the confirm
 * dialog asks for, such as an officer who signed in with a recovery code
 * after losing their app (INV-AUTH-008, #5585 review). Shown in the dialog
 * whenever it offers an app or a passkey.
 */
export const LOST_FACTOR_HELP =
  "Lost your authenticator app or passkey? Ask a Full Admin, or whoever runs your club's site, to reset your factors, then set them up again.";

export function recentAuthRefusalBody() {
  return {
    code: REAUTH_REQUIRED_CODE,
    error: "Confirm it's you before continuing.",
  } as const;
}

/**
 * True when `lastAuthenticatedAt` is a finite epoch millisecond and is not
 * older than the window. Exactly five minutes still passes; one second past
 * it does not. A missing or non-numeric stamp fails closed.
 */
export function isWithinRecentAuthWindow(
  lastAuthenticatedAt: unknown,
  nowMs: number,
): boolean {
  return recentAuthRemainingMs(lastAuthenticatedAt, nowMs) >= 0;
}

/**
 * How much of the window a proof stamped at `lastAuthenticatedAt` has left at
 * `nowMs`: zero at exactly five minutes, negative after. A missing or
 * non-numeric stamp has none (`-Infinity`), so it fails closed. The one
 * computation behind `isWithinRecentAuthWindow` and a route that needs the
 * proof to last a while longer (#5518).
 */
export function recentAuthRemainingMs(lastAuthenticatedAt: unknown, nowMs: number): number {
  if (typeof lastAuthenticatedAt !== "number" || !Number.isFinite(lastAuthenticatedAt)) {
    return Number.NEGATIVE_INFINITY;
  }
  return RECENT_AUTH_WINDOW_MS - (nowMs - lastAuthenticatedAt);
}

/**
 * How a sign-in was proved, from server-side facts only (#4994, INV-AUTH-008).
 * `email` is an emailed code. `recovery` is a recovery code.
 */
export type RecentAuthSignInProof =
  | "password"
  | "TOTP"
  | "passkey"
  | "magic-link"
  | "google"
  | "email"
  | "recovery";

/**
 * Whether this proof starts the five-minute clock.
 *
 * A password counts only when no authenticator factor is still owed. An
 * authenticator-app proof and a passkey always count. An emailed link, Google,
 * an emailed code, and a recovery code never do.
 */
export function recentAuthSignInCounts(
  proof: RecentAuthSignInProof,
  owesAuthenticatorApp: boolean,
): boolean {
  if (proof === "password") return !owesAuthenticatorApp;
  return proof === "TOTP" || proof === "passkey";
}

/**
 * Whether a password sign-in still owes a stronger factor, so it must not
 * start the clock. The club-wide module owes an authenticator app (#4994). A
 * required officer owes an app or a passkey (#4618, INV-AUTH-012), whether or
 * not the module is on. An emailed code is never owed: the password is that
 * sign-in's proof.
 */
export function passwordSignInOwesStrongerFactor(input: {
  moduleRequired: boolean;
  officerRequired: boolean;
  twoFactorEnabled?: boolean | null;
  twoFactorMethod?: string | null;
  hasPasskey?: boolean | null;
}): boolean {
  const hasApp = input.twoFactorEnabled === true && input.twoFactorMethod !== "EMAIL";
  if (input.moduleRequired && hasApp) return true;
  // The officer rule's own "does this factor count" check (INV-SSOT). Being a
  // required officer adds to what the module owes; it never takes away.
  return input.officerRequired && satisfiesOfficerSecondFactor(input);
}

/**
 * The verify-route method prefixed into a two-factor challenge, as a sign-in
 * proof. Anything else, including a token minted with no prefix, is not one.
 * `TOTP_ENROLMENT` and `EMAIL_ENROLMENT` (the codes that set up a new app or
 * emailed code) are deliberately not one: adding a factor never starts the
 * clock (INV-AUTH-008).
 */
export function recentAuthSignInProofFromChallengeKind(
  kind: string | null,
): RecentAuthSignInProof | null {
  if (kind === "TOTP") return "TOTP";
  if (kind === "PASSKEY") return "passkey";
  if (kind === "EMAIL") return "email";
  if (kind === "RECOVERY") return "recovery";
  return null;
}

export function isReauthRequiredPayload(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    "code" in body &&
    (body as { code?: unknown }).code === REAUTH_REQUIRED_CODE
  );
}

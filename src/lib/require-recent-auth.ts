import { NextResponse } from "next/server";

import { OFFICER_SIGN_IN_ENFORCED } from "@/lib/officer-sign-in-switch";
import {
  isWithinRecentAuthWindow,
  recentAuthRefusalBody,
} from "@/lib/recent-auth";

/**
 * The one recent-authentication check (#4616, INV-AUTH-008, INV-AUTH-010).
 *
 * Listed admin routes call it after authorisation and before the body.
 * While officer sign-in is off (#4620 has not flipped the switch) it returns
 * immediately and does not read the session. A caller that is not signed in
 * gets 401. A signed-in caller whose `lastAuthenticatedAt` is missing or
 * older than five minutes gets the typed 403 the confirm dialog recognises.
 * Callers keep using the session from their own authorisation guard.
 * The session reader is loaded only when the check runs, so a route that
 * calls this check does not pull the sign-in stack while the check is off.
 *
 * `whileReleaseOff` is for the lost-factor reset only: that route is open
 * under the club-wide two-factor module before the switch is on
 * (`factorResetAvailable`), and it keeps its fresh proof there.
 */
export async function requireRecentAuth(
  options: { whileReleaseOff?: boolean } = {},
) {
  if (!OFFICER_SIGN_IN_ENFORCED && options.whileReleaseOff !== true) {
    return { ok: true as const };
  }

  const { auth } = await import("@/lib/auth");
  const session = await auth();
  if (!session?.user?.id) {
    return {
      ok: false as const,
      response: NextResponse.json({ error: "Unauthorised" }, { status: 401 }),
    };
  }

  if (!isWithinRecentAuthWindow(session.user.lastAuthenticatedAt, Date.now())) {
    return {
      ok: false as const,
      response: NextResponse.json(recentAuthRefusalBody(), { status: 403 }),
    };
  }

  return { ok: true as const, session };
}

/**
 * Whether a session may add a second factor (#4620 review, INV-AUTH-008).
 *
 * A recent step-up stamp always passes. A member who holds no step-up factor
 * (no authenticator app, no passkey) may instead use a sign-in from the last
 * five minutes, so a passwordless account and an officer whose factors were
 * reset can still enrol. A member who already holds a factor must prove it
 * first: an open session alone never adds one.
 */
export function enrolmentProofSatisfied(input: {
  lastAuthenticatedAt: unknown;
  sessionIssuedAt: unknown;
  holdsStepUpFactor: boolean;
  nowMs: number;
}): boolean {
  if (isWithinRecentAuthWindow(input.lastAuthenticatedAt, input.nowMs)) return true;
  return (
    !input.holdsStepUpFactor &&
    isWithinRecentAuthWindow(input.sessionIssuedAt, input.nowMs)
  );
}

/**
 * The check every route that adds or removes a factor calls, after its own
 * guard and before the body. Off, like `requireRecentAuth`, while officer
 * sign-in is off. The refusal is the same typed 403, so the confirm dialog
 * opens and the request is sent once more. The factor lookup is loaded only
 * when the stamp is stale, and only when the switch is on.
 */
export async function requireEnrolmentProof(
  session: {
    user?: {
      id?: string | null;
      lastAuthenticatedAt?: number | null;
      sessionIssuedAt?: number | null;
    } | null;
  } | null,
  member: {
    id: string;
    twoFactorEnabled: boolean;
    twoFactorMethod: string | null;
    totpSecret: string | null;
  },
): Promise<{ ok: true } | { ok: false; response: NextResponse }> {
  if (!OFFICER_SIGN_IN_ENFORCED) {
    return { ok: true };
  }
  if (!session?.user?.id) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorised" }, { status: 401 }),
    };
  }

  const nowMs = Date.now();
  const { lastAuthenticatedAt, sessionIssuedAt } = session.user;
  if (isWithinRecentAuthWindow(lastAuthenticatedAt, nowMs)) {
    return { ok: true };
  }

  const { memberHasAuthenticatorApp, memberHasPasskey } = await import(
    "@/lib/session-reauth"
  );
  const holdsStepUpFactor =
    memberHasAuthenticatorApp(member) || (await memberHasPasskey(member.id));
  if (
    enrolmentProofSatisfied({ lastAuthenticatedAt, sessionIssuedAt, holdsStepUpFactor, nowMs })
  ) {
    return { ok: true };
  }
  return {
    ok: false,
    response: NextResponse.json(recentAuthRefusalBody(), { status: 403 }),
  };
}

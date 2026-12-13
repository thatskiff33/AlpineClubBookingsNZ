import { NextResponse } from "next/server";

import { OFFICER_SIGN_IN_ENFORCED } from "@/lib/officer-sign-in-switch";
import {
  enrolmentSignInAgainBody,
  isWithinRecentAuthWindow,
  recentAuthRefusalBody,
  recentAuthRemainingMs,
} from "@/lib/recent-auth";

/**
 * The one recent-authentication check (#4616, INV-AUTH-008, INV-AUTH-010).
 *
 * Listed admin routes call it after authorisation and before the body.
 * Officer sign-in is on (#4620); if the switch is rolled back it returns
 * immediately and does not read the session. A caller that is not signed in
 * gets 401. A signed-in caller whose `lastAuthenticatedAt` is missing or
 * older than five minutes gets the typed 403 the confirm dialog recognises.
 * Callers keep using the session from their own authorisation guard.
 * The session reader is loaded only when the check runs, so a route that
 * calls this check does not pull the sign-in stack after a rollback.
 *
 * `whileReleaseOff` is for the lost-factor reset only: that route stays open
 * under the club-wide two-factor module if the switch is rolled back
 * (`factorResetAvailable`), and it keeps its fresh proof there.
 *
 * `minRemainingMs` is for an operation that outlives the request (#5518, the
 * bounce mailbox sign-in, whose callback must also pass this check): a proof
 * with less than that left gets the same typed 403, so the dialog asks for a
 * fresh one before the operation starts. A passing check then also answers
 * `proofEndsAtMs`, when the proof runs out, for the operation to end by.
 */
export async function requireRecentAuth(
  options: { whileReleaseOff?: boolean; minRemainingMs?: number } = {},
) {
  if (!OFFICER_SIGN_IN_ENFORCED && options.whileReleaseOff !== true) {
    return { ok: true as const, proofEndsAtMs: null };
  }

  const { auth } = await import("@/lib/auth");
  const session = await auth();
  if (!session?.user?.id) {
    return {
      ok: false as const,
      response: NextResponse.json({ error: "Unauthorised" }, { status: 401 }),
    };
  }

  const nowMs = Date.now();
  const remainingMs = recentAuthRemainingMs(session.user.lastAuthenticatedAt, nowMs);
  if (remainingMs < 0 || remainingMs < (options.minRemainingMs ?? 0)) {
    return {
      ok: false as const,
      response: NextResponse.json(recentAuthRefusalBody(), { status: 403 }),
    };
  }

  return { ok: true as const, session, proofEndsAtMs: nowMs + remainingMs };
}

/**
 * What adding or removing a factor needs from this session (#4620 owner
 * decision of 1 Dec 2026, lane decisions of 2 Dec 2026, INV-AUTH-008).
 *
 * A recent proof with an app or passkey always passes. A member who holds an
 * app or passkey is otherwise asked to confirm with it, however they signed
 * in. A member whose only factor is an emailed code that sign-in asks for
 * (the club-wide module) passes on an emailed-code sign-in from the last five
 * minutes, and otherwise signs in again with it. A member who holds no factor
 * may use a sign-in from the last five minutes, unless that sign-in's second
 * step was a recovery code. A password confirmation or a recovery code never
 * changes factors for a holder.
 */
export function enrolmentProofOutcome(input: {
  lastFactorProvedAt: unknown;
  lastEmailCodeProvedAt: unknown;
  sessionIssuedAt: unknown;
  signInSecondStep: unknown;
  holdsStepUpFactor: boolean;
  holdsEmailCode: boolean;
  nowMs: number;
}): "ok" | "confirm" | "sign-in-again" {
  if (isWithinRecentAuthWindow(input.lastFactorProvedAt, input.nowMs)) return "ok";
  if (input.holdsStepUpFactor) return "confirm";
  if (input.holdsEmailCode) {
    return isWithinRecentAuthWindow(input.lastEmailCodeProvedAt, input.nowMs)
      ? "ok"
      : "sign-in-again";
  }
  if (input.signInSecondStep === "RECOVERY") return "sign-in-again";
  return isWithinRecentAuthWindow(input.sessionIssuedAt, input.nowMs)
    ? "ok"
    : "sign-in-again";
}

/**
 * An emailed code counts as a held factor when sign-in asks for it, which
 * is under the club-wide two-factor module. With the module off it guards
 * nothing at sign-in, so the member adds a factor as one who holds none.
 */
export function holdsEmailCodeFactor(
  member: { twoFactorEnabled: boolean; twoFactorMethod: string | null },
  moduleRequired: boolean,
): boolean {
  return moduleRequired && member.twoFactorEnabled && member.twoFactorMethod === "EMAIL";
}

/**
 * The check every route that adds or removes a factor calls, after its own
 * guard and before the body. Like `requireRecentAuth`, it does nothing if
 * officer sign-in is rolled back. A member the confirm dialog can help gets
 * the typed 403 it recognises; anyone else is told to sign in again. The
 * factor lookup is loaded only when no recent app or passkey proof is on the
 * session.
 */
export async function requireEnrolmentProof(
  session: {
    user?: {
      id?: string | null;
      lastFactorProvedAt?: number | null;
      lastEmailCodeProvedAt?: number | null;
      sessionIssuedAt?: number | null;
      signInSecondStep?: string | null;
      twoFactorRequired?: boolean | null;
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
  const { lastFactorProvedAt, lastEmailCodeProvedAt, sessionIssuedAt, signInSecondStep } =
    session.user;
  if (isWithinRecentAuthWindow(lastFactorProvedAt, nowMs)) {
    return { ok: true };
  }

  const { stepUpFactorsHeld } = await import("@/lib/session-reauth");
  const holdsEmailCode = holdsEmailCodeFactor(
    member,
    session.user.twoFactorRequired === true,
  );
  const outcome = enrolmentProofOutcome({
    lastFactorProvedAt,
    lastEmailCodeProvedAt,
    sessionIssuedAt,
    signInSecondStep,
    holdsStepUpFactor: (await stepUpFactorsHeld(member)).length > 0,
    holdsEmailCode,
    nowMs,
  });
  if (outcome === "ok") return { ok: true };
  return {
    ok: false,
    response: NextResponse.json(
      outcome === "confirm"
        ? recentAuthRefusalBody()
        : enrolmentSignInAgainBody(holdsEmailCode),
      { status: 403 },
    ),
  };
}

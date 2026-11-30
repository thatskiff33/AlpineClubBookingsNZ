import { NextRequest, NextResponse } from "next/server";

import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import { signInChallengeOwed } from "@/lib/officer-two-factor-claims";
import { requireEnrolmentProof } from "@/lib/require-recent-auth";
import {
  passwordChangeRequiredResponse,
  requireTwoFactorApiSession,
  twoFactorLockoutResponse,
  type TwoFactorApiMember,
  type TwoFactorApiSession,
} from "@/lib/two-factor-api";

export type PasskeyGuard =
  | {
      ok: true;
      request: NextRequest;
      session: NonNullable<TwoFactorApiSession>;
      member: TwoFactorApiMember;
    }
  | { ok: false; response: Response };

/** Same limiter and session load as the authenticator-code verify route. */
export async function guardPasskeyRequest(request: NextRequest): Promise<PasskeyGuard> {
  const rateLimited = await applyRateLimit(rateLimiters.twoFactorVerify, request);
  if (rateLimited) return { ok: false, response: rateLimited };

  const guard = await requireTwoFactorApiSession();
  if (!guard.ok) return { ok: false, response: guard.response };

  return { ok: true, request, session: guard.session, member: guard.member };
}

export function passkeyJsonError(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

/**
 * Adding or removing a passkey. A held factor must be proved first, or a
 * session left open could add its own passkey and pass step-up with it
 * (INV-AUTH-008).
 */
export async function registrationAllowed(guard: Extract<PasskeyGuard, { ok: true }>) {
  if (guard.member.forcePasswordChange) return passwordChangeRequiredResponse();
  const required = signInChallengeOwed(guard.session.user);
  const verified = guard.session.user.twoFactorVerified === true;
  if (required && !verified) {
    return passkeyJsonError(403, "Finish signing in before adding a passkey.");
  }
  const proof = await requireEnrolmentProof(guard.session, guard.member);
  return proof.ok ? null : proof.response;
}

export function authenticationAllowed(guard: Extract<PasskeyGuard, { ok: true }>) {
  if (guard.member.forcePasswordChange) return passwordChangeRequiredResponse();
  const locked = twoFactorLockoutResponse(guard.member);
  if (locked) return locked;
  if (!signInChallengeOwed(guard.session.user) || guard.session.user.twoFactorVerified) {
    return passkeyJsonError(400, "Two-factor authentication is not required");
  }
  return null;
}

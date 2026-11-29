import { NextRequest, NextResponse } from "next/server";
import { sendTwoFactorCodeEmail } from "@/lib/email";
import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import { createTwoFactorEmailCode } from "@/lib/two-factor";
import {
  FINISH_SIGN_IN_BEFORE_ENROLMENT_ERROR,
  officerSignInChallengePending,
} from "@/lib/second-factor-enrolment";
import { enrolmentWaitsForSignInChallenge } from "@/lib/officer-two-factor-claims";
import { memberHasStoredPasskey } from "@/lib/webauthn";
import {
  passwordChangeRequiredResponse,
  requireTwoFactorApiSession,
  twoFactorLockoutResponse,
} from "@/lib/two-factor-api";

export async function POST(request: NextRequest) {
  const rateLimited = await applyRateLimit(rateLimiters.twoFactorVerify, request);
  if (rateLimited) return rateLimited;

  const guard = await requireTwoFactorApiSession();
  if (!guard.ok) return guard.response;

  if (guard.member.forcePasswordChange) {
    return passwordChangeRequiredResponse();
  }

  const locked = twoFactorLockoutResponse(guard.member);
  if (locked) return locked;

  if (!guard.session.user.twoFactorRequired) {
    return NextResponse.json(
      { error: "Two-factor authentication is not required" },
      { status: 400 },
    );
  }

  // ALP-810 (INV-AUTH-012): an emailed code never completes an officer's
  // challenge, so it is neither sent nor enrolled while one is open.
  if (officerSignInChallengePending(guard.session.user)) {
    return NextResponse.json(
      { error: "Use your authenticator app or passkey" },
      { status: 403 },
    );
  }

  if (guard.session.user.twoFactorVerified) {
    return NextResponse.json(
      { error: "Two-factor authentication is already verified" },
      { status: 400 },
    );
  }

  if (
    guard.member.twoFactorEnabled &&
    guard.member.twoFactorMethod !== "EMAIL"
  ) {
    return NextResponse.json(
      { error: "Email codes are not enrolled for this account" },
      { status: 400 },
    );
  }

  // ALP-810 (INV-AUTH-012): with no emailed code enrolled this send starts
  // enrolment. A member who already holds a factor answers the sign-in
  // challenge with it; enrolling another would stand in for it.
  if (
    !guard.member.twoFactorEnabled &&
    enrolmentWaitsForSignInChallenge({
      ...guard.session.user,
      twoFactorEnabled: guard.member.twoFactorEnabled,
      hasPasskey: await memberHasStoredPasskey(guard.member.id),
    })
  ) {
    return NextResponse.json(
      { error: FINISH_SIGN_IN_BEFORE_ENROLMENT_ERROR },
      { status: 403 },
    );
  }

  const { code, expiresAt } = await createTwoFactorEmailCode(guard.member.id);
  await sendTwoFactorCodeEmail({
    email: guard.member.email,
    firstName: guard.member.firstName,
    code,
    expiresAt,
  });

  return NextResponse.json({ ok: true, expiresAt: expiresAt.toISOString() });
}

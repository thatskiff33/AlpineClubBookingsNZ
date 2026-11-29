import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import { getAuditRequestContext } from "@/lib/audit";
import {
  enrollTwoFactor,
  recordTwoFactorFailure,
  verifyTwoFactorEmailCode,
} from "@/lib/two-factor";
import {
  enrolmentSessionIssuedAt,
  factorResetEnrolmentResponse,
  markTwoFactorSessionVerified,
  passwordChangeRequiredResponse,
  requireTwoFactorApiSession,
  twoFactorLockoutResponse,
} from "@/lib/two-factor-api";
import { parseJsonRequestBody } from "@/lib/api-json";
import {
  FINISH_SIGN_IN_BEFORE_ENROLMENT_ERROR,
  officerSignInChallengePending,
} from "@/lib/second-factor-enrolment";
import { enrolmentWaitsForSignInChallenge } from "@/lib/officer-two-factor-claims";
import { memberHasStoredPasskey } from "@/lib/webauthn";

const enrollEmailSchema = z
  .object({
    code: z.string().trim().min(6).max(16),
  })
  .strict();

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

  if (guard.member.twoFactorEnabled) {
    return NextResponse.json(
      { error: "Two-factor authentication is already enrolled" },
      { status: 409 },
    );
  }

  // ALP-810 (INV-AUTH-012): a member who already holds a factor answers the
  // sign-in challenge with it; enrolling another would stand in for it.
  if (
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

  const jsonBody = await parseJsonRequestBody(request, {
    error: "Invalid JSON payload",
  });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;

  const parsed = enrollEmailSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const valid = await verifyTwoFactorEmailCode(
    guard.member.id,
    parsed.data.code,
  );
  if (!valid) {
    await recordTwoFactorFailure(guard.member.id);
    return NextResponse.json({ error: "Invalid code" }, { status: 400 });
  }

  let recoveryCodes: string[];
  try {
    recoveryCodes = await enrollTwoFactor({
      memberId: guard.member.id,
      method: "EMAIL",
      // The member is enrolling their own second factor (#3454).
      actor: { kind: "member", memberId: guard.member.id },
      request: getAuditRequestContext(request),
      sessionIssuedAt: enrolmentSessionIssuedAt(guard.session),
    });
  } catch (error) {
    const reset = factorResetEnrolmentResponse(error);
    if (reset) return reset;
    throw error;
  }
  await markTwoFactorSessionVerified("EMAIL");

  return NextResponse.json({ ok: true, recoveryCodes });
}

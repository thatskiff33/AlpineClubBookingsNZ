import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import { getAuditRequestContext } from "@/lib/audit";
import {
  authenticatorEnrolmentBlock,
  FINISH_SIGN_IN_BEFORE_ENROLMENT_ERROR,
} from "@/lib/second-factor-enrolment";
import { enrolmentWaitsForSignInChallenge } from "@/lib/officer-two-factor-claims";
import { memberHasStoredPasskey } from "@/lib/webauthn";
import {
  enrollTwoFactor,
  recordTwoFactorFailure,
  verifyTotpCode,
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

const enrollTotpSchema = z
  .object({
    secret: z.string().trim().min(16).max(128),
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

  const blocked = authenticatorEnrolmentBlock({
    twoFactorRequired: guard.session.user.twoFactorRequired,
    twoFactorVerified: guard.session.user.twoFactorVerified,
    officerTwoFactorRequired: guard.session.user.officerTwoFactorRequired,
    twoFactorSatisfiesOfficer: guard.session.user.twoFactorSatisfiesOfficer,
    officerSignInChallenge: guard.session.user.officerSignInChallenge,
    twoFactorEnabled: guard.member.twoFactorEnabled,
    twoFactorMethod: guard.member.twoFactorMethod,
  });
  if (blocked) {
    return NextResponse.json({ error: blocked.error }, { status: blocked.status });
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

  const parsed = enrollTotpSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  if (!verifyTotpCode(parsed.data.secret, parsed.data.code)) {
    await recordTwoFactorFailure(guard.member.id);
    return NextResponse.json({ error: "Invalid code" }, { status: 400 });
  }

  let recoveryCodes: string[];
  try {
    recoveryCodes = await enrollTwoFactor({
      memberId: guard.member.id,
      method: "TOTP",
      totpSecret: parsed.data.secret,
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
  await markTwoFactorSessionVerified("TOTP");

  return NextResponse.json({ ok: true, recoveryCodes });
}

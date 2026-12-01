import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import { getAuditRequestContext } from "@/lib/audit";
import { requireEnrolmentProof } from "@/lib/require-recent-auth";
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
import { signInChallengeEnrolmentBlock } from "@/lib/sign-in-challenge-enrolment";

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

  // ALP-810 (INV-AUTH-009): a member who already holds a factor answers the
  // sign-in challenge with it before adding another.
  const signInFirst = await signInChallengeEnrolmentBlock(guard);
  if (signInFirst) return signInFirst;

  if (guard.member.twoFactorEnabled) {
    return NextResponse.json(
      { error: "Two-factor authentication is already enrolled" },
      { status: 409 },
    );
  }

  // Every factor add asks for the same recent proof (INV-AUTH-008), even
  // this one, which needs the inbox and never counts for step-up.
  const proof = await requireEnrolmentProof(guard.session, guard.member);
  if (!proof.ok) return proof.response;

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
  // Adding a factor never starts the clock (INV-AUTH-008), as for an app.
  await markTwoFactorSessionVerified("EMAIL_ENROLMENT");

  return NextResponse.json({ ok: true, recoveryCodes });
}

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import { getAuditRequestContext } from "@/lib/audit";
import { requireEnrolmentProof } from "@/lib/require-recent-auth";
import { authenticatorEnrolmentBlock } from "@/lib/second-factor-enrolment";
import {
  checkCodeAsCountedTry,
  enrollTwoFactor,
  verifyTotpEnrolmentCode,
} from "@/lib/two-factor";
import {
  enrolmentSessionIssuedAt,
  factorResetEnrolmentResponse,
  markTwoFactorSessionVerified,
  passwordChangeRequiredResponse,
  refusedTwoFactorCodeResponse,
  requireTwoFactorApiSession,
  twoFactorLockoutResponse,
} from "@/lib/two-factor-api";
import { parseJsonRequestBody } from "@/lib/api-json";
import { signInChallengeEnrolmentBlock } from "@/lib/sign-in-challenge-enrolment";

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

  // ALP-810 (INV-AUTH-009): a member who already holds a factor answers the
  // sign-in challenge with it before adding another.
  const signInFirst = await signInChallengeEnrolmentBlock(guard);
  if (signInFirst) return signInFirst;

  const blocked = authenticatorEnrolmentBlock({
    twoFactorRequired: guard.session.user.twoFactorRequired,
    twoFactorVerified: guard.session.user.twoFactorVerified,
    officerTwoFactorRequired: guard.session.user.officerTwoFactorRequired,
    twoFactorSatisfiesOfficer: guard.session.user.twoFactorSatisfiesOfficer,
    twoFactorEnabled: guard.member.twoFactorEnabled,
    twoFactorMethod: guard.member.twoFactorMethod,
  });
  if (blocked) {
    return NextResponse.json({ error: blocked.error }, { status: blocked.status });
  }

  const proof = await requireEnrolmentProof(guard.session, guard.member);
  if (!proof.ok) return proof.response;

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

  // The secret is not stored yet, so nothing to claim: the matched step is
  // saved with the secret instead, and the enrolling code then cannot sign in
  // a second time (#5610).
  const tried = await checkCodeAsCountedTry(guard.member.id, async (counted) =>
    verifyTotpEnrolmentCode(counted, parsed.data.secret, parsed.data.code),
  );
  if (!tried.ok) return refusedTwoFactorCodeResponse(tried.lockedUntil);

  let recoveryCodes: string[];
  try {
    recoveryCodes = await enrollTwoFactor({
      memberId: guard.member.id,
      method: "TOTP",
      authenticator: tried.value,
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
  // The enrolment code finishes sign-in but never starts the recent-proof
  // clock (INV-AUTH-008): it proves only that the caller holds the new app.
  await markTwoFactorSessionVerified("TOTP_ENROLMENT");

  return NextResponse.json({ ok: true, recoveryCodes });
}

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import {
  answersOfficerChallenge,
  checkCodeAsCountedTry,
  claimStoredTotpCode,
  consumeRecoveryCode,
  verifyTwoFactorEmailCode,
} from "@/lib/two-factor";
import {
  markTwoFactorSessionVerified,
  passwordChangeRequiredResponse,
  refusedTwoFactorCodeResponse,
  requireTwoFactorApiSession,
  twoFactorLockoutResponse,
} from "@/lib/two-factor-api";
import { parseJsonRequestBody } from "@/lib/api-json";
import { signInChallengeOwed } from "@/lib/officer-two-factor-claims";

const verifySchema = z
  .object({
    method: z.enum(["TOTP", "EMAIL", "RECOVERY"]),
    code: z.string().trim().min(4).max(32),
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

  if (!signInChallengeOwed(guard.session.user)) {
    return NextResponse.json(
      { error: "Two-factor authentication is not required" },
      { status: 400 },
    );
  }

  if (!guard.member.twoFactorEnabled || !guard.member.twoFactorMethod) {
    return NextResponse.json(
      { error: "Two-factor authentication is not enrolled" },
      { status: 409 },
    );
  }

  const jsonBody = await parseJsonRequestBody(request, {
    error: "Invalid JSON payload",
  });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;

  const parsed = verifySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { method, code } = parsed.data;
  // ALP-810 (INV-AUTH-012): an emailed code never completes an officer's
  // challenge, module on or off. Not a failed attempt: nothing was guessed.
  if (
    guard.session.user.officerSignInChallenge === true &&
    !answersOfficerChallenge(method)
  ) {
    return NextResponse.json(
      { error: "Use your authenticator app or passkey" },
      { status: 403 },
    );
  }
  const { twoFactorMethod } = guard.member;

  const tried = await checkCodeAsCountedTry(guard.member.id, async (counted) => {
    if (method === "RECOVERY") return consumeRecoveryCode(counted, code);
    // A method the member does not use still spends the try.
    if (method !== twoFactorMethod) return false;
    // Claims the code's step (#5610): a code already accepted is refused
    // exactly as a wrong one is.
    if (method === "TOTP") return claimStoredTotpCode(counted, code);
    return verifyTwoFactorEmailCode(counted, code);
  });
  if (!tried.ok) return refusedTwoFactorCodeResponse(tried.lockedUntil);

  await markTwoFactorSessionVerified(method);
  return NextResponse.json({ ok: true });
}

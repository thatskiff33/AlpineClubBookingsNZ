import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import {
  answersOfficerChallenge,
  claimStoredTotpCode,
  consumeRecoveryCode,
  recordTwoFactorFailure,
  verifyTwoFactorEmailCode,
} from "@/lib/two-factor";
import {
  markTwoFactorSessionVerified,
  passwordChangeRequiredResponse,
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
  let valid = false;

  if (method === "RECOVERY") {
    valid = await consumeRecoveryCode(guard.member.id, code);
  } else if (method === "TOTP" && guard.member.twoFactorMethod === "TOTP") {
    // Claims the code's step (#5610): a code already accepted is refused below
    // exactly as a wrong one is, counted toward the lockout.
    valid = await claimStoredTotpCode(guard.member.id, code);
  } else if (method === "EMAIL" && guard.member.twoFactorMethod === "EMAIL") {
    valid = await verifyTwoFactorEmailCode(guard.member.id, code);
  }

  if (!valid) {
    // A lock in force once this failure is counted (set by it, or written by
    // another request since the check above, which the claim then refused) is
    // answered as the check above answers a locked member (#5610), as the
    // identity re-check already does.
    const lockedUntil = await recordTwoFactorFailure(guard.member.id);
    const lockedOut = twoFactorLockoutResponse({ ...guard.member, twoFactorLockedUntil: lockedUntil });
    if (lockedOut) return lockedOut;
    return NextResponse.json({ error: "Invalid code" }, { status: 400 });
  }

  await markTwoFactorSessionVerified(method);
  return NextResponse.json({ ok: true });
}

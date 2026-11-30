import { NextResponse } from "next/server";
import { generateTotpEnrollment } from "@/lib/two-factor";
import { requireEnrolmentProof } from "@/lib/require-recent-auth";
import { authenticatorEnrolmentBlock } from "@/lib/second-factor-enrolment";
import {
  passwordChangeRequiredResponse,
  requireTwoFactorApiSession,
  twoFactorLockoutResponse,
} from "@/lib/two-factor-api";
import { signInChallengeEnrolmentBlock } from "@/lib/sign-in-challenge-enrolment";

export async function GET() {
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
    refuseVerifiedModuleSession: true,
  });
  if (blocked) {
    return NextResponse.json({ error: blocked.error }, { status: blocked.status });
  }

  const proof = await requireEnrolmentProof(guard.session, guard.member);
  if (!proof.ok) return proof.response;

  return NextResponse.json(
    generateTotpEnrollment(`${guard.member.email} (${guard.member.firstName})`),
  );
}

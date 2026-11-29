import { NextResponse } from "next/server";
import { generateTotpEnrollment } from "@/lib/two-factor";
import {
  authenticatorEnrolmentBlock,
  FINISH_SIGN_IN_BEFORE_ENROLMENT_ERROR,
} from "@/lib/second-factor-enrolment";
import { enrolmentWaitsForSignInChallenge } from "@/lib/officer-two-factor-claims";
import { memberHasStoredPasskey } from "@/lib/webauthn";
import {
  passwordChangeRequiredResponse,
  requireTwoFactorApiSession,
  twoFactorLockoutResponse,
} from "@/lib/two-factor-api";

export async function GET() {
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
    refuseVerifiedModuleSession: true,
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

  return NextResponse.json(
    generateTotpEnrollment(`${guard.member.email} (${guard.member.firstName})`),
  );
}

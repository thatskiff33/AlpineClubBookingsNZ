/**
 * The one refusal for adding a sign-in factor while the session still owes its
 * sign-in challenge (ALP-810, INV-AUTH-009).
 *
 * The routes that send or enrol an emailed code, or set up or enrol an
 * authenticator app, all ask this. The rule itself is
 * `enrolmentWaitsForSignInChallenge`; this reads the member's stored passkeys
 * for it and builds the answer.
 */

import { NextResponse } from "next/server";

import { enrolmentWaitsForSignInChallenge } from "@/lib/officer-two-factor-claims";
import { FINISH_SIGN_IN_BEFORE_ENROLMENT_ERROR } from "@/lib/second-factor-enrolment";
import { memberHasStoredPasskey } from "@/lib/webauthn";

export async function signInChallengeEnrolmentBlock(guard: {
  session: {
    user: {
      twoFactorRequired?: boolean | null;
      officerSignInChallenge?: boolean | null;
      twoFactorVerified?: boolean | null;
    };
  };
  member: { id: string; twoFactorEnabled: boolean };
}): Promise<NextResponse | null> {
  const waits = (hasPasskey: boolean) =>
    enrolmentWaitsForSignInChallenge({
      twoFactorRequired: guard.session.user.twoFactorRequired,
      officerSignInChallenge: guard.session.user.officerSignInChallenge,
      twoFactorVerified: guard.session.user.twoFactorVerified,
      twoFactorEnabled: guard.member.twoFactorEnabled,
      hasPasskey,
    });
  // A stored passkey can only add a reason to wait. When nothing waits even
  // with one, the lookup is skipped.
  if (!waits(true)) return null;
  if (!waits(await memberHasStoredPasskey(guard.member.id))) return null;
  return NextResponse.json(
    { error: FINISH_SIGN_IN_BEFORE_ENROLMENT_ERROR },
    { status: 403 },
  );
}

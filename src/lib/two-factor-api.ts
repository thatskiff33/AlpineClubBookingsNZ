import { NextResponse } from "next/server";
import { auth, updateSession } from "@/lib/auth";
import { FactorResetBlocksEnrolmentError } from "@/lib/officer-factor-reset";
import { signInChallengeOwed } from "@/lib/officer-two-factor-claims";
import { prisma } from "@/lib/prisma";
import { isSecondFactorEnrolled } from "@/lib/second-factor-enrolment";
import { memberHasStoredPasskey } from "@/lib/webauthn";
import {
  answersOfficerChallenge,
  clearTwoFactorLockout,
  createTwoFactorSessionChallenge,
  getActiveTwoFactorLockout,
  type TwoFactorChallengeProof,
} from "@/lib/two-factor";

const TWO_FACTOR_MEMBER_SELECT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  active: true,
  forcePasswordChange: true,
  twoFactorEnabled: true,
  twoFactorMethod: true,
  totpSecret: true,
  twoFactorFailedAttempts: true,
  twoFactorLockedUntil: true,
} as const;

export type TwoFactorApiMember = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  active: boolean;
  forcePasswordChange: boolean;
  twoFactorEnabled: boolean;
  twoFactorMethod: "TOTP" | "EMAIL" | null;
  totpSecret: string | null;
  twoFactorFailedAttempts: number;
  twoFactorLockedUntil: Date | null;
};

export type TwoFactorApiSession = Awaited<ReturnType<typeof auth>>;

export type TwoFactorApiGuardResult =
  | {
      ok: true;
      session: NonNullable<TwoFactorApiSession>;
      member: TwoFactorApiMember;
    }
  | { ok: false; response: NextResponse };

export async function requireTwoFactorApiSession(): Promise<TwoFactorApiGuardResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorised" }, { status: 401 }),
    };
  }

  const member = await prisma.member.findUnique({
    where: { id: session.user.id },
    select: TWO_FACTOR_MEMBER_SELECT,
  });

  if (!member?.active) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Account is deactivated" },
        { status: 403 },
      ),
    };
  }

  return { ok: true, session, member };
}

export async function markTwoFactorSessionVerified(
  proof: TwoFactorChallengeProof,
) {
  const session = await auth();
  if (!session?.user?.id) {
    return;
  }

  await clearTwoFactorLockout(session.user.id);

  // The session-update trigger is reachable by any authenticated client, so
  // the jwt callback only honours twoFactorVerified when the update carries
  // this single-use, server-minted challenge token. The proof kind is a
  // prefix of that token, inside the hash. No session field carries it.
  // The raw token never leaves the server: it is consumed by the jwt
  // callback inside this same updateSession() call.
  const twoFactorChallengeToken = await createTwoFactorSessionChallenge(
    session.user.id,
    proof,
  );

  await updateSession({
    user: {
      twoFactorVerified: true,
      twoFactorChallengeToken,
    },
    // The extra token field is not part of the public Session shape, so the
    // literal needs an assertion to pass through unstable_update's typing.
  } as unknown as Parameters<typeof updateSession>[0]);
}

/** The session's issue time, for the reset-versus-enrolment check. */
export function enrolmentSessionIssuedAt(session: {
  user?: { sessionIssuedAt?: number | null } | null;
}): Date | null {
  const value = session.user?.sessionIssuedAt;
  return typeof value === "number" && Number.isFinite(value) ? new Date(value) : null;
}

export function factorResetEnrolmentResponse(error: unknown): NextResponse | null {
  if (!(error instanceof FactorResetBlocksEnrolmentError)) return null;
  return NextResponse.json(
    { error: "Sign in again before setting up a second factor." },
    { status: 409 },
  );
}

export function passwordChangeRequiredResponse() {
  return NextResponse.json(
    { error: "Password change required" },
    { status: 403 },
  );
}

export function twoFactorLockoutResponse(member: Pick<TwoFactorApiMember, "twoFactorLockedUntil">) {
  const lockedUntil = getActiveTwoFactorLockout(member);
  if (!lockedUntil) return null;

  return NextResponse.json(
    {
      error: "Too many invalid two-factor attempts",
      lockedUntil: lockedUntil.toISOString(),
    },
    { status: 429 },
  );
}

/**
 * The answer to a two-factor code that was refused or wrong, from the lock
 * `checkCodeAsCountedTry` reports: the lock message while it is in force, else
 * "Invalid code". The one answer for sign-in and both enrolment routes.
 */
export function refusedTwoFactorCodeResponse(lockedUntil: Date | null): NextResponse {
  return (
    twoFactorLockoutResponse({ twoFactorLockedUntil: lockedUntil }) ??
    NextResponse.json({ error: "Invalid code" }, { status: 400 })
  );
}

export async function getTwoFactorStatusPayload(
  session: NonNullable<TwoFactorApiSession>,
  member: TwoFactorApiMember,
) {
  const hasPasskey = await memberHasStoredPasskey(member.id);
  return {
    required: signInChallengeOwed(session.user),
    verified: session.user.twoFactorVerified,
    // False while an officer's challenge is owed and this kind does not answer
    // it. An emailed code does not (ALP-810, INV-AUTH-012).
    emailAccepted:
      session.user.officerSignInChallenge === true
        ? answersOfficerChallenge("EMAIL")
        : true,
    enrolled: isSecondFactorEnrolled({
      twoFactorEnabled: member.twoFactorEnabled,
      hasPasskey,
      sessionEnrolled: session.user.twoFactorEnrolled,
    }),
    hasPasskey,
    method: member.twoFactorMethod,
    email: member.email,
    forcePasswordChange: member.forcePasswordChange,
    lockedUntil: getActiveTwoFactorLockout(member)?.toISOString() ?? null,
  };
}

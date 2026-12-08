/**
 * Discoverable passkey sign-in (#4614, INV-AUTH-016).
 *
 * The sign-in button asks for a passkey without an email. The challenge is
 * stored with no member. After the assertion checks, a one-minute ticket is
 * issued and only its hash is stored. The session is minted from that ticket,
 * not from this check. The challenge readers and the counter compare-and-set
 * stay in webauthn.ts, which already owns registration and the second step.
 */

import type { Prisma } from "@prisma/client";
import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";

import { hashActionToken, isActionTokenFormat, issueActionToken } from "@/lib/action-tokens";
import { MEMBER_ACCESS_ROLE_SELECT } from "@/lib/access-role-definitions";
import { isDeletedAccountRecord } from "@/lib/deleted-account";
import logger from "@/lib/logger";
import { isKioskSessionMember, type AppRole } from "@/lib/member-roles";
import { prisma } from "@/lib/prisma";
import { isPrismaRecordNotFoundError } from "@/lib/prisma-errors";
import { TWO_FACTOR_SESSION_CHALLENGE_TTL_MS } from "@/lib/two-factor";
import { TWO_FACTOR_AUDIT_ACTIONS } from "@/lib/two-factor-audit";
import { webAuthnRelyingParty } from "@/lib/webauthn-relying-party";
import {
  auditPasskey,
  claimWebAuthnCounter,
  readClientChallenge,
  readCredentialId,
} from "@/lib/webauthn";

const PASSKEY_SIGN_IN_TICKET_TTL_MS = 60 * 1000;

export const PASSKEY_SIGN_IN_FAILED = "PASSKEY_SIGN_IN_FAILED";

export type PasskeySignInFailureBody =
  | { error: typeof PASSKEY_SIGN_IN_FAILED }
  | { code: "EMAIL_NOT_VERIFIED" }
  | { code: "PASSWORD_CHANGE_REQUIRED" };

export type PasskeySignInResult =
  | { ok: true; ticket: string }
  | { ok: false; status: 400; body: PasskeySignInFailureBody };

export type PasskeyTicketDecision =
  | {
      ok: true;
      user: {
        id: string;
        email: string;
        name: string;
        role: AppRole;
        forcePasswordChange: boolean;
        isEmailVerified: boolean;
        twoFactorEnabled: boolean;
        twoFactorMethod: "TOTP" | "EMAIL" | null;
      };
    }
  | { ok: false; reason: "rejected" | "EMAIL_NOT_VERIFIED" | "PASSWORD_CHANGE_REQUIRED" };

const PASSKEY_SIGN_IN_MEMBER_SELECT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  role: true,
  active: true,
  canLogin: true,
  deletedAt: true,
  emailVerified: true,
  forcePasswordChange: true,
  twoFactorEnabled: true,
  twoFactorMethod: true,
  financeAccessLevel: true,
  accessRoles: { select: MEMBER_ACCESS_ROLE_SELECT },
} satisfies Prisma.MemberSelect;

type PasskeySignInMember = Prisma.MemberGetPayload<{
  select: typeof PASSKEY_SIGN_IN_MEMBER_SELECT;
}>;

function passkeySignInRefused(): PasskeySignInResult {
  return { ok: false, status: 400, body: { error: PASSKEY_SIGN_IN_FAILED } };
}

/**
 * Before a proof, and for an account that must not sign in, every refusal is
 * the same body. The two named codes are returned only after the assertion
 * has already been checked.
 */
function passkeyAccountRefusal(
  member: PasskeySignInMember | null,
): "rejected" | "EMAIL_NOT_VERIFIED" | "PASSWORD_CHANGE_REQUIRED" | null {
  if (
    !member ||
    !member.active ||
    member.canLogin !== true ||
    isDeletedAccountRecord(member) ||
    isKioskSessionMember(member)
  ) {
    return "rejected";
  }
  if (!member.emailVerified) return "EMAIL_NOT_VERIFIED";
  if (member.forcePasswordChange) return "PASSWORD_CHANGE_REQUIRED";
  return null;
}

/**
 * WebAuthn clone rule. A counter that is not zero must strictly increase.
 * The library applies this before it checks the signature, so this public
 * route applies it only after the signature has been accepted.
 */
function counterWentBackwards(stored: number, reported: number): boolean {
  return (reported > 0 || stored > 0) && reported <= stored;
}

/** A missing handle is accepted. A present one must be this member's id. */
function userHandleMatchesMember(response: unknown, memberId: string): boolean {
  if (typeof response !== "object" || response === null || !("response" in response)) {
    return true;
  }
  const handle = (response as { response?: { userHandle?: unknown } }).response?.userHandle;
  if (handle === undefined || handle === null || handle === "") return true;
  if (typeof handle !== "string" || handle.length > 256) return false;
  return Buffer.from(handle, "base64url").equals(Buffer.from(memberId, "utf8"));
}

async function storeDiscoverableSignInChallenge(challenge: string) {
  const expiresAt = new Date(Date.now() + TWO_FACTOR_SESSION_CHALLENGE_TTL_MS);
  await prisma.$transaction([
    prisma.webAuthnChallenge.deleteMany({
      where: { memberId: null, expiresAt: { lte: new Date() } },
    }),
    prisma.webAuthnChallenge.create({
      data: { memberId: null, challenge, purpose: "authentication", expiresAt },
    }),
  ]);
}

/**
 * Options for the sign-in button. No email, no member read, and no
 * allowCredentials list: the device offers a discoverable passkey.
 */
export async function createPasskeySignInOptions() {
  const { rpID } = webAuthnRelyingParty();
  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: "required",
    timeout: TWO_FACTOR_SESSION_CHALLENGE_TTL_MS,
  });
  await storeDiscoverableSignInChallenge(options.challenge);
  return options;
}

/** One winner of two concurrent presents of a null-member sign-in challenge. */
export async function consumeDiscoverableSignInChallenge(challenge: string): Promise<boolean> {
  const deleted = await prisma.webAuthnChallenge.deleteMany({
    where: {
      challenge,
      memberId: null,
      purpose: "authentication",
      expiresAt: { gt: new Date() },
    },
  });
  return deleted.count === 1;
}

/**
 * Delete one unexpired ticket. The hash is the only stored form. A second
 * present of the same ticket deletes nothing.
 */
export async function claimPasskeySignInTicket(ticket: string): Promise<string | null> {
  const trimmed = ticket.trim();
  if (!isActionTokenFormat(trimmed)) return null;
  const tokenHash = hashActionToken(trimmed);
  const row = await prisma.webAuthnSignInTicket.findUnique({ where: { tokenHash } });
  if (!row || row.expiresAt.getTime() <= Date.now()) return null;
  const deleted = await prisma.webAuthnSignInTicket.deleteMany({
    where: { id: row.id, tokenHash, expiresAt: { gt: new Date() } },
  });
  return deleted.count === 1 ? row.memberId : null;
}

/**
 * Check a discoverable assertion and, only then, issue a ticket. Does not
 * mint a session. A failure returns no ticket.
 */
export async function verifyPasskeySignIn(response: unknown): Promise<PasskeySignInResult> {
  const challenge = readClientChallenge(response);
  if (!challenge || !(await consumeDiscoverableSignInChallenge(challenge))) {
    return passkeySignInRefused();
  }
  const credentialId = readCredentialId(response);
  if (!credentialId) return passkeySignInRefused();
  const stored = await prisma.webAuthnCredential.findUnique({ where: { credentialId } });
  if (!stored) return passkeySignInRefused();

  const { rpID, origin } = webAuthnRelyingParty();
  const actor = { kind: "member" as const, memberId: stored.memberId };
  let verified: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    verified = await verifyAuthenticationResponse({
      response: response as AuthenticationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
      credential: {
        id: stored.credentialId,
        publicKey: new Uint8Array(stored.publicKey),
        // Zero skips the library's pre-signature counter check. The rule
        // runs below, and only once the signature has been accepted, so a
        // guessed credential id cannot write a clone audit.
        counter: 0,
        transports: stored.transports,
      },
    });
  } catch {
    return passkeySignInRefused();
  }
  if (!verified.verified || !userHandleMatchesMember(response, stored.memberId)) {
    return passkeySignInRefused();
  }

  const reportedCounter = verified.authenticationInfo.newCounter;
  if (counterWentBackwards(stored.counter, reportedCounter)) {
    await auditPasskey({
      action: TWO_FACTOR_AUDIT_ACTIONS.passkeyCounterRegressed,
      memberId: stored.memberId,
      actor,
      credentialId: stored.credentialId,
      storedCounter: stored.counter,
      reportedCounter,
    });
    return passkeySignInRefused();
  }

  const advanced = await claimWebAuthnCounter({
    id: stored.id,
    verifiedCounter: stored.counter,
    newCounter: reportedCounter,
  });
  if (!advanced) {
    await auditPasskey({
      action: TWO_FACTOR_AUDIT_ACTIONS.passkeyCounterRegressed,
      memberId: stored.memberId,
      actor,
      credentialId: stored.credentialId,
      storedCounter: stored.counter,
      reportedCounter,
    });
    return passkeySignInRefused();
  }

  const member = await prisma.member.findUnique({
    where: { id: stored.memberId },
    select: PASSKEY_SIGN_IN_MEMBER_SELECT,
  });
  const refusal = passkeyAccountRefusal(member);
  if (!member || refusal === "rejected") return passkeySignInRefused();
  if (refusal === "EMAIL_NOT_VERIFIED" || refusal === "PASSWORD_CHANGE_REQUIRED") {
    return { ok: false, status: 400, body: { code: refusal } };
  }

  const stillHeld = await prisma.webAuthnCredential.findUnique({
    where: { id: stored.id },
    select: { id: true },
  });
  if (!stillHeld) return passkeySignInRefused();

  const issued = issueActionToken();
  const expiresAt = new Date(Date.now() + PASSKEY_SIGN_IN_TICKET_TTL_MS);
  await prisma.$transaction([
    prisma.webAuthnSignInTicket.deleteMany({
      where: { expiresAt: { lte: new Date() } },
    }),
    prisma.webAuthnSignInTicket.create({
      data: { memberId: member.id, tokenHash: issued.tokenHash, expiresAt },
    }),
  ]);
  return { ok: true, ticket: issued.token };
}

/**
 * Spend a ticket and decide whether that member may receive a session.
 * The sign-in provider maps the two named reasons onto its existing errors.
 */
export async function authorizePasskeyTicket(ticket: unknown): Promise<PasskeyTicketDecision> {
  if (typeof ticket !== "string") return { ok: false, reason: "rejected" };
  const memberId = await claimPasskeySignInTicket(ticket);
  if (!memberId) return { ok: false, reason: "rejected" };
  const member = await prisma.member.findUnique({
    where: { id: memberId },
    select: PASSKEY_SIGN_IN_MEMBER_SELECT,
  });
  const refusal = passkeyAccountRefusal(member);
  if (refusal !== null || !member) {
    return { ok: false, reason: refusal ?? "rejected" };
  }
  // A factor reset deletes every passkey. A ticket created in that gap must
  // not mint a session after the keys are gone.
  const passkeys = await prisma.webAuthnCredential.count({
    where: { memberId: member.id },
  });
  if (passkeys === 0) return { ok: false, reason: "rejected" };

  try {
    await prisma.member.update({
      where: { id: member.id },
      data: { lastLoginAt: new Date() },
    });
  } catch (error) {
    if (isPrismaRecordNotFoundError(error)) return { ok: false, reason: "rejected" };
    logger.warn(
      { err: error, memberId: member.id },
      "Failed to update member last login timestamp",
    );
  }

  return {
    ok: true,
    user: {
      id: member.id,
      email: member.email,
      name: `${member.firstName} ${member.lastName}`,
      role: member.role as AppRole,
      forcePasswordChange: member.forcePasswordChange,
      isEmailVerified: member.emailVerified,
      twoFactorEnabled: member.twoFactorEnabled,
      twoFactorMethod: member.twoFactorMethod,
    },
  };
}

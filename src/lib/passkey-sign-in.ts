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
import { lockMemberFactorRow } from "@/lib/officer-factor-reset";
import { prisma } from "@/lib/prisma";
import { issuingPasskeyStillHeld } from "@/lib/session-member-security";
import {
  signInAccountRefusal,
  stampLastLogin,
  toSessionUser,
  type SignInAccountMember,
} from "@/lib/sign-in-account";
import { TWO_FACTOR_SESSION_CHALLENGE_TTL_MS } from "@/lib/two-factor";
import { getActiveTwoFactorLockout } from "@/lib/two-factor-lockout";
import { TWO_FACTOR_AUDIT_ACTIONS } from "@/lib/two-factor-audit";
import { webAuthnRelyingParty } from "@/lib/webauthn-relying-party";
import {
  auditPasskey,
  claimWebAuthnCounter,
  consumeWebAuthnChallenge,
  readClientChallenge,
  readCredentialId,
  storeChallenge,
  webAuthnCounterWentBackwards,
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
  | { ok: true; user: ReturnType<typeof toSessionUser> }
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
  twoFactorLockedUntil: true,
  financeAccessLevel: true,
  accessRoles: { select: MEMBER_ACCESS_ROLE_SELECT },
} satisfies Prisma.MemberSelect;

type PasskeySignInMember = Prisma.MemberGetPayload<{
  select: typeof PASSKEY_SIGN_IN_MEMBER_SELECT;
}> &
  SignInAccountMember;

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
  const refusal = signInAccountRefusal(member, { refuseKiosk: true });
  // A lockout is the same generic refusal as every other account that must
  // not sign in. It is not a distinct code: this route must not say why.
  if (refusal === null && getActiveTwoFactorLockout(member)) return "rejected";
  return refusal;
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
  await storeChallenge(null, options.challenge, "authentication");
  return options;
}

/**
 * True when a passkey sign-in request is from another site. Both routes
 * check this before their address limiter, so a no-cors POST cannot burn a
 * lodge connection's budget. No Origin and no cross-site fetch metadata is
 * allowed through: a same-origin browser POST carries one of them, and a
 * non-browser caller is still counted by the limiter. A failure to read the
 * relying party is refused.
 */
export function passkeySignInRequestIsCrossSite(request: Request): boolean {
  try {
    if (request.headers.get("sec-fetch-site") === "cross-site") return true;
    const origin = request.headers.get("origin");
    if (origin === null || origin === "") return false;
    let presented: string;
    try {
      presented = new URL(origin).origin;
    } catch {
      return true;
    }
    return presented !== webAuthnRelyingParty().origin;
  } catch {
    return true;
  }
}

/**
 * Delete one unexpired ticket. The hash is the only stored form. A second
 * present of the same ticket deletes nothing.
 */
export async function claimPasskeySignInTicket(
  ticket: string,
): Promise<{ memberId: string; credentialId: string } | null> {
  const trimmed = ticket.trim();
  if (!isActionTokenFormat(trimmed)) return null;
  const tokenHash = hashActionToken(trimmed);
  const row = await prisma.webAuthnSignInTicket.findUnique({ where: { tokenHash } });
  if (!row || row.expiresAt.getTime() <= Date.now()) return null;
  const deleted = await prisma.webAuthnSignInTicket.deleteMany({
    where: { id: row.id, tokenHash, expiresAt: { gt: new Date() } },
  });
  return deleted.count === 1
    ? { memberId: row.memberId, credentialId: row.credentialId }
    : null;
}

/**
 * Issue a ticket only while the signing credential still exists. The member
 * factor lock is the same one a reset or a removal holds, so those writers
 * cannot commit between the re-read and the insert. The credential foreign
 * key then cascades the ticket if the row goes afterwards.
 */
export async function issuePasskeySignInTicket(input: {
  memberId: string;
  credentialRowId: string;
}): Promise<string | null> {
  const issued = issueActionToken();
  const expiresAt = new Date(Date.now() + PASSKEY_SIGN_IN_TICKET_TTL_MS);
  return prisma.$transaction(async (tx) => {
    await lockMemberFactorRow(tx, input.memberId);
    const stillHeld = await issuingPasskeyStillHeld(
      input.memberId,
      input.credentialRowId,
      tx,
    );
    if (!stillHeld) return null;
    await tx.webAuthnSignInTicket.deleteMany({
      where: { expiresAt: { lte: new Date() } },
    });
    await tx.webAuthnSignInTicket.create({
      data: {
        memberId: input.memberId,
        credentialId: input.credentialRowId,
        tokenHash: issued.tokenHash,
        expiresAt,
      },
    });
    return issued.token;
  });
}

/**
 * Check a discoverable assertion and, only then, issue a ticket. Does not
 * mint a session. A failure returns no ticket.
 */
export async function verifyPasskeySignIn(response: unknown): Promise<PasskeySignInResult> {
  const challenge = readClientChallenge(response);
  if (!challenge || !(await consumeWebAuthnChallenge(null, challenge, "authentication"))) {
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
  if (webAuthnCounterWentBackwards(stored.counter, reportedCounter)) {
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

  const ticket = await issuePasskeySignInTicket({
    memberId: member.id,
    credentialRowId: stored.id,
  });
  if (!ticket) return passkeySignInRefused();
  return { ok: true, ticket };
}

/**
 * Spend a ticket and decide whether that member may receive a session.
 * The sign-in provider maps the two named reasons onto its existing errors.
 */
export async function authorizePasskeyTicket(ticket: unknown): Promise<PasskeyTicketDecision> {
  if (typeof ticket !== "string") return { ok: false, reason: "rejected" };
  const claimed = await claimPasskeySignInTicket(ticket);
  if (!claimed) return { ok: false, reason: "rejected" };
  if (!(await issuingPasskeyStillHeld(claimed.memberId, claimed.credentialId))) {
    return { ok: false, reason: "rejected" };
  }
  const member = await prisma.member.findUnique({
    where: { id: claimed.memberId },
    select: PASSKEY_SIGN_IN_MEMBER_SELECT,
  });
  const refusal = passkeyAccountRefusal(member);
  if (refusal !== null || !member) {
    return { ok: false, reason: refusal ?? "rejected" };
  }
  if (!(await stampLastLogin(member.id))) return { ok: false, reason: "rejected" };
  return {
    ok: true,
    user: toSessionUser(member, { passkeyCredentialId: claimed.credentialId }),
  };
}

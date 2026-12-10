/**
 * Clearing a member's authenticator, emailed codes and passkeys (#4618).
 *
 * The admin route and the operator command both call this. The row lock is
 * the only lock: one member's credentials, not a cohort or a lodge
 * (INV-LOCK-001). No advisory key is minted (INV-LOCK-002, INV-LOCK-003).
 * The same Member row is the one the former-member anonymiser updates.
 */

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { isKioskSessionMember } from "@/lib/session-idle-expiry";
import { MEMBER_PRIVILEGE_CHECK_SELECT } from "@/lib/access-role-definitions";
import { OFFICER_SIGN_IN_ENFORCED } from "@/lib/officer-sign-in-switch";
import { isMemberOfficerTwoFactorRequired } from "@/lib/second-factor-requirement";
import {
  readTwoFactorClearEvidence,
  recordTwoFactorClear,
  type TwoFactorActor,
  type TwoFactorRequestContext,
} from "@/lib/two-factor-audit";

export class FactorResetBlocksEnrolmentError extends Error {
  constructor() {
    super("A reset of this account is newer than the session trying to enrol");
    this.name = "FactorResetBlocksEnrolmentError";
  }
}

type FactorClient = Prisma.TransactionClient;

/** The one `FOR UPDATE` on the member whose factors are being written. */
export async function lockMemberFactorRow(
  tx: FactorClient,
  memberId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT 1 FROM "Member" WHERE "id" = ${memberId} FOR UPDATE`;
}

/**
 * Refuse an enrolment whose session was issued before a reset. Locks the
 * member and re-reads. A missing issue time fails closed once a reset exists.
 */
export async function assertEnrolmentNotSuperseded(
  tx: FactorClient,
  memberId: string,
  sessionIssuedAt: Date | null,
): Promise<void> {
  await lockMemberFactorRow(tx, memberId);
  const row = await tx.member.findUnique({
    where: { id: memberId },
    select: { factorsResetAt: true },
  });
  if (!row?.factorsResetAt) return;
  if (
    sessionIssuedAt == null ||
    row.factorsResetAt.getTime() > sessionIssuedAt.getTime()
  ) {
    throw new FactorResetBlocksEnrolmentError();
  }
}

export type ClearMemberSecondFactorsResult =
  | { ok: false; reason: "missing" | "kiosk" }
  | {
      ok: true;
      memberId: string;
      email: string;
      firstName: string;
      factorsResetAt: Date;
    };

/**
 * Clear every factor a lost phone could still use, and end the member's
 * sessions, in one transaction. Callers answer 404 or exit unless
 * `factorResetAvailable`. That includes the club-wide module with officer
 * sign-in still off, so the officer rule is read here only once the switch is
 * on. Email is the caller's job, after commit.
 * An empty factor still stamps the reset and the revocation, and still
 * records the audit row. A lost claim writes neither.
 */
export async function clearMemberSecondFactors(params: {
  memberId: string;
  actor: Exclude<TwoFactorActor, { kind: "member" }>;
  request?: TwoFactorRequestContext;
  /**
   * Whether the officer rule has been switched on. Production callers leave
   * it out and get `OFFICER_SIGN_IN_ENFORCED`; the PostgreSQL proof passes it,
   * as the pure officer rules take `releaseEnabled`.
   */
  officerRuleLive?: boolean;
}): Promise<ClearMemberSecondFactorsResult> {
  const officerRuleLive = params.officerRuleLive ?? OFFICER_SIGN_IN_ENFORCED;
  return prisma.$transaction(async (tx) => {
    await lockMemberFactorRow(tx, params.memberId);
    const target = await tx.member.findUnique({
      where: { id: params.memberId },
      select: {
        id: true,
        email: true,
        firstName: true,
        role: true,
        financeAccessLevel: true,
        ...MEMBER_PRIVILEGE_CHECK_SELECT,
      },
    });
    if (!target) return { ok: false as const, reason: "missing" as const };
    if (isKioskSessionMember(target)) {
      return { ok: false as const, reason: "kiosk" as const };
    }

    const before = await readTwoFactorClearEvidence(tx, params.memberId);
    const claimed = await tx.member.updateMany({
      where: { id: params.memberId },
      data: {
        totpSecret: null,
        // Goes with the secret it belongs to (#5610).
        totpLastAcceptedStep: null,
        twoFactorMethod: null,
        twoFactorEnabled: false,
        twoFactorEnrolledAt: null,
        twoFactorFailedAttempts: 0,
        twoFactorLockedUntil: null,
      },
    });
    if (claimed.count !== 1) {
      return { ok: false as const, reason: "missing" as const };
    }

    await tx.twoFactorRecoveryCode.deleteMany({ where: { memberId: params.memberId } });
    await tx.twoFactorEmailCode.deleteMany({ where: { memberId: params.memberId } });
    await tx.twoFactorSessionChallenge.deleteMany({
      where: { memberId: params.memberId },
    });
    await tx.sessionReauthChallenge.deleteMany({
      where: { memberId: params.memberId },
    });
    await tx.webAuthnCredential.deleteMany({ where: { memberId: params.memberId } });
    await tx.webAuthnChallenge.deleteMany({ where: { memberId: params.memberId } });
    await tx.webAuthnSignInTicket.deleteMany({ where: { memberId: params.memberId } });
    // "A reset never starts a new grace period" is about officers. A required
    // officer whose grace never started gets the stamp now, with the same
    // instant as the reset, so grace is closed. A stamp that sits after the
    // reset — grace moved past a reset that was still ahead of the clock — is
    // pulled back to this reset, so a reset that has happened still closes
    // grace. Anyone else keeps their stamp and gets their first grace period
    // when the rule first reaches them. While officer sign-in is off the rule
    // has reached nobody, so a reset made under the club-wide module stamps
    // no grace (INV-AUTH-012).
    const officerRequired =
      officerRuleLive &&
      (await isMemberOfficerTwoFactorRequired(params.memberId, tx));
    // The app's instant, read under the member's lock: these columns hold UTC
    // without a zone, and the database's NOW() is written in its own time zone
    // (Pacific/Auckland in the shipped compose file), which would put the
    // reset 12 to 13 hours ahead and refuse every new session until then (#4620).
    const resetAt = new Date();
    await tx.$executeRaw`
      UPDATE "Member"
      SET "factorsResetAt" = ${resetAt},
          "sessionsRevokedAt" = ${resetAt},
          "twoFactorGraceStartedAt" = CASE
            WHEN ${officerRequired} THEN LEAST(COALESCE("twoFactorGraceStartedAt", ${resetAt}), ${resetAt})
            ELSE "twoFactorGraceStartedAt"
          END
      WHERE "id" = ${params.memberId}
    `;
    await recordTwoFactorClear(tx, {
      before,
      actor: params.actor,
      subjectMemberId: params.memberId,
      request: params.request,
      recordWhenEmpty: true,
    });
    const stamped = await tx.member.findUnique({
      where: { id: params.memberId },
      select: { factorsResetAt: true },
    });
    return {
      ok: true as const,
      memberId: target.id,
      email: target.email,
      firstName: target.firstName,
      factorsResetAt: stamped?.factorsResetAt ?? new Date(0),
    };
  });
}

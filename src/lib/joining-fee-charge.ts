import type { Prisma } from "@prisma/client";
import { postJoiningFee, type BookingJournalContext } from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";
import { getEntranceFeeContext } from "@/lib/xero-mappings";

/**
 * What a member's joining fee comes to, resolved once (#4519, Ledger M7;
 * `INV-SSOT`): the invoice queued for it and the debt the money journal records
 * (R19) both take this answer, so they cannot disagree on the fee, the exemption
 * or a fee already invoiced.
 */
export type JoiningFeeCharge =
  /** The member-unique joining-fee invoice exists: nothing more is owed. */
  | { kind: "already-invoiced" }
  | { kind: "exempt" }
  | { kind: "not-configured" }
  | { kind: "owed"; feeAmountCents: number; category: Awaited<ReturnType<typeof getEntranceFeeContext>>["category"]; itemCode: string | null };

export async function resolveJoiningFeeCharge(
  memberId: string,
  options: {
    store: Prisma.TransactionClient | typeof prisma;
    /** An officer's amount in place of the schedule's. It never bills an exempt member. */
    amountCents?: number | null;
    /** Both required with a transaction client; see `getEntranceFeeContext`. */
    seasonYear?: number;
    asOf?: Date;
  },
): Promise<JoiningFeeCharge> {
  const invoiced = await options.store.xeroObjectLink.findFirst({
    where: { localModel: "Member", localId: memberId, xeroObjectType: "INVOICE", role: "ENTRANCE_FEE_INVOICE", active: true },
    select: { id: true },
  });
  if (invoiced) return { kind: "already-invoiced" };
  const context = await getEntranceFeeContext(memberId, options.store, options.seasonYear, options.asOf);
  // Organisations/schools are exempt from joining fees (owner decision,
  // 2026-07-07) — checked before the amount override so an explicitly
  // entered amount can never bill an organisation.
  if (context.exempt) return { kind: "exempt" };
  const feeAmountCents = options.amountCents ?? context.feeMapping.amountCents;
  if (!feeAmountCents || feeAmountCents <= 0) return { kind: "not-configured" };
  return { kind: "owed", feeAmountCents, category: context.category, itemCode: context.feeMapping.itemCode };
}

/**
 * R19: the joining fee an approval charges, in the approval's own transaction
 * and whether or not Xero is there to invoice it. Once per member: approving
 * again, or an officer pushing the invoice later, never prices it again.
 */
export async function postJoiningFeeCharge(
  tx: Prisma.TransactionClient,
  journal: BookingJournalContext,
  input: { memberId: string; fee: JoiningFeeCharge; actorMemberId: string },
): Promise<void> {
  if (input.fee.kind !== "owed" && input.fee.kind !== "exempt") return;
  await postJoiningFee(tx, journal, {
    memberId: input.memberId, actorMemberId: input.actorMemberId,
    feeAmountCents: input.fee.kind === "owed" ? input.fee.feeAmountCents : null,
  });
}

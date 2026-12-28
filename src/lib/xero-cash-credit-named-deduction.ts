/**
 * ALP-1205 (`INV-PAY-187`): a deduction that names the duplicate it is for.
 * When an ordinary own-money grant and credit converted from a Xero
 * overpayment or prepayment are the same money, one of them is deducted
 * (`duplicateAdvice`, `xero-cash-credit-backing.ts`). An ordinary deduction
 * takes the member's oldest credit, which may be goodwill or another
 * overpayment's, and nothing then says the duplicate was answered. This one
 * names the grant's request and the document. It takes only credit converted
 * from that document, and it answers the advice for those cents of that grant
 * on every document, as finance's mark does (`xero-cash-credit-overlap-mark.ts`).
 *
 * It is an `AdminCreditAdjustmentRequest` like any other deduction, through
 * the same two-person approval, storing the two names a mark stores. It writes
 * one backed deduction row (`xero-cash-credit-deductions.ts`), the same journal
 * entry and member notice, and never calls Xero to change anything: the money
 * stays on the document there until finance resolves it.
 *
 * THE CAP. {@link namedDeductionCapCents}, on a reading the queue itself would
 * judge: the last refresh when it is asked for, Xero read fresh before the
 * transaction when it is approved. Never while a mark on the grant, or a
 * deduction that may be for the same duplicate, waits for approval: whichever
 * was decided second would answer the same cents again. Two that block each
 * other arise through a merge, or when two holders ask at once: each is refused
 * until one is rejected. Never while an approved mark on the document names
 * money Xero still holds: the page would then ask for the same money twice.
 *
 * LOCKS. The credit-ledger keys of the member the credit is taken from and of
 * the grant's member, who differ after a re-link, sorted; then the document's.
 * The grant's member is read before the transaction, since its key must be
 * taken in order, and read again under the keys: a merge in between moves the
 * grant and refuses this, changing nothing.
 */
import type { Prisma } from "@prisma/client";
import { OVERLAP_MARK_WHERE, type OverlapNames } from "@/lib/admin-credit-grant-account";
import type { ClubFormat } from "@/lib/club-format";
import { lockMemberCreditLedgers } from "@/lib/member-credit-ledger-lock";
import { MemberCreditValidationError } from "@/lib/policies/member-credit";
import { formatCents } from "@/lib/utils";
import { namedDeductionCapCents } from "@/lib/xero-cash-credit-backing";
import { NAMED_DEDUCTION_READ_FAILED_MESSAGE, type ConversionReading } from "@/lib/xero-cash-credit-conversion";
import { namedDeductionLimitMessage } from "@/lib/xero-cash-credit-duplicate-limits";
import { duplicateDeductionWaits, lockedOverlapDocument, overlapAdvice, overlapDocumentAtLastRefresh, type OverlapDocument } from "@/lib/xero-cash-credit-overlap-mark";

export const NAMED_DEDUCTION_GRANT_MOVED_MESSAGE =
  "The grant this deduction names moved to another member while it was being handled. Nothing was changed; try again.";
export const NAMED_DEDUCTION_MARK_WAITS_MESSAGE =
  "A mark that this grant was sorted in Xero is waiting for approval, and it may be for the same duplicate. Approve or reject the mark first.";
export const NAMED_DEDUCTION_DEDUCTION_WAITS_MESSAGE =
  "Another deduction is waiting for approval, and it may be for the same duplicate. Approve or reject that one first. If each is refused because of the other, reject one and ask for it again afterwards.";

interface NamedDeduction extends OverlapNames {
  /** The member the credit is taken from. */
  memberId: string;
  /** Negative, as every deduction's. */
  amountCents: number;
  /** The grant's member, as {@link namedGrantMemberId} read it before the transaction, whose key is held. */
  grantMemberId: string | null;
  /** The request being approved, which does not wait for itself. */
  requestId?: string;
}

/** Why it cannot take more than the member has left of the document's credit: it is never topped up from other credit. */
function creditShortMessage(freeCents: number, word: string, format: ClubFormat): string {
  return freeCents > 0
    ? `Only ${formatCents(freeCents, format)} of the credit converted from this ${word} is left on this member. A deduction of the duplicate takes no other credit, so ask for at most that.`
    : `This member holds no unspent credit converted from this ${word}, and a deduction of the duplicate takes no other credit.`;
}

type GrantDb = Pick<Prisma.TransactionClient, "adminCreditAdjustmentRequest">;

/** Before the transaction: whose grant a deduction names, so both members' keys are taken in order. Null for one that names none. */
export async function namedGrantMemberId(db: GrantDb, names: OverlapNames | null): Promise<string | null> {
  if (!names) return null;
  const grant = await db.adminCreditAdjustmentRequest.findUnique({ where: { id: names.grantRequestId }, select: { memberId: true } });
  return grant?.memberId ?? null;
}

/** {@link namedGrantMemberId} for a member's waiting request, before its approval's transaction. Null for any other, which the approval refuses. */
export async function namedGrantMemberIdOfRequest(db: GrantDb, { requestId, memberId }: { requestId: string; memberId: string }): Promise<string | null> {
  const request = await db.adminCreditAdjustmentRequest.findUnique({
    where: { id: requestId, memberId, status: "PENDING" },
    select: { amountCents: true, overlapGrantRequest: { select: { memberId: true } } },
  });
  return request && request.amountCents < 0 ? request.overlapGrantRequest?.memberId ?? null : null;
}

/** The keys a request or its approval takes first: its member's and, when it names a duplicate, the grant's member's. */
export async function lockAdjustmentLedgers(tx: Prisma.TransactionClient, memberId: string, grantMemberId: string | null): Promise<void> {
  await lockMemberCreditLedgers(grantMemberId ? [memberId, grantMemberId] : [memberId], tx);
}

/** Refuse a deduction another waiting request could answer first, or for more than the page offers to deduct for its grant now. */
async function assertNamedDeductionFits(tx: Prisma.TransactionClient, deduction: NamedDeduction, document: OverlapDocument, format: ClubFormat): Promise<void> {
  if (await namedGrantMemberId(tx, deduction) !== deduction.grantMemberId) {
    throw new MemberCreditValidationError(NAMED_DEDUCTION_GRANT_MOVED_MESSAGE);
  }
  const mark = await tx.adminCreditAdjustmentRequest.findFirst({
    where: { ...OVERLAP_MARK_WHERE, status: "PENDING", overlapGrantRequestId: deduction.grantRequestId },
    select: { id: true },
  });
  if (mark) throw new MemberCreditValidationError(NAMED_DEDUCTION_MARK_WAITS_MESSAGE);
  const memberIds = [deduction.memberId, ...(deduction.grantMemberId ? [deduction.grantMemberId] : [])];
  if (await duplicateDeductionWaits(tx, { ...deduction, memberIds, exceptRequestId: deduction.requestId })) {
    throw new MemberCreditValidationError(NAMED_DEDUCTION_DEDUCTION_WAITS_MESSAGE);
  }
  const judged = await overlapAdvice(tx, document);
  const duplicate = judged?.advice.approvedGrants.find(({ grant }) => grant.requestId === deduction.grantRequestId);
  if (!judged || !duplicate) {
    throw new MemberCreditValidationError(
      `There is nothing to deduct: this grant does not read as credited twice beside this ${document.word} now. If the page looks different, refresh the list from Xero.`,
    );
  }
  const freeCents = judged.backing.freeCentsByMember.get(deduction.memberId) ?? 0;
  const capCents = namedDeductionCapCents(judged.advice, duplicate, freeCents);
  if (-deduction.amountCents <= capCents) return;
  const { deductionLimit } = judged.advice;
  if (deductionLimit && capCents === judged.advice.deductibleCents) {
    throw new MemberCreditValidationError(`${capCents > 0 ? `This deduction can be for at most ${formatCents(capCents, format)} now. ` : ""}${namedDeductionLimitMessage(deductionLimit, document.word)}`);
  }
  throw new MemberCreditValidationError(capCents === freeCents
    ? creditShortMessage(freeCents, document.word, format)
    : `This deduction can be for at most ${formatCents(capCents, format)}: that is as much of this grant as reads as credited twice beside this ${document.word}.`);
}

/** At request time, inside the request's transaction and its member keys: the last refresh must show the duplicate, as the page does. */
export async function assertNamedDeductionRequestable(tx: Prisma.TransactionClient, deduction: NamedDeduction, format: ClubFormat): Promise<void> {
  await assertNamedDeductionFits(tx, deduction, await overlapDocumentAtLastRefresh(tx, deduction.xeroCashCreditId), format);
}

/**
 * Inside the approval's transaction, after its member keys and the request's
 * status checks, before the PENDING -> APPROVED claim: take the document's key
 * and refuse a deduction Xero's balance no longer supports.
 */
export async function assertNamedDeductionApprovable(tx: Prisma.TransactionClient, deduction: NamedDeduction, reading: ConversionReading | null, format: ClubFormat): Promise<void> {
  await assertNamedDeductionFits(tx, deduction, await lockedOverlapDocument(tx, deduction.xeroCashCreditId, reading, NAMED_DEDUCTION_READ_FAILED_MESSAGE), format);
}

/** The officers' record of what the deduction names, on its request, approval and rejection. */
export function namedDeductionAuditClause(names: OverlapNames | null): string {
  return names
    ? ` Takes only credit converted from Xero overpayment or prepayment record ${names.xeroCashCreditId}, as the duplicate of grant request ${names.grantRequestId}.`
    : "";
}

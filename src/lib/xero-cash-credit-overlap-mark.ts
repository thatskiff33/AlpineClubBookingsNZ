/**
 * #5682 (owner decision, 26 Dec 2026; `INV-PAY-187`): finance's mark that the
 * overlap between an ordinary own-money grant and a Xero overpayment or
 * prepayment was sorted in Xero. When finance settles the money the conversion
 * held back by hand in Xero, the document's balance falls and the queue reads
 * the grant as credited twice, though the member holds the right money
 * (`duplicateAdvice`, `xero-cash-credit-backing.ts`). Nothing in Xero says
 * which grant a refund or an allocation was for, so two officers say it.
 *
 * A mark is an `AdminCreditAdjustmentRequest` that names the grant's request
 * and the document, for an amount, through the same two-person approval as any
 * other (`INV-PAY-173`). Approving it writes no credit, journal entry, Xero
 * operation or member notice: only the officers' audit row. It ends the advice
 * to deduct for those cents of that grant, on every document, and frees no
 * room to convert.
 *
 * THE CAP. No more than the queue offers to mark for that grant and document
 * now (`duplicateAdvice`), only on a reading the queue itself would judge (`readingIsSettled`), and
 * never while a deduction that may remove the same duplicate waits for
 * approval. A request is checked against the last refresh; approval against
 * the document read fresh from Xero before its transaction
 * (`readConversionBeforeApproval`), under the member's credit-ledger key and
 * then the document's, the order a conversion takes them in.
 *
 * AFTERWARDS. One finance officer withdraws a mark, with a reason: that only
 * brings a warning back. A later deduction of the grant's own credit leaves
 * the mark nothing to do. A balance back on the document in Xero is held back
 * again by itself, because a mark never touches the hold-back.
 */
import type { AdminCreditAdjustmentRequestStatus, Prisma } from "@prisma/client";
import { adjustmentIsOverlapMark, OVERLAP_MARK_WHERE } from "@/lib/admin-credit-grant-account";
import { createAuditLog } from "@/lib/audit";
import type { ClubFormat } from "@/lib/club-format";
import { clubFormatValues } from "@/lib/club-format-server";
import { lockMemberCreditLedger } from "@/lib/member-credit-ledger-lock";
import { MemberCreditValidationError } from "@/lib/policies/member-credit";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";
import { conversionRoom, duplicateAdvice, loadXeroCashCreditBacking, readingIsSettled, settledOutsideAppCents, XeroCashCreditBackingChangedError, xeroShortOfCreditCents } from "@/lib/xero-cash-credit-backing";
import { documentBackingForOfficer, lockXeroCashCreditDocument, OVERLAP_MARK_READ_FAILED_MESSAGE, xeroCashCreditRow, type ConversionReading } from "@/lib/xero-cash-credit-conversion";
import { CONVERTED_LOT_WHERE } from "@/lib/xero-cash-credit-deductions";
import { XERO_CASH_CREDIT_KIND_WORD as KIND_WORD } from "@/lib/xero-cash-credit-kind-words";

/** The grant's request and the document a mark names. */
export interface OverlapMarkNames {
  grantRequestId: string;
  xeroCashCreditId: string;
}

/** A stored request's mark, or null when it is any other kind of request (`adjustmentIsOverlapMark`, the one test). */
export function overlapMarkOf(request: { amountCents: number; overlapGrantRequestId: string | null; overlapXeroCashCreditId: string | null }): OverlapMarkNames | null {
  return adjustmentIsOverlapMark(request) && request.overlapGrantRequestId && request.overlapXeroCashCreditId
    ? { grantRequestId: request.overlapGrantRequestId, xeroCashCreditId: request.overlapXeroCashCreditId }
    : null;
}

export const OVERLAP_MARK_NOT_FOUND_MESSAGE = "That mark was not found.";
export const OVERLAP_MARK_NOT_IN_FORCE_MESSAGE = "This mark is not in force, so there is nothing to withdraw. Only an approved mark that was not already withdrawn can be withdrawn.";

interface OverlapMark extends OverlapMarkNames {
  memberId: string;
  amountCents: number;
}

/** What the second officer checks a waiting mark against: the document as the last refresh read it from Xero. */
export interface OverlapMarkXeroFigures {
  /** Xero's balance on the document at that refresh. */
  remainingCents: number;
  /** When that refresh read it. */
  readAt: Date;
  /** What has left the document in Xero outside the app, beyond the credit converted from it, and no approved mark covers; null while that cannot be judged. */
  leftOutsideAppCents: number | null;
  /** How much less Xero holds than the converted credit the app holds from it, which no mark settles; null while that cannot be judged. */
  xeroShortOfCreditCents: number | null;
}

/**
 * Per document id, the figures shown beside a waiting mark. They are the last
 * refresh's: nothing here calls Xero, and the approval reads it fresh. What
 * left outside the app is judged only on a reading the queue itself would
 * judge (`readingIsSettled`), as the mark's cap is (`INV-SSOT`).
 */
async function overlapMarkXeroFigures(db: Prisma.TransactionClient, xeroCashCreditIds: readonly string[]): Promise<Map<string, OverlapMarkXeroFigures>> {
  const ids = [...new Set(xeroCashCreditIds)];
  if (ids.length === 0) return new Map();
  const [documents, backings] = await Promise.all([
    db.xeroCashCredit.findMany({ where: { id: { in: ids } }, select: { id: true, remainingCents: true, syncedAt: true } }),
    loadXeroCashCreditBacking(db, ids).catch((error: unknown) => {
      if (error instanceof XeroCashCreditBackingChangedError) return null;
      throw error;
    }),
  ]);
  return new Map(documents.map((document) => {
    const backing = backings?.get(document.id);
    const room = conversionRoom(document.remainingCents, backing);
    const settled = backing && readingIsSettled(room, backing, document.syncedAt);
    return [document.id, {
      remainingCents: document.remainingCents,
      readAt: document.syncedAt,
      leftOutsideAppCents: settled ? settledOutsideAppCents(room, backing) : null,
      xeroShortOfCreditCents: settled ? xeroShortOfCreditCents(document.remainingCents, backing) : null,
    }] as const;
  }));
}

/** A listed request with the figures the officer deciding it needs: null unless it is a waiting mark. */
export interface WithOverlapXeroFigures {
  overlapXeroFigures: OverlapMarkXeroFigures | null;
}

/** Each waiting mark with what Xero held on its document at the last refresh. */
export async function withOverlapXeroFigures<T extends { status: AdminCreditAdjustmentRequestStatus; overlapXeroCashCredit: { id: string } | null }>(
  db: Prisma.TransactionClient,
  requests: readonly T[],
): Promise<Array<T & WithOverlapXeroFigures>> {
  const documentIdOf = (request: T) => request.status === "PENDING" ? request.overlapXeroCashCredit?.id : undefined;
  const figures = await overlapMarkXeroFigures(db, requests.flatMap((request) => documentIdOf(request) ?? []));
  return requests.map((request) => ({ ...request, overlapXeroFigures: figures.get(documentIdOf(request) ?? "") ?? null }));
}

/** Refuse a mark for more than the queue offers to mark for its grant, at this balance. */
async function assertOverlapMarkFits(
  tx: Prisma.TransactionClient,
  mark: OverlapMark,
  document: { word: string; remainingCents: number; readAt: Date },
  format: ClubFormat,
): Promise<void> {
  // The duplicate may already be on its way out: a mark beside that deduction would settle the same cents twice. It is
  // looked for before the backing is read, so a deduction approved in between is in that reading: after a re-link or
  // merge it is made from another member's converted credit, whose ledger key this transaction does not hold. One
  // statement finds the holders and their deductions, so a merge of a holder cannot commit between the two.
  const deduction = await tx.adminCreditAdjustmentRequest.findFirst({
    where: { status: "PENDING", amountCents: { lt: 0 }, OR: [
      { memberId: mark.memberId },
      { member: { credits: { some: { ...CONVERTED_LOT_WHERE, xeroCashCreditId: mark.xeroCashCreditId } } } },
    ] },
    select: { id: true },
  });
  if (deduction) {
    throw new MemberCreditValidationError(
      "A deduction of this credit is waiting for approval, and it may be for the same duplicate. Approve or reject the deduction first.",
    );
  }
  const backing = await documentBackingForOfficer(tx, mark.xeroCashCreditId);
  const room = conversionRoom(document.remainingCents, backing);
  // The queue's own test (`INV-SSOT`). A booking's use of the document stamped since the reading may or may not be in
  // its balance, and counting it either way could read the duplicate high: so nothing is judged, as on the page.
  if (backing && !readingIsSettled(room, backing, document.readAt)) {
    throw new MemberCreditValidationError(
      `Credit from this ${document.word} moved on a booking after Xero was last read, or is still being returned to it. Nothing was changed. Refresh the list from Xero, then try again.`,
    );
  }
  const advice = backing ? duplicateAdvice(room, backing) : null;
  const duplicate = advice?.approvedGrants.find(({ grant }) => grant.requestId === mark.grantRequestId && grant.memberId === mark.memberId);
  if (!duplicate) {
    throw new MemberCreditValidationError(
      `There is nothing to mark: this grant does not read as credited twice beside this ${document.word} now. If Xero still holds the money, settle it there first; if the page looks different, refresh the list from Xero.`,
    );
  }
  if (mark.amountCents > duplicate.cents) {
    throw new MemberCreditValidationError(
      `This mark can be for at most ${formatCents(duplicate.cents, format)}: that is as much of this grant as may have been sorted in Xero on this ${document.word}.`,
    );
  }
}

/** At request time, inside the request's transaction and its member key: the last refresh must show the overlap, as the page does. */
export async function assertOverlapMarkRequestable(tx: Prisma.TransactionClient, mark: OverlapMark, format: ClubFormat): Promise<void> {
  const row = await xeroCashCreditRow(tx, mark.xeroCashCreditId);
  await assertOverlapMarkFits(tx, mark, { word: KIND_WORD[row.kind], remainingCents: row.remainingCents, readAt: row.syncedAt }, format);
}

/**
 * Inside the approval's transaction, after its member key and the request's
 * status checks, before the PENDING -> APPROVED claim: take the document's key
 * and refuse a mark Xero's balance no longer supports. A document Xero no
 * longer holds open has no balance left, as the queue reads it.
 */
export async function assertOverlapMarkApprovable(
  tx: Prisma.TransactionClient,
  mark: OverlapMark,
  reading: ConversionReading | null,
  format: ClubFormat,
): Promise<void> {
  if (!reading || reading.xeroCashCreditId !== mark.xeroCashCreditId) throw new MemberCreditValidationError(OVERLAP_MARK_READ_FAILED_MESSAGE);
  await lockXeroCashCreditDocument(tx, mark.xeroCashCreditId);
  const row = await xeroCashCreditRow(tx, mark.xeroCashCreditId);
  const word = KIND_WORD[row.kind];
  // Grants are matched to a document by the snapshot's contact, so a contact changed in Xero is refreshed first.
  if (reading.document && reading.document.xeroContactId !== row.xeroContactId) {
    throw new MemberCreditValidationError(`This ${word} now belongs to another contact in Xero. Refresh the list from Xero, then check it again.`);
  }
  await assertOverlapMarkFits(tx, mark, { word, remainingCents: reading.document?.remainingCents ?? 0, readAt: reading.readStartedAt }, format);
}

/** The audit action of each step of a mark. */
const OVERLAP_MARK_AUDIT_ACTION = {
  request: "member.credit.overlap_mark.request",
  approve: "member.credit.overlap_mark.approve",
  reject: "member.credit.overlap_mark.reject",
  withdraw: "member.credit.overlap_mark.withdraw",
} as const;

const EVENT_WORDS: Record<keyof typeof OVERLAP_MARK_AUDIT_ACTION, string> = {
  request: "Asked for a mark",
  approve: "Approved the mark",
  reject: "Rejected the mark",
  withdraw: "Withdrew the mark",
};

/**
 * The officers' record of a mark, in the caller's transaction. No credit
 * moves, so the amount carries no sign and the member is told nothing.
 */
export async function recordOverlapMark(
  tx: Prisma.TransactionClient,
  event: keyof typeof OVERLAP_MARK_AUDIT_ACTION,
  request: OverlapMark & { id: string; requestedById: string; description: string },
  input: { adminId: string; format: ClubFormat; ipAddress?: string; withdrawnReason?: string },
): Promise<void> {
  await createAuditLog({
    action: OVERLAP_MARK_AUDIT_ACTION[event],
    category: "payment",
    entityType: "AdminCreditAdjustmentRequest",
    entityId: request.id,
    memberId: input.adminId,
    targetId: request.memberId,
    details: `${EVENT_WORDS[event]} ${request.id} that ${formatCents(request.amountCents, input.format)} of grant request ${request.grantRequestId} beside Xero overpayment or prepayment record ${request.xeroCashCreditId} was sorted in Xero. No credit is added. Requested by ${request.requestedById}. Reason: ${request.description}.${input.withdrawnReason ? ` Withdrawn because: ${input.withdrawnReason}.` : ""}`,
    ipAddress: input.ipAddress,
  }, tx);
}

/**
 * Withdraw an approved mark, so the advice it ended is given again. One
 * officer is enough: it moves no money and frees nothing to convert.
 */
export async function withdrawOverlapMark(input: { memberId: string; requestId: string; adminId: string; reason: string; ipAddress?: string }): Promise<void> {
  // Before the transaction and its ledger lock (#3565).
  const format = await clubFormatValues();
  await prisma.$transaction(async (tx) => {
    await lockMemberCreditLedger(input.memberId, tx);
    const request = await tx.adminCreditAdjustmentRequest.findUnique({
      where: { id: input.requestId },
      select: { id: true, memberId: true, amountCents: true, description: true, requestedById: true, overlapGrantRequestId: true, overlapXeroCashCreditId: true },
    });
    const mark = request && request.memberId === input.memberId ? overlapMarkOf(request) : null;
    if (!request || !mark) throw new MemberCreditValidationError(OVERLAP_MARK_NOT_FOUND_MESSAGE);
    const withdrawn = await tx.adminCreditAdjustmentRequest.updateMany({
      where: { ...OVERLAP_MARK_WHERE, id: request.id, memberId: input.memberId, status: "APPROVED", overlapWithdrawnAt: null },
      data: { overlapWithdrawnAt: new Date(), overlapWithdrawnById: input.adminId, overlapWithdrawnReason: input.reason },
    });
    if (withdrawn.count !== 1) throw new MemberCreditValidationError(OVERLAP_MARK_NOT_IN_FORCE_MESSAGE);
    await recordOverlapMark(tx, "withdraw", { ...request, ...mark }, { adminId: input.adminId, format, ipAddress: input.ipAddress, withdrawnReason: input.reason });
  });
}

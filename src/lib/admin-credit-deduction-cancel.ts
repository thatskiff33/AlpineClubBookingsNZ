import { CreditType } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { CreditRowLinks } from "@/lib/admin-credit-deduction-reserve";
import { lockMemberCreditLedger } from "@/lib/member-credit";
import { postMemberCreditWriteDownReversal, resolveBookingMoneyPostingContext, type CreditWriteDowns } from "@/lib/member-money/doors";
import { MemberCreditValidationError } from "@/lib/policies/member-credit";
import { assertXeroCreditNoteCorrectionUntouched, type XeroCreditNoteReading } from "@/lib/xero-credit-note-correction";
import { unbackedCreditAfterCancel, unbackedCreditWarning } from "@/lib/admin-credit-deduction-unbacked";
import { adminCreditDeductionOperationWhere, adminCreditDeductionReference, cancelledDeductionNotelessCents, creditDeductionCancelledDescription } from "@/lib/admin-credit-deduction-payload";
import { createAuditLog } from "@/lib/audit";
import { splitCorrectionLines } from "@/lib/admin-credit-deduction-lines";
import { recordDeductionCorrectionCompleted } from "@/lib/admin-credit-deduction-completion";
import { clubFormatValues } from "@/lib/club-format-server";
import { formatCents } from "@/lib/utils";
import logger from "@/lib/logger";

// The marker stays up after the run that corrected one note and was then refused on the next: that run wrote to Xero.
// One more run, refused before it writes, takes it down (`releaseFenceAfterRefusal`).
const RETRY = "This correction may already have changed Xero, so nothing was restored. Retry it once. If it fails again because a credit note changed in Xero, the unfinished part can then be cancelled.";
const HELD_IN_XERO = "Xero already holds part of this correction, so its reserved credit cannot be restored. Retry it; if it cannot finish, void its correction invoice in Xero, then cancel.";
const XERO_UNREADABLE = "Xero could not be checked just now, so nothing was changed. Try cancelling again shortly.";
const RAN_MEANWHILE = "The Xero correction ran while it was being checked. Reload, then retry or cancel it.";
const MERGED_AWAY = "This member was merged into another member while Xero was being checked, so nothing was changed. Open the other member and cancel it there.";
const ALL_CORRECTED = "Every credit note in this correction is already corrected in Xero, so there is nothing to restore. Retry it to finish.";
const CANCELLABLE = ["PENDING", "FAILED"];

/** `part`: at least one note was already corrected in Xero, so only the other lines' cents came back. */
export type DeductionCorrectionCancelOutcome = "whole" | "part";

export interface DeductionCorrectionCancelResult {
  outcome: DeductionCorrectionCancelOutcome;
  /** Credit given back, or left, on a note that no longer stands for it in Xero; null when the cancel saw none. */
  warning: string | null;
}

const completedLineIds = (lines: readonly { id: string; amountCents: number; completedAt: Date | null }[]) =>
  splitCorrectionLines(lines).completed.map((line) => line.id).sort().join();

/**
 * Gives back the cents of every line Xero has not corrected, and ends the correction.
 * A failed preflight can be cancelled; an ambiguous dispatched write can only be retried.
 *
 * With no line corrected the correction ends CANCELLED and every cent comes back.
 * Otherwise it is partially completed (#5551): `status` COMPLETED with `cancelledAt` set,
 * where each line without `completedAt` is one whose cents were restored. The corrected
 * lines and any noteless cents stay deducted. That needs no status of its own, so
 * deployed code that has never heard of it still reads every row.
 */
export async function cancelAdminCreditDeductionCorrection(input: {
  memberId: string; correctionId: string; adminId: string; ipAddress?: string;
}): Promise<DeductionCorrectionCancelResult> {
  const correction = await prisma.adminCreditDeductionCorrection.findUnique({
    where: { id: input.correctionId }, include: { lines: true, request: true },
  });
  if (!correction || correction.memberId !== input.memberId) throw new MemberCreditValidationError("Credit correction not found");
  if (correction.status !== "RESERVED") throw new MemberCreditValidationError("This credit correction has already ended");
  if (correction.providerMutationStartedAt) throw new MemberCreditValidationError(RETRY);
  // Read before Xero is asked. A worker that runs during the reads below changes this row, and
  // may by then have written to Xero and lifted its own fence, so the claim below demands the
  // row exactly as it was seen here.
  const seen = await prisma.xeroSyncOperation.findFirst({
    where: adminCreditDeductionOperationWhere(correction.id), select: { id: true, status: true, startedAt: true, updatedAt: true },
  });
  if (!seen) throw new MemberCreditValidationError("Credit correction operation not found");
  if (!CANCELLABLE.includes(seen.status)) throw new MemberCreditValidationError("The Xero correction is running; wait for it to finish, then retry");
  const { completed, unfinished, unfinishedCents: restoredCents } = splitCorrectionLines(correction.lines);
  // Reached when a retry corrected the last line and then could not save the completion.
  if (completed.length > 0 && unfinished.length === 0) throw new MemberCreditValidationError(ALL_CORRECTED);
  const readings: XeroCreditNoteReading[] = [];
  for (const line of unfinished) {
    try {
      readings.push(await assertXeroCreditNoteCorrectionUntouched({
        noteId: line.xeroCreditNoteId, mode: line.mode,
        reference: adminCreditDeductionReference(correction.requestId, line.xeroCreditNoteId),
      }));
    } catch (error) {
      // Only Xero showing the correction's own work means "retry"; an outage must not send the
      // officer to the one action that performs the write they are trying to stop.
      const held = error instanceof Error && error.name === "XeroCreditNoteCorrectionRefusal" &&
        (error as { code?: unknown }).code === "CORRECTION_ALREADY_STARTED";
      if (!held) logger.warn({ err: error, correctionId: correction.id }, "Could not check Xero before cancelling a credit deduction correction");
      throw new MemberCreditValidationError(held ? HELD_IN_XERO : XERO_UNREADABLE);
    }
  }
  // #4517 (M5c): the journal's posting context, after the Xero reads and before the transaction (`INV-LOCK-004`).
  const journal = await resolveBookingMoneyPostingContext();
  const format = await clubFormatValues();
  return prisma.$transaction(async (tx): Promise<DeductionCorrectionCancelResult> => {
    await lockMemberCreditLedger(input.memberId, tx);
    // A member merge during the Xero reads moves the correction and deletes the member named here. The officer
    // named that member, so refuse rather than restore the credit to someone they did not choose.
    const held = await tx.adminCreditDeductionCorrection.findUnique({ where: { id: correction.id }, select: { memberId: true, lines: { select: { id: true, amountCents: true, completedAt: true } } } });
    if (held?.memberId !== input.memberId) throw new MemberCreditValidationError(MERGED_AWAY);
    const claim = await tx.xeroSyncOperation.updateMany({
      where: { id: seen.id, status: { in: CANCELLABLE }, startedAt: seen.startedAt, updatedAt: seen.updatedAt },
      data: { status: "CANCELLED", completedAt: new Date() },
    });
    if (claim.count !== 1) throw new MemberCreditValidationError(RAN_MEANWHILE);
    // A run that ended between the two reads above left the operation as it was then seen, but
    // corrected a line this cancel still takes for unfinished.
    if (completedLineIds(held.lines) !== completedLineIds(correction.lines)) throw new MemberCreditValidationError(RAN_MEANWHILE);
    const at = new Date();
    const ended = completed.length > 0 ? { status: "COMPLETED" as const, completedAt: at } : { status: "CANCELLED" as const };
    // The locked recheck: a worker still holding its fence since the read above is refused here.
    const cancelled = await tx.adminCreditDeductionCorrection.updateMany({
      where: { id: correction.id, status: "RESERVED", providerMutationStartedAt: null },
      data: { ...ended, cancelledById: input.adminId, cancelledAt: at },
    });
    if (cancelled.count !== 1) throw new MemberCreditValidationError(RETRY);
    const notelessCents = cancelledDeductionNotelessCents(correction.request, correction.lines);
    // A literal ADMIN_ADJUSTMENT names no booking, so it has no booking-ledger leg to sync (INV-MONEY-035).
    const reason = creditDeductionCancelledDescription(correction.request.description);
    const restore = (amountCents: number, noteId?: string) => {
      const links: CreditRowLinks = noteId === undefined ? {} : { xeroCreditNoteId: noteId, outsideSpendConvergedAt: at };
      return tx.memberCredit.create({ data: {
        ...links,
        memberId: input.memberId, amountCents, type: CreditType.ADMIN_ADJUSTMENT, approvedById: input.adminId,
        description: reason,
      } });
    };
    // #4517 (M5c): each restore is the exact reversal of the deduction rows it gives back: a noted line's own
    // row, or the request's other rows (noteless and converted-document) for the noteless restore.
    const reverse = (restoreRowId: string, writeDowns: CreditWriteDowns) =>
      postMemberCreditWriteDownReversal(tx, journal, { restoreRowId, writeDowns, reason, actorMemberId: input.adminId, origin: "OFFICER" });
    if (notelessCents > 0) {
      const row = await restore(notelessCents);
      await reverse(row.id, { memberId: input.memberId, approvalRequestId: correction.requestId,
        exceptRowIds: correction.lines.map((line) => line.memberCreditId), cents: notelessCents });
    }
    for (const line of unfinished) {
      const row = await restore(line.amountCents, line.xeroCreditNoteId);
      await reverse(row.id, { memberId: input.memberId, rowIds: [line.memberCreditId] });
    }
    const unbacked = await unbackedCreditAfterCancel(tx, input.memberId, readings);
    const warning = unbackedCreditWarning(unbacked, format);
    const unbackedCents = unbacked.reduce((sum, note) => sum + note.cents, 0);
    const unbackedDetail = unbackedCents > 0 ? ` When Xero was checked, ${formatCents(unbackedCents, format)} of the member's credit had nothing behind it there.` : "";
    if (completed.length === 0) {
      await createAuditLog({
        action: "member.credit.deduction.xero_correction.cancel", category: "payment",
        entityType: "AdminCreditAdjustmentRequest", entityId: correction.requestId,
        memberId: input.adminId, targetId: input.memberId, ipAddress: input.ipAddress,
        details: `Cancelled the untouched Xero correction and restored its reserved credit.${unbackedDetail}`,
        metadata: { correctionId: correction.id, unbackedCents },
      }, tx);
      return { outcome: "whole", warning };
    }
    const deductedCents = -correction.request.amountCents - restoredCents;
    await recordDeductionCorrectionCompleted(tx, {
      correctionId: correction.id, requestId: correction.requestId, memberId: input.memberId, format, lines: completed,
      details: "Approved credit deduction completed in Xero for the credit notes already corrected; the rest was cancelled.",
      deducted: { amountCents: -deductedCents, description: correction.request.description },
    });
    await createAuditLog({
      action: "member.credit.deduction.xero_correction.partial_cancel", category: "payment",
      entityType: "AdminCreditAdjustmentRequest", entityId: correction.requestId,
      memberId: input.adminId, targetId: input.memberId, ipAddress: input.ipAddress,
      details: `Cancelled the unfinished part of the Xero correction: restored ${formatCents(restoredCents, format)}; ${formatCents(deductedCents, format)} stays deducted.${unbackedDetail}`,
      metadata: { correctionId: correction.id, restoredCents, deductedCents, unbackedCents },
    }, tx);
    return { outcome: "part", warning };
  });
}

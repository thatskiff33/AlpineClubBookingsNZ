/**
 * #5251 (owner decision 28 Nov 2026, `INV-PAY-126`): A MODIFICATION NOTE'S OWN
 * STATUS IS WRITTEN UNDER THE PAYMENT ROWS IT IS COUNTED ON.
 *
 * A bank-transfer payment's refunded total counts a modification note only
 * while the note's `MODIFICATION_CREDIT_NOTE` link says it is live
 * (`decideLinkedRefundedTotalCents`). The inbound sync used to write that link
 * through the funnel with its link row only, so a kept settle holding the
 * Payment row could count a note voided while it ran, and the cancel queued
 * behind it read a net too low by that note.
 *
 * Now the sync takes, before the status write, the Payment row of every
 * bank-transfer payment the note's active allocations name
 * (`bankTransferPaymentsOfNoteAllocations`, the removal's own read) and, since
 * #5685, of the booking the note was raised for, which is the payment that
 * counts it wherever it is allocated: ids sorted (`INV-LOCK-002`: Payment rows,
 * then link rows). It writes the links, and decides each of those totals again
 * under the rows (`writeUnderNotePaymentRows`, the one transaction of every
 * write that changes what an edit's note counts). A settle or a cancellation
 * holding a row has either committed before the status changes, and its total
 * is decided again here, or waits and reads the figure this write left.
 *
 * Both the booking the stored links name and the one these links will name are
 * taken (`readNoteAnchorPaymentIds`), so a note whose edit link is new, or has
 * moved to another booking, is decided on both sides. An allocation committed
 * in between that names a payment not held rolls the write back and it runs
 * again with that row too. An allocation whose own write is still open then is
 * decided by this sync's removal pass (#5289 A), under its Payment rows, once
 * it commits.
 *
 * Only a write that changes whether the note counts takes the rows: a
 * cancelled reading, or a live one over a link that is missing, off or
 * cancelled (`changesWhetherNoteCounts`). A live reading over a live link
 * changes nothing the total reads, and keeps the funnel's own write: the
 * sync's first wait on the Payment row is then its allocation write or
 * removal, so a newer reading that removes an allocation queues behind the
 * settle alone. PostgreSQL does not promise whether it or a cancel queued on
 * `lock(1)` goes next: whichever does reads links and total in agreement.
 *
 * Every other link of the note keeps the funnel's own transaction: a refund
 * note's void takes its Payment row there (#4200). No new advisory key and no
 * new row-lock statement: `lockPaymentForRefundedTotal` is the one site.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { lockPaymentForRefundedTotal, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS } from "@/lib/payment-transactions";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { asRecord } from "@/lib/xero-json";
import { isIncludedRefundCreditNoteStatus } from "@/lib/xero-refund-note-status";
import { type XeroObjectLinkInput, upsertXeroObjectLink } from "@/lib/xero-sync";
import { bankTransferPaymentsOfNoteAllocations } from "./bank-transfer-payment-of-invoice";
import type { BankTransferFloorAlert } from "./credit-note-bank-transfer-floor";
import { type NotePaymentStore, type NotePaymentTarget, unprovenPaymentsOf, type UnprovenPaymentIds, writeUnderNotePaymentRows } from "./retire-unlisted-credit-note-allocations";
import { readNoteAnchorPaymentIds } from "./shared-note-owner";
import { compareOrdinal } from "@/lib/ordinal-order";

/**
 * #5678: what a caller asks before each link is written, in that write's transaction and under `paymentId`'s row. It
 * throws to stop the write. Only the operator's retirement passes one: a reading of Xero's is never asked.
 */
export interface NoteLinkWriteGuard { paymentId: string; check: (tx: Prisma.TransactionClient, link: XeroObjectLinkInput) => Promise<void> }

/** One link written through the funnel: in its own transaction, or, guarded, under the guard's Payment row and the link's own. */
async function writeOneLink(link: XeroObjectLinkInput, guard: NoteLinkWriteGuard | undefined): Promise<void> {
  if (!guard) {
    await upsertXeroObjectLink(link);
    return;
  }
  await prisma.$transaction(async (tx) => {
    const paymentIds = [...new Set([guard.paymentId, ...(link.localModel === "Payment" ? [link.localId] : [])])].sort();
    for (const paymentId of paymentIds) await lockPaymentForRefundedTotal(tx, paymentId);
    await guard.check(tx, link);
    await upsertXeroObjectLink(link, { store: tx });
  }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
}

/**
 * The payments the note's status decides: the one of the booking it was raised
 * for, before and after these links are written (#5685), and the bank-transfer
 * payment each of its active allocations names, with the invoice that names it.
 */
async function paymentsCountingNote(creditNoteId: string, noteLinks: readonly XeroObjectLinkInput[], db: NotePaymentStore): Promise<NotePaymentTarget[]> {
  const anchors = await readNoteAnchorPaymentIds(creditNoteId, noteLinks, db);
  const allocations = await bankTransferPaymentsOfNoteAllocations(creditNoteId, db);
  return [
    ...anchors.map((id) => ({ id, invoiceId: null, creditNoteId })),
    ...allocations.flatMap(({ invoiceId, paymentId }) => (paymentId ? [{ id: paymentId, invoiceId, creditNoteId }] : [])),
  ];
}

/**
 * Whether writing these links changes what the refunded total reads of the
 * note (`decideLinkedRefundedTotalCents`: an active link with a status that is
 * not cancelled): any link stored as counting and written as not, or the
 * other way, a missing row included. A write that names no status keeps the
 * stored one (the funnel merges metadata).
 */
async function changesWhetherNoteCounts(creditNoteId: string, noteLinks: readonly XeroObjectLinkInput[]): Promise<boolean> {
  const stored = await prisma.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: creditNoteId, role: MODIFICATION_CREDIT_NOTE_ROLE },
    select: { localModel: true, localId: true, active: true, metadata: true },
  });
  return noteLinks.some((link) => {
    const row = stored.find((candidate) => candidate.localModel === link.localModel && candidate.localId === link.localId);
    if (!row) return true;
    const storedStatus = asRecord(row.metadata)?.status;
    const writtenStatus = asRecord(link.metadata)?.status;
    const counted = row.active && isIncludedRefundCreditNoteStatus(storedStatus);
    const willCount = (link.active ?? true) && isIncludedRefundCreditNoteStatus(typeof writtenStatus === "string" ? writtenStatus : storedStatus);
    return counted !== willCount;
  });
}

const linkOrder = (a: XeroObjectLinkInput, b: XeroObjectLinkInput) =>
  compareOrdinal(a.localModel, b.localModel) || compareOrdinal(a.localId, b.localId);

/**
 * Write a credit note's links as the inbound sync read them. A modification
 * note's own links go in one transaction under the Payment rows above, in one
 * fixed order; the floor alerts its decisions return are pushed into
 * `heldFloorAlerts` after the commit, for the sync to send
 * (`withHeldFloorAlerts`). A sync that fails before then decides, and is
 * alerted, again on its retry. #3911: a payment a decision left with no proof
 * of capture goes in `unprovenPaymentIds`, after the commit, for the sync's
 * recount to decide its status. `guard` is asked of every link before it is
 * written.
 */
export async function writeCreditNoteLinks(
  creditNoteId: string,
  links: readonly XeroObjectLinkInput[],
  heldFloorAlerts: BankTransferFloorAlert[],
  unprovenPaymentIds?: UnprovenPaymentIds,
  guard?: NoteLinkWriteGuard,
): Promise<void> {
  const noteLinks = links.filter((link) => link.role === MODIFICATION_CREDIT_NOTE_ROLE).sort(linkOrder);
  for (const link of links) {
    if (link.role !== MODIFICATION_CREDIT_NOTE_ROLE) await writeOneLink(link, guard);
  }
  if (noteLinks.length === 0) return;
  if (!(await changesWhetherNoteCounts(creditNoteId, noteLinks))) {
    for (const link of noteLinks) await writeOneLink(link, guard);
    return;
  }

  const { decisions } = await writeUnderNotePaymentRows({
    creditNoteId,
    alsoHold: guard ? [guard.paymentId] : [],
    readTargets: (db) => paymentsCountingNote(creditNoteId, noteLinks, db),
    write: async (tx) => {
      for (const link of noteLinks) await guard?.check(tx, link);
      for (const link of noteLinks) await upsertXeroObjectLink(link, { store: tx });
      return noteLinks.length;
    },
  });
  heldFloorAlerts.push(...decisions.flatMap(({ floorAlert }) => floorAlert ?? []));
  unprovenPaymentIds?.push(...unprovenPaymentsOf(decisions));
}

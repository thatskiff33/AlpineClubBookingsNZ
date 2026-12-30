/**
 * WHAT ONLY A XERO REFUND NOTE SAYS A PAYMENT GAVE BACK (ALP-1245, `INV-PAY-191`):
 * the one answer (`INV-SSOT`) for every reader that sizes a late bank transfer.
 *
 * A refund paid by bank transfer usually leaves a completed hand-back task, and
 * its credit note names that task. Some leave only the note: one raised by hand
 * in Xero, say. No task counts such a refund, so whoever adds up what a payment
 * gave back from its tasks and credits has to add these cents too.
 *
 * WHAT COUNTS. The payment's live `REFUND_CREDIT_NOTE` notes, and the ones an
 * officer resolved by hand, that name no hand-back. Never an invoice correction
 * or account credit (their notes have other roles), and never a card refund's.
 *
 * WHAT IS NOT PROVED. `doubt` names the first reason a note's cents cannot be
 * trusted. They are then left out of `cents`, never guessed: the caller raises no
 * more than the transfer's own cash and tells the officers of the rest.
 *
 * Reads only, on the caller's transaction, under the locks the caller holds.
 */
import type { Prisma } from "@prisma/client";
import { noteHandBackTaskId, refundNoteHandBackTasks } from "@/lib/bank-refund-void-scan";
import { cardRefundIdOfNoteRow } from "@/lib/card-refund-own-note-share";
import type { LateCashNoteRefundReason } from "@/lib/late-cash-after-cancel-note";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { isStandingRetirement } from "@/lib/xero-missing-refund-note";
import { readCashRefundMethod } from "@/lib/xero-payment-credit-note-payload";
import {
  isCoveredByExistingNoteRow,
  isRefundCreditNoteLinkCancelledInXero,
  readRefundNoteLinks,
  readRefundNoteRaisingRow,
  recordedRefundNoteAmountCents,
  refundNoteIdSetsOf,
} from "@/lib/xero-refund-note-status";
import { paymentRefundNoteCreateRowsWhere, readResolvedRefundCreditNoteCoverage } from "@/lib/xero-resolved-in-xero-fences";
import { asRecord, readString } from "@/lib/xero-json";
import { noCashModificationNoteIds, readModificationNoteCash } from "@/lib/xero-inbound/account-credit-modification-notes";

/**
 * Why a refund known from a note is not proved, in the order asked.
 * - `hold-released`: before #3535 releasing a hold raised its clearing note in this same role, and that moved no money.
 * - `may-be-recorded`: a completed hand-back has no note naming it, or a card refund is on the payment and the note does
 *   not say how it was paid, so the note may be that refund's.
 * - `retired`, `voided`: the note no longer stands, which does not say whether its money went.
 * - `no-amount`: the note's amount cannot be read.
 * - `edit-refund`: a booking change's own note records a refund, which no task of the cancellation counts.
 */
const NOTE_REFUND_DOUBTS = ["hold-released", "may-be-recorded", "retired", "voided", "no-amount", "edit-refund"] as const satisfies readonly NoteRefundDoubt[];
export type NoteRefundDoubt = Exclude<LateCashNoteRefundReason, "above-cash">;

export type NoteOnlyRefunds = {
  /** The proved cents only a note records. */
  cents: number;
  /** The first reason some note's cents are left out, or null when every note is accounted for. */
  doubt: NoteRefundDoubt | null;
};

type Tx = Prisma.TransactionClient;
type NoteRef = Parameters<typeof noteHandBackTaskId>[2];

/** Whether a payment's refund note names no hand-back, so no task on the payment is known to record its refund. */
export async function namesNoHandBack(tx: Tx, paymentId: string, note: NoteRef): Promise<boolean> {
  return (await noteHandBackTaskId(tx, paymentId, note)) === null;
}

/** Which refund a note's raising row was for: a card's, a bank transfer's, or unsaid (an imported or older note). */
function paidByOf(row: { requestPayload: unknown; correlationKey?: string | null } | null): "card" | "bank" | null {
  if (!row) return null;
  if (cardRefundIdOfNoteRow(row) !== null) return "card";
  const method = readCashRefundMethod(asRecord(row.requestPayload));
  return method === "card" ? "card" : method === "internet-banking" ? "bank" : null;
}

/** The hand-back a create row names under any of the three keys a refund note is raised with. */
function handBackNamedBy(requestPayload: unknown): string | null {
  const payload = asRecord(requestPayload);
  return readString(payload?.handBackTaskId) ?? readString(payload?.reviewTaskId) ?? readString(payload?.paidAnotherWayTaskId);
}

/** Whether a booking change's live note records a refund that was paid, rather than a correction, a credit or one still owed. */
async function hasPaidEditRefundNote(tx: Tx, bookingId: string): Promise<boolean> {
  const edits = await tx.bookingModification.findMany({ where: { bookingId }, select: { id: true } });
  if (edits.length === 0) return false;
  const links = await tx.xeroObjectLink.findMany({
    where: { localModel: "BookingModification", localId: { in: edits.map((edit) => edit.id) }, xeroObjectType: "CREDIT_NOTE", role: MODIFICATION_CREDIT_NOTE_ROLE, active: true },
    select: { xeroObjectId: true, metadata: true },
  });
  const ids = links.filter((link) => !isRefundCreditNoteLinkCancelledInXero(link.metadata)).map((link) => link.xeroObjectId);
  if (ids.length === 0) return false;
  const [cash, noCash] = [await readModificationNoteCash(ids, tx), await noCashModificationNoteIds(ids, tx)];
  // A note with no row of its own on record says nothing about its cash, so it is a doubt too.
  return ids.some((id) => !noCash.has(id) && (cash.get(id) ?? "refund") === "refund");
}

/** Whether something the payment already records could be the refund a note that names nothing was raised for. */
async function mayBeRecordedAlready(tx: Tx, paymentId: string, unnamed: readonly UnnamedNote[], namedTaskIds: ReadonlySet<string>): Promise<boolean> {
  for (const taskId of (await refundNoteHandBackTasks(tx, paymentId)).keys()) if (!namedTaskIds.has(taskId)) return true;
  if (unnamed.every((note) => note.paidBy === "bank")) return false;
  return (await tx.paymentTransaction.count({ where: { paymentId, source: "STRIPE", refundedAmountCents: { gt: 0 } } })) > 0;
}

type UnnamedNote = { cents: number | null; paidBy: "bank" | null };

/** What the payment gave back that only its refund notes record, and the first reason any of it is not proved. */
export async function readNoteOnlyRefunds(tx: Tx, paymentId: string): Promise<NoteOnlyRefunds> {
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { bookingId: true, internetBankingHoldReleasedAt: true } });
  const links = await readRefundNoteLinks(paymentId, tx);
  const { live } = refundNoteIdSetsOf(links);
  const rows = await tx.xeroSyncOperation.findMany({
    where: paymentRefundNoteCreateRowsWhere(paymentId),
    select: { id: true, xeroObjectId: true, requestPayload: true, responsePayload: true, correlationKey: true },
  });
  const doubts = new Set<NoteRefundDoubt>();
  // A row closed as covered by an existing note raised none, so its hand-back is still without one.
  const named = new Set(rows.flatMap((row) => (isCoveredByExistingNoteRow(row) ? [] : (handBackNamedBy(row.requestPayload) ?? []))));

  const unnamed: UnnamedNote[] = [];
  for (const link of links) {
    const taskId = await noteHandBackTaskId(tx, paymentId, link);
    if (taskId !== null) {
      named.add(taskId);
      continue;
    }
    const paidBy = paidByOf(await readRefundNoteRaisingRow(paymentId, link.xeroObjectId, tx));
    if (paidBy === "card") continue;
    if (live.has(link.xeroObjectId)) unnamed.push({ cents: await recordedRefundNoteAmountCents(paymentId, link, tx), paidBy });
    else if (isStandingRetirement(link)) doubts.add("retired");
    else if (isRefundCreditNoteLinkCancelledInXero(link.metadata)) doubts.add("voided");
  }
  for (const counted of (await readResolvedRefundCreditNoteCoverage(paymentId, tx)).countedRows) {
    const row = rows.find((one) => one.id === counted.operationId) ?? null;
    const paidBy = paidByOf(row);
    if (paidBy === "card" || counted.refundRequestId !== null || (row && handBackNamedBy(row.requestPayload) !== null)) continue;
    unnamed.push({ cents: counted.amountCents, paidBy });
  }

  if (unnamed.some((note) => note.cents === null)) doubts.add("no-amount");
  if (await hasPaidEditRefundNote(tx, payment.bookingId)) doubts.add("edit-refund");
  let cents = unnamed.reduce((sum, note) => sum + Math.max(0, note.cents ?? 0), 0);
  // These two put every unnamed note in doubt, since nothing says which one it is about.
  if (unnamed.length > 0) {
    if (payment.internetBankingHoldReleasedAt) doubts.add("hold-released");
    if (await mayBeRecordedAlready(tx, paymentId, unnamed, named)) doubts.add("may-be-recorded");
    if (doubts.has("hold-released") || doubts.has("may-be-recorded")) cents = 0;
  }
  return { cents, doubt: NOTE_REFUND_DOUBTS.find((doubt) => doubts.has(doubt)) ?? null };
}

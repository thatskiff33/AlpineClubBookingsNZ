import "server-only";
import {
  readPaymentHandMadeNoteExpectation,
  reconcileHandMadeNoteAfterRecording,
} from "@/lib/bank-refund-void-answer";
import { checkRefundNoteAgainstPayment, type VerifiedHandMadeRefundNote } from "@/lib/xero-refund-note-check";
import { readBankRefundVoidFollowUpContext } from "@/lib/bank-refund-void-follow-up-copy";
import { isBankRefundVoidFollowUpTask } from "@/lib/bank-refund-void-follow-up-key";
import type { ClubFormat } from "@/lib/club-format";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import logger from "@/lib/logger";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { resolveManualRefundTask } from "@/lib/manual-refund-task-resolution";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";
import { bankTransferPaymentsOfNoteAllocations } from "@/lib/xero-inbound/bank-transfer-payment-of-invoice";
import { asRecord, readString } from "@/lib/xero-json";
import { LIVE_XERO_DOCUMENT_STATUSES, notLiveInXero } from "@/lib/xero-hand-made-document";
import {
  assertTenant,
  changedOtherPayments,
  missingRefundNoteOrganisation,
  otherTotals,
  paymentIdsTheReadingReaches,
  readPinnedToTenant,
  totals,
  type OtherPayment,
  type Totals,
  type XeroReadFor,
} from "@/lib/xero-refund-note-not-found";
import {
  followUpsOfRetiredNote,
  isStandingRetirement,
  refuseReplacedRetiredNote,
  restoreRetiredRefundNoteLinks,
  retiredLinkFigureCents,
  retiredNoteName,
  retirementNotStandingMessage,
  storedRefundNoteLinks,
  type StoredRefundNoteLink,
} from "@/lib/xero-refund-note-retirement-claim";
import { isRefundCreditNoteLinkCancelledInXero, isRefundNoteLinkOf, readRefundNoteRaisingRow, REFUND_NOTE_LINK_ROLES } from "@/lib/xero-refund-note-status";
import { createPinnedXeroReader, XERO_CONNECTION_CHANGED_MESSAGE } from "@/lib/xero-revived-refund-note-reader";
import { requireConnection, XeroSyncNowError } from "@/lib/xero-sync-now";

/**
 * #5678 (`INV-PAY-186`, owner decision 26 Dec 2026): UNDO THE RETIREMENT OF A REFUND CREDIT NOTE THAT IS IN XERO AFTER
 * ALL, retired while the app was connected to the wrong organisation, say.
 *
 * The note is read live from the organisation the officer confirmed and must still be this payment's refund. Then the
 * app's records go back to what they were, by the paths that moved them: each open "Refund to re-confirm" is completed
 * by its own door (`resolveManualRefundTask`, which puts back the refund detail, the bank line and the total, and
 * restores the link, in one transaction), and any link no follow-up holds is restored under the same locks. Last comes
 * the inbound sync's own recount. It moves no money, makes nothing in Xero, and a second press finishes an undo a
 * crash cut short.
 */

/** The usage meter's name for the undo's reads of the note and the payment's invoice. */
const UNDO_READ_WORKFLOW = "xeroRefundNoteUndoRetirement";
/** How the undo's refusals name what the read was for. */
const UNDO_READ_FOR: XeroReadFor = { tomorrow: "Undo the retirement tomorrow.", before: "a retirement can be undone" };
/** How often the undo looks again when another person or run closed or raised a follow-up beside it. */
const UNDO_PASSES = 5;

/** Which retired note: the one a "Refund to re-confirm" item asks about, or a refund-note link. The server reads the rest. */
export type UndoRetirementTarget = { taskId: string } | { linkId: string };

interface UndoRetirementAudit {
  paymentId: string | null;
  bookingId: string | null;
  creditNoteId: string | null;
  number: string | null;
  amountCents: number | null;
  organisationName: string | null;
  tenantId: string;
  before: Totals | null;
  after: Totals | null;
  otherPayments: OtherPayment[];
  /** The "Refund to re-confirm" items this undo closed. */
  closedTaskIds: string[];
  /** False when the records are back but the closing re-read of the note did not finish. */
  recounted: boolean;
}

/** Carries only operator-safe facts, including those available before a refusal. */
export class UndoRetirementError extends Error {
  constructor(readonly original: unknown, readonly audit: UndoRetirementAudit) {
    super("Undoing a refund-note retirement did not finish", { cause: original });
  }
}

/** The payment and note the officer's button named, read fresh. */
async function readTarget(target: UndoRetirementTarget): Promise<{ paymentId: string; creditNoteId: string; linkId: string | null }> {
  if ("taskId" in target) {
    const task = await prisma.manualRefundTask.findUnique({ where: { id: target.taskId }, select: { kind: true, occurrenceKey: true, paymentId: true, reviewContext: true } });
    const context = task && isBankRefundVoidFollowUpTask(task) ? readBankRefundVoidFollowUpContext(task.reviewContext) : null;
    if (!task?.paymentId || !context) throw new XeroSyncNowError("This item is not about a retired credit note.", 404);
    return { paymentId: task.paymentId, creditNoteId: context.voidedCreditNoteId, linkId: null };
  }
  const link = await prisma.xeroObjectLink.findUnique({ where: { id: target.linkId }, select: { localModel: true, localId: true, xeroObjectType: true, xeroObjectId: true, role: true } });
  if (!link || !REFUND_NOTE_LINK_ROLES.some((role) => isRefundNoteLinkOf(link, role))) throw new XeroSyncNowError("Refund-note link not found.", 404);
  return { paymentId: link.localId, creditNoteId: link.xeroObjectId, linkId: target.linkId };
}

/** What still stands of the retirement: its marked links, their payments in lock order, and the open follow-ups it raised, in id order. */
async function readStanding(creditNoteId: string) {
  const retired = (await storedRefundNoteLinks(creditNoteId, prisma)).filter(isStandingRetirement);
  const paymentIds = [...new Set(retired.filter((link) => link.localModel === "Payment").map((link) => link.localId))].sort();
  const followUps: Array<{ id: string; amountCents: number | null }> = [];
  for (const paymentId of paymentIds) {
    followUps.push(...(await followUpsOfRetiredNote(prisma, paymentId, creditNoteId)).filter((task) => task.status === "OPEN"));
  }
  return { retired, paymentIds, followUps: followUps.sort((a, b) => (a.id < b.id ? -1 : 1)) };
}

/** Every link of the note is asked, so an undo that could not finish on one payment never starts on another. */
async function refuseIfReplaced(retired: readonly StoredRefundNoteLink[], amountCents: number): Promise<void> {
  for (const link of retired) await refuseReplacedRetiredNote(prisma, { link, amountCents });
}

/** The invoices the app itself recorded this note against: the one it was made for, and every allocation it has seen. */
async function invoicesRecordedForNote(paymentId: string, link: StoredRefundNoteLink): Promise<Set<string>> {
  const [raising, allocations] = await Promise.all([
    readRefundNoteRaisingRow(paymentId, link.xeroObjectId, prisma),
    bankTransferPaymentsOfNoteAllocations(link.xeroObjectId, prisma, { includeInactive: true }),
  ]);
  const invoiceIds = [
    readString(asRecord(link.metadata)?.creditsInvoiceId),
    readString(asRecord(asRecord(raising?.requestPayload)?.allocation)?.invoiceId),
    ...allocations.map((allocation) => allocation.invoiceId),
  ];
  return new Set(invoiceIds.filter((id): id is string => Boolean(id)));
}

/**
 * The live reading, checked: the connected organisation holds the note, approved or paid, and it is this payment's
 * refund (`checkRefundNoteAgainstPayment`). No transaction is open.
 */
async function readLiveNote(input: { link: StoredRefundNoteLink; retired: readonly StoredRefundNoteLink[]; tenantId: string; organisationName: string; format: ClubFormat }): Promise<VerifiedHandMadeRefundNote> {
  const { link, format } = input;
  const name = retiredNoteName(link.xeroObjectNumber);
  const reader = createPinnedXeroReader({ expectedTenantId: input.tenantId, workflow: UNDO_READ_WORKFLOW });
  const note = await readPinnedToTenant(() => reader.creditNote(link.xeroObjectId), UNDO_READ_FOR);
  if (!note) throw new XeroSyncNowError(`${name} is not in ${input.organisationName}, the Xero organisation connected now, so its retirement stands. Nothing was changed.`, 409);
  const status = String(note.status ?? "").trim().toUpperCase();
  if (!LIVE_XERO_DOCUMENT_STATUSES.includes(status)) {
    throw new XeroSyncNowError(`${notLiveInXero(name, status)}, so its retirement stands. Nothing was changed.`, 409);
  }
  const number = readString(note.creditNoteNumber) ?? link.xeroObjectNumber;
  if (!number) throw new XeroSyncNowError("Xero gives no number for this credit note, so its retirement stands. Nothing was changed.", 409);

  const recordedCents = await retiredLinkFigureCents(prisma, link);
  if (recordedCents === null) throw new XeroSyncNowError(`The app has no amount on record for this credit note to check against Xero, so its retirement stands. Nothing was changed.`, 409);
  const expected = await readPaymentHandMadeNoteExpectation(link.localId);
  if (!expected) throw new XeroSyncNowError("Payment not found.", 404);
  const invoice = expected.xeroInvoiceId ? await readPinnedToTenant(() => reader.invoice(expected.xeroInvoiceId!), UNDO_READ_FOR) : null;
  if (expected.xeroInvoiceId && !invoice) {
    throw new XeroSyncNowError(`${input.organisationName} does not hold this payment's Xero invoice, so the app cannot check whose credit note this is. Check Xero is connected to the club's own organisation. Nothing was changed.`, 409);
  }
  const verified = await checkRefundNoteAgainstPayment({
    number, note, status, format,
    expectedContactId: invoice ? (invoice.contact?.contactID ?? null) : expected.ownerXeroContactId,
    paymentInvoice: invoice,
    expectation: { ...expected, expectedAmountCents: recordedCents },
    allowedInvoiceIds: await invoicesRecordedForNote(link.localId, link),
  });
  for (const other of input.retired) {
    const cents = other.id === link.id ? null : await retiredLinkFigureCents(prisma, other);
    if (cents !== null && cents !== verified.amountCents) {
      throw new XeroSyncNowError(`${name} is for ${formatCents(verified.amountCents, format)} in Xero, but the app also recorded it for ${formatCents(cents, format)}, so its retirement stands. Nothing was changed.`, 409);
    }
  }
  return verified;
}

/**
 * Restore the links no open follow-up holds, together: `lock(1)`, then their Payment rows, sorted, then the links
 * (`INV-LOCK-002`). False when a follow-up was raised since the caller looked: its own completion restores that link.
 */
async function restoreLinksWithoutFollowUp(note: VerifiedHandMadeRefundNote, paymentIds: readonly string[]): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    for (const paymentId of paymentIds) await lockPaymentForRefundedTotal(tx, paymentId);
    const links = await storedRefundNoteLinks(note.creditNoteId, tx);
    const retired = links.filter(isStandingRetirement);
    // Undone, or voided in Xero, while this waited; or retired on one more payment, whose row is not held.
    if (retired.length === 0) throw new ManualBookingPaymentError(retirementNotStandingMessage(links[0] ?? null), 409);
    if (retired.some((link) => link.localModel === "Payment" && !paymentIds.includes(link.localId))) return false;
    for (const paymentId of paymentIds) {
      if ((await followUpsOfRetiredNote(tx, paymentId, note.creditNoteId)).some((task) => task.status === "OPEN")) return false;
    }
    await restoreRetiredRefundNoteLinks(tx, retired, note);
    return true;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

/**
 * Close each open follow-up and restore every link, looking again after each step: the nightly follow-up, an officer's
 * answer or a second undo may act beside this one. `onChanged` hears of each commit, so a later failure still recounts.
 */
async function undoStandingRetirement(input: { note: VerifiedHandMadeRefundNote; reason: string; actorId: string; format: ClubFormat; onChanged: (closedTaskId: string | null) => void }): Promise<void> {
  const { note } = input;
  let changed = false;
  for (let pass = 0; pass < UNDO_PASSES; pass += 1) {
    const { retired, paymentIds, followUps } = await readStanding(note.creditNoteId);
    if (retired.length === 0) {
      if (changed) return;
      throw new ManualBookingPaymentError(retirementNotStandingMessage((await storedRefundNoteLinks(note.creditNoteId, prisma))[0] ?? null), 409);
    }
    await refuseIfReplaced(retired, note.amountCents);
    if (followUps.length === 0) {
      if (await restoreLinksWithoutFollowUp(note, paymentIds)) {
        changed = true;
        input.onChanged(null);
      }
      continue;
    }
    for (const task of followUps) {
      try {
        await resolveManualRefundTask({
          taskId: task.id, resolution: "completed", note: input.reason, actingMemberId: input.actorId,
          confirmedAmountCents: null, direction: null, recordedNightPrices: null, bankRefundVoidAnswer: { answer: "retirement-undone", note },
        }, input.format);
      } catch (error) {
        // Closed by someone else meanwhile: the next look says what they did, or finds what is left to undo.
        const now = error instanceof ManualBookingPaymentError ? await prisma.manualRefundTask.findUnique({ where: { id: task.id }, select: { status: true } }) : null;
        if (now && now.status !== "OPEN") break;
        throw error;
      }
      changed = true;
      input.onChanged(task.id);
    }
  }
  if ((await readStanding(note.creditNoteId)).retired.length > 0) {
    throw new ManualBookingPaymentError(`${retiredNoteName(note.creditNoteNumber)} kept changing while its retirement was being undone, so the undo may not have finished. Refresh the page and try again.`, 409);
  }
}

/** Undo one note's retirement, on every payment it was retired on. Called by the officer's button alone. */
export async function undoRefundNoteRetirement(input: { target: UndoRetirementTarget; confirmedTenantId: string; reason: string; actorId: string; format: ClubFormat }) {
  const audit: UndoRetirementAudit = {
    paymentId: null, bookingId: null, creditNoteId: null, number: null, amountCents: null, organisationName: null, tenantId: input.confirmedTenantId,
    before: null, after: null, otherPayments: [], closedTaskIds: [], recounted: false,
  };
  try {
    await requireConnection();
    await assertTenant(input.confirmedTenantId);
    const { paymentId, creditNoteId, linkId } = await readTarget(input.target);
    audit.paymentId = paymentId;
    audit.creditNoteId = creditNoteId;
    audit.bookingId = (await prisma.payment.findUnique({ where: { id: paymentId }, select: { bookingId: true } }))?.bookingId ?? null;
    const links = await storedRefundNoteLinks(creditNoteId, prisma);
    const link = links.find((row) => (linkId ? row.id === linkId : row.localId === paymentId && isRefundNoteLinkOf(row)));
    audit.number = link?.xeroObjectNumber ?? null;
    if (!link || !isStandingRetirement(link)) throw new XeroSyncNowError(retirementNotStandingMessage(link ?? null), 409);
    const retired = links.filter(isStandingRetirement);
    await refuseIfReplaced(retired, (await retiredLinkFigureCents(prisma, link)) ?? 0);

    const organisation = await missingRefundNoteOrganisation();
    audit.organisationName = organisation.organisationName;
    if (organisation.tenantId !== input.confirmedTenantId) throw new XeroSyncNowError(XERO_CONNECTION_CHANGED_MESSAGE, 409);
    const note = await readLiveNote({ link, retired, tenantId: input.confirmedTenantId, organisationName: organisation.organisationName, format: input.format });
    audit.number = note.creditNoteNumber;
    audit.amountCents = note.amountCents;
    await assertTenant(input.confirmedTenantId);

    audit.before = await totals(paymentId);
    // The retirement turned the note's allocations off, so the payments they name are read from those rows too.
    const allocated = (await bankTransferPaymentsOfNoteAllocations(creditNoteId, prisma, { includeInactive: true })).flatMap((row) => (row.paymentId ? [row.paymentId] : []));
    const reached = [...new Set([...(await paymentIdsTheReadingReaches(creditNoteId, retired)), ...allocated])];
    const othersBefore = await otherTotals(reached.filter((id) => id !== paymentId));
    let changed = false;
    // The recount an answer's note gets, outside any transaction: a void that landed meanwhile is marked at once.
    const recountAndRecord = async () => {
      audit.recounted = await reconcileHandMadeNoteAfterRecording(note, {
        alertKey: "xero-refund-note-undo-retirement", opening: `The retirement of Xero credit note ${note.creditNoteNumber} was undone`,
      });
      const after = await totals(paymentId);
      audit.after = after;
      audit.otherPayments = changedOtherPayments(othersBefore, await otherTotals([...othersBefore.keys()]));
      return after;
    };
    try {
      await undoStandingRetirement({
        note, reason: input.reason, actorId: input.actorId, format: input.format,
        onChanged: (closedTaskId) => { changed = true; if (closedTaskId) audit.closedTaskIds.push(closedTaskId); },
      });
    } catch (error) {
      // What did commit is recounted and recorded beside the failure, which is the one the officer hears.
      if (changed) await recountAndRecord().catch((cause: unknown) => logger.error({ err: cause, creditNoteId }, "Could not record the totals after an undo that stopped part way (#5678)"));
      throw changed ? stoppedPartWay(error, audit.closedTaskIds.length) : error;
    }
    const after = await recountAndRecord();
    // Xero voided the note, or an officer retired it again, before the recount read it: the records say so already.
    const now = (await storedRefundNoteLinks(creditNoteId, prisma)).find((row) => row.id === link.id);
    return { ...audit, message: undoneMessage(audit, note, after, now ?? null, input.format) };
  } catch (error) {
    throw new UndoRetirementError(error, audit);
  }
}

/**
 * A refusal that came after part of the undo had committed. Each refusal says its own step changed nothing, which would
 * read as the whole undo's. Any other error keeps the route's own words.
 */
function stoppedPartWay(error: unknown, closedItems: number): unknown {
  if (!(error instanceof ManualBookingPaymentError)) return error;
  const done = closedItems === 0
    ? "Some of the credit note's records were put back and stay back."
    : closedItems === 1
      ? '1 "Refund to re-confirm" item was closed and stays closed.'
      : `${closedItems} "Refund to re-confirm" items were closed and stay closed.`;
  return new ManualBookingPaymentError(`Refresh the page: the undo stopped part way. ${done} The step that stopped it changed nothing more: ${error.message}`, error.status);
}

function undoneMessage(audit: UndoRetirementAudit, note: VerifiedHandMadeRefundNote, after: Totals, now: StoredRefundNoteLink | null, format: ClubFormat): string {
  const items = audit.closedTaskIds.length;
  const cancelled = now !== null && isRefundCreditNoteLinkCancelledInXero(now.metadata);
  return [
    cancelled
      ? `Credit note ${note.creditNoteNumber} was ${isStandingRetirement(now) ? "retired again" : "voided in Xero"} while its retirement was being undone, so it does not count. Its refund will be asked about again, on the refund list or Stuck States.`
      : `Credit note ${note.creditNoteNumber} counts again, for ${formatCents(note.amountCents, format)} refunded.`,
    `The payment shows ${formatCents(after.refundedAmountCents, format)} refunded.`,
    ...(items > 0 ? [items === 1 ? 'The "Refund to re-confirm" item is closed.' : `${items} "Refund to re-confirm" items are closed.`] : []),
    ...(audit.recounted ? [] : ["The app could not finish checking its totals against Xero. Open the booking and use Sync from Xero now."]),
  ].join(" ");
}

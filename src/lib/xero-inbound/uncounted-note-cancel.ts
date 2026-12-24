/**
 * WHAT A CANCEL KEEPS FOR A CREDIT NOTE NO VOID REPORTED (#5561, `INV-PAY-180`).
 *
 * A void, a removal or a cut records its own ask when it lowers the refunded
 * total (`uncounted-note-excess.ts`). One read before that release lowered the
 * total and said nothing, and nothing lowers it again, so the cancel is the last
 * place it shows: it refunds no further than the price plus the change fee and
 * keeps the rest (`paidAboveRefundableCents`).
 *
 * The cancel asks only about invoice corrections on this booking's own edits,
 * against a receipt recorded at the stored figure: the notes a kept settle
 * counts as refunded (`INV-PAY-126`). For each it is what the note once took off
 * the payment's invoice less what it still does and less what a standing ask has
 * already reported of it, and never more than the cancel keeps above the price.
 *
 * THE ASKS ALREADY ON THE BOOKING. One not yet emailed is cut to what the cancel
 * keeps above the price, and closed at nothing: the rest was under the price, so
 * the cancel's own policy has decided it, as it decides any money paid. One
 * already emailed cannot be: nothing says whether the officer has answered it. It
 * never silences money another note left; where it and an ask still to be emailed
 * may be about the same cents, that ask carries the most all of them can be
 * about, and the email says so.
 */
import { BookingEventType, PaymentSource, type Payment, type Prisma } from "@prisma/client";
import {
  asIbSettlementFigureCheckSnapshot,
  IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON,
  IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON,
  type IbUncountedNoteSnapshot,
} from "@/lib/manual-settlement-reversal-event";
import { clearingAllocationOf, distinctClearingAllocations } from "@/lib/xero-clearing-allocations";
import { isIncludedRefundCreditNoteStatus } from "@/lib/xero-refund-note-status";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { asRecord } from "@/lib/xero-json";
import { invoiceCorrectionNoteIds } from "./account-credit-modification-notes";
import { decisionInvoiceIdsOf } from "./bank-transfer-payment-of-invoice";
import { paymentsCountingInvoiceCorrections } from "./invoice-correction-payments";
import { readEditNoteIdsOfBookings, readNoteAllocationLinks } from "./shared-note-owner";
import { writeUncountedNoteMarker } from "./uncounted-note-excess";

/**
 * Inside the paid cancel's claim, under every lock it holds, the Payment row
 * last, which the sender's recheck takes too: settles the asks not yet emailed
 * and writes at most one more, sent by the inbound cron. It moves no money and
 * changes none of the cancel's figures.
 */
export async function recordCancelKeptNoteExcess(
  tx: Prisma.TransactionClient,
  input: { payment: Payment; organiserSettled: boolean; paidAboveRefundableCents: number },
): Promise<void> {
  const { payment } = input;
  if (payment.source !== PaymentSource.INTERNET_BANKING || input.organiserSettled) return;
  const keptAboveCents = Math.max(0, input.paidAboveRefundableCents);
  const stopped = keptAboveCents > 0 ? await readStoppedNotes(tx, payment) : new Map<string, number>();
  let plan = planAsks(await readStandingAsks(tx, payment.bookingId), stopped, keptAboveCents);
  // The sender records a sent or failed email without the row lock. One it wrote since the read is planned for once more.
  if (!(await settleUnsentAsks(tx, plan.unsent))) {
    plan = planAsks(await readStandingAsks(tx, payment.bookingId), stopped, keptAboveCents);
    await settleUnsentAsks(tx, plan.unsent);
  }
  if (!plan.ask) return;
  await writeUncountedNoteMarker(tx, {
    payment,
    xeroInvoiceNumber: payment.xeroInvoiceNumber,
    owedCents: 0,
    hasSupplementaryInvoice: false,
    uncountedNote: plan.ask,
  });
}

type StandingAsk = { id: string; snapshot: IbUncountedNoteSnapshot };
type UncountedNote = IbUncountedNoteSnapshot["uncountedNote"];

/** What each ask not yet emailed should now say, and the one more to write, if any. Pure. */
function planAsks(asks: StandingAsk[], stopped: Map<string, number>, keptAboveCents: number) {
  const emailed = asks.filter(({ snapshot }) => snapshot.alertSentAt !== null);
  const waiting = asks.filter(({ snapshot }) => snapshot.alertSentAt === null);
  let leftCents = keptAboveCents;
  const unsent = waiting.map((ask) => {
    const { creditNoteId, excessCents } = ask.snapshot.uncountedNote;
    // What its note has put back on the invoice since is not that note's to explain.
    const noteCents = (creditNoteId !== null ? stopped.get(creditNoteId) : undefined) ?? excessCents;
    const keptCents = Math.min(excessCents, noteCents, leftCents);
    leftCents -= keptCents;
    return { ask, keptCents };
  });

  const reportedCents = (of: StandingAsk[], creditNoteId: string | null) =>
    of.reduce((sum, { snapshot: { uncountedNote } }) => sum + (uncountedNote.creditNoteId === creditNoteId ? uncountedNote.stoppedCents : 0), 0);
  const unreported = [...stopped]
    .map(([creditNoteId, cents]) => ({ creditNoteId, cents: cents - reportedCents(asks, creditNoteId) }))
    .filter(({ cents }) => cents > 0);
  // An ask that named no note may be about any of them, so one still to be emailed speaks for these first. One already
  // emailed does not: its note may be back on the invoice, and silence would lose another's money. So the new ask can be
  // about the same note, and the email always says to look for money an earlier alert already gave back.
  const stoppedCents = unreported.reduce((sum, note) => sum + note.cents, 0) - reportedCents(waiting, null);
  const excessCents = Math.max(0, Math.min(leftCents, stoppedCents));

  const emailedCents = emailed.reduce((sum, { snapshot }) => sum + snapshot.uncountedNote.excessCents, 0);
  const toEmailCents = keptAboveCents - leftCents + excessCents;
  const withEarlierAlertsCents = emailedCents > 0 && emailedCents + toEmailCents > keptAboveCents ? keptAboveCents : null;
  const ask: UncountedNote | null =
    excessCents > 0 ? { creditNoteId: unreported.length === 1 ? unreported[0]!.creditNoteId : null, stoppedCents, excessCents, withEarlierAlertsCents } : null;
  return { unsent: unsent.map((each) => ({ ...each, withEarlierAlertsCents })), ask };
}

/** Writes what changed, each only as it was read; false when one had moved on. */
async function settleUnsentAsks(tx: Prisma.TransactionClient, unsent: ReturnType<typeof planAsks>["unsent"]): Promise<boolean> {
  let allSettled = true;
  for (const { ask: { id, snapshot }, keptCents, withEarlierAlertsCents } of unsent) {
    const { uncountedNote } = snapshot;
    if (keptCents === uncountedNote.excessCents && withEarlierAlertsCents === uncountedNote.withEarlierAlertsCents) continue;
    const settled = await tx.bookingEvent.updateMany({
      where: { id, snapshot: { equals: snapshot as unknown as Prisma.InputJsonValue } },
      data:
        keptCents === 0
          ? { reason: IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON, amountCents: null }
          : { amountCents: keptCents, snapshot: { ...snapshot, uncountedNote: { ...uncountedNote, excessCents: keptCents, withEarlierAlertsCents } } as unknown as Prisma.InputJsonValue },
    });
    if (settled.count !== 1) allSettled = false;
  }
  return allSettled;
}

/** This booking's open asks, oldest first: emailed, or still to be. */
async function readStandingAsks(tx: Prisma.TransactionClient, bookingId: string): Promise<StandingAsk[]> {
  const events = await tx.bookingEvent.findMany({
    where: { bookingId, type: BookingEventType.CANCELLED, reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, snapshot: true },
  });
  return events.flatMap((event): StandingAsk[] => {
    const snapshot = asIbSettlementFigureCheckSnapshot(event.snapshot);
    return snapshot?.uncountedNote ? [{ id: event.id, snapshot }] : [];
  });
}

/** By note, for the invoice corrections this payment counts: how much less each takes off its invoice than it once did, 0 for one that takes off all of it. */
async function readStoppedNotes(tx: Prisma.TransactionClient, payment: Payment): Promise<Map<string, number>> {
  const none = new Map<string, number>();
  if (!(await paymentsCountingInvoiceCorrections([payment.id], tx)).has(payment.id)) return none;
  const invoiceId = (await decisionInvoiceIdsOf([payment], tx)).get(payment.id);
  if (!invoiceId) return none;
  const corrections = [...(await invoiceCorrectionNoteIds(await readEditNoteIdsOfBookings([payment.bookingId], tx), tx))];
  if (corrections.length === 0) return none;
  return readStoppedCents(tx, corrections, invoiceId);
}

/** A voided note takes off nothing; one never on this invoice is left out. */
async function readStoppedCents(tx: Prisma.TransactionClient, creditNoteIds: string[], invoiceId: string): Promise<Map<string, number>> {
  const noteLinks = await tx.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", role: MODIFICATION_CREDIT_NOTE_ROLE, active: true, xeroObjectId: { in: creditNoteIds } },
    select: { xeroObjectId: true, metadata: true },
  });
  const voided = new Set(noteLinks.filter((link) => !isIncludedRefundCreditNoteStatus(asRecord(link.metadata)?.status)).map((link) => link.xeroObjectId));
  const links = (await readNoteAllocationLinks(creditNoteIds, tx, { includeInactive: true })).filter((link) => clearingAllocationOf(link)?.invoiceId === invoiceId);
  return new Map(creditNoteIds.flatMap((creditNoteId): Array<[string, number]> => {
    const onceCents = Math.max(0, ...links.map(clearingAllocationOf).map((allocation) => (allocation?.creditNoteId === creditNoteId ? (allocation.amountCents ?? 0) : 0)));
    const [now] = voided.has(creditNoteId) ? [] : distinctClearingAllocations(links.filter((link) => link.active), { creditNoteId, requireAmount: true });
    return onceCents > 0 ? [[creditNoteId, Math.max(0, onceCents - (now?.amountCents ?? 0))]] : [];
  }));
}

/**
 * An organisation's bank transfer that arrives too late for its booking, for the
 * real-PostgreSQL proofs of the hand-back it is owed (ALP-1068, ALP-1111): the
 * booking, Xero's report of the cash through the REAL inbound settle, and the
 * REAL closer. It stands on a `keptBankSettleFixture`, which owns the rows and
 * the teardown; the organisation itself is the suite's to delete.
 */
import type { PrismaClient } from "@prisma/client";
import type { Invoice } from "xero-node";
import { expect, vi } from "vitest";
import { IB_LATE_CASH_UNPROVED_EVENT_KIND } from "@/lib/manual-settlement-reversal-event";
import { CLUB_FORMAT_TEST } from "./club-format-fixture";
import type { keptBankSettleFixture } from "./kept-bank-settle-fixture";

/**
 * What Xero says of one invoice's cash: cents, `null` for a payment it lists
 * whose amount cannot be read, or cents beside a second such payment.
 */
export type ReportedCash = number | null | { cents: number; besideUnreadable: true };

/** A payment Xero lists on the invoice, by its Xero id. */
export type ListedPayment = { id: string; cents: number };

/** What an organisation's late-cash task said in v0.15.0 and older. Such tasks are still on record, so this never changes. */
export const ORGANISATION_LATE_CASH_REASON_V0_15 =
  "Booking RACE1117 was cancelled and an Internet Banking payment arrived for it. The booking belongs to an organisation, which has no member account for the money to be held as credit, so it must be returned to the organisation by hand (#3369).";

type PaymentWrite = Parameters<PrismaClient["payment"]["update"]>[0]["data"];

export function organisationLateCash(prefix: string, fixture: ReturnType<typeof keptBankSettleFixture>, db: () => PrismaClient) {
  const { MEMBER_ID, BOOKING_ID, PAYMENT_ID, INVOICE_ID, CORRECTION } = fixture;
  const ORGANISATION_ID = `${prefix}-organisation`;

  /** The booking and its payment moved to the organisation. */
  async function ownedByOrganisation(status: "CANCELLED" | "PAYMENT_PENDING"): Promise<void> {
    await db().organisation.upsert({
      where: { id: ORGANISATION_ID },
      create: { id: ORGANISATION_ID, name: `${prefix} School`, email: `${ORGANISATION_ID}@example.invalid` },
      update: {},
    });
    await db().booking.update({ where: { id: BOOKING_ID }, data: { memberId: null, organisationId: ORGANISATION_ID, status } });
  }

  /**
   * An organisation's unpaid booking, invoiced at $300 and cut to $200, with its $100 correction in Xero.
   * `synced: false` leaves the note's own sync still to come, so nothing the app stores counts it yet.
   */
  async function organisationUnpaid({ status, synced = true }: { status: "CANCELLED" | "PAYMENT_PENDING"; synced?: boolean }): Promise<void> {
    await fixture.bookInvoicedAndCutTo(20_000);
    await fixture.queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    if (synced) await fixture.syncNote(CORRECTION, 10_000);
    await ownedByOrganisation(status);
  }

  /**
   * Xero's report of the cash, first or again. `alsoFor` names other payments on the same invoice, settled in the
   * same delivery; `listedNotes` the credit notes the invoice itself says are applied to it; `payments` the payments
   * it lists, where which ones they are matters (`deliverPayments`).
   */
  async function deliverCash(
    cash: ReportedCash,
    { alsoFor = [], listedNotes = [], payments }: { alsoFor?: string[]; listedNotes?: Array<{ id: string; cents: number }>; payments?: readonly ListedPayment[] } = {},
  ) {
    const { syncInternetBankingPaymentsForPaidInvoice } = await import("@/lib/xero-inbound/invoice-paid-effects");
    const cents = typeof cash === "object" ? (cash?.cents ?? null) : cash;
    const listed = (paymentID: string, amount: number | string) => ({ paymentID, amount, status: "AUTHORISED" });
    const invoice = {
      invoiceID: INVOICE_ID,
      invoiceNumber: "INV-4449",
      status: "PAID",
      total: 300,
      ...(typeof cash === "number" ? { amountPaid: cash / 100 } : {}),
      payments: payments?.map((payment) => listed(payment.id, payment.cents / 100)) ?? [
        ...(cents === null ? [] : [listed(`${prefix}-late-cash`, cents / 100)]),
        ...(typeof cash === "number" ? [] : [listed(`${prefix}-unread-cash`, "unreadable")]),
      ],
      creditNotes: listedNotes.map((note) => ({ creditNoteID: note.id, appliedAmount: note.cents / 100 })),
    } as unknown as Invoice;
    return syncInternetBankingPaymentsForPaidInvoice(invoice, [PAYMENT_ID, ...alsoFor], CLUB_FORMAT_TEST);
  }

  /** Xero's report of these payments, and their total. */
  const deliverPayments = (payments: readonly ListedPayment[], options: { alsoFor?: string[]; listedNotes?: Array<{ id: string; cents: number }> } = {}) =>
    deliverCash(payments.reduce((sum, payment) => sum + payment.cents, 0), { ...options, payments });

  /** The cash settled at the stored $300: an older refund on the payment that no note explains keeps the cash from being written. */
  async function lateCash(cash: ReportedCash, stored: PaymentWrite = { refundedAmountCents: 2_500 }): Promise<void> {
    await db().payment.update({ where: { id: PAYMENT_ID }, data: stored });
    await deliverCash(cash);
  }

  /** `deliver` run while the lodge has no beds left, for a booking that holds none. */
  async function withNoBedsLeft(deliver: () => Promise<unknown>): Promise<void> {
    const capacity = await import("@/lib/capacity");
    const full = vi.spyOn(capacity, "checkCapacityForGuestRanges").mockResolvedValue({ available: false, minAvailable: 0, nightDetails: [] });
    try {
      await deliver();
    } finally {
      full.mockRestore();
    }
  }

  /** The one open hand-back task, closed as paid by the REAL closer. */
  async function closeHandBackTask(cents: number, bookingId = BOOKING_ID): Promise<string> {
    const task = await db().manualRefundTask.findFirstOrThrow({ where: { bookingId, status: "OPEN" } });
    expect(task).toMatchObject({ kind: "CANCELLED_BOOKING_HAND_BACK", amountCents: cents });
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    await resolveManualRefundTask(
      { taskId: task.id, resolution: "completed", note: null, actingMemberId: MEMBER_ID, confirmedAmountCents: null, direction: null, recordedNightPrices: null },
      CLUB_FORMAT_TEST,
    );
    return task.id;
  }

  /** The booking's charge on the journal: only then does a refund debt post, and do the journal's censuses check it. */
  async function chargedOnTheJournal(): Promise<void> {
    const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
    const { postStoredBookingConfirmationLedgerLines } = await import("@/lib/booking-ledger-confirmation-sync");
    const journal = await resolveBookingMoneyPostingContext();
    await db().$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await postStoredBookingConfirmationLedgerLines(tx, BOOKING_ID, journal);
    });
  }

  /** The REAL cancel where the club's policy gives `percentage` back, whatever the notice. Answers what it credited. */
  async function cancelledAtPolicy(percentage: number): Promise<number> {
    const cancellation = await import("@/lib/cancellation");
    const policy = vi.spyOn(cancellation, "loadCancellationPolicy").mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: percentage, creditRefundPercentage: percentage }]);
    try {
      return await fixture.cancelCredits();
    } finally {
      policy.mockRestore();
    }
  }

  const holdPaymentRow = () => fixture.holdLocks((tx) => tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${PAYMENT_ID} FOR UPDATE`);

  /** `first` stopped at the Payment row with `lock(1)` taken, and `second` seen queued behind it; then both let go. Answers how each ended. */
  async function overlapping(first: () => Promise<unknown>, second: () => Promise<unknown>): Promise<PromiseSettledResult<unknown>[]> {
    const row = await holdPaymentRow();
    const runs: Array<Promise<unknown>> = [];
    const start = (run: () => Promise<unknown>) => {
      const started = run();
      started.catch(() => undefined);
      runs.push(started);
    };
    let overlapFailure: unknown = null;
    try {
      start(first);
      const [firstPid] = await fixture.untilQueuedBehind(row.pid);
      start(second);
      await fixture.untilQueuedBehind(firstPid);
    } catch (error) {
      overlapFailure = error;
    } finally {
      row.release();
      await Promise.allSettled([row.done, ...runs]);
    }
    if (overlapFailure) throw overlapFailure;
    return Promise.allSettled(runs);
  }

  /** As `overlapping`, where both have to succeed. */
  async function bothOverlapping(first: () => Promise<unknown>, second: () => Promise<unknown>): Promise<void> {
    for (const ended of await overlapping(first, second)) if (ended.status === "rejected") throw ended.reason;
  }

  /** A failed notice keeps its claim, so its next try waits for that to age out: this ages it. */
  async function ageTheNoticeClaims(): Promise<void> {
    const { CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS } = await import("@/lib/xero-inbound/settle-from-cash-notice");
    const longAgo = new Date(new Date().getTime() - 2 * CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS).toISOString();
    for (const marker of await db().bookingEvent.findMany({ where: { bookingId: BOOKING_ID, snapshot: { path: ["kind"], equals: IB_LATE_CASH_UNPROVED_EVENT_KIND } } })) {
      const snapshot = marker.snapshot as { alertClaimedAt: string | null };
      if (snapshot.alertClaimedAt) await db().bookingEvent.update({ where: { id: marker.id }, data: { snapshot: { ...snapshot, alertClaimedAt: longAgo } } });
    }
  }

  return {
    ORGANISATION_ID, ownedByOrganisation, organisationUnpaid, deliverCash, deliverPayments, lateCash, withNoBedsLeft, closeHandBackTask,
    chargedOnTheJournal, cancelledAtPolicy, holdPaymentRow, overlapping, bothOverlapping, ageTheNoticeClaims,
  };
}

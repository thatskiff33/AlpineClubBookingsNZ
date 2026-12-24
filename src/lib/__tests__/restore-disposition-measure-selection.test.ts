import { beforeEach, describe, expect, it, vi } from "vitest";

import { requireClubTimeZone } from "@/lib/club-time";
import { NO_CARD_REFUND_BANK_CASH } from "@/lib/payment-transaction-status";
import { RESTORED_CREDIT_PREFIX } from "@/lib/member-credit-booking-rows";
import { capacityRaceShortfallOccurrenceKey } from "@/lib/capacity-race-shortfall-task-key";
import { sumRefundCreditNoteCoverageCents } from "@/lib/xero-resolved-in-xero-fences";
import { readRestoreDispositionMeasure } from "@/lib/restore-disposition-measure";
import type { RefundedTotalShortfallFinding } from "@/lib/refunded-total-shortfall-audit";
import { matchesWhere } from "./support/prisma-where";

/**
 * #3879 PR 1: which rows `readRestoreDispositionMeasure` puts in each of its
 * five sections. The readers it asks (cash evidence, floor inputs, the shortfall
 * audit, hand-back counts) are stubbed with figures keyed by payment, so what is
 * under test is the module's own selection: the refund-note-gap predicate and
 * the legacy-mirror evidence source (reader 1), every loaded payment (reader 2),
 * the shortfall findings of changed bookings only (reader 3), OPEN capacity-race
 * tasks (reader 4) and Stripe payments (reader 5). The credit rows, payments and
 * tasks live in a fake database that filters through the real `where` objects
 * the module sends (`matchesWhere`), so an unchanged booking is left out by the
 * module's own query, not by the fixture.
 */
const mocks = vi.hoisted(() => ({
  evidenceSource: new Map<string, "legacy-mirror" | "provider-ledger">(),
  loadedPaymentIds: new Set<string>(),
  floorInputs: new Map<string, { amountCents: number; cardRefundCents: number }>(),
  handBacks: new Map<string, number>(),
  findings: [] as unknown[],
  resolvedSentinel: { sentinel: "resolved-coverage" },
}));

vi.mock("@/lib/stripe-cash-refund-evidence", async (importActual) => ({
  ...((await importActual()) as typeof import("@/lib/stripe-cash-refund-evidence")),
  resolveStripeCashRefundEvidence: vi.fn(async (payment: { id: string }) => ({ source: mocks.evidenceSource.get(payment.id) ?? "legacy-mirror" })),
}));
vi.mock("@/lib/xero-resolved-in-xero-fences", () => ({
  readResolvedRefundCreditNoteCoverage: vi.fn(async () => mocks.resolvedSentinel),
  sumRefundCreditNoteCoverageCents: vi.fn(async () => 20000),
}));
vi.mock("@/lib/card-refund-paid-another-way-cash", () => ({
  readPaidAnotherWayCash: vi.fn(async () => ({ notedCents: 0, unnotedCents: 1000, awaitingReceiptCents: 0 })),
}));
vi.mock("@/lib/payment-transactions", () => ({
  loadPaymentWithTransactions: vi.fn(async (_db: unknown, id: string) => (mocks.loadedPaymentIds.has(id) ? { id, transactions: [] } : null)),
}));
vi.mock("@/lib/payment-refunded-floor-inputs", () => ({
  readPaymentRefundedFloorInputs: vi.fn(async (_db: unknown, payment: { id: string }) => ({
    ...mocks.floorInputs.get(payment.id)!,
    bankCash: NO_CARD_REFUND_BANK_CASH,
  })),
}));
vi.mock("@/lib/card-refund-cap-overflow", async (importActual) => ({
  ...((await importActual()) as typeof import("@/lib/card-refund-cap-overflow")),
  countPaidAnotherWayHandBacks: vi.fn(async (_db: unknown, paymentId: string) => mocks.handBacks.get(paymentId) ?? 0),
}));
vi.mock("@/lib/refunded-total-shortfall-audit", async (importActual) => ({
  ...((await importActual()) as typeof import("@/lib/refunded-total-shortfall-audit")),
  auditRefundedTotalShortfallsInSnapshot: vi.fn(async () => ({ findings: mocks.findings })),
}));

const ZONE = requireClubTimeZone("Pacific/Auckland");
const RESTORE = `${RESTORED_CREDIT_PREFIX} booking-`;

type CreditRow = { type: string; amountCents: number; description: string; restoredFromBookingId: string | null; sourceBookingId: string };
const credit = (sourceBookingId: string, amountCents: number, description = "Cancellation credit"): CreditRow => ({
  type: "CANCELLATION_REFUND",
  amountCents,
  description,
  restoredFromBookingId: null,
  sourceBookingId,
});

// booking-a: two pre-marker restores and a genuine grant (6500 today, 1500 after).
// booking-b: pre-marker restore only (3000 today, 0 after).
// booking-u: a genuine grant only, so the one rule leaves it alone.
const CREDITS: CreditRow[] = [
  credit("booking-a", 3000, RESTORE),
  credit("booking-a", 2000, RESTORE),
  credit("booking-a", 1500),
  credit("booking-b", 3000, RESTORE),
  credit("booking-u", 2500),
];

// 00:30 on 2 June in New Zealand (UTC+12), so the club zone, not UTC, names the day.
const BOOKINGS = [
  { id: "booking-a", cancelledAt: new Date("2026-06-01T12:30:00.000Z") },
  { id: "booking-b", cancelledAt: null },
  { id: "booking-u", cancelledAt: new Date("2026-06-01T12:30:00.000Z") },
];

type PaymentRow = { id: string; bookingId: string; source: "STRIPE" | "INTERNET_BANKING"; refundedAmountCents: number; xeroInvoiceId: string | null };
const PAYMENTS: PaymentRow[] = [
  { id: "pay-a-mirror", bookingId: "booking-a", source: "STRIPE", refundedAmountCents: 25000, xeroInvoiceId: "inv-1" },
  { id: "pay-a-ledger", bookingId: "booking-a", source: "STRIPE", refundedAmountCents: 10000, xeroInvoiceId: "inv-2" },
  { id: "pay-a-bank", bookingId: "booking-a", source: "INTERNET_BANKING", refundedAmountCents: 4000, xeroInvoiceId: "inv-3" },
  { id: "pay-b-card", bookingId: "booking-b", source: "STRIPE", refundedAmountCents: 0, xeroInvoiceId: null },
  { id: "pay-u-card", bookingId: "booking-u", source: "STRIPE", refundedAmountCents: 9000, xeroInvoiceId: "inv-4" },
];

type TaskRow = { id: string; bookingId: string; kind: string; status: string; occurrenceKey: string | null };
const raceKey = (bookingId: string) => capacityRaceShortfallOccurrenceKey(bookingId, "pi_race");
const TASKS: TaskRow[] = [
  { id: "task-a-race", bookingId: "booking-a", kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", occurrenceKey: raceKey("booking-a") },
  { id: "task-b-race", bookingId: "booking-b", kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", occurrenceKey: raceKey("booking-b") },
  // An open task that is not a capacity race's: an ordinary cancel's bank-part shortfall.
  { id: "task-b-other", bookingId: "booking-b", kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", occurrenceKey: "cancel-card-shortfall:booking-b" },
  // A capacity race's task already done.
  { id: "task-a-done", bookingId: "booking-a", kind: "CANCELLED_BOOKING_HAND_BACK", status: "COMPLETED", occurrenceKey: raceKey("booking-a") },
  // An open race task on a booking the one rule leaves alone.
  { id: "task-u-race", bookingId: "booking-u", kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", occurrenceKey: raceKey("booking-u") },
];

const finding = (over: Partial<RefundedTotalShortfallFinding>): RefundedTotalShortfallFinding => ({
  paymentId: "",
  bookingId: "",
  amountCents: 0,
  refundedAmountCents: 0,
  cardRefundCents: 0,
  accountCreditCents: 0,
  ...NO_CARD_REFUND_BANK_CASH,
  invoiceCorrectionCents: 0,
  recountedCents: 0,
  cancelledRowsCents: null,
  expectedFloorCents: 0,
  shortfallCents: 0,
  attributableCents: 0,
  unattributedCents: 0,
  ...over,
});

const fakeDb = () => {
  const sums = (where: Record<string, unknown>) => {
    const byBooking = new Map<string, number>();
    for (const row of CREDITS) {
      if (!matchesWhere(row, where)) continue;
      byBooking.set(row.sourceBookingId, (byBooking.get(row.sourceBookingId) ?? 0) + row.amountCents);
    }
    return [...byBooking].map(([sourceBookingId, amountCents]) => ({ sourceBookingId, _sum: { amountCents } }));
  };
  // The module orders payments and tasks by id; the fake answers in that order.
  const rows = <T extends { id: string }>(all: T[], args: { where: Record<string, unknown> }) =>
    all.filter((row) => matchesWhere(row, args.where)).sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    memberCredit: { groupBy: async (args: { where: Record<string, unknown> }) => sums(args.where) },
    booking: { findMany: async (args: { where: Record<string, unknown> }) => rows(BOOKINGS, args) },
    payment: { findMany: async (args: { where: Record<string, unknown> }) => rows(PAYMENTS, args) },
    manualRefundTask: { findMany: async (args: { where: Record<string, unknown> }) => rows(TASKS, args) },
  };
};

describe("readRestoreDispositionMeasure selects per reader", () => {
  beforeEach(() => {
    mocks.evidenceSource.clear();
    mocks.evidenceSource.set("pay-a-ledger", "provider-ledger");
    mocks.loadedPaymentIds.clear();
    for (const id of ["pay-a-mirror", "pay-a-ledger", "pay-a-bank", "pay-u-card"]) mocks.loadedPaymentIds.add(id);
    // pay-b-card is not loaded (no ledger rows to read), so it has no floor row.
    mocks.floorInputs.clear();
    mocks.floorInputs.set("pay-a-mirror", { amountCents: 30000, cardRefundCents: 0 });
    mocks.floorInputs.set("pay-a-ledger", { amountCents: 20000, cardRefundCents: 10000 });
    mocks.floorInputs.set("pay-a-bank", { amountCents: 5000, cardRefundCents: 0 });
    mocks.floorInputs.set("pay-u-card", { amountCents: 9000, cardRefundCents: 0 });
    mocks.handBacks.clear();
    mocks.findings = [
      // Explained by the pre-marker restores plus a genuine grant: shrinks but does not drop.
      finding({ paymentId: "pay-a-mirror", bookingId: "booking-a", amountCents: 30000, refundedAmountCents: 25000, cardRefundCents: 25000, accountCreditCents: 6500, expectedFloorCents: 30000, shortfallCents: 5000 }),
      // Explained by the restore alone: drops.
      finding({ paymentId: "pay-b-card", bookingId: "booking-b", amountCents: 10000, refundedAmountCents: 7000, cardRefundCents: 7000, accountCreditCents: 3000, expectedFloorCents: 10000, shortfallCents: 3000 }),
      // An unchanged booking: it must not reach the result.
      finding({ paymentId: "pay-u-card", bookingId: "booking-u", amountCents: 9000, refundedAmountCents: 1000, cardRefundCents: 1000, accountCreditCents: 2500, expectedFloorCents: 3500, shortfallCents: 2500 }),
    ];
  });

  it("measures only the bookings the one restore rule changes, with the club's cancelled day", async () => {
    const measure = await readRestoreDispositionMeasure(fakeDb() as never, ZONE);
    expect(measure.bookings).toEqual([
      { bookingId: "booking-a", cancelledOn: "2026-06-02", todayCents: 6500, afterCents: 1500 },
      { bookingId: "booking-b", cancelledOn: null, todayCents: 3000, afterCents: 0 },
    ]);
  });

  it("reader 1: only a refund-note-gap payment on legacy-mirror evidence, with its cash and gap before and after", async () => {
    const { legacyCash } = await readRestoreDispositionMeasure(fakeDb() as never, ZONE);
    // pay-a-mirror: mirror 25000 less the 1000 paid-another-way cash and the credit; 20000 covered.
    // pay-a-ledger has provider-ledger evidence; pay-a-bank is not Stripe; pay-b-card has no invoice and nothing refunded.
    expect(legacyCash).toEqual([
      { paymentId: "pay-a-mirror", bookingId: "booking-a", cashTodayCents: 17500, cashAfterCents: 22500, gapTodayCents: 0, gapAfterCents: 2500 },
    ]);
    // The coverage sum is asked of the resolved-note coverage the same payment's read returned.
    expect(sumRefundCreditNoteCoverageCents).toHaveBeenCalledWith("pay-a-mirror", mocks.resolvedSentinel, expect.anything());
  });

  it("reader 2: the floor of every loaded payment on a changed booking, today and after", async () => {
    const { reversalFloor } = await readRestoreDispositionMeasure(fakeDb() as never, ZONE);
    expect(reversalFloor).toEqual([
      { paymentId: "pay-a-bank", bookingId: "booking-a", floorTodayCents: 5000, floorAfterCents: 1500 },
      { paymentId: "pay-a-ledger", bookingId: "booking-a", floorTodayCents: 16500, floorAfterCents: 11500 },
      { paymentId: "pay-a-mirror", bookingId: "booking-a", floorTodayCents: 6500, floorAfterCents: 1500 },
    ]);
  });

  it("reader 3: the shortfall findings of changed bookings only, with the one-rule shortfall", async () => {
    const { shortfallAudit } = await readRestoreDispositionMeasure(fakeDb() as never, ZONE);
    expect(shortfallAudit).toEqual([
      { paymentId: "pay-a-mirror", bookingId: "booking-a", drops: false, shortfallTodayCents: 5000, shortfallAfterCents: 1500 },
      { paymentId: "pay-b-card", bookingId: "booking-b", drops: true, shortfallTodayCents: 3000, shortfallAfterCents: 0 },
    ]);
  });

  it("reader 4: only OPEN capacity-race tasks on changed bookings, by whether the credit still refuses", async () => {
    const { capacityRace } = await readRestoreDispositionMeasure(fakeDb() as never, ZONE);
    // Not task-b-other (not a race), task-a-done (not OPEN) or task-u-race (booking not changed).
    expect(capacityRace).toEqual([
      { taskId: "task-a-race", bookingId: "booking-a", refusesToday: true, refusesAfter: true },
      { taskId: "task-b-race", bookingId: "booking-b", refusesToday: true, refusesAfter: false },
    ]);
  });

  it("reader 5: only Stripe payments, reworded where the restore alone made them paid another way", async () => {
    const { capOverflow } = await readRestoreDispositionMeasure(fakeDb() as never, ZONE);
    // Not pay-a-bank (not Stripe) and not pay-u-card (its booking is unchanged).
    expect(capOverflow).toEqual([
      { paymentId: "pay-a-ledger", bookingId: "booking-a", paidAnotherWayToday: true, paidAnotherWayAfter: true },
      { paymentId: "pay-a-mirror", bookingId: "booking-a", paidAnotherWayToday: true, paidAnotherWayAfter: true },
      { paymentId: "pay-b-card", bookingId: "booking-b", paidAnotherWayToday: true, paidAnotherWayAfter: false },
    ]);
  });

  it("reader 5: a completed hand-back keeps the payment paid another way under either figure", async () => {
    mocks.handBacks.set("pay-b-card", 1);
    const { capOverflow } = await readRestoreDispositionMeasure(fakeDb() as never, ZONE);
    expect(capOverflow.find((row) => row.paymentId === "pay-b-card")).toMatchObject({ paidAnotherWayToday: true, paidAnotherWayAfter: true });
  });
});

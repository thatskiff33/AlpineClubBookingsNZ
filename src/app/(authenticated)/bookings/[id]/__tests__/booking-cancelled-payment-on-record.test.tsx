// ALP-941 (owner report, 18 Dec 2026). A cancelled booking whose payment took
// money and was refunded, with no payment event behind it, read three ways on
// one page: the headline said "No payment had been taken, so there is nothing
// to refund"; the Cancellation Outcome showed the original payment and its
// refund; and Transaction History put "Payment recorded" at the top, dated by
// the payment record's last edit, above the cancellation that came after it.
//
// The page's REAL loader, payment projection, narrative, timeline builder and
// both cards run here, over one booking; only the database is stubbed. So the
// headline, the outcome and the timeline are checked against each other, which
// is the thing that was broken. Fixtures only - no production data.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BookingEventType } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  auditLogs: vi.fn(),
  bookingEvents: vi.fn(),
  // The ledger sum of the booking's BOOKING_APPLIED rows (`deriveBookingAppliedCreditCents`).
  creditAggregate: vi.fn(),
  // #4069 stage 2: the booking the narrative's snapshot reads.
  bookingRow: vi.fn(),
}));

vi.mock("@/lib/prisma", async () => ({
  prisma: (await import("@/lib/__tests__/support/narrative-snapshot-double")).servesItsOwnSnapshot({
    booking: { findUnique: mocks.bookingRow },
    auditLog: { findMany: mocks.auditLogs },
    bookingEvent: { findMany: mocks.bookingEvents },
    memberCredit: { aggregate: mocks.creditAggregate },
    refundRequest: { findFirst: vi.fn().mockResolvedValue(null) },
    manualRefundTask: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    paymentRecoveryOperation: { findUnique: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
    payment: { findMany: vi.fn().mockResolvedValue([]) },
  }),
}));
vi.mock("@/lib/booking-cash-evidence", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-cash-evidence")),
  readBookingCashCover: (await import("@/lib/__tests__/support/narrative-snapshot-double")).fixtureCashCover,
}));
vi.mock("@/lib/rate-membership-label", () => ({ loadRateMembershipLabelResolver: vi.fn() }));
// The notes editor is a client form with nothing to say about the timeline.
vi.mock("@/components/booking-notes-editor", () => ({ BookingNotesEditor: () => null }));

import { BookingCancellationOutcome } from "../_components/booking-cancellation-outcome";
import { BookingNotesAndHistory } from "../_components/booking-notes-and-history";
import { loadBookingDetailHistory } from "../_lib/booking-detail-history";
import { resolveBookingDetailPayment } from "../_lib/booking-detail-payment";
import { renderBookingDetailMessages } from "../_lib/booking-detail-messages";
import type { BookingDetailRecord } from "../_lib/load-booking-detail";
import { bindClubFormat } from "@/lib/club-format-bound";
import { bindClubTime, requireClubTimeZone } from "@/lib/club-time";
import { cancelCardRefundEventReason } from "@/lib/cancel-card-refund-event-reason";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { DUPLICATE_CAPTURE_REFUND_EVENT_KIND } from "@/lib/duplicate-capture-refund-event";
import { escapeRegExp } from "@/lib/escape-regexp";
import { MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND, MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON } from "@/lib/manual-settlement-reversal-event";
import { JSDOM } from "jsdom";
import { CARD_PAYMENT_SOURCE, INTERNET_BANKING_PAYMENT_SOURCE } from "@/lib/payment-source";

const CLUB = bindClubTime(requireClubTimeZone("Pacific/Auckland"), CLUB_FORMAT_TEST);
const money = bindClubFormat(CLUB_FORMAT_TEST);

const CREATED = new Date("2026-04-10T01:00:00.000Z");
const CANCELLED = new Date("2026-04-12T00:00:00.000Z");
// Long after everything else: the payment record's last edit, which is what
// the timeline used to date the payment by.
const LAST_EDIT = new Date("2026-06-20T18:26:00.000Z");

type PaymentOverrides = Partial<{
  status: string;
  source: string;
  amountCents: number;
  refundedAmountCents: number;
  capturedRows: number;
  manuallyMarkedPaidAt: Date | null;
}>;

/** A cancelled booking; by default its $1.00 card payment was refunded in full. */
function cancelledBooking(
  payment: PaymentOverrides | null = {},
  booking: Partial<{ status: string; organiserSettled: boolean; parentBookingId: string | null; creditsFromCancellation: unknown[] }> = {},
) {
  return {
    id: "booking-1",
    status: "CANCELLED",
    deletedAt: null,
    notes: null,
    finalPriceCents: 100,
    checkIn: new Date("2026-08-01T00:00:00.000Z"),
    checkOut: new Date("2026-08-03T00:00:00.000Z"),
    createdAt: CREATED,
    memberId: "member-1",
    member: { id: "member-1", firstName: "Ada", lastName: "Lovelace", email: "ada@x.org" },
    organisationId: null,
    organisation: null,
    adminReviewStatus: null,
    adminReviewNotes: null,
    adminReviewReason: null,
    organiserSettled: false,
    parentBookingId: null,
    parentBooking: null,
    creditsFromCancellation: [],
    ...booking,
    payment: payment
      ? {
          status: payment.status ?? "REFUNDED",
          source: payment.source ?? "STRIPE",
          amountCents: payment.amountCents ?? 100,
          refundedAmountCents: payment.refundedAmountCents ?? 100,
          additionalAmountCents: 0,
          additionalPaymentStatus: null,
          transactions: [],
          createdAt: CREATED,
          updatedAt: LAST_EDIT,
          manuallyMarkedPaidAt: payment.manuallyMarkedPaidAt ?? null,
          creditAppliedCents: 0,
          changeFeeCents: null,
          _count: { transactions: payment.capturedRows ?? 0 },
          dashboardRefundAnswers: [],
          recoveryOperations: [],
          refunds: [],
        }
      : null,
    modifications: [],
    refundRequests: [],
    moneyReconciliation: null,
    guests: [],
    manualRefundTasks: [],
    creditsApplied: [],
  } as unknown as BookingDetailRecord;
}

const OWNER = { canAccessAdmin: false, canSeeAdminTools: false, canManageBooking: true, isBookingOwner: true, nonOwnerAdminViewer: false, canSeeOwnerCredit: true };
// #3991: a guest on the booking viewing it read-only; the owner's account credit is not theirs to read.
const LINKED_GUEST = { ...OWNER, canManageBooking: false, isBookingOwner: false, canSeeOwnerCredit: false };

async function page(booking: BookingDetailRecord, viewer: typeof OWNER = OWNER) {
  mocks.bookingRow.mockResolvedValue(booking);
  const history = await loadBookingDetailHistory({ booking, club: CLUB, viewer: viewer as never, format: CLUB_FORMAT_TEST });
  const payment = resolveBookingDetailPayment({
    booking,
    modules: { xeroIntegration: false, internetBankingPayments: false } as never,
    viewer: viewer as never,
    access: { isDeleted: false } as never,
    party: { hasProvisionalChildren: false, isProvisionalChild: false, isFlaggedProvisional: false } as never,
    amountOwed: history.amountOwed,
    narrativeState: history.bookingNarrative.state,
  });
  const outcome = renderToStaticMarkup(<BookingCancellationOutcome booking={booking} money={money} payment={payment} history={{ latestAppealOutcome: null }} />);
  const timeline = renderToStaticMarkup(
    <BookingNotesAndHistory booking={booking} viewer={{ refusalAudience: "member" } as never} club={CLUB} access={{ canCancel: false } as never} history={history} />,
  );
  return { history, payment, outcome, timeline, headline: history.bookingNarrative.message };
}

const cancelAudit = { id: "audit-cancel", action: "booking.cancel", details: null, createdAt: CANCELLED };

/** Account credit applied to the booking, in cents, as the ledger sums it (none by default). */
function appliedCredit(cents: number) {
  mocks.creditAggregate.mockResolvedValue({ _sum: { amountCents: cents ? -cents : null } });
}

beforeEach(() => {
  mocks.auditLogs.mockResolvedValue([cancelAudit]);
  mocks.bookingEvents.mockResolvedValue([]);
  appliedCredit(0);
});

describe("a cancelled booking that was paid and refunded, with no payment event (ALP-941)", () => {
  it("the headline, the outcome and the timeline agree that a payment was taken", async () => {
    const { headline, outcome, history, payment } = await page(cancelledBooking());

    // The outcome card always said so...
    expect(payment.originalPaymentCaptured).toBe(true);
    expect(outcome).toMatch(/Original payment:<\/span>\s*(<!-- -->)?\s*\$1\.00/);
    // ...and now the headline does too.
    expect(headline).not.toContain("No payment had been taken");
    expect(headline).toBe(
      "This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled. A payment of $1.00 had been recorded for it. The booking's cancellation details show what happened to it.",
    );
    expect(history.bookingNarrative.state).toBe("cancelled_post_payment");
  });

  it("the timeline keeps the payment below the cancellation and says its date is unknown", async () => {
    const { history, timeline } = await page(cancelledBooking());

    expect(history.bookingHistory.map((item) => item.title)).toEqual([
      "Booking cancelled",
      "Payment on record (date unknown)",
      "Booking created",
    ]);
    expect(timeline).toContain("Date unknown");
    // The last edit is never shown as when the payment happened.
    expect(timeline).not.toContain(CLUB.instantDateTime(LAST_EDIT));
    expect(timeline).not.toContain(CLUB.instantDate(LAST_EDIT));
    // The rows with a real time still show it.
    expect(timeline).toContain(CLUB.instantDateTime(CANCELLED));
    expect(timeline).toContain(CLUB.instantDateTime(CREATED));
  });

  it("does not show a free confirmation as the date of a later payment", async () => {
    mocks.bookingEvents.mockResolvedValue([
      { id: "e-free", type: BookingEventType.MEMBER_PAID, occurredAt: CREATED, amountCents: 0, reason: null, snapshot: null },
    ]);
    const { history } = await page(cancelledBooking());
    expect(history.bookingHistory.find((item) => item.id === "payment-fallback-success")).toMatchObject({
      title: "Payment on record (date unknown)",
      dateUnknown: true,
    });
  });

  it("a booking paid before payment events were stored and cancelled after reads the same", async () => {
    mocks.bookingEvents.mockResolvedValue([
      { id: "e-cancel", type: BookingEventType.CANCELLED, occurredAt: CANCELLED, amountCents: 100, reason: null, snapshot: { refundMethod: "card", refundPercentage: 100, paidAmountCents: 100, settledAmountCents: 100, retainedAmountCents: 0 } },
      { id: "e-refund", type: BookingEventType.REFUNDED, occurredAt: CANCELLED, amountCents: 100, reason: null, snapshot: null },
    ]);

    const { headline, payment } = await page(cancelledBooking());

    expect(payment.originalPaymentCaptured).toBe(true);
    expect(headline).toBe(
      "This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled on 12 Apr 2026. A payment of $1.00 had been recorded for it. The booking's cancellation details show what happened to it.",
    );
  });

  it("with the payment event, the timeline row is dated by it", async () => {
    const paidAt = new Date("2026-04-11T03:00:00.000Z");
    mocks.bookingEvents.mockResolvedValue([
      { id: "e-paid", type: BookingEventType.MEMBER_PAID, occurredAt: paidAt, amountCents: 100, reason: null, snapshot: null },
      { id: "e-cancel", type: BookingEventType.CANCELLED, occurredAt: CANCELLED, amountCents: null, reason: null, snapshot: null },
    ]);

    const { history, timeline, headline } = await page(cancelledBooking());

    expect(history.bookingHistory.map((item) => item.title)).toEqual(["Booking cancelled", "Payment recorded", "Booking created"]);
    expect(history.bookingHistory[1]?.occurredAt).toEqual(paidAt);
    expect(timeline).toContain(CLUB.instantDateTime(paidAt));
    expect(timeline).not.toContain("Date unknown");
    expect(headline).toContain("after paying $1.00 on 11 Apr 2026");
  });

  // Owner decision 1 (18 Dec 2026): a joiner whose share the group organiser
  // paid reads the same neutral sentence. Its settle records a payment event
  // with no amount, and the outcome card shows the joiner's share.
  it("an organiser-paid joiner's headline agrees with its outcome, and never says the joiner paid", async () => {
    mocks.bookingEvents.mockResolvedValue([
      { id: "e-paid", type: BookingEventType.MEMBER_PAID, occurredAt: new Date("2026-04-11T03:00:00.000Z"), amountCents: null, reason: "Settled by the group organiser as part of the combined group bill", snapshot: null },
      { id: "e-cancel", type: BookingEventType.CANCELLED, occurredAt: CANCELLED, amountCents: null, reason: null, snapshot: null },
    ]);
    const joiner = cancelledBooking(
      { status: "PARTIALLY_REFUNDED", source: "INTERNET_BANKING", amountCents: 4500, refundedAmountCents: 1500 },
      { organiserSettled: true, parentBookingId: "organiser-booking" },
    );

    const { headline, outcome, payment } = await page(joiner);

    expect(payment.originalPaymentCaptured).toBe(true);
    expect(outcome).toMatch(/Original payment:<\/span>\s*(<!-- -->)?\s*\$45\.00/);
    expect(headline).toContain("A payment of $45.00 had been recorded for it.");
    expect(headline).not.toContain("No payment had been taken");
    expect(headline).not.toMatch(/\byou(r)?\b/i);
  });

  // #4125: a capacity race's settle records no payment event; the payment
  // completed as the booking was cancelled, and the headline dates it so. The
  // timeline's row names the same moment, never "date unknown".
  it("a capacity race's payment is dated by its cancellation, as its headline dates it", async () => {
    mocks.bookingEvents.mockResolvedValue([
      { id: "e-cancel", type: BookingEventType.CANCELLED, occurredAt: CANCELLED, amountCents: 100, reason: null, snapshot: { policySummary: "x", refundMethod: "card", cancelledBecause: "capacity_race", refundPercentage: 100, paidAmountCents: 100, settledAmountCents: 100, retainedAmountCents: 0 } },
    ]);

    const { history, timeline, headline } = await page(cancelledBooking());

    expect(headline).toContain("after you paid $1.00 on 12 Apr 2026");
    const row = history.bookingHistory.find((item) => item.id === "payment-fallback-success");
    expect(row).toMatchObject({ title: "Payment recorded", occurredAt: CANCELLED });
    expect(timeline).not.toContain("Date unknown");
  });

  // #3924: a never-paid Internet Banking invoice a Xero credit note folded to
  // PARTIALLY_REFUNDED took no money. The headline, the outcome's badge and
  // original payment line, and the timeline still say so.
  it("a never-paid Internet Banking payment still reads as no payment taken on all three", async () => {
    const neverPaid = cancelledBooking({ status: "PARTIALLY_REFUNDED", source: "INTERNET_BANKING", refundedAmountCents: 40 });

    const { headline, outcome, payment, history } = await page(neverPaid);

    expect(payment.originalPaymentCaptured).toBe(false);
    expect(outcome).toContain("No original payment captured");
    // The badge too: nothing was taken, so nothing was "refunded to card".
    expect(payment.paymentDisplay?.label).toBe("Cancelled - No Payment Taken");
    expect(outcome).toContain("Cancelled - No Payment Taken");
    expect(outcome).not.toMatch(/Refunded to Card|Returned to the original payment method\./);
    expect(headline).toContain("No payment had been taken, so there is nothing to refund.");
    expect(history.bookingHistory.map((item) => item.title)).toEqual(["Booking cancelled", "Booking created"]);
  });

  // ALP-1009: a paid Internet Banking payment the cancellation refunded was
  // handed back by bank transfer or in cash, given as account credit, or
  // reduced by a Xero credit note. None of those is a card.
  it("MUTATION: a paid Internet Banking payment's refund names no card, and a card payment's does", async () => {
    const bank = await page(cancelledBooking({ source: "INTERNET_BANKING", capturedRows: 1 }));
    expect(bank.payment.paymentDisplay?.label).toBe("Refunded");
    expect(bank.payment.paymentDisplay?.detail).not.toMatch(/returned/i);
    expect(bank.outcome).toContain("Not refunded to a card.");
    expect(bank.outcome).not.toMatch(/to Card/);

    const card = await page(cancelledBooking({ source: "STRIPE", capturedRows: 1 }));
    expect(card.payment.paymentDisplay?.label).toBe("Refunded to Card");
  });

  it("a booking with no payment at all still reads as no payment taken", async () => {
    const { headline, outcome, payment, history } = await page(cancelledBooking(null));

    expect(payment.originalPaymentCaptured).toBe(false);
    expect(headline).toContain("No payment had been taken, so there is nothing to refund.");
    // With no payment row there is no badge to ask; the card says the badge's own sentence (`INV-SSOT`).
    expect(payment.paymentDisplay).toBeNull();
    expect(outcome).toContain("No original payment was captured for this booking, so nothing needed to be returned.");
    expect(history.bookingHistory.map((item) => item.title)).toEqual(["Booking cancelled", "Booking created"]);
  });
});

// The review of 18 Dec 2026: three more places on the same page that answered
// "was a payment taken?" for themselves. Each is now handed the rule's answer.
describe("the rest of the booking page is told the same answer (ALP-941)", () => {
  // Settled wholly by account credit: a $0 SUCCEEDED payment, nothing refunded.
  it("a credit-only cancellation's badge never says a payment was retained beside a headline saying none was taken", async () => {
    const { headline, outcome, payment } = await page(cancelledBooking({ status: "SUCCEEDED", amountCents: 0, refundedAmountCents: 0 }));

    expect(payment.originalPaymentCaptured).toBe(false);
    expect(headline).toContain("No payment had been taken, so there is nothing to refund.");
    expect(outcome).toContain("Cancelled - No Payment Taken");
    expect(outcome).toContain("No original payment was captured for this booking, so nothing needed to be returned.");
    expect(outcome).not.toMatch(/retained under the cancellation policy|Cancelled - No Refund/);
  });

  it("CONTROL: a payment the cancellation policy kept in full is still badged as retained", async () => {
    const { headline, outcome, payment } = await page(cancelledBooking({ status: "SUCCEEDED", refundedAmountCents: 0, capturedRows: 1 }));

    expect(payment.originalPaymentCaptured).toBe(true);
    expect(outcome).toContain("Cancelled - No Refund");
    expect(outcome).toContain("Original payment was retained under the cancellation policy.");
    // "What happened to it", not "what was returned": nothing was.
    expect(headline).toBe(
      "This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled. A payment of $1.00 had been recorded for it. The booking's cancellation details show what happened to it.",
    );
  });

  it("a booking released, brought back, paid and then cancelled never reads 'No payment was taken' above its original payment", async () => {
    mocks.bookingEvents.mockResolvedValue([
      { id: "e-bump", type: BookingEventType.BUMPED, occurredAt: new Date("2026-04-10T06:00:00.000Z"), amountCents: null, reason: null, snapshot: { flagged: false } },
      { id: "e-cancel", type: BookingEventType.CANCELLED, occurredAt: CANCELLED, amountCents: null, reason: null, snapshot: null },
    ]);

    const { headline, outcome, payment } = await page(cancelledBooking());

    expect(payment.originalPaymentCaptured).toBe(true);
    expect(outcome).toMatch(/Original payment:<\/span>\s*(<!-- -->)?\s*\$1\.00/);
    expect(headline).not.toMatch(/no payment/i);
    expect(headline).toContain("A payment of $1.00 had been recorded for it. The booking's cancellation details show what happened to it.");
  });

  it("a paid booking with no payment event never reads 'No payment was required'", async () => {
    const paid = cancelledBooking({ status: "SUCCEEDED", refundedAmountCents: 0, capturedRows: 1 }, { status: "PAID" });
    // #4069 stage 2: its one captured row, which the cash cover reads to call it covered.
    Object.assign((paid as unknown as { payment: object }).payment, {
      transactions: [{ id: "tx-1", stripePaymentIntentId: "pi_1", kind: "PRIMARY", source: "STRIPE", status: "SUCCEEDED", amountCents: 100, refundedAmountCents: 0, reason: null, createdAt: CREATED }],
    });
    mocks.auditLogs.mockResolvedValue([]);

    const { headline, history } = await page(paid);

    expect(headline).toBe("Thanks Ada, your stay from 1 Aug 2026 to 3 Aug 2026 is confirmed. A payment of $1.00 is recorded for it.");
    expect(history.bookingHistory.map((item) => item.title)).toEqual(["Payment on record (date unknown)", "Booking created"]);
  });

  it("a payment an officer recorded by hand is dated by when it was recorded, not 'date unknown'", async () => {
    const recordedAt = new Date("2026-04-11T05:00:00.000Z");
    const { history, timeline } = await page(cancelledBooking({ source: "INTERNET_BANKING", capturedRows: 1, manuallyMarkedPaidAt: recordedAt }));

    expect(history.bookingHistory.map((item) => item.title)).toEqual(["Booking cancelled", "Payment recorded", "Booking created"]);
    expect(history.bookingHistory[1]?.occurredAt).toEqual(recordedAt);
    expect(timeline).toContain(CLUB.instantDateTime(recordedAt));
    expect(timeline).not.toContain("Date unknown");
  });
});

// ALP-1001: a booking paid wholly by account credit is cancelled. The
// cancellation gives the credit back in whole or in part as the policy allows
// (`restoreCreditFromBooking`), or keeps it. No payment was taken, but neither
// the outcome card nor the headline may say nothing came back, or that there
// was nothing to refund, when credit came back or was kept. Both say it in the
// badge's words (`noPaymentCancellationWording`).
describe("a cancelled booking that took no payment says what became of its applied credit (ALP-1001)", () => {
  const RETURNED = "No original payment was captured for this booking. The account credit used for it was returned to the member's account.";
  const PART_RETURNED =
    "No original payment was captured for this booking. Part of the account credit used for it was returned to the member's account; the rest was not.";
  const KEPT = "No original payment was captured for this booking. The account credit used for it was not returned to the member's account.";
  /** As React escapes it in the markup. */
  const html = (sentence: string) => sentence.replace(/'/g, "&#x27;");
  const RESTORED_LINE = (amount: string) =>
    new RegExp(String.raw`Previously applied credit restored \(per the cancellation\s+policy\):<\/span>\s*(<!-- -->)?\s*` + escapeRegExp(amount), "g");
  const restore = (amountCents: number) => ({
    amountCents,
    description: "Credit restored from cancelled booking booking-1",
    type: "CANCELLATION_REFUND",
    restoredFromBookingId: "booking-1",
  });
  // Settled wholly by account credit: a $0 SUCCEEDED payment, nothing refunded.
  const creditPaid = (restoredCents: number) =>
    cancelledBooking({ status: "SUCCEEDED", amountCents: 0, refundedAmountCents: 0 }, { creditsFromCancellation: restoredCents ? [restore(restoredCents)] : [] });
  // Credit applied when the booking was made, cancelled before any payment row existed.
  const noPaymentRow = (restoredCents: number) => cancelledBooking(null, { creditsFromCancellation: restoredCents ? [restore(restoredCents)] : [] });
  /** What a reader of the card sees: its text, without the markup. */
  const text = (markup: string) => markup.replace(/<[^>]+>/g, " ");

  // [case, restored cents of the $1.00 applied, badge label, sentence]
  const CASES = [
    ["all of it returned", 100, "Cancelled - Credit Returned", RETURNED],
    ["part of it returned", 40, "Cancelled - Credit Partly Returned", PART_RETURNED],
    ["none of it returned", 0, "Cancelled - Credit Not Returned", KEPT],
  ] as const;

  it.each(CASES)("MUTATION: credit %s: the owner's headline and card say so, in one sentence", async (_case, restoredCents, label, sentence) => {
    appliedCredit(100);
    const { headline, outcome, payment } = await page(creditPaid(restoredCents));

    expect(payment.originalPaymentCaptured).toBe(false);
    expect(headline).toBe(`This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled. ${sentence}`);
    expect(headline).not.toContain("nothing to refund");
    expect(outcome).toContain(label);
    expect(outcome).toContain(html(sentence));
    expect(outcome).not.toContain("nothing needed to be returned");
    expect(outcome.match(RESTORED_LINE(`$${(restoredCents / 100).toFixed(2)}`)) ?? []).toHaveLength(restoredCents ? 1 : 0);
    // Still no payment was captured: none of the lines a captured payment shows.
    expect(outcome).toContain("No original payment captured");
    expect(outcome).not.toMatch(/Returned to original payment method|Non-refundable amount retained|Held as account credit/);
  });

  it("CONTROL: with no credit applied, the headline and card still say nothing needed to be returned", async () => {
    const { headline, outcome } = await page(creditPaid(0));

    expect(headline).toContain("No payment had been taken, so there is nothing to refund.");
    expect(outcome).toContain("Cancelled - No Payment Taken");
    expect(outcome).toContain("nothing needed to be returned");
  });

  it.each(CASES)("with no payment row at all, credit %s: the headline and card say so", async (_case, restoredCents, _label, sentence) => {
    appliedCredit(100);
    const { headline, outcome, payment } = await page(noPaymentRow(restoredCents));

    expect(payment.paymentDisplay).toBeNull();
    expect(outcome).toContain("Cancelled Before Payment");
    expect(outcome).toContain(html(sentence));
    expect(headline).toBe(`This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled. ${sentence}`);
    expect(outcome.match(RESTORED_LINE(`$${(restoredCents / 100).toFixed(2)}`)) ?? []).toHaveLength(restoredCents ? 1 : 0);
    expect(outcome).not.toContain("nothing needed to be returned");
  });

  // #3991: the owner's credit is not a linked guest's to read. Whatever the
  // credit did, they read one card and one headline, the same as a booking with
  // no credit at all.
  it.each(CASES)("a linked guest reads no credit and no figure when credit %s, with or without a payment row", async (_case, restoredCents) => {
    for (const booking of [creditPaid, noPaymentRow]) {
      appliedCredit(0);
      const plain = await page(booking(0), LINKED_GUEST);
      appliedCredit(100);
      const { outcome, headline } = await page(booking(restoredCents), LINKED_GUEST);
      const card = text(outcome);

      expect(card).not.toMatch(/credit/i);
      expect(card).not.toContain("$1.00");
      expect(card).toContain("No original payment was captured for this booking.");
      expect(card).not.toContain("nothing needed to be returned");
      expect(card).toBe(text(plain.outcome));
      expect(headline).toBe(plain.headline);
      expect(headline).not.toMatch(/credit/i);
    }
  });

  it("CONTROL: a captured payment's card keeps its restored-credit line where it was, once", async () => {
    appliedCredit(100);
    const { outcome } = await page(cancelledBooking({}, { creditsFromCancellation: [restore(100)] }));

    expect(outcome.match(RESTORED_LINE("$1.00"))).toHaveLength(1);
    expect(outcome).toContain("Refunded to Card");
    expect(outcome).not.toContain("Cancelled - Credit Returned");
  });

  // A club-edited message's {{creditRestored}} shows the figure the card shows,
  // with or without a payment row (it was blank with none).
  it("MUTATION: the creditRestored message token is the card's restored figure, with no payment row too", async () => {
    appliedCredit(100);
    for (const booking of [creditPaid(40), noPaymentRow(40)]) {
      const { history, payment } = await page(booking);
      const messages = renderBookingDetailMessages({
        booking,
        club: CLUB,
        money,
        modules: { xeroIntegration: false } as never,
        bookingMessages: new Proxy({}, { get: () => "Restored {{creditRestored}}" }) as never,
        bookingLodgeEmailSettings: { lodgeName: "", clubName: "", publicUrl: "", supportEmail: "" } as never,
        payment,
      });
      expect(history.amountOwed.appliedCreditCents).toBe(100);
      expect(messages.refundAppealDescription).toBe("Restored $0.40");
    }
  });
});

// ALP-1010: the applied account credit a cancellation did not return is shown
// as a figure on the Cancellation Outcome card, beside the restored figure,
// whether or not a payment was taken. It is kept by a policy tier, by an
// officer keeping more than the policy asks, or in the orphaned pre-#1547 shape
// (`orphaned-applied-credit-backfill.ts`), so the line says "not returned",
// never "under the policy". It is the owner's credit (#3991): a linked guest
// reads the same card as before.
describe("the Cancellation Outcome card shows the applied credit the cancellation did not return (ALP-1010)", () => {
  const KEPT_LINE = (amount: string) =>
    new RegExp(String.raw`Previously applied credit not returned:<\/span>\s*(<!-- -->)?\s*` + escapeRegExp(amount), "g");
  const ANY_KEPT_LINE = /not returned:/;
  const restore = (amountCents: number) => ({
    amountCents,
    description: "Credit restored from cancelled booking booking-1",
    type: "CANCELLATION_REFUND",
    restoredFromBookingId: "booking-1",
  });
  const heldAsCredit = (amountCents: number) => ({
    amountCents,
    description: "Cancellation refund for booking booking-1",
    type: "CANCELLATION_REFUND",
    restoredFromBookingId: null,
  });
  /** What a reader of the card sees: its text, without the markup. */
  const text = (markup: string) => markup.replace(/<[^>]+>/g, " ");

  // [case, booking, applied cents, kept figure, badge]
  const KEPT_CASES = [
    [
      "a paid booking the policy refunded nothing of",
      () => cancelledBooking({ status: "SUCCEEDED", refundedAmountCents: 0, capturedRows: 1 }),
      40,
      "$0.40",
      "Cancelled - No Refund",
    ],
    [
      "a paid booking refunded as account credit, part of its applied credit restored",
      () => cancelledBooking({ status: "REFUNDED", refundedAmountCents: 100, capturedRows: 1 }, { creditsFromCancellation: [heldAsCredit(100), restore(20)] }),
      50,
      "$0.30",
      "Credit Issued",
    ],
    [
      "a booking with no payment row, part of its applied credit restored",
      () => cancelledBooking(null, { creditsFromCancellation: [restore(40)] }),
      100,
      "$0.60",
      "Cancelled Before Payment",
    ],
    [
      "an orphaned pre-#1547 booking: credit applied, payment never taken, no restore row",
      () => cancelledBooking({ status: "PENDING", refundedAmountCents: 0, capturedRows: 0 }),
      40,
      "$0.40",
      // The badge for a payment never taken names no credit; the line is the only place it is told.
      "Cancelled Before Payment",
    ],
  ] as const;

  it.each(KEPT_CASES)("MUTATION: %s shows the owner the kept figure, once", async (_case, booking, appliedCents, kept, badge) => {
    appliedCredit(appliedCents);
    const { outcome } = await page(booking());

    expect(outcome).toContain(badge);
    expect(outcome.match(KEPT_LINE(kept)) ?? []).toHaveLength(1);
  });

  it("CONTROL: with all of the applied credit restored, the card shows no kept line", async () => {
    appliedCredit(100);
    const { outcome, payment } = await page(cancelledBooking({ status: "SUCCEEDED", refundedAmountCents: 0, capturedRows: 1 }, { creditsFromCancellation: [restore(100)] }));

    expect(payment.keptAppliedCreditCents).toBe(0);
    expect(outcome).toMatch(/Previously applied credit restored/);
    expect(outcome).not.toMatch(ANY_KEPT_LINE);
  });

  it("CONTROL: with no credit applied, the card shows no kept line", async () => {
    const { outcome } = await page(cancelledBooking({ status: "SUCCEEDED", refundedAmountCents: 0, capturedRows: 1 }));
    expect(outcome).not.toMatch(ANY_KEPT_LINE);
  });

  // #3991: whatever the credit did, a linked guest reads the card they read
  // with no credit applied at all: no kept line, no figure.
  it.each(KEPT_CASES)("MUTATION: a linked guest reads no kept line for %s, and an unchanged card", async (_case, booking, appliedCents) => {
    appliedCredit(0);
    const plain = await page(booking(), LINKED_GUEST);
    appliedCredit(appliedCents);
    const { outcome, headline, payment } = await page(booking(), LINKED_GUEST);

    expect(payment.keptAppliedCreditCents).toBeGreaterThan(0);
    expect(outcome).not.toMatch(ANY_KEPT_LINE);
    expect(text(outcome)).toBe(text(plain.outcome));
    expect(headline).toBe(plain.headline);
  });

  // An edited template could print the owner's credit to a linked guest; the
  // two credit tokens print blank for a viewer who may not see it.
  it("MUTATION: the creditRestored and creditAmount tokens print the owner's figures, and nothing to a linked guest", async () => {
    const booking = cancelledBooking({ status: "REFUNDED", refundedAmountCents: 100, capturedRows: 1 }, { creditsFromCancellation: [heldAsCredit(100), restore(20)] });
    const render = async (viewer: typeof OWNER) => {
      appliedCredit(50);
      const { payment } = await page(booking, viewer);
      return renderBookingDetailMessages({
        booking,
        club: CLUB,
        money,
        modules: { xeroIntegration: false } as never,
        bookingMessages: new Proxy({}, { get: () => "{{creditRestored}}|{{creditAmount}}" }) as never,
        bookingLodgeEmailSettings: { lodgeName: "", clubName: "", publicUrl: "", supportEmail: "" } as never,
        payment,
      }).refundAppealDescription;
    };

    expect(await render(OWNER)).toBe("$0.20|$1.00");
    expect(await render(LINKED_GUEST)).toBe("|");
  });
});

// ALP-1016: the card's refund remainder names the original payment method only
// for a card payment (`refundMethodWording`). Any other payment's remainder may
// have gone back by bank transfer or in cash, as edit-reduction account credit,
// or as a Xero credit note, so it reads "Refund or credit", the badge's and
// Finance > Payments' word. The figure, and who sees the row, are unchanged.
describe("the Cancellation Outcome card names the original payment method only for a card payment (ALP-1016)", () => {
  const restore = (amountCents: number) => ({
    amountCents,
    description: "Credit restored from cancelled booking booking-1",
    type: "CANCELLATION_REFUND",
    restoredFromBookingId: "booking-1",
  });
  const heldAsCredit = (amountCents: number) => ({
    amountCents,
    description: "Cancellation refund for booking booking-1",
    type: "CANCELLATION_REFUND",
    restoredFromBookingId: null,
  });
  const officer = { ...OWNER, canAccessAdmin: true, canSeeAdminTools: true, isBookingOwner: false, nonOwnerAdminViewer: true };
  /** Each figure row's text on the card, exactly as read: label, colon, space and figure. */
  const rows = (markup: string) =>
    [...JSDOM.fragment(markup).querySelectorAll(".grid > div")].map((row) => row.textContent ?? "");

  it.each([
    [CARD_PAYMENT_SOURCE, "Returned to original payment method"],
    [INTERNET_BANKING_PAYMENT_SOURCE, "Refund or credit"],
  ])("MUTATION: shows the exact %s refund remainder, and no private credit to a linked guest", async (source, label) => {
    // $100.00 paid; $20.00 refunded plus `held` kept as cancellation credit; $20.00 applied credit, `restored` of it given back.
    const mixed = (held: number, restored: number) => cancelledBooking(
      { source, status: "PARTIALLY_REFUNDED", capturedRows: 1, amountCents: 10000, refundedAmountCents: held + 2000 },
      { creditsFromCancellation: [heldAsCredit(held), restore(restored)] },
    );
    appliedCredit(2000);
    // An officer's timeline shows the booking's money verdict, so the officer's booking carries one.
    const reconciled = { state: "RECONCILED", reasons: [] } as const;
    for (const [viewer, booking] of [[OWNER, mixed(4000, 1000)], [officer, { ...mixed(4000, 1000), moneyReconciliation: reconciled } as BookingDetailRecord]] as const) {
      const { outcome } = await page(booking, viewer);
      expect(rows(outcome)).toContain(`${label}: $20.00`);
      expect(rows(outcome)).toContain("Held as account credit: $40.00");
      expect(rows(outcome)).toContain("Previously applied credit not returned: $10.00");
    }
    // Two bookings with the same remainder and different private credit read the same to a guest.
    const guestViews = [];
    for (const booking of [mixed(4000, 1000), mixed(3000, 500)]) {
      const { outcome } = await page(booking, LINKED_GUEST);
      expect(rows(outcome)).toContain(`${label}: $20.00`);
      // The retained figure differs and is shown, as before (#3991); the credit lines, figures and credit badge are not.
      expect(outcome).not.toMatch(/Held as account credit|Previously applied credit|Partial Credit|\$(5|10|15|30)\.00/);
      guestViews.push(rows(outcome).filter((row) => row.includes(`${label}:`)));
    }
    expect(guestViews[0]).toEqual(guestViews[1]);
  });

  it.each([[0, 0], [50, 50], [50, 60]])("keeps a $0.00 remainder when %i cents were refunded and %i held as credit", async (refundedAmountCents, held) => {
    const { outcome } = await page(cancelledBooking(
      { source: INTERNET_BANKING_PAYMENT_SOURCE, capturedRows: 1, status: refundedAmountCents ? "PARTIALLY_REFUNDED" : "SUCCEEDED", refundedAmountCents },
      { creditsFromCancellation: held ? [heldAsCredit(held)] : [] },
    ));
    expect(rows(outcome)).toContain("Refund or credit: $0.00");
  });

  it("shows no refund row without a payment, or for a payment never captured", async () => {
    for (const booking of [
      cancelledBooking(null),
      cancelledBooking({ source: INTERNET_BANKING_PAYMENT_SOURCE, status: "PARTIALLY_REFUNDED", refundedAmountCents: 40 }),
    ]) {
      expect((await page(booking)).outcome).not.toMatch(/Refund or credit:|Returned to original payment method:/);
    }
  });
});

// ALP-948. The opposite of ALP-941: a stored payment event outranked the
// payment. An officer recorded a payment by hand, reversed it, and the booking
// was cancelled unpaid; the headline still said "after paying $1.00 ... the full
// $0.00 was retained" beside an outcome that said no payment was captured. Each
// way a booking can have been paid, with the events and payment its own writers
// leave behind, read on the headline and the outcome card together.
describe("the payment record decides whether a stored payment event is told (ALP-948)", () => {
  const PAID_AT = new Date("2026-04-11T03:00:00.000Z");
  const stored = (id: string, type: BookingEventType, occurredAt: Date, amountCents: number | null, reason: string | null = null, snapshot: unknown = null) =>
    ({ id, type, occurredAt, amountCents, reason, snapshot });
  const paid = (amountCents: number | null, reason: string | null = null, at = PAID_AT) =>
    stored("e-paid", BookingEventType.MEMBER_PAID, at, amountCents, reason);
  const REVERSED = stored(
    "e-reversed", BookingEventType.CANCELLED, new Date("2026-04-11T04:00:00.000Z"), 100,
    MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON, { kind: MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND },
  );
  const CANCEL = stored("e-cancel", BookingEventType.CANCELLED, CANCELLED, null);
  const refundedToCard = [
    stored("e-cancel", BookingEventType.CANCELLED, CANCELLED, 100, null, { refundMethod: "card", refundPercentage: 100, paidAmountCents: 100, settledAmountCents: 100, retainedAmountCents: 0 }),
    stored("e-refund", BookingEventType.REFUNDED, CANCELLED, 100, cancelCardRefundEventReason({ cardRefundCents: 100, policy: { refundPercentage: 100, refundAmountCents: 100 }, shortfall: false, format: CLUB_FORMAT_TEST })),
  ];
  // What a hand-recorded payment becomes once reversed (PENDING) and the booking cancelled unpaid (FAILED).
  const reversedPayment = { status: "FAILED", source: INTERNET_BANKING_PAYMENT_SOURCE, refundedAmountCents: 0 };
  const PAID_HEADLINE = /after paying \$1\.00 on 11 Apr 2026/;
  const NOTHING_TAKEN = "This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled on 12 Apr 2026. No payment had been taken, so there is nothing to refund.";

  const restore = (amountCents: number) => ({
    amountCents, type: "CANCELLATION_REFUND", restoredFromBookingId: "booking-1", description: "Credit restored from cancelled booking booking-1",
  });

  it.each([
    ["a captured card payment, kept in full", [paid(100), CANCEL], { status: "SUCCEEDED", refundedAmountCents: 0, capturedRows: 1 }, PAID_HEADLINE],
    ["a card payment refunded in full", [paid(100), ...refundedToCard], { status: "REFUNDED", capturedRows: 1 }, /\$1\.00 was refunded/],
    ["a hand-recorded payment that stands", [paid(100, "manual_mark_paid"), CANCEL], { status: "SUCCEEDED", source: INTERNET_BANKING_PAYMENT_SOURCE, refundedAmountCents: 0, capturedRows: 1, manuallyMarkedPaidAt: PAID_AT }, PAID_HEADLINE],
    ["an organiser-paid joiner", [paid(null), CANCEL], { status: "SUCCEEDED", refundedAmountCents: 0 }, /A payment of \$1\.00 had been recorded for it\./],
  ] as const)("CONTROL: %s: the headline and the outcome both say a payment was taken", async (_case, events, payment, headlineSays) => {
    mocks.bookingEvents.mockResolvedValue([...events]);
    const read = await page(cancelledBooking(payment));

    expect(read.payment.originalPaymentCaptured).toBe(true);
    expect(read.outcome).toMatch(/Original payment:<\/span>\s*(<!-- -->)?\s*\$1\.00/);
    expect(read.headline).toMatch(headlineSays);
    expect(read.headline).not.toContain("No payment had been taken");
    expect(read.history.bookingNarrative.state).toBe("cancelled_post_payment");
  });

  it.each([
    ["with its reversal marker", [paid(100, "manual_mark_paid"), REVERSED, CANCEL]],
    // Before ALP-948 the marker was written best effort after the reversal's commit, so an old one can be missing.
    ["with its reversal marker lost", [paid(100, "manual_mark_paid"), CANCEL]],
  ] as const)("MUTATION: a hand-recorded payment reversed, then cancelled unpaid, %s: neither says a payment was taken", async (_case, events) => {
    mocks.bookingEvents.mockResolvedValue([...events]);
    const { headline, outcome, payment, history } = await page(cancelledBooking(reversedPayment));

    expect(payment.originalPaymentCaptured).toBe(false);
    expect(outcome).toContain("No original payment captured");
    expect(headline).toBe(NOTHING_TAKEN);
    expect(history.bookingNarrative.state).toBe("cancelled_pre_payment");
  });

  // The cancellation is the real one, never the reversal's marker (#2262); the refund
  // that settled something else (#2008) is not told as this booking's either.
  it("a reversed payment's booking names no refund, though one outside its settlement is stored", async () => {
    mocks.bookingEvents.mockResolvedValue([
      paid(100, "manual_mark_paid"), REVERSED,
      stored("e-dup", BookingEventType.REFUNDED, new Date("2026-04-11T05:00:00.000Z"), 5000, null, { kind: DUPLICATE_CAPTURE_REFUND_EVENT_KIND, duplicatePaymentIntentId: "pi_dup", settledPaymentIntentId: null, refundedAmountCents: 5000 }),
      CANCEL,
    ]);
    expect((await page(cancelledBooking(reversedPayment))).headline).toBe(NOTHING_TAKEN);
  });

  it("a booking paid wholly from account credit keeps its credit wording beside its $0 payment event", async () => {
    appliedCredit(100);
    mocks.bookingEvents.mockResolvedValue([paid(0), CANCEL]);
    const { headline, payment } = await page(cancelledBooking(
      { status: "SUCCEEDED", amountCents: 0, refundedAmountCents: 0 },
      { creditsFromCancellation: [restore(100)] },
    ));
    expect(payment.originalPaymentCaptured).toBe(false);
    expect(headline).toContain(payment.paymentDisplay!.detail);
    expect(headline).toContain("The account credit used for it was returned to the member's account.");
  });

  it("MUTATION: a reversed payment on a booking part covered by credit says what became of the credit, never that cash was paid", async () => {
    appliedCredit(40);
    mocks.bookingEvents.mockResolvedValue([paid(60, "manual_mark_paid"), REVERSED, CANCEL]);
    const { headline, payment } = await page(cancelledBooking(
      { ...reversedPayment, amountCents: 60 },
      { creditsFromCancellation: [restore(40)] },
    ));
    expect(payment.originalPaymentCaptured).toBe(false);
    expect(headline).toContain("No original payment was captured for this booking. The account credit used for it was returned to the member's account.");
    expect(headline).not.toMatch(/\$|after paying/);
  });

  it("CONTROL: part credit and part card tells the card part, as the outcome does", async () => {
    appliedCredit(40);
    mocks.bookingEvents.mockResolvedValue([paid(60), CANCEL]);
    const { headline, outcome } = await page(cancelledBooking({ status: "SUCCEEDED", amountCents: 60, refundedAmountCents: 0, capturedRows: 1 }));
    expect(outcome).toMatch(/Original payment:<\/span>\s*(<!-- -->)?\s*\$0\.60/);
    expect(headline).toContain("after paying $0.60 on 11 Apr 2026");
  });

  // Reversed because the amount or method was wrong, then paid by card: the
  // record says a payment was taken, and it is the card payment, not the first event.
  // With the marker lost, the payment's cleared hand-recorded stamp says the first was reversed.
  it.each([
    ["CANCELLED", "", [REVERSED]], ["PAID", "", [REVERSED]],
    ["CANCELLED", " with its marker lost", []], ["PAID", " with its marker lost", []],
  ] as const)("MUTATION: reversed, then paid by card, a %s booking%s tells the card payment and dates the timeline by it", async (status, _case, marker) => {
    const cardPaidAt = new Date("2026-04-11T23:00:00.000Z");
    const events = [paid(250, "manual_mark_paid"), ...marker, { ...paid(100, null, cardPaidAt), id: "e-card" }];
    mocks.bookingEvents.mockResolvedValue(status === "CANCELLED" ? [...events, { ...CANCEL, occurredAt: new Date("2026-04-13T00:00:00.000Z") }] : events);
    const booking = cancelledBooking({ status: "SUCCEEDED", refundedAmountCents: 0, capturedRows: 1 }, { status });
    // The captured row the cash cover reads for a live booking.
    Object.assign((booking as unknown as { payment: object }).payment, {
      transactions: [{ id: "tx-1", stripePaymentIntentId: "pi_1", kind: "PRIMARY", source: "STRIPE", status: "SUCCEEDED", amountCents: 100, refundedAmountCents: 0, reason: null, createdAt: CREATED }],
    });
    const { headline, history } = await page(booking);

    expect(headline).toContain("$1.00 on 12 Apr 2026");
    expect(headline).not.toContain("$2.50");
    expect(history.bookingHistory.find((item) => item.id === "payment-fallback-success")?.occurredAt).toEqual(cardPaidAt);
  });
});

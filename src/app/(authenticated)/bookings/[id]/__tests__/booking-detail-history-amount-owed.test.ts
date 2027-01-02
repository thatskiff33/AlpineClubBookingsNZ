import { beforeEach, describe, expect, it, vi } from "vitest";
import { ADULT_SUPERVISION_REVIEW_REASON } from "@/lib/booking-review";
import { BookingEventType } from "@prisma/client";

/**
 * #3991 (`INV-PAY-119`): the booking page's history narrative quotes what the
 * pay steps charge — the price plus a change fee recorded on the payment, less
 * the account credit applied to the booking — read from the one home,
 * `bookingAmountOwedCents`, with the credit from the ledger
 * (`deriveBookingAppliedCreditCents`), the same authority the card intent and
 * the payment-link page read. Before this the feed handed the narrative the
 * bare price, so a booking owing a fee or holding credit was quoted the wrong
 * figure.
 *
 * The REAL narrative resolver and the REAL credit derivation run here; only the
 * database and the timeline builder are stubbed. So a feed that drops the fee,
 * drops the credit, reads credit from anywhere but the ledger, or hands over
 * the bare price fails on the sentence the member reads.
 */

const mocks = vi.hoisted(() => ({
  memberCreditAggregate: vi.fn(),
  bookingEvents: vi.fn(),
  recoveryRows: vi.fn(),
  recoveryRow: vi.fn(),
  closeRecord: vi.fn(),
  record: vi.fn(),
  payments: vi.fn(),
  // #4069 stage 2: the booking the snapshot reads, and the cash cover read in it.
  bookingRow: vi.fn(),
  cashCover: vi.fn(),
  appealAudits: vi.fn(),
}));

vi.mock("@/lib/prisma", async () => ({
  prisma: (await import("@/lib/__tests__/support/narrative-snapshot-double")).servesItsOwnSnapshot({
    booking: { findUnique: mocks.bookingRow },
    auditLog: { findMany: mocks.appealAudits },
    bookingEvent: { findMany: mocks.bookingEvents },
    memberCredit: { aggregate: mocks.memberCreditAggregate },
    // #4097, #4125: a cancelled booking's shortfall tasks and card refund rows; #4145, #4516: a row's
    // "Paid another way" close record, a still-owed rest's record, and the payment's refunds.
    refundRequest: { findFirst: vi.fn().mockResolvedValue(null) },
    manualRefundTask: { findMany: mocks.record, count: vi.fn().mockResolvedValue(0), findFirst: mocks.closeRecord },
    paymentRecoveryOperation: { findUnique: mocks.recoveryRow, findMany: mocks.recoveryRows },
    payment: { findMany: mocks.payments },
    cardRefundDashboardAnswer: { findMany: vi.fn().mockResolvedValue([]) },
  }),
}));
vi.mock("@/lib/booking-cash-evidence", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-cash-evidence")),
  readBookingCashCover: mocks.cashCover,
}));
vi.mock("@/lib/booking-history", () => ({
  buildBookingHistoryItems: vi.fn().mockReturnValue([]),
}));
vi.mock("@/lib/rate-membership-label", () => ({
  loadRateMembershipLabelResolver: vi.fn(),
}));

import { loadBookingDetailHistory } from "../_lib/booking-detail-history";
import { resolveBookingDetailPayment } from "../_lib/booking-detail-payment";
import { resolveBookingDetailViewer } from "../_lib/booking-detail-viewer";
import { renderBookingDetailMessages } from "../_lib/booking-detail-messages";
import { bindClubFormat } from "@/lib/club-format-bound";
import { bindClubTime, requireClubTimeZone } from "@/lib/club-time";
import { bookingAppliedCreditWhere } from "@/lib/member-credit-booking-rows";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { givenCardRefundPaidInPart } from "@/lib/__tests__/support/card-refund-paid-in-part";
import { fixtureCashCover } from "@/lib/__tests__/support/narrative-snapshot-double";
import type { BookingCashCover } from "@/lib/booking-cash-evidence";

const CLUB = bindClubTime(requireClubTimeZone("Pacific/Auckland"), CLUB_FORMAT_TEST);

function bookingWith(payment: { changeFeeCents: number | null; creditAppliedCents?: number; capturedCents?: number } | null) {
  return {
    id: "booking-1",
    status: "PAYMENT_PENDING",
    finalPriceCents: 20000,
    checkIn: new Date("2026-08-01T00:00:00.000Z"),
    checkOut: new Date("2026-08-03T00:00:00.000Z"),
    createdAt: new Date("2026-07-01T00:00:00.000Z"),
    memberId: "member-1",
    member: { id: "member-1", firstName: "Ada", lastName: "Lovelace", email: "ada@x.org" },
    organisationId: null,
    organisation: null,
    adminReviewStatus: null,
    adminReviewNotes: null,
    adminReviewReason: null,
    payment: payment
      ? {
          status: payment.capturedCents ? "SUCCEEDED" : "PENDING",
          amountCents: payment.capturedCents ?? 0,
          refundedAmountCents: 0,
          additionalAmountCents: 0,
          additionalPaymentStatus: null,
          transactions: [],
          createdAt: new Date("2026-07-01T00:00:00.000Z"),
          updatedAt: new Date("2026-07-01T00:00:00.000Z"),
          creditAppliedCents: payment.creditAppliedCents ?? 0,
          changeFeeCents: payment.changeFeeCents,
          // #3924: what the Net Collected cash parts read on the pay projection.
          _count: { transactions: payment.capturedCents ? 1 : 0 },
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
    organiserSettled: false,
    creditsFromCancellation: [],
    parentBooking: null,
  } as never;
}

/** The ledger's `|Σ BOOKING_APPLIED|`, as the aggregate returns it (negative rows). */
function ledgerCredit(appliedCents: number) {
  mocks.memberCreditAggregate.mockResolvedValue({
    _sum: { amountCents: appliedCents === 0 ? null : -appliedCents },
  });
}

const OWNER = { canSeeAdminTools: false, canSeeOwnerCredit: true };
const LINKED_GUEST = { canSeeAdminTools: false, canSeeOwnerCredit: false };

async function historyFor(booking: never, viewer = OWNER) {
  mocks.bookingRow.mockResolvedValue(booking);
  return loadBookingDetailHistory({ booking, club: CLUB, viewer: viewer as never, format: CLUB_FORMAT_TEST });
}

async function narrativeFor(booking: never, viewer = OWNER) {
  return (await historyFor(booking, viewer)).bookingNarrative;
}

beforeEach(() => {
  vi.clearAllMocks();
  ledgerCredit(0);
  mocks.bookingEvents.mockResolvedValue([]);
  mocks.recoveryRows.mockResolvedValue([]);
  mocks.recoveryRow.mockResolvedValue(null);
  mocks.closeRecord.mockResolvedValue(null);
  mocks.record.mockResolvedValue([]);
  mocks.payments.mockResolvedValue([]);
  mocks.appealAudits.mockResolvedValue([]);
  mocks.cashCover.mockImplementation(fixtureCashCover);
});

// #4125: the booking page reads a cancelled booking's card refund row, so a
// refund the retries gave up on says the club will be in touch, never "on its way".
describe("booking page history narrative reads a cancelled card refund's row (#4125)", () => {
  it("a dead capacity-race refund says the club will be in touch", async () => {
    mocks.bookingEvents.mockResolvedValue([
      { type: BookingEventType.MEMBER_PAID, occurredAt: new Date("2026-05-02T00:00:00.000Z"), actorMemberId: null, amountCents: 20000, reason: null, snapshot: null },
      {
        type: BookingEventType.CANCELLED,
        occurredAt: new Date("2026-05-05T00:00:00.000Z"),
        actorMemberId: null,
        amountCents: 20000,
        reason: null,
        snapshot: { refundMethod: "card", cancelledBecause: "capacity_race", refundPercentage: 100, paidAmountCents: 20000, settledAmountCents: 20000, retainedAmountCents: 0 },
      },
    ]);
    mocks.recoveryRows.mockResolvedValue([
      { id: "op-1", idempotencyKey: "capacity_claim_failed_refund_recovery_booking-1_pi_1", status: "FAILED", attempts: 5, nextRetryAt: null },
    ]);

    const narrative = await narrativeFor({ ...(bookingWith({ changeFeeCents: null, capturedCents: 20000 }) as object), status: "CANCELLED" } as never);

    expect(narrative.message).toContain("$200.00 is being refunded to you; the club will be in touch about the card refund.");
    expect(narrative.message).not.toContain("on its way");
  });

  // #4516 (round-3 review 1): a dead card refund the treasurer paid back in part, the rest still owed - both parts,
  // never the whole as still owed; once a later close pays the rest, all that was paid back.
  it.each([
    ["while the rest is still owed", false, "$50.00 could not go back to your card and was paid back to you another way and $150.00 is being refunded to you; the club will be in touch about the card refund."],
    ["once a later close paid the rest", true, "$200.00 could not go back to your card and was paid back to you another way."],
  ] as const)("MUTATION: a card refund paid back in part says what was paid back %s", async (_when, restClosed, said) => {
    mocks.bookingEvents.mockResolvedValue([
      { type: BookingEventType.MEMBER_PAID, occurredAt: new Date("2026-05-02T00:00:00.000Z"), actorMemberId: null, amountCents: 20000, reason: null, snapshot: null },
      {
        type: BookingEventType.CANCELLED,
        occurredAt: new Date("2026-05-05T00:00:00.000Z"),
        actorMemberId: null,
        amountCents: 20000,
        reason: null,
        snapshot: { refundMethod: "card", refundPercentage: 100, paidAmountCents: 20000, settledAmountCents: 20000, retainedAmountCents: 0 },
      },
    ]);
    givenCardRefundPaidInPart(
      { rows: mocks.recoveryRows, row: mocks.recoveryRow, closeRecord: mocks.closeRecord, record: mocks.record, payments: mocks.payments },
      { bookingId: "booking-1", refundCents: 20000, paidBackCents: 5000, restClosed },
    );

    const narrative = await narrativeFor({ ...(bookingWith({ changeFeeCents: null, capturedCents: 20000 }) as object), status: "CANCELLED" } as never);

    expect(narrative.message).toContain(`Under the cancellation policy in effect at the time, ${said}`);
  });
});

// ALP-1192 (`INV-PAY-118`): read in the page's snapshot, so a refund paid, or put back on the queue, shows by itself.
describe("what has become of the latest appeal", () => {
  const cancelled = (refundRequests: object[]) =>
    ({ ...(bookingWith({ changeFeeCents: null, capturedCents: 20000 }) as object), status: "CANCELLED", refundRequests }) as never;
  const appeal = (id: string, status = "APPROVED") => ({ id, status, approvedAmountCents: 8000 });
  const handBack = (requestId: string, row: object) =>
    mocks.record.mockImplementation(async (args: { where?: { occurrenceKey?: { in?: string[] } } }) =>
      args.where?.occurrenceKey?.in?.includes(`refund-request-hand-back:${requestId}`)
        ? [{ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: `refund-request-hand-back:${requestId}`, amountCents: 8000, dismissalOutcome: null, ...row }]
        : []);

  it.each([
    ["owed", { status: "OPEN" }, { refundedAmountCents: 0, bankOrCashOwedAmountCents: 8000 }],
    ["declined", { status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS" }, { refundedAmountCents: 0, declinedAmountCents: 8000 }],
    ["raised in error", { status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR" }, { refundedAmountCents: 0, closedUnpaidAmountCents: 8000 }],
  ])("%s: the officers' reading of the latest approved appeal", async (_state, row, expected) => {
    handBack("rr-2", row);
    expect((await historyFor(cancelled([appeal("rr-2"), appeal("rr-1")]))).latestAppealOutcome).toMatchObject(expected);
  });

  it("reads the card part from the booking's own payment, with its other appeals beside it", async () => {
    const at = new Date("2026-06-20T00:00:05.000Z");
    const queued = {
      id: "op-1", type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", attempts: 0, nextRetryAt: at, idempotencyKey: "refund_request_refund_rr-2",
      amountCents: 8000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8000 }], paymentTransactionId: null, createdAt: at, succeededAt: null,
    };
    mocks.payments.mockImplementation(async (args: { where?: { id?: { in?: string[] } } }) =>
      args.where?.id?.in?.includes("pay-1")
        ? [{ id: "pay-1", booking: { refundRequests: [appeal("rr-2"), appeal("rr-1")] }, status: "SUCCEEDED", amountCents: 20000, refundedAmountCents: 0, refunds: [], dashboardRefundAnswers: [], recoveryOperations: [queued] }]
        : []);
    const booking = cancelled([appeal("rr-2"), appeal("rr-1")]) as { payment: object };
    booking.payment = { ...booking.payment, id: "pay-1" };

    expect((await historyFor(booking as never)).latestAppealOutcome).toMatchObject({ refundedAmountCents: 0, cardPendingAmountCents: 8000 });
    expect(mocks.appealAudits).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ action: "refund-request.approve", targetId: { in: ["rr-2", "rr-1"] } }) }),
    );
  });

  it("is never an older appeal's, and is null with no appeal", async () => {
    handBack("rr-2", { status: "OPEN" });
    expect((await historyFor(cancelled([appeal("rr-3"), appeal("rr-2")]))).latestAppealOutcome).toMatchObject({ refundedAmountCents: 0, unverifiedAmountCents: 8000, bankOrCashOwedAmountCents: 0 });
    expect((await historyFor(cancelled([]))).latestAppealOutcome).toBeNull();
  });
});

describe("booking page history narrative quotes the amount owed (#3991, INV-PAY-119)", () => {
  it("adds a change fee recorded on the payment to the price", async () => {
    const narrative = await narrativeFor(bookingWith({ changeFeeCents: 2500 }));
    expect(narrative.state).toBe("payable");
    // 200.00 + 25.00
    expect(narrative.message).toContain("$225.00 is due");
  });

  it("takes off the credit applied in the ledger, after adding the fee", async () => {
    ledgerCredit(5000);
    const narrative = await narrativeFor(bookingWith({ changeFeeCents: 2500 }));
    // 200.00 + 25.00 - 50.00
    expect(narrative.message).toContain("$175.00 is due");
    expect(mocks.memberCreditAggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: bookingAppliedCreditWhere("booking-1") }),
    );
  });

  it("reads credit from the ledger, the pay steps' authority, not the payment row's column", async () => {
    // The column says 90.00; the ledger, which the card intent charges against, says 50.00.
    ledgerCredit(5000);
    const narrative = await narrativeFor(bookingWith({ changeFeeCents: null, creditAppliedCents: 9000 }));
    expect(narrative.message).toContain("$150.00 is due");
  });

  it("says there is nothing to pay, naming the credit, when the credit covers price and fee", async () => {
    ledgerCredit(22500);
    const narrative = await narrativeFor(bookingWith({ changeFeeCents: 2500 }));
    expect(narrative.state).toBe("nothing_to_pay");
    expect(narrative.headline).toBe("Nothing to pay");
    expect(narrative.message).toContain("the account credit applied to it covers what it owes");
    expect(narrative.message).not.toMatch(/\$\d/);
  });

  it("still asks for the fee when credit covers only the price", async () => {
    ledgerCredit(20000);
    const narrative = await narrativeFor(bookingWith({ changeFeeCents: 2500 }));
    expect(narrative.state).toBe("payable");
    expect(narrative.message).toContain("$25.00 is due");
  });

  it("CONTROL: a plain booking with no payment row and no credit is quoted its price, as before", async () => {
    const narrative = await narrativeFor(bookingWith(null));
    expect(narrative.state).toBe("payable");
    expect(narrative.message).toContain("$200.00 is due");
  });

  it("CONTROL: a booking its cash covers keeps its paid narrative, untouched by what is owed", async () => {
    ledgerCredit(5000);
    mocks.cashCover.mockResolvedValueOnce({ kind: "covered" });
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.bookingEvent.findMany).mockResolvedValueOnce([
      {
        id: "ev-paid",
        type: BookingEventType.MEMBER_PAID,
        occurredAt: new Date("2026-07-02T00:00:00.000Z"),
        amountCents: 22500,
        reason: null,
        snapshot: null,
      },
    ] as never);
    const narrative = await narrativeFor({ ...(bookingWith({ changeFeeCents: 2500, capturedCents: 22500 }) as object), status: "PAID" } as never);
    expect(narrative.state).toBe("paid");
    expect(narrative.message).toContain("$225.00");
  });
});

/*
  #3991 review: a linked guest is not told about the owner's credit — the
  credit-election notice and every other money surface on the page withhold it
  from them. The amount they could already see stays.
*/
describe("booking page history narrative for a linked guest (#3991)", () => {
  it("says there is nothing to pay without naming the owner's credit", async () => {
    ledgerCredit(22500);
    const narrative = await narrativeFor(bookingWith({ changeFeeCents: 2500 }), LINKED_GUEST);
    expect(narrative.state).toBe("nothing_to_pay");
    expect(narrative.message).toMatch(/has nothing left to pay\.$/);
    expect(narrative.message).not.toMatch(/credit/i);
  });

  it("CONTROL: the owner, on the same booking, is told the credit covers it", async () => {
    ledgerCredit(22500);
    const narrative = await narrativeFor(bookingWith({ changeFeeCents: 2500 }));
    expect(narrative.message).toMatch(/credit/);
  });

  it("keeps the amount due, and the page's own figure keeps the real credit", async () => {
    ledgerCredit(5000);
    const history = await historyFor(bookingWith({ changeFeeCents: 2500 }), LINKED_GUEST);
    expect(history.bookingNarrative.message).toContain("$175.00 is due");
    expect(history.amountOwed).toEqual({ owedCents: 17500, dueCents: 17500, appliedCreditCents: 5000 });
  });
});

/*
  #3991 review: ONE credit source per page load. The pay card's total and the
  `{amountDue}` token used to come from the payment row's mirror column while the
  narrative read the ledger. Here the two disagree (column 90.00, ledger 50.00)
  and every figure the page shows must be the ledger's.
*/
describe("booking page data: the card, the {amountDue} token and the narrative agree (#3991)", () => {
  it("sizes all three from the ledger read the history loader returns", async () => {
    ledgerCredit(5000);
    const booking = bookingWith({ changeFeeCents: 2500, creditAppliedCents: 9000 });
    const viewer = { ...OWNER, canManageBooking: true, isBookingOwner: true, nonOwnerAdminViewer: false };
    const history = await historyFor(booking, viewer);
    const payment = resolveBookingDetailPayment({
      booking,
      modules: {} as never,
      viewer: viewer as never,
      access: { isDeleted: false } as never,
      party: { hasProvisionalChildren: false, isProvisionalChild: false, isFlaggedProvisional: false } as never,
      amountOwed: history.amountOwed,
      narrativeState: history.bookingNarrative.state,
    });
    const messages = renderBookingDetailMessages({
      booking,
      club: CLUB,
      money: bindClubFormat(CLUB_FORMAT_TEST),
      modules: { xeroIntegration: false } as never,
      bookingMessages: new Proxy({}, { get: () => "{{amountDue}}" }) as never,
      bookingLodgeEmailSettings: { lodgeName: "", clubName: "", publicUrl: "", supportEmail: "" } as never,
      payment,
    });

    // 200.00 + 25.00 - 50.00 (ledger), never - 90.00 (column)
    expect(payment.creditAppliedCents).toBe(5000);
    expect(payment.cardAmountDueCents).toBe(17500);
    expect(messages.paymentRequiredDescription).toBe("$175.00");
    expect(history.bookingNarrative.message).toContain("$175.00 is due");
  });
});

/*
  #4069 stage 2 (`INV-PAY-159`): the narrative's money facts - its events, the
  amount owed and the cash cover - are read through the snapshot's client, in a
  read-only RepeatableRead transaction, never the module client beside it.
*/
describe("booking page history narrative reads its money facts in one snapshot (#4069 stage 2)", () => {
  it("reads the events, the amount owed and the cash cover through the snapshot's client only", async () => {
    const { prisma } = await import("@/lib/prisma");
    const booking = bookingWith({ changeFeeCents: 2500 });
    const outside = () => {
      throw new Error("read outside the snapshot");
    };
    const executed: string[] = [];
    const tx = {
      $executeRaw: (strings: TemplateStringsArray) => {
        executed.push(strings.join(""));
        return Promise.resolve(0);
      },
      booking: { findUnique: vi.fn().mockResolvedValue(booking) },
      bookingEvent: { findMany: vi.fn().mockResolvedValue([]) },
      memberCredit: { aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: -5000 } }) },
    };
    const transaction = vi
      .spyOn(prisma as unknown as { $transaction: (...args: unknown[]) => unknown }, "$transaction")
      .mockImplementationOnce(async (run) => (run as (client: typeof tx) => unknown)(tx));
    mocks.bookingRow.mockImplementation(outside);
    mocks.bookingEvents.mockImplementation(outside);
    mocks.memberCreditAggregate.mockImplementation(outside);
    mocks.cashCover.mockImplementation(async (client: unknown, bookingId: string) => {
      expect(client, "the cash cover is read through the snapshot's client").toBe(tx);
      return fixtureCashCover(client as never, bookingId);
    });

    const history = await loadBookingDetailHistory({ booking, club: CLUB, viewer: OWNER as never, format: CLUB_FORMAT_TEST });

    expect(transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "RepeatableRead" }));
    expect(executed).toEqual(["SET TRANSACTION READ ONLY"]);
    expect(tx.bookingEvent.findMany).toHaveBeenCalledTimes(1);
    expect(mocks.cashCover).toHaveBeenCalledTimes(1);
    // 200.00 + 25.00 - 50.00, from the snapshot's credit.
    expect(history.amountOwed).toEqual({ owedCents: 17500, dueCents: 17500, appliedCreditCents: 5000 });
    expect(history.bookingNarrative.message).toContain("$175.00 is due");
  });

  it("quotes the cash cover's figure, not the price again, when cash already covers part of a paid booking", async () => {
    mocks.cashCover.mockResolvedValueOnce({ kind: "owes", cents: 2500 });
    const narrative = await narrativeFor({ ...(bookingWith({ changeFeeCents: 2500 }) as object), status: "PAID" } as never);
    expect(narrative.state).toBe("balance_owing");
    expect(narrative.message).toContain("$25.00 still to pay");
    expect(narrative.message).not.toContain("$225.00");
  });
});

/*
  #4069 stage 2, money-display review: the pay card and its "Payment required"
  banner are left out beside "Your group organiser pays", decided from the
  narrative state the same snapshot produced. No pay door takes an
  organiser-settled booking's money, so the card could not pay there. Every
  other cash-cover state keeps it: a member who owes must still be able to pay.
*/
describe("booking page pay card beside each cash-cover state (#4069 stage 2)", () => {
  const viewer = { ...OWNER, canManageBooking: true, isBookingOwner: true, nonOwnerAdminViewer: false };

  async function payCardFor(cover: BookingCashCover) {
    mocks.cashCover.mockResolvedValueOnce(cover);
    // A joiner the organiser pays for, confirmed and with no payment of their own.
    const booking = { ...(bookingWith(null) as object), status: "CONFIRMED", organiserSettled: true, parentBookingId: "organiser-booking" } as never;
    const history = await historyFor(booking, viewer);
    const payment = resolveBookingDetailPayment({
      booking,
      modules: {} as never,
      viewer: viewer as never,
      access: { isDeleted: false } as never,
      party: { hasProvisionalChildren: false, isProvisionalChild: false, isFlaggedProvisional: false } as never,
      amountOwed: history.amountOwed,
      narrativeState: history.bookingNarrative.state,
    });
    return { state: history.bookingNarrative.state, shown: payment.showCompletePaymentCard };
  }

  it("leaves the card out where the narrative says the group organiser pays", async () => {
    expect(await payCardFor({ kind: "organiser_pays" })).toEqual({ state: "organiser_pays", shown: false });
  });

  it.each([
    ["payable", { kind: "owes", cents: 20000 }],
    ["balance_owing", { kind: "owes", cents: 5000 }],
    ["payment_unconfirmed", { kind: "unknown", reason: "organiser-share-unproven" }],
  ] as const)("keeps the card on %s", async (state, cover) => {
    expect(await payCardFor(cover)).toEqual({ state, shown: true });
  });
});

/*
  #4069 stage 2, concurrency review: a cancellation landing between the page's
  own read and the narrative's snapshot is told whole, from the snapshot - its
  status, review outcome and restore rows together - never a CANCELLED status
  beside the stale record's "no restore".
*/
describe("booking page history narrative tells a status change from its snapshot alone (#4069 stage 2)", () => {
  it("passes the snapshot status to the guest banner when payment completes after the page read", async () => {
    const record = bookingWith(null);
    mocks.bookingRow.mockResolvedValue({ ...(record as object), status: "PAID" });
    mocks.cashCover.mockResolvedValueOnce({ kind: "covered" });
    const history = await loadBookingDetailHistory({ booking: record, club: CLUB, viewer: LINKED_GUEST as never, format: CLUB_FORMAT_TEST });
    expect(history.narrativeStatus).toBe("PAID");
  });

  // ALP-1276 (`INV-MOD-013`): every pay door refuses it, so the headline may not ask for payment.
  it.each([
    ["PENDING", "under_review", "AWAITING_REVIEW"],
    ["APPROVED", "payable", "PAYMENT_PENDING"],
  ])("words an unpaid booking whose review is %s as %s", async (adminReviewStatus, state, status) => {
    mocks.cashCover.mockResolvedValueOnce({ kind: "owes", cents: 20000 });
    const history = await historyFor({ ...(bookingWith(null) as object), requiresAdminReview: true, adminReviewStatus } as never);
    expect(history.bookingNarrative.state).toBe(state);
    expect(history.narrativeStatus).toBe(status);
  });

  it("a credit-paid booking cancelled after the page's read says its credit came back", async () => {
    ledgerCredit(20000);
    const record = bookingWith(null);
    const cancelled = {
      ...(record as object),
      status: "CANCELLED",
      creditsFromCancellation: [{ type: "CANCELLATION_REFUND", amountCents: 20000, description: null, restoredFromBookingId: "booking-1" }],
    };
    mocks.bookingEvents.mockResolvedValue([
      { type: BookingEventType.CANCELLED, occurredAt: new Date("2026-07-02T00:00:00.000Z"), amountCents: 0, reason: null, snapshot: null },
    ]);
    mocks.bookingRow.mockResolvedValue(cancelled);

    const history = await loadBookingDetailHistory({ booking: record, club: CLUB, viewer: OWNER as never, format: CLUB_FORMAT_TEST });

    expect(history.bookingNarrative.state).toBe("cancelled_pre_payment");
    expect(history.bookingNarrative.message).toContain("The account credit used for it was returned to the member's account.");
  });

  it("a request rejected after the page's read is told as declined, with the officer's reason", async () => {
    const record = bookingWith(null);
    mocks.bookingRow.mockResolvedValue({
      ...(record as object),
      status: "CANCELLED",
      adminReviewStatus: "REJECTED",
      adminReviewNotes: "No adult in the party",
    });

    const history = await loadBookingDetailHistory({ booking: record, club: CLUB, viewer: OWNER as never, format: CLUB_FORMAT_TEST });

    expect(history.bookingNarrative).toMatchObject({ state: "declined", message: "This booking request was declined: No adult in the party" });
  });
});

// The page's own viewer rule runs here, so each case is what that viewer's page is built from.
describe("the booking page's narrative shows a guest only what concerns their stay (ALP-1318)", () => {
  const NOTE = "Words the officer wrote";
  const REVIEW_REASON = "A child has no adult who has agreed to come on 4 Jul 2026.";

  async function historyAs(id: string, role: string, adminReviewStatus: "APPROVED" | "REJECTED") {
    const booking = {
      ...(bookingWith(null) as object),
      status: adminReviewStatus === "REJECTED" ? "CANCELLED" : "PAYMENT_PENDING",
      guests: [{ memberId: "member-1" }, { memberId: "guest-1" }, { memberId: "readonly-1" }],
      adminReviewStatus,
      adminReviewReason: REVIEW_REASON,
      adminReviewNotes: NOTE,
    } as never;
    const session = { user: { id, role: role === "ADMIN" ? "ADMIN" : "MEMBER", accessRoles: [{ role }] } } as never;
    return historyFor(booking, resolveBookingDetailViewer({ session, booking }));
  }

  it("tells a linked guest the booking was declined, without the review note", async () => {
    const history = await historyAs("guest-1", "USER", "REJECTED");
    expect(history.bookingNarrative).toMatchObject({ state: "declined", message: `This booking request was declined: ${ADULT_SUPERVISION_REVIEW_REASON}` });
    expect(JSON.stringify(history)).not.toContain(NOTE);
    // Nor the nights the stored reason names (ALP-1353).
    expect(JSON.stringify(history)).not.toContain(REVIEW_REASON);
  });

  it("words an approved booking for a linked guest from what is owed, never from the review note", async () => {
    const history = await historyAs("guest-1", "USER", "APPROVED");
    expect(history.bookingNarrative.state).toBe("payable");
    expect(JSON.stringify(history)).not.toContain(NOTE);
  });

  it.each([
    ["the owner, who is also a guest on the booking", "member-1", "USER"],
    ["a Booking Officer", "officer-1", "ADMIN_BOOKINGS"],
    ["a Full Admin", "admin-1", "ADMIN"],
    ["a read-only admin who is also a guest", "readonly-1", "ADMIN_READONLY"],
  ])("tells %s the note a declined booking was given", async (_label, id, role) => {
    const history = await historyAs(id, role, "REJECTED");
    expect(history.bookingNarrative.message).toBe(`This booking request was declined: ${NOTE}`);
  });
});

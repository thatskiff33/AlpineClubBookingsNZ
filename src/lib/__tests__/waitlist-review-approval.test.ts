/**
 * ALP-1269 (`INV-CAP-044`): approving a waitlist stay that was held for review.
 * What each case writes is proved on PostgreSQL in
 * `waitlist-nights-left.realdb.test.ts`; here every store is a mock, so each
 * decision (settle, refuse, send) is measured alone.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";

import { ApiError } from "@/lib/api-error";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const mock = vi.hoisted(() => ({
  charge: vi.fn(), lifecycle: vi.fn(), capacity: vi.fn(), ledger: vi.fn(), hosting: vi.fn(),
  drain: vi.fn(), hostingSettle: vi.fn(), queueInvoice: vi.fn(), kick: vi.fn(), send: vi.fn(),
  zone: vi.fn(), journal: vi.fn(), owed: vi.fn(), findBooking: vi.fn(),
}));
vi.mock("@/lib/waitlist-accepted-price", () => ({ chargeNightsLeftAtAcceptedPrice: mock.charge }));
vi.mock("@/lib/booking-amount-owed", () => ({ readBookingAmountOwed: mock.owed }));
vi.mock("@/lib/booking-modify-settlement", () => ({ applyLifecycleTransitions: mock.lifecycle }));
vi.mock("@/lib/capacity", () => ({ checkCapacityForGuestRanges: mock.capacity }));
vi.mock("@/lib/booking-ledger-confirmation-sync", () => ({ postStoredBookingConfirmationLedgerLines: mock.ledger }));
vi.mock("@/lib/adult-member-hosting-review", () => ({ enqueueOwnHostingCoverageReevaluation: mock.hosting }));
vi.mock("@/lib/booking-modification-settlement", () => ({ drainSupersededPrimaryIntents: mock.drain }));
vi.mock("@/lib/adult-member-hosting-coverage-drain", () => ({ settleHostingCoverageAfterCommit: mock.hostingSettle }));
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroBookingInvoiceOperation: mock.queueInvoice, kickQueuedXeroOutboxOperationsIfConnected: mock.kick,
}));
vi.mock("@/lib/waitlist-force-confirm", () => ({ FORCE_CONFIRM_INCLUDE: {}, sendForceConfirmedEmail: mock.send }));
vi.mock("@/lib/club-time/server", () => ({ clubTimeZone: mock.zone }));
vi.mock("@/lib/member-money/doors", () => ({ resolveBookingMoneyPostingContext: mock.journal }));
vi.mock("@/lib/prisma", () => ({ prisma: { booking: { findUnique: mock.findBooking } } }));

import type { WaitlistApprovalBooking } from "@/lib/waitlist-accepted-price";
import {
  approveParkedStay,
  finishParkedApproval,
  parkedApprovalContext,
  waitlistApprovalRefused,
} from "@/lib/waitlist-review-approval";

const day = (dayOfSeptember: number) => new Date(Date.UTC(2026, 8, dayOfSeptember));
const updateMany = vi.fn();
const tx = { booking: { updateMany } } as unknown as Prisma.TransactionClient;
const context = { format: CLUB_FORMAT_TEST, zone: "Pacific/Auckland", journal: "journal" } as never;

function guest(id: string, nights: number[]) {
  return {
    id, firstName: id, lastName: "Guest", isMember: false,
    stayStart: day(Math.min(...nights)), stayEnd: day(Math.max(...nights) + 1),
    nights: nights.map((night) => ({ stayDate: day(night), priceCents: 5000 })),
  };
}
function sam(over: Record<string, unknown> = {}) {
  return {
    id: "sam", lodgeId: "lodge", status: "AWAITING_REVIEW",
    checkIn: day(1), checkOut: day(4), waitlistRequestedCheckIn: day(1),
    finalPriceCents: 15000, capacityOverriddenAt: null, payment: null,
    guests: [guest("g1", [1, 2, 3])],
    ...over,
  } as unknown as WaitlistApprovalBooking;
}
const lifecycle = (over: Record<string, unknown> = {}) => mock.lifecycle.mockResolvedValue({
  zeroDollarAutoPaid: false, refundedExcessCreditCents: 0, supersededPrimaryPaymentIntents: [], ...over,
});
/** 08:00 NZST on that day of September. */
const at = (dayOfSeptember: number) => vi.setSystemTime(new Date(Date.UTC(2026, 7, 30 + dayOfSeptember, 20)));
const approve = (over: Record<string, unknown> = {}, ctx = context) =>
  approveParkedStay(tx, sam(over), "PAYMENT_PENDING", ctx, "officer");

beforeEach(() => {
  vi.resetAllMocks();
  at(2);
  mock.charge.mockResolvedValue(10000);
  mock.owed.mockResolvedValue({ dueCents: 15000 });
  lifecycle();
  mock.capacity.mockResolvedValue({ available: true });
  mock.queueInvoice.mockResolvedValue({ queueOperationId: "op" });
  updateMany.mockResolvedValue({ count: 1 });
});

const UNPARKED = { status: "PAYMENT_PENDING", requiresAdminReview: true, adminReviewStatus: "PENDING" };

describe("parkedApprovalContext", () => {
  it("reads the zone and the journal for a booking an approval may book, and nothing for any other", async () => {
    mock.zone.mockResolvedValue("Pacific/Auckland");
    mock.journal.mockResolvedValue("journal");
    for (const over of [{ status: "PENDING", hasNonMembers: true }, { status: "PAYMENT_PENDING", organiserSettled: true }, { status: "DRAFT" }, { status: "PAID" }]) {
      expect(await parkedApprovalContext(sam(over), CLUB_FORMAT_TEST)).toBeNull();
    }
    expect(mock.zone).not.toHaveBeenCalled();
    expect(await parkedApprovalContext(sam(), CLUB_FORMAT_TEST)).toEqual(context);
    for (const over of [{ status: "PAYMENT_PENDING" }, { status: "PENDING", hasNonMembers: false }]) {
      expect(await parkedApprovalContext(sam(over), CLUB_FORMAT_TEST)).toEqual(context);
    }
    expect(await parkedApprovalContext(sam({ waitlistRequestedCheckIn: null }), CLUB_FORMAT_TEST)).toEqual(context);
  });

  // ALP-1362: left unparked by someone who came off in a full lodge.
  it("reads them for a waitlist stay under review that was not parked, a hold with a non-member included", async () => {
    mock.zone.mockResolvedValue("Pacific/Auckland");
    mock.journal.mockResolvedValue("journal");
    expect(await parkedApprovalContext(sam(UNPARKED), CLUB_FORMAT_TEST)).toEqual(context);
    const held = { ...UNPARKED, status: "PENDING", hasNonMembers: true };
    expect(await parkedApprovalContext(sam(held), CLUB_FORMAT_TEST)).toEqual(context);
    expect(await parkedApprovalContext(sam({ ...held, waitlistRequestedCheckIn: null }), CLUB_FORMAT_TEST)).toBeNull();
  });
});

describe("approving a waitlist stay", () => {
  it.each([
    { waitlistRequestedCheckIn: null }, { status: "PENDING" },
    { ...UNPARKED, waitlistRequestedCheckIn: null }, { ...UNPARKED, status: "PAID" }, { ...UNPARKED, status: "CONFIRMED" },
  ])("leaves a booking with something to pay alone when approving it releases no waitlist stay (%o)", async (over) => {
    expect(await approve(over)).toBeNull();
    expect(mock.charge).not.toHaveBeenCalled();
    expect(mock.lifecycle).not.toHaveBeenCalled();
  });

  it("releases the nights left at the price they were accepted at", async () => {
    const release = await approve({ guests: [guest("g1", [1, 2, 3]), guest("g2", [1])] });
    expect(release).toMatchObject({
      settled: false,
      booking: { checkIn: day(2), finalPriceCents: 10000 },
      answer: { checkIn: "2026-09-02", checkOut: "2026-09-04", priceCents: 10000, removedGuestCount: 1, booked: false, creditReturnedCents: 0 },
      memberNote: "The night of 1 September has passed, so your booking is now for 2 to 4 September, for $100.00. 1 guest whose nights have passed is no longer on this booking.",
      audit: { before: { checkIn: "2026-09-01", priceCents: 15000 }, after: { checkIn: "2026-09-02", priceCents: 10000 } },
    });
    // The officer's answer is a count: no name in it.
    expect(JSON.stringify(release!.answer)).not.toContain("g2");
    expect(release!.audit).not.toHaveProperty("refundedExcessCreditCents");
    expect(updateMany).not.toHaveBeenCalled();
    expect(mock.capacity).not.toHaveBeenCalled();
  });

  it("does not price a stay again that no night has left", async () => {
    at(1);
    expect(await approve()).toMatchObject({ answer: { checkIn: "2026-09-01", priceCents: 15000, removedGuestCount: 0 }, memberNote: null });
    expect(mock.charge).not.toHaveBeenCalled();
  });

  it("gives the credit above the new price back by the rule an edit uses", async () => {
    lifecycle({ refundedExcessCreditCents: 7000 });
    const release = await approve();
    expect(mock.lifecycle).toHaveBeenCalledWith(tx, expect.objectContaining({
      bookingId: "sam", newFinalPriceCents: 10000, newCheckIn: day(2), feeRecordedByThisEditCents: 0,
      booking: expect.objectContaining({ status: "PAYMENT_PENDING", finalPriceCents: 15000 }),
    }));
    expect(release!.audit).toMatchObject({ refundedExcessCreditCents: 7000 });
    expect(release!.answer).toMatchObject({ booked: false, creditReturnedCents: 7000 });
  });

  describe("a stay with nothing left to pay", () => {
    beforeEach(() => {
      mock.charge.mockResolvedValue(0);
      lifecycle({ zeroDollarAutoPaid: true });
    });

    it("is booked in the same transaction, for the nights left", async () => {
      expect(await approve()).toMatchObject({ settled: true, answer: { priceCents: 0, booked: true } });
      expect(mock.capacity).toHaveBeenCalledWith("lodge", day(2), day(4), [expect.objectContaining({ stayStart: day(2) })], "sam", tx);
      expect(updateMany).toHaveBeenCalledWith({ where: { id: "sam", status: "PAYMENT_PENDING" }, data: { status: "PAID", nonMemberHoldUntil: null } });
      expect(mock.ledger).toHaveBeenCalledWith(tx, "sam", "journal");
      expect(mock.hosting).toHaveBeenCalledWith("sam", tx, { cause: "SYSTEM_CHANGE", actorMemberId: "officer" });
    });

    it("is refused when the lodge has no bed for it", async () => {
      mock.capacity.mockResolvedValue({ available: false, nightDetails: [{ wholeLodgeHeld: false }] });
      await expect(approve()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/no bed.*Nothing was changed\. Free a bed/) });
      expect(updateMany).not.toHaveBeenCalled();
      expect(mock.ledger).not.toHaveBeenCalled();
    });

    it("is booked over capacity when an officer let it in over capacity", async () => {
      mock.capacity.mockResolvedValue({ available: false, nightDetails: [{ wholeLodgeHeld: false }] });
      expect(await approve({ capacityOverriddenAt: day(1) })).toMatchObject({ settled: true });
    });

    it("posts nothing when something else changed the booking first", async () => {
      updateMany.mockResolvedValue({ count: 0 });
      await expect(approve()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Reload it/) });
      expect(mock.ledger).not.toHaveBeenCalled();
      expect(mock.hosting).not.toHaveBeenCalled();
    });
  });

  describe("a price that has already left the booking", () => {
    const unpaid = { source: "STRIPE", status: "PENDING", amountCents: 15000, xeroInvoiceId: null, transactions: [] };
    const paid = { ...unpaid, status: "SUCCEEDED" };

    it.each([
      ["a bank transfer", { ...unpaid, source: "INTERNET_BANKING" }],
      ["an invoice", { ...unpaid, xeroInvoiceId: "invoice" }],
      ["a payment taken", paid],
    ])("is not lowered under %s", async (_, payment) => {
      await expect(approve({ payment })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Decline this booking, then make a new one/) });
      expect(mock.lifecycle).not.toHaveBeenCalled();
    });

    it("is lowered under a card payment that was never taken", async () => {
      expect(await approve({ payment: unpaid })).toMatchObject({ answer: { priceCents: 10000 } });
    });

    it("is approved when the price stands", async () => {
      at(1);
      expect(await approve({ payment: { ...unpaid, xeroInvoiceId: "invoice" } })).toMatchObject({ answer: { priceCents: 15000 } });
    });
  });

  it("refuses a stay whose every night has passed", async () => {
    at(4);
    await expect(approve()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Every night/) });
    expect(mock.charge).not.toHaveBeenCalled();
  });

  it("refuses a booking that was held only after its context was read", async () => {
    await expect(approveParkedStay(tx, sam(), "PAYMENT_PENDING", null, "officer")).rejects.toMatchObject({ status: 409 });
  });
});

// ALP-1324 (`INV-MOD-065`): what commits is proved in `waitlist-nights-left.realdb.test.ts`.
describe("approving a stay not held from the waitlist", () => {
  const free = (over: Record<string, unknown> = {}, ctx: typeof context | null = context) =>
    approveParkedStay(tx, sam({ waitlistRequestedCheckIn: null, finalPriceCents: 0, originBookingRequest: null, heldForBookingRequest: null, ...over }), "PAYMENT_PENDING", ctx, "officer");
  beforeEach(() => {
    mock.owed.mockResolvedValue({ dueCents: 0 });
    lifecycle({ zeroDollarAutoPaid: true });
  });

  it("books the stay whole, asking for beds on the nights left", async () => {
    expect(await free()).toMatchObject({
      settled: true, memberNote: null, booking: { checkIn: day(1), finalPriceCents: 0 },
      answer: { checkIn: "2026-09-01", checkOut: "2026-09-04", priceCents: 0, removedGuestCount: 0, booked: true },
    });
    expect(mock.charge).not.toHaveBeenCalled();
    expect(mock.capacity).toHaveBeenCalledWith("lodge", day(2), day(4), [expect.objectContaining({ stayStart: day(2) })], "sam", tx);
    expect(updateMany).toHaveBeenCalledWith({ where: { id: "sam", status: "PAYMENT_PENDING" }, data: { status: "PAID", nonMemberHoldUntil: null } });
    expect(mock.ledger).toHaveBeenCalledWith(tx, "sam", "journal");
    expect(mock.hosting).toHaveBeenCalledTimes(1);
  });

  it("asks for no bed once the stay has finished", async () => {
    at(4);
    mock.capacity.mockResolvedValue({ available: false, nightDetails: [{ wholeLodgeHeld: false }] });
    expect(await free()).toMatchObject({ settled: true });
    expect(mock.capacity).not.toHaveBeenCalled();
  });

  it("is refused when the lodge has no bed for it", async () => {
    mock.capacity.mockResolvedValue({ available: false, nightDetails: [{ wholeLodgeHeld: false }] });
    await expect(free()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/no bed.*Nothing was changed\. Free a bed/) });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("names a whole-lodge hold as the cause, where freeing a bed would not help", async () => {
    mock.capacity.mockResolvedValue({ available: false, nightDetails: [{ wholeLodgeHeld: false }, { wholeLodgeHeld: true }] });
    await expect(free()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/another booking holds the whole lodge.*Nothing was changed\. Clear that hold/) });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["not parked", { status: "PAID" }],
    ["with a payment row", { payment: { id: "payment" } }],
    ["made from a booking request", { originBookingRequest: { id: "request" } }],
    ["holding beds for a booking request", { heldForBookingRequest: { id: "request" } }],
  ])("leaves a booking %s alone", async (_, over) => {
    expect(await free(over)).toBeNull();
    expect(mock.lifecycle).not.toHaveBeenCalled();
  });

  it("leaves a booking with something to pay alone", async () => {
    mock.owed.mockResolvedValue({ dueCents: 1 });
    expect(await free()).toBeNull();
    expect(mock.lifecycle).not.toHaveBeenCalled();
  });

  it("refuses a booking that was parked only after its context was read", async () => {
    await expect(free({}, null)).rejects.toMatchObject({ status: 409 });
  });
});

describe("waitlistApprovalRefused", () => {
  it("answers a refusal in its own words, and passes anything else on", async () => {
    const answer = waitlistApprovalRefused(new ApiError("No bed.", 409))!;
    expect([answer.status, await answer.json()]).toEqual([409, { error: "No bed." }]);
    expect(waitlistApprovalRefused(new ApiError("Not found.", 404))).toBeNull();
    expect(waitlistApprovalRefused(new Error("No bed."))).toBeNull();
  });
});

describe("finishParkedApproval", () => {
  const release = (settled: boolean) =>
    ({ settled, supersededPrimaryPaymentIntents: ["intent"] }) as unknown as Awaited<ReturnType<typeof approveParkedStay>>;
  const finish = (settled: boolean, notify = true) =>
    finishParkedApproval("sam", release(settled), CLUB_FORMAT_TEST, notify);

  it("does nothing for any other approval", async () => {
    await finishParkedApproval("sam", null, CLUB_FORMAT_TEST, true);
    expect(mock.drain).not.toHaveBeenCalled();
  });

  it("only cancels the card attempts of a stay still to be paid", async () => {
    await finish(false);
    expect(mock.drain).toHaveBeenCalledWith({ bookingId: "sam", supersededPrimaryPaymentIntents: ["intent"] });
    expect(mock.queueInvoice).not.toHaveBeenCalled();
    expect(mock.send).not.toHaveBeenCalled();
  });

  it("invoices a booked stay and tells the member", async () => {
    mock.findBooking.mockResolvedValue({ id: "sam", status: "PAID" });
    await finish(true);
    expect(mock.hostingSettle).toHaveBeenCalledWith({ bookingId: "sam" });
    expect(mock.queueInvoice).toHaveBeenCalledWith("sam", { invoiceEmailDelivery: null });
    await vi.waitFor(() => expect(mock.kick).toHaveBeenCalledWith({ limit: 1 }));
    expect(mock.send).toHaveBeenCalledWith({ id: "sam", status: "PAID" }, CLUB_FORMAT_TEST);
  });

  it("sends nothing when the officer chose not to tell the member, or the booking has moved on", async () => {
    await finish(true, false);
    expect(mock.findBooking).not.toHaveBeenCalled();
    mock.findBooking.mockResolvedValue({ id: "sam", status: "CANCELLED" });
    await finish(true);
    expect(mock.send).not.toHaveBeenCalled();
    expect(mock.queueInvoice).toHaveBeenCalledTimes(2);
  });

  it("stands when the invoice or the email fails", async () => {
    mock.queueInvoice.mockRejectedValue(new Error("down"));
    mock.findBooking.mockRejectedValue(new Error("down"));
    await expect(finish(true)).resolves.toBeUndefined();
    mock.queueInvoice.mockResolvedValue({ queueOperationId: null });
    await finish(true);
    expect(mock.kick).not.toHaveBeenCalled();
  });
});

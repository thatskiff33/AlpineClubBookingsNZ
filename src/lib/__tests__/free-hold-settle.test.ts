import { BookingStatus, type Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * ALP-1442 (`INV-MOD-065`): what each edit that leaves an unpaid booking with nothing to
 * pay comes to, decided here with the collaborators doubled. What they write, and that no
 * lodge goes over its beds, is proved in `unpaid-free-stay.realdb.test.ts`.
 */
const m = vi.hoisted(() => ({
  due: vi.fn(), beds: vi.fn(), gap: vi.fn(), openReview: vi.fn(), settle: vi.fn(), reconcile: vi.fn(), confirmation: vi.fn(),
  cancel: vi.fn(), cancelOwed: vi.fn(), deliverCancel: vi.fn(), cancelDependents: vi.fn(), reviewOwed: vi.fn(), logError: vi.fn(), bookingAfter: vi.fn(),
  hostsGroup: vi.fn(), drain: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: { booking: { findUnique: m.bookingAfter } } }));
vi.mock("@/lib/logger", () => ({ default: { error: m.logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/booking-amount-owed", () => ({ readBookingAmountOwed: m.due }));
vi.mock("@/lib/payment-bed-check", () => ({ checkBedsForPayment: m.beds }));
vi.mock("@/lib/adult-supervision-confirm", () => ({ judgeAtConfirm: m.gap, openConfirmReview: m.openReview }));
vi.mock("@/lib/released-stay-settle", async (importOriginal) => ({ ...((await importOriginal()) as object), settleReleasedStay: m.settle }));
vi.mock("@/lib/bed-allocation-lifecycle", () => ({ reconcileBedAllocationsForBookingWithLodgeLockHeld: m.reconcile }));
vi.mock("@/lib/paid-booking-confirmation-owed", () => ({ recordPaidConfirmationOwedUnlessUnkeyable: m.confirmation }));
vi.mock("@/lib/paid-booking-confirmation-after-commit", () => ({ queueInvoiceAndDeliverPaidConfirmation: vi.fn() }));
vi.mock("@/lib/hold-lodge-full-cancel", () => ({ cancelHoldForFullLodge: m.cancel }));
vi.mock("@/lib/free-hold-full-notices", () => ({ recordFreeHoldFullNoticesOwed: m.cancelOwed, deliverFreeHoldFullNotices: m.deliverCancel }));
vi.mock("@/lib/group-live-joiners", () => ({ hostsGroupWithLiveJoiner: m.hostsGroup }));
vi.mock("@/lib/booking-modification-settlement", () => ({ drainSupersededPrimaryIntents: m.drain }));
vi.mock("@/lib/booking-cancel", () => ({ cancelDependentBookings: m.cancelDependents }));
vi.mock("@/lib/booking-review-waiting-notice", () => ({ recordReviewWaitingOwed: m.reviewOwed, deliverReviewWaitingNotice: vi.fn() }));

import { finishFreeHold, settleFreeHold, settleFreeHoldAfterEdit, settleFreeStayAfterAnswer } from "@/lib/free-hold-settle";
import { InsufficientCapacityError } from "@/lib/over-capacity-confirmation";
import { PAID_CONFIRMATION_WITHHELD } from "@/lib/payment-reconciliation-sources";
import { NO_ROOM_GROUP_REVIEW_DETAIL, NO_ROOM_REVIEW_DETAIL, NO_ROOM_REVIEW_REASON } from "@/lib/review-reason-label";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const booking = {
  id: "b1", lodgeId: "l1", status: BookingStatus.PAYMENT_PENDING as BookingStatus, deletedAt: null, requiresAdminReview: false, adminReviewStatus: null,
  hasNonMembers: false, organiserSettled: false, checkIn: day("2026-09-04"), checkOut: day("2026-09-06"), waitlistRequestedCheckIn: null, finalPriceCents: 0,
  originBookingRequest: null as { id: string } | null, heldForBookingRequest: null, payment: null as Record<string, unknown> | null,
  guests: [{ id: "g1", stayStart: day("2026-09-04"), stayEnd: day("2026-09-06"), nights: [] }],
};
const update = vi.fn();
const context = { format: CLUB_FORMAT_TEST, journal: {} as never, today: day("2026-07-01"), actorMemberId: "pat", notifyMember: true };
function txWith(over: Partial<typeof booking> = {}) {
  const row = { ...booking, ...over };
  const find = vi.fn(async () => row);
  return { row: row as never, tx: { booking: { findUnique: find, findUniqueOrThrow: find, update } } as unknown as Prisma.TransactionClient };
}
const settle = (over: Partial<typeof booking>, extra: Partial<Parameters<typeof settleFreeHold>[2]> = {}) =>
  settleFreeHold(txWith(over).tx, "b1", { ...context, leftFree: { bedsAsked: false }, ...extra });
const edit = (over: Partial<typeof booking>, refuseWithoutBeds: boolean) => {
  const { row, tx } = txWith(over);
  return settleFreeHoldAfterEdit(tx, row, { ...context, leftFree: { bedsAsked: false }, refuseWithoutBeds });
};
const INTENTS = [{ paymentIntentId: "pi_1" }] as never[];
const ON_BANK_TRANSFER = { payment: { source: "INTERNET_BANKING", xeroInvoiceId: null, status: "PENDING" } };

beforeEach(() => {
  vi.clearAllMocks();
  m.due.mockResolvedValue({ dueCents: 0 });
  m.beds.mockResolvedValue({ mayPay: true });
  m.gap.mockResolvedValue(null);
  m.settle.mockResolvedValue({ zeroDollarAutoPaid: true, supersededPrimaryPaymentIntents: [] });
  m.confirmation.mockResolvedValue("owed");
  m.hostsGroup.mockResolvedValue(false);
  m.cancel.mockResolvedValue({ cancelledAt: day("2026-07-01"), creditRestoredCents: 2_000, supersededPrimaryPaymentIntents: INTENTS });
  m.cancelOwed.mockResolvedValue(["owed"]);
});

describe("settleFreeHold, for an unpaid booking", () => {
  it("books it from the status it has, once its beds are asked for", async () => {
    expect(await settle({})).toMatchObject({ outcome: "booked", paidConfirmation: "owed" });
    expect(m.beds).toHaveBeenCalledTimes(1);
    expect(m.settle).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ releasedTo: "PAYMENT_PENDING" }));
  });

  it("takes one only when an edit left it free: the hold job never does", async () => {
    expect(await settle({}, { leftFree: undefined })).toEqual({ outcome: "not-free" });
  });

  it("does not ask twice for beds the edit asked for, but always for a hold's", async () => {
    await settle({}, { leftFree: { bedsAsked: true } });
    expect(m.beds).not.toHaveBeenCalled();
    await settle({ status: BookingStatus.PENDING }, { leftFree: { bedsAsked: true } });
    expect(m.beds).toHaveBeenCalledTimes(1);
  });

  it.each([["one on a bank transfer", ON_BANK_TRANSFER], ["an organiser's place", { organiserSettled: true }], ["a request's booking", { originBookingRequest: { id: "r1" } }]])(
    "books %s, which it leaves alone on hold",
    async (_name, over) => {
      expect(await settle(over)).toMatchObject({ outcome: "booked" });
      expect(await settle({ ...over, status: BookingStatus.PENDING })).toEqual({ outcome: "not-free" });
    },
  );

  it.each([["still owes money", {}, 1], ["has an open review", { requiresAdminReview: true }, 0]])("leaves one that %s", async (_name, over, dueCents) => {
    m.due.mockResolvedValue({ dueCents });
    expect(await settle(over)).toEqual({ outcome: "not-free" });
    expect(m.settle).not.toHaveBeenCalled();
  });

  it("only settles a finished stay: no beds, no children's rule, no confirmation email", async () => {
    const finished = { checkIn: day("2026-06-01"), checkOut: day("2026-06-03") };
    expect(await settle(finished)).toMatchObject({ outcome: "booked", paidConfirmation: PAID_CONFIRMATION_WITHHELD });
    for (const unasked of [m.beds, m.gap, m.reconcile, m.confirmation]) expect(unasked).not.toHaveBeenCalled();
    expect(await settle({ ...finished, status: BookingStatus.PENDING })).toEqual({ outcome: "not-free" });
  });

  it("sends a child's night with no adult to an officer instead", async () => {
    m.gap.mockResolvedValue({ nights: ["2026-09-05"] });
    m.reviewOwed.mockResolvedValue("review");
    expect(await settle({})).toEqual({ outcome: "waits", owed: "review" });
    expect(m.settle).not.toHaveBeenCalled();
  });

  it.each([["one the approval books", {}, "free-hold"], ["one on a bank transfer", ON_BANK_TRANSFER, "free-then-edit"], ["an organiser's place", { organiserSettled: true }, "free-then-edit"]])(
    "tells the officer what approving does for %s",
    async (_name, over, cause) => {
      m.gap.mockResolvedValue({ nights: ["2026-09-05"] });
      await settle(over);
      expect(m.reviewOwed).toHaveBeenCalledWith(expect.anything(), { bookingId: "b1", cause });
    },
  );
});

describe("settleFreeHoldAfterEdit, in a full lodge", () => {
  beforeEach(() => m.beds.mockResolvedValue({ mayPay: false }));

  it("refuses an owner's or officer's edit", async () => {
    await expect(edit({}, true)).rejects.toBeInstanceOf(InsufficientCapacityError);
    expect(m.cancel).not.toHaveBeenCalled();
  });

  it("cancels it, guarded on its own status, when the edit may not be refused", async () => {
    expect((await edit({}, false)).freeHold).toEqual({ outcome: "cancelled", owed: ["owed"], supersededPrimaryPaymentIntents: INTENTS });
    expect(m.cancel).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: "b1" }), context.journal, expect.objectContaining({ snapshot: { flagged: false, freeHold: true } }), "PAYMENT_PENDING");
    expect(m.cancelOwed).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ bookingId: "b1", creditRestoredCents: 2_000 }));
  });

  it("keeps nothing of the edit when the cancel's claim is lost", async () => {
    m.cancel.mockResolvedValue(null);
    await expect(edit({}, false)).rejects.toThrow("INV-MOD-065");
    expect(m.cancelOwed).not.toHaveBeenCalled();
  });

  it.each([
    ["already invoiced", ON_BANK_TRANSFER, false, NO_ROOM_REVIEW_DETAIL, "free-no-room"],
    ["hosting a group somebody has joined", {}, true, NO_ROOM_GROUP_REVIEW_DETAIL, "free-hosts-group"],
  ])("opens a review on one %s, with its own reason, and cancels nothing", async (_name, over, hostsGroup, detail, cause) => {
    m.hostsGroup.mockResolvedValue(hostsGroup);
    expect((await edit(over, false)).freeHold).toMatchObject({ outcome: "waits" });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      requiresAdminReview: true, adminReviewStatus: "PENDING", adminReviewReason: NO_ROOM_REVIEW_REASON, memberReviewJustification: detail,
    }) }));
    expect(m.reviewOwed).toHaveBeenCalledWith(expect.anything(), { bookingId: "b1", cause });
    expect(m.cancel).not.toHaveBeenCalled();
  });

  it("an answer that changes no price is never refused, and settles only a stay yet to start", async () => {
    expect(await settleFreeStayAfterAnswer(txWith({}).tx, "b1", context)).toMatchObject({ outcome: "cancelled" });
    m.cancel.mockClear();
    expect(await settleFreeStayAfterAnswer(txWith({ checkIn: context.today }).tx, "b1", context)).toEqual({ outcome: "not-free" });
    expect(m.cancel).not.toHaveBeenCalled();
  });

  it("leaves a hold for the hold job", async () => {
    expect((await edit({ status: BookingStatus.PENDING }, false)).freeHold).toEqual({ outcome: "no-beds" });
    expect(m.cancel).not.toHaveBeenCalled();
  });
});

describe("finishFreeHold, for a cancelled booking", () => {
  const finish = () => finishFreeHold("b1", { outcome: "cancelled", owed: [], supersededPrimaryPaymentIntents: INTENTS }, { format: CLUB_FORMAT_TEST, job: "guestRemoval", actorMemberId: null });

  it("ends its card attempts, sends what it owes, and cancels what hangs off it, as its owner's act when nobody was signed in", async () => {
    m.bookingAfter.mockResolvedValue({ id: "b1", memberId: "pat" });
    await finish();
    expect(m.drain).toHaveBeenCalledWith({ bookingId: "b1", supersededPrimaryPaymentIntents: INTENTS });
    expect(m.deliverCancel).toHaveBeenCalledWith({ id: "b1", memberId: "pat" }, []);
    expect(m.cancelDependents).toHaveBeenCalledWith("b1", "pat", { ipAddress: "", format: CLUB_FORMAT_TEST, notifyMember: true });
  });

  it("never throws: the removal is saved and its emails stay owed", async () => {
    m.bookingAfter.mockRejectedValue(new Error("down"));
    await expect(finish()).resolves.toBeUndefined();
    expect(m.logError).toHaveBeenCalled();
  });
});

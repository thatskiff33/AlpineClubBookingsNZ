/**
 * An edit's one reading of the money held while an officer checks a credit note,
 * and the applied credit its preview quotes beside it (ALP-1230, `INV-PAY-195`),
 * on a fake transaction. The edits themselves run on PostgreSQL in
 * `bank-refund-beside-its-note.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ held: vi.fn(), giveBack: vi.fn(), policy: vi.fn(), underLock: vi.fn(async () => ({})) }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-inbound/unproved-note-refund", async (importOriginal) => ({ ...((await importOriginal()) as object), readHeldBankRefund: m.held }));
vi.mock("@/lib/card-plan-held-back", async (importOriginal) => ({ ...((await importOriginal()) as object), readCardPlanHeldBack: m.underLock, readCardPlanHeldBackAsAdvice: async () => ({}), cardPlanHeldBackCents: () => 0 }));
vi.mock("@/lib/booking-modify-credit-give-back", async (importOriginal) => ({ ...((await importOriginal()) as object), previewPaidReductionCreditGiveBackCents: m.giveBack }));

vi.mock("@/lib/cancellation", async (importOriginal) => ({ ...((await importOriginal()) as object), loadCancellationPolicy: m.policy }));

import { noReductionAgainstUnpaidAsk } from "@/lib/additional-ask-reduction";
import { refundableCashForModification } from "@/lib/booking-modify-settlement-options";
import { requireCalendarDate } from "@/lib/club-time";
import { readEditQuotedFigures } from "@/lib/edit-quoted-figures-read";
import { editRefundPartlyHeld } from "@/lib/held-edit-refund";

const payment = { id: "payment-1", bookingId: "booking-1", source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED", amountCents: 40_000, refundedAmountCents: 20_000, changeFeeCents: 0 };
const HELD = { spokenForCents: 0, heldCents: 20_000, leftAloneIfSecondCents: 20_000, waiting: null, memberId: "member-1", notes: [{}], uncountedCents: 0, asRead: { storedCents: 20_000, rowsCents: 20_000 } };
const client = (over = {}) => ({
  manualRefundTask: { aggregate: async () => ({ _sum: { amountCents: 0 } }) },
  payment: { findUnique: async () => payment, findUniqueOrThrow: async () => payment },
  ...over,
}) as never;
const reduction = noReductionAgainstUnpaidAsk(-10_000);

beforeEach(() => { vi.resetAllMocks(); m.underLock.mockResolvedValue({}); });

describe("one reading in an edit's transaction", () => {
  it("MUTATION: a credit note that arrives after the first read changes nothing in that edit", async () => {
    m.held.mockResolvedValueOnce(null).mockResolvedValue(HELD);
    // A real transaction client answers `$transaction` too, so nothing may tell the two apart by it.
    const tx = client({ $transaction: () => undefined });
    await expect(refundableCashForModification(tx, payment as never, reduction)).resolves.toBe(20_000);
    await expect(refundableCashForModification(tx, payment as never, reduction)).resolves.toBe(20_000);
    expect(m.held).toHaveBeenCalledTimes(1);
    // The next edit sees it.
    await expect(refundableCashForModification(tx, payment as never, noReductionAgainstUnpaidAsk(-10_000))).resolves.toBe(0);
  });

  it("MUTATION: a recount that lands after that read takes the note off the cash once, not twice", async () => {
    const uncounted = { ...HELD, spokenForCents: 10_000, heldCents: 15_000, leftAloneIfSecondCents: 15_000, uncountedCents: 10_000, asRead: { storedCents: 5_000, rowsCents: 5_000 } };
    const seen = { ...payment, refundedAmountCents: 5_000 };
    const db = (refundedAmountCents: number, rowsCents: number) => client({
      payment: { findUnique: async () => ({ ...payment, refundedAmountCents }), findUniqueOrThrow: async () => ({ ...payment, refundedAmountCents }) },
      paymentTransaction: { aggregate: async () => ({ _sum: { refundedAmountCents: rowsCents } }) },
    });
    const left = (refundedCents: number, rowsCents: number) => {
      m.held.mockResolvedValue(uncounted);
      return refundableCashForModification(db(refundedCents, rowsCents), seen as never, noReductionAgainstUnpaidAsk(-10_000));
    };
    await expect(left(5_000, 5_000)).resolves.toBe(20_000);
    await expect(left(15_000, 5_000)).resolves.toBe(20_000);
    // Grown by a refund on the rows instead: another refund, so the note is still left alone.
    await expect(left(15_000, 15_000)).resolves.toBe(10_000);
  });
});

it("MUTATION: the quoted figures count held cash as the bank payment's, so no applied credit is offered in its place", async () => {
  m.held.mockResolvedValue(HELD);
  m.giveBack.mockResolvedValue(0);
  await readEditQuotedFigures(client(), {
    booking: { id: "booking-1", status: "PAID", memberId: "member-1", member: { id: "member-1" }, payment } as never,
    price: { newFinalPriceCents: 30_000, priceDiffCents: -10_000, changeFeeCents: 0, netChargeCents: -10_000 }, reduction: noReductionAgainstUnpaidAsk(-10_000), settlementOptions: null, todayAtClub: requireCalendarDate("2026-07-01"),
  });
  expect(m.giveBack).toHaveBeenCalledWith(expect.objectContaining({ reductionCents: 10_000, cardBasisCents: 10_000 }));
});

describe("the preview", () => {
  const edit = { booking: { id: "booking-1", status: "PAID", checkIn: new Date("2026-08-01T00:00:00.000Z"), lodgeId: "lodge-1", payment } as never, todayAtClub: requireCalendarDate("2026-07-01"), untiered: false };
  const policy = (percent: number) => m.policy.mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: percent, creditRefundPercentage: percent, fixedFeeCents: 0, creditFixedFeeCents: 0 }]);

  it("MUTATION: says part of the refund is on hold only where the policy would pay some of it", async () => {
    m.held.mockResolvedValue(HELD);
    m.policy.mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: 50, creditRefundPercentage: 75 }]);
    await expect(editRefundPartlyHeld(client(), { ...edit, reduction: noReductionAgainstUnpaidAsk(-10_000) })).resolves.toEqual({ refundPartlyHeld: true, heldRefundCents: { card: 5_000, credit: 7_500 } });
    policy(0);
    await expect(editRefundPartlyHeld(client(), { ...edit, reduction: noReductionAgainstUnpaidAsk(-10_000) })).resolves.toEqual({ refundPartlyHeld: false, heldRefundCents: { card: 0, credit: 0 } });
  });

  it("MUTATION: never asks for the save's lock", async () => {
    m.held.mockResolvedValue(HELD);
    m.giveBack.mockResolvedValue(0);
    policy(50);
    await editRefundPartlyHeld(client(), { ...edit, reduction: noReductionAgainstUnpaidAsk(-10_000) });
    await readEditQuotedFigures(client(), {
      booking: { id: "booking-1", status: "PAID", memberId: "member-1", member: { id: "member-1" }, payment } as never,
      price: { newFinalPriceCents: 30_000, priceDiffCents: -10_000, changeFeeCents: 0, netChargeCents: -10_000 }, reduction: noReductionAgainstUnpaidAsk(-10_000), settlementOptions: null, todayAtClub: requireCalendarDate("2026-07-01"), advice: true,
    });
    expect(m.underLock).not.toHaveBeenCalled();
  });
});

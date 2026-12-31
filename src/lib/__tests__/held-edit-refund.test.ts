/**
 * An edit's one reading of the money held while an officer checks a credit note,
 * and the applied credit its preview quotes beside it (ALP-1230, `INV-PAY-194`),
 * on a fake transaction. The edits themselves run on PostgreSQL in
 * `bank-refund-beside-its-note.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ held: vi.fn(), giveBack: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-inbound/unproved-note-refund", async (importOriginal) => ({ ...((await importOriginal()) as object), readHeldBankRefund: m.held }));
vi.mock("@/lib/card-plan-held-back", async (importOriginal) => ({ ...((await importOriginal()) as object), readCardPlanHeldBack: async () => ({}), readCardPlanHeldBackAsAdvice: async () => ({}), cardPlanHeldBackCents: () => 0 }));
vi.mock("@/lib/booking-modify-credit-give-back", async (importOriginal) => ({ ...((await importOriginal()) as object), previewPaidReductionCreditGiveBackCents: m.giveBack }));

import { noReductionAgainstUnpaidAsk } from "@/lib/additional-ask-reduction";
import { refundableCashForModification } from "@/lib/booking-modify-settlement-options";
import { requireCalendarDate } from "@/lib/club-time";
import { readEditQuotedFigures } from "@/lib/edit-quoted-figures-read";

const payment = { id: "payment-1", bookingId: "booking-1", source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED", amountCents: 40_000, refundedAmountCents: 20_000, changeFeeCents: 0 };
const HELD = { spokenForCents: 0, heldCents: 20_000, leftAloneIfSecondCents: 20_000, waiting: null, memberId: "member-1", notes: [{}] };
const client = (over = {}) => ({
  manualRefundTask: { aggregate: async () => ({ _sum: { amountCents: 0 } }) },
  payment: { findUnique: async () => payment, findUniqueOrThrow: async () => payment },
  ...over,
}) as never;
const reduction = noReductionAgainstUnpaidAsk(-10_000);

beforeEach(() => { vi.resetAllMocks(); });

describe("one reading in an edit's transaction", () => {
  it("MUTATION: a credit note that arrives after the first read changes nothing in that edit", async () => {
    m.held.mockResolvedValueOnce(null).mockResolvedValue(HELD);
    const tx = client();
    await expect(refundableCashForModification(tx, payment as never, reduction)).resolves.toBe(20_000);
    await expect(refundableCashForModification(tx, payment as never, reduction)).resolves.toBe(20_000);
    expect(m.held).toHaveBeenCalledTimes(1);
    // The next edit sees it.
    await expect(refundableCashForModification(client(), payment as never, reduction)).resolves.toBe(0);
  });

  it("the preview, on the pooled client, reads it each time", async () => {
    m.held.mockResolvedValueOnce(null).mockResolvedValue(HELD);
    const pooled = client({ $transaction: () => undefined });
    await expect(refundableCashForModification(pooled, payment as never, reduction, { advice: true })).resolves.toBe(20_000);
    await expect(refundableCashForModification(pooled, payment as never, reduction, { advice: true })).resolves.toBe(0);
  });
});

it("MUTATION: the quoted figures count held cash as the bank payment's, so no applied credit is offered in its place", async () => {
  m.held.mockResolvedValue(HELD);
  m.giveBack.mockResolvedValue(0);
  await readEditQuotedFigures(client(), {
    booking: { id: "booking-1", status: "PAID", memberId: "member-1", member: { id: "member-1" }, payment } as never,
    price: { newFinalPriceCents: 30_000, priceDiffCents: -10_000, changeFeeCents: 0, netChargeCents: -10_000 }, reduction, settlementOptions: null, todayAtClub: requireCalendarDate("2026-07-01"),
  });
  expect(m.giveBack).toHaveBeenCalledWith(expect.objectContaining({ reductionCents: 10_000, cardBasisCents: 10_000 }));
});

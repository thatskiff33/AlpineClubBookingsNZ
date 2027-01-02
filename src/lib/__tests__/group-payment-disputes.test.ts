/**
 * ALP-1455 (`INV-PAY-154`, `INV-PAY-195`): which booking a dispute on a group's card payment reaches, and what each
 * booking shows, over a fake transaction whose rows are filtered as the queries ask. The group paid $90.00 on `A` for
 * Ann, had it refunded, and is on `B` now. `member-money-group-refunds.realdb.test.ts` proves it on PostgreSQL.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ORGANISER_CHILD_REFUND_KEY_PREFIX } from "@/lib/payment-recovery-keys";
import { matchesWhere, type WhereInput } from "./support/prisma-where";

vi.mock("server-only", () => ({}));

const A = "pi_first";
const B = "pi_second";
const ORGANISER = "organiser-booking";
const GROUP = "group-1";

const rows = vi.hoisted(() => ({
  settlement: {} as Record<string, unknown>,
  debts: [] as Record<string, unknown>[],
  disputes: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/prisma", () => {
  const filtered = (list: Record<string, unknown>[], where: WhereInput) => list.filter((row) => matchesWhere(row, where));
  return {
    prisma: {
      groupBookingSettlement: {
        findUnique: async ({ where }: { where: { stripePaymentIntentId: string } }) =>
          rows.settlement.stripePaymentIntentId === where.stripePaymentIntentId ? rows.settlement : null,
        findFirst: async ({ where }: { where: { groupBooking: { organiserBookingId: string } } }) =>
          where.groupBooking.organiserBookingId === "organiser-booking" ? rows.settlement : null,
      },
      // No receipt: a payment older than the ledger, which only Stripe's copy can prove.
      memberMoneyEvent: { findMany: async () => [], findUnique: async () => null },
      paymentRecoveryOperation: {
        findMany: async ({ where }: { where: WhereInput }) => filtered(rows.debts, where),
        findFirst: async ({ where }: { where: WhereInput }) => filtered(rows.debts, where)[0] ?? null,
      },
      stripeDispute: {
        findMany: async ({ where, select }: { where: WhereInput; select: Record<string, true> }) =>
          filtered(rows.disputes, where).map((row) => Object.fromEntries(Object.keys(select).map((field) => [field, row[field]]))),
      },
    },
  };
});

import { organiserBookingOfGroupCardPayment, readDisputesShownOnBooking } from "@/lib/group-payment-disputes";
import { prisma } from "@/lib/prisma";
import type { GroupCardPaymentEvidence } from "@/lib/organiser-child-refund-source";

const stripeCopy = (groupBookingId: string, status = "succeeded") =>
  vi.fn(async (id: string) => ({ id, status, amount_received: 9_000, metadata: { type: "group_settlement", groupBookingId } }) as unknown as GroupCardPaymentEvidence);
const dispute = (stripePaymentIntentId: string, overrides: Record<string, unknown> = {}) =>
  ({ stripeDisputeId: `dp_${stripePaymentIntentId}`, status: "OPEN", amountCents: 9_000, bookingId: ORGANISER, paymentId: null, stripePaymentIntentId, ...overrides });
const joiner = (name: string, status = "SUCCEEDED", source = "STRIPE") =>
  ({ id: name, organiserSettled: true, parentBookingId: ORGANISER, payment: { id: `pay-${name}`, status, source } });
const organiser = { id: ORGANISER, organiserSettled: false, parentBookingId: null, payment: null };
const shown = (booking: Parameters<typeof readDisputesShownOnBooking>[1]) => readDisputesShownOnBooking(prisma, booking);

beforeEach(() => {
  rows.settlement = { id: "settle-1", groupBookingId: GROUP, source: "STRIPE", stripePaymentIntentId: B, amountCents: 4_500, groupBooking: { organiserBookingId: ORGANISER } };
  rows.debts = [{
    paymentId: "pay-ann", paymentIntentId: A, idempotencyKey: `${ORGANISER_CHILD_REFUND_KEY_PREFIX}cancel_ann`, createdAt: new Date("2026-06-01T00:00:00.000Z"),
    booking: { organiserSettled: true, parentBookingId: ORGANISER },
  }];
  rows.disputes = [];
});

describe("whose group a disputed card payment settled", () => {
  it("the payment the group is on now names the organiser without asking Stripe", async () => {
    const ask = stripeCopy(GROUP);
    expect(await organiserBookingOfGroupCardPayment(B, ask)).toBe(ORGANISER);
    expect(ask).not.toHaveBeenCalled();
  });

  it("an earlier payment is found by its joiner's refund debt, once Stripe's copy proves it", async () => {
    const ask = stripeCopy(GROUP);
    expect(await organiserBookingOfGroupCardPayment(A, ask)).toBe(ORGANISER);
    expect(ask).toHaveBeenCalledExactlyOnceWith(A);
  });

  it("a payment Stripe says was another group's, or never succeeded, stays unplaced", async () => {
    expect(await organiserBookingOfGroupCardPayment(A, stripeCopy("another-group"))).toBeNull();
    expect(await organiserBookingOfGroupCardPayment(A, stripeCopy(GROUP, "canceled"))).toBeNull();
  });

  it("a payment no joiner's refund debt names is unplaced, and a debt of another kind names no group", async () => {
    const ask = stripeCopy(GROUP);
    expect(await organiserBookingOfGroupCardPayment("pi_unknown", ask)).toBeNull();
    rows.debts[0]!.idempotencyKey = "card_refund_for_something_else";
    expect(await organiserBookingOfGroupCardPayment(A, ask)).toBeNull();
    expect(ask).not.toHaveBeenCalled();
  });

  it("a failed Stripe read throws, so the webhook is redelivered", async () => {
    await expect(organiserBookingOfGroupCardPayment(A, async () => { throw new Error("Stripe unavailable"); })).rejects.toThrow("Stripe unavailable");
  });
});

describe("the disputes a booking shows", () => {
  it("each joiner shows only the dispute on the payment that paid for them, and the organiser both, told apart", async () => {
    rows.disputes = [dispute(A, { status: "LOST" }), dispute(B)];
    expect(await shown(joiner("ann", "REFUNDED"))).toEqual([{ stripeDisputeId: `dp_${A}`, status: "LOST", on: "organiser-payment" }]);
    expect(await shown(joiner("cy"))).toEqual([{ stripeDisputeId: `dp_${B}`, status: "OPEN", on: "organiser-payment" }]);
    expect(await shown(organiser)).toEqual([
      { stripeDisputeId: `dp_${A}`, status: "LOST", on: "earlier-group-payment" },
      { stripeDisputeId: `dp_${B}`, status: "OPEN", on: "this-booking" },
    ]);
  });

  it("a joiner no card payment has paid for shows none", async () => {
    rows.disputes = [dispute(B)];
    expect(await shown(joiner("new", "PENDING"))).toEqual([]);
    expect(await shown({ ...joiner("new"), payment: null })).toEqual([]);
  });

  it("the organiser's own booking payment is never called an earlier group payment", async () => {
    rows.disputes = [dispute("pi_own_stay", { paymentId: "pay-organiser" })];
    expect(await shown(organiser)).toEqual([{ stripeDisputeId: "dp_pi_own_stay", status: "OPEN", on: "this-booking" }]);
  });
});

/**
 * ALP-1144 (`INV-PAY-032`): what a press records when it is about to be handed
 * the group's outstanding card payment. The races are proved on PostgreSQL in
 * `group-settlement-invoice-binding-races.realdb.test.ts`.
 */
import { PaymentStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/stripe", () => ({ getPaymentIntent: vi.fn() }));
vi.mock("@/lib/email", () => ({ sendAdminPaymentFailureAlert: vi.fn() }));
vi.mock("@/lib/admin-alert-once", () => ({ sendAdminAlertOnceEver: vi.fn() }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

import { recordPaymentHandedBack, reusableCardIntent } from "@/lib/group-settlement-card-payment";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const updateMany = vi.fn();
const tx = { groupBookingSettlement: { updateMany } } as never;
const SETTLEMENT = {
  id: "settle-1",
  status: PaymentStatus.PENDING as PaymentStatus,
  amountCents: 9000,
  stripePaymentIntentId: "pi_read" as string | null,
  updatedAt: new Date("2026-06-29T01:00:00.000Z"),
};
const PRESS = { paymentIntentId: "pi_read" as string | null, amountCents: 9000, confirmedTotalCents: 9000 };

beforeEach(() => {
  updateMany.mockReset().mockResolvedValue({ count: 1 });
});

describe("recordPaymentHandedBack", () => {
  it("stamps the settlement still waiting on that payment, and leaves its own clock where it was", async () => {
    await recordPaymentHandedBack(tx, SETTLEMENT, PRESS);

    expect(updateMany.mock.calls).toEqual([
      [
        {
          where: { id: "settle-1", status: PaymentStatus.PENDING, stripePaymentIntentId: "pi_read" },
          data: { cardPaymentReusedAt: new Date(), updatedAt: SETTLEMENT.updatedAt },
        },
      ],
    ]);
  });

  it.each([
    ["there is no settlement", null, {}],
    ["the press read no payment it could be given", {}, { paymentIntentId: null }],
    ["neither the settlement nor the press has one", { stripePaymentIntentId: null }, { paymentIntentId: null }],
    ["another window has moved it to another payment", { stripePaymentIntentId: "pi_other" }, {}],
    ["the payment was declined", { status: PaymentStatus.FAILED }, {}],
    ["the payment was refunded", { status: PaymentStatus.REFUNDED }, {}],
    ["the payment is for another total", { amountCents: 4500 }, {}],
    ["somebody the press never listed is confirmed too", {}, { confirmedTotalCents: 13_500 }],
  ])("writes nothing when %s", async (_label, settlement, press) => {
    await recordPaymentHandedBack(tx, settlement && { ...SETTLEMENT, ...settlement }, { ...PRESS, ...press });

    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe("reusableCardIntent", () => {
  const intent = { id: "pi_read", client_secret: "cs_read", status: "requires_payment_method", currency: "nzd" };

  it("offers a payment still open in the club's currency", () => {
    expect(reusableCardIntent(intent as never, CLUB_FORMAT_TEST)).toEqual({
      paymentIntentId: "pi_read",
      clientSecret: "cs_read",
    });
  });

  it.each([
    ["none was read", null],
    ["Stripe has cancelled it", { ...intent, status: "canceled" }],
    ["it is in another currency", { ...intent, currency: "aud" }],
    ["Stripe gave no secret to open it with", { ...intent, client_secret: null }],
  ])("offers nothing when %s", (_label, read) => {
    expect(reusableCardIntent(read as never, CLUB_FORMAT_TEST)).toBeNull();
  });
});

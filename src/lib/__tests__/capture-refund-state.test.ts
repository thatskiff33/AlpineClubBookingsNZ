import { PaymentStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { captureRefundState } from "@/lib/payment-transaction-status";

/**
 * `captureRefundState` decides how much of one capture the club may still hand
 * back (`INV-ADDPAY-036`). Both inputs carry weight: a REFUNDED status holds
 * nothing back even when no refunded total was written, and the refunded total
 * decides it when the status was overwritten back to SUCCEEDED.
 */
const AMOUNT_CENTS = 2500;

describe("captureRefundState", () => {
  it.each([
    ["REFUNDED, refunded 0", PaymentStatus.REFUNDED, 0, { anyRefunded: true, heldCents: 0 }],
    ["REFUNDED, refunded 1000", PaymentStatus.REFUNDED, 1000, { anyRefunded: true, heldCents: 0 }],
    ["REFUNDED, refunded 2500", PaymentStatus.REFUNDED, 2500, { anyRefunded: true, heldCents: 0 }],
    ["SUCCEEDED, refunded 0", PaymentStatus.SUCCEEDED, 0, { anyRefunded: false, heldCents: 2500 }],
    ["SUCCEEDED, refunded 1000", PaymentStatus.SUCCEEDED, 1000, { anyRefunded: true, heldCents: 1500 }],
    ["SUCCEEDED, refunded 2500", PaymentStatus.SUCCEEDED, 2500, { anyRefunded: true, heldCents: 0 }],
    // Clamped at zero: never a negative amount still held.
    ["SUCCEEDED, refunded 3000", PaymentStatus.SUCCEEDED, 3000, { anyRefunded: true, heldCents: 0 }],
    [
      "PARTIALLY_REFUNDED, refunded 0",
      PaymentStatus.PARTIALLY_REFUNDED,
      0,
      { anyRefunded: true, heldCents: 2500 },
    ],
  ])("%s", (_name, status, refundedAmountCents, expected) => {
    expect(
      captureRefundState({ status, amountCents: AMOUNT_CENTS, refundedAmountCents }),
    ).toEqual(expected);
  });
});

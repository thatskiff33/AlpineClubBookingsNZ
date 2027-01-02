/**
 * #4521 (`INV-PAY-195`): the one rule for which of a group's payments paid for a joiner. The readers that use it are
 * proved where they are: `booking-ledger-projection-census-group.test.ts` (the nightly census and the group planner),
 * `booking-cash-evidence.test.ts` (the paid place), `member-money-group-receipts.test.ts` (the group census) and
 * `organiser-child-refund-source.test.ts` (the refund that comes out of it).
 */
import { describe, expect, it } from "vitest";

import { cardPaymentNamedByDebts, joinerShareCents, paidByEarlierGroupPayment, type JoinerRefundDebt } from "@/lib/group-joiner-payment";
import { ORGANISER_EXTRA_RECEIPT_REASON, ORGANISER_SHARE_RECEIPT_REASON } from "@/lib/organiser-extra-state";
import { BOOKING_CANCELLATION_REFUND_RECOVERY_PREFIX, buildOrganiserChildAppealRefundKey, buildOrganiserChildCancellationRefundKey, buildOrganiserChildModificationRefundKey } from "@/lib/payment-recovery-keys";

const MAY = new Date("2026-05-01T00:00:00.000Z");
const JUNE = new Date("2026-06-01T00:00:00.000Z");
const debt = (id: string, paymentIntentId: string, createdAt = MAY, idempotencyKey = buildOrganiserChildCancellationRefundKey("settle", "ana")): JoinerRefundDebt => ({ id, paymentIntentId, idempotencyKey, createdAt });
const onCard = (stripePaymentIntentId: string) => ({ source: "STRIPE" as const, stripePaymentIntentId });
const onBank = { source: "INTERNET_BANKING" as const, stripePaymentIntentId: null };

describe("which payment of a group paid for a joiner", () => {
  it("MUTATION: is the one their oldest debt to the organiser's card names, whichever door raised it, and a tie goes to the lower id", () => {
    const cut = debt("z", "pi_first", MAY, buildOrganiserChildModificationRefundKey("edit"));
    const appeal = debt("a", "pi_other", JUNE, buildOrganiserChildAppealRefundKey("request"));
    expect(cardPaymentNamedByDebts([appeal, cut])).toBe("pi_first");
    expect(cardPaymentNamedByDebts([debt("b", "pi_b"), debt("a", "pi_a")])).toBe("pi_a");
  });

  it("is named by no other recovery row: a refund of the joiner's own card says nothing of the group's", () => {
    expect(cardPaymentNamedByDebts([debt("own", "pi_own", MAY, `${BOOKING_CANCELLATION_REFUND_RECOVERY_PREFIX}ana`)])).toBeNull();
    expect(cardPaymentNamedByDebts([])).toBeNull();
  });

  it("MUTATION: is an earlier payment once the settlement is on another card payment or a bank transfer, and never while it is on it", () => {
    const debts = [debt("a", "pi_first")];
    expect(paidByEarlierGroupPayment(onCard("pi_first"), debts)).toBe(false);
    expect(paidByEarlierGroupPayment(onCard("pi_second"), debts)).toBe(true);
    expect(paidByEarlierGroupPayment(onBank, debts)).toBe(true);
    // A live bank request clears the card payment's name, so this record is damaged and has moved on from nothing.
    for (const named of ["pi_first", "pi_second"]) expect(paidByEarlierGroupPayment({ ...onBank, stripePaymentIntentId: named }, debts)).toBe(false);
    // No debt: nothing has gone back for them, so no later payment can have followed theirs.
    expect(paidByEarlierGroupPayment(onCard("pi_second"), [])).toBe(false);
  });
});

describe("a joiner's share of the group's payment", () => {
  it("MUTATION: is their payment less each extra the organiser paid, and never less one that failed or any other row", () => {
    const row = (amountCents: number, reason: string | null, status: "SUCCEEDED" | "FAILED" = "SUCCEEDED") => ({ amountCents, reason, status });
    expect(joinerShareCents({ amountCents: 4_500, transactions: [] })).toBe(4_500);
    expect(joinerShareCents({ amountCents: 5_500, transactions: [row(4_500, ORGANISER_SHARE_RECEIPT_REASON), row(1_000, ORGANISER_EXTRA_RECEIPT_REASON)] })).toBe(4_500);
    expect(joinerShareCents({ amountCents: 4_500, transactions: [row(1_000, ORGANISER_EXTRA_RECEIPT_REASON, "FAILED"), row(500, null)] })).toBe(4_500);
  });
});

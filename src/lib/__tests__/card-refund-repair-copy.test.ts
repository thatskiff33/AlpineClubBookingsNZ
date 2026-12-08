import { describe, expect, it } from "vitest";

import { deadRowSettleHint } from "@/lib/card-refund-dead-row";
import {
  DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL,
  DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER,
  DEAD_CARD_REFUND_REPAIR_COMMAND,
  DEAD_CARD_REFUND_REPAIR_SECTION,
  DEAD_CARD_REFUND_WRONG_BUTTON_REFUSAL,
  EXHAUSTED_CARD_REFUND_NOT_LISTED_HINT,
  GROUP_CARD_REFUND_LEGACY_OTHER_LIVE,
  GROUP_CARD_REFUND_LEGACY_PLAN_MISMATCH,
  GROUP_CARD_REFUND_NOT_THIS_INTENT_REFUSAL,
  GROUP_CARD_REFUND_UNKEYED_SAME_AMOUNT,
  HELD_ROW_NOTHING_LEFT_OWED_ADVICE,
  NOTHING_OWED_NO_REFUND_MATCHED_REFUSAL,
  ORGANISER_CARD_REFUND_WRONG_BUTTON_REFUSAL,
  SUPERSEDED_CHARGE_GAP_CLOSE_REFUSAL,
  SUPERSEDED_CHARGE_GAP_HINT,
  SUPERSEDED_PAYMENT_GAP_CLOSE_REFUSAL,
  SUPERSEDED_PAYMENT_SHORT_HINT,
  deadCardRefundRepairPointer,
} from "@/lib/card-refund-repair-copy";

/**
 * #5268: what Stuck States says about a dead card refund none of its buttons
 * can settle. Each sentence that asks for a developer names one procedure of
 * the written repair; a wrong button names the right one and asks for nobody.
 */

const pointer = (procedure: "A" | "B" | "C") =>
  `procedure ${procedure} of "Repair a card refund Stuck States cannot settle" in docs/MAINTENANCE.md`;

describe("the pointer to the written repair", () => {
  it("names the procedure, the section and the document, one way", () => {
    expect(DEAD_CARD_REFUND_REPAIR_SECTION).toBe("Repair a card refund Stuck States cannot settle");
    expect(DEAD_CARD_REFUND_REPAIR_COMMAND).toBe("pnpm run card-refund:dead-row-repair");
    for (const procedure of ["A", "B", "C"] as const) {
      expect(deadCardRefundRepairPointer(procedure)).toBe(pointer(procedure));
    }
  });
});

describe("a sentence that asks for a developer names its procedure", () => {
  it.each([
    ["Paid another way, superseded charge gap", SUPERSEDED_CHARGE_GAP_CLOSE_REFUSAL, "A"],
    // Review finding 2(b): the payment, not the charge, holds less; only a person can tell whether it is the same money.
    ["Paid another way, superseded payment gap", SUPERSEDED_PAYMENT_GAP_CLOSE_REFUSAL, "C"],
    ["Try the card again, where Paid another way cannot close it either", SUPERSEDED_CHARGE_GAP_HINT, "A"],
    ["Try the card again, where the payment as a whole holds less", SUPERSEDED_PAYMENT_SHORT_HINT, "C"],
    ["Nothing left owed, no Stripe refund matched", NOTHING_OWED_NO_REFUND_MATCHED_REFUSAL, "B"],
    ["a held row's note, nothing left owed", HELD_ROW_NOTHING_LEFT_OWED_ADVICE, "B"],
    ["an Exhausted row the settle list leaves out", EXHAUSTED_CARD_REFUND_NOT_LISTED_HINT, "B"],
    ["the row's booking is not its payment's", DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL, "C"],
    ["a group refund on another card payment", GROUP_CARD_REFUND_NOT_THIS_INTENT_REFUSAL, "C"],
    ["an old whole-group plan that no longer matches", GROUP_CARD_REFUND_LEGACY_PLAN_MISMATCH, "C"],
    ["another live refund on the old whole-group payment (#4361 stage 3)", GROUP_CARD_REFUND_LEGACY_OTHER_LIVE, "C"],
  ] as const)("%s: procedure %s", (_state, sentence, procedure) => {
    expect(sentence).toContain(pointer(procedure));
    expect(sentence).toMatch(/ask a developer to follow procedure [ABC] of /i);
    expect(sentence).not.toMatch(/reconcile/i);
    // One procedure a sentence: a reader is never sent to two.
    expect(sentence.match(/procedure [ABC] of/g)).toHaveLength(1);
  });

  it("the state that should not happen says so", () => {
    expect(DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL).toMatch(/which should not happen, so nothing was changed/);
  });

  it("a report-only group refusal says nothing was written", () => {
    for (const sentence of [
      GROUP_CARD_REFUND_NOT_THIS_INTENT_REFUSAL,
      GROUP_CARD_REFUND_LEGACY_PLAN_MISMATCH,
      GROUP_CARD_REFUND_LEGACY_OTHER_LIVE,
    ]) {
      expect(sentence).toMatch(/[Nn]othing was written/);
    }
  });
});

describe("an unkeyed refund of the same amount is recorded on the row", () => {
  it("names the row and asks for nobody", () => {
    expect(GROUP_CARD_REFUND_UNKEYED_SAME_AMOUNT).toMatch(/Record which Stripe refund paid it on this row/);
    expect(GROUP_CARD_REFUND_UNKEYED_SAME_AMOUNT).toMatch(/Paid another way/);
    expect(GROUP_CARD_REFUND_UNKEYED_SAME_AMOUNT).toMatch(/Nothing was written/);
    expect(GROUP_CARD_REFUND_UNKEYED_SAME_AMOUNT).not.toMatch(/developer|procedure/i);
  });
});

describe("a wrong button asks for nobody", () => {
  it.each([
    ["a row the single-booking buttons never show", DEAD_CARD_REFUND_WRONG_BUTTON_REFUSAL, /use the buttons shown on its row/],
    ["a refund out of the group organiser's card", ORGANISER_CARD_REFUND_WRONG_BUTTON_REFUSAL, /use Try the card again or Paid another way on its own row/],
  ] as const)("%s", (_state, sentence, names) => {
    expect(sentence).toMatch(names);
    expect(sentence).toMatch(/Refresh the list/);
    expect(sentence).not.toMatch(/developer|procedure/i);
  });
});

describe("the row's hint under Try the card again", () => {
  const owed = { ownCents: 10_000, owedCents: 10_000 };
  const superseded = (refundedAmountCents: number) => ({
    type: "REFUND_SUPERSEDED_PAYMENT",
    paymentId: "p-1",
    paymentTransaction: { paymentId: "p-1", amountCents: 10_000, refundedAmountCents },
  });

  it("MUTATION: a superseded charge that no longer holds what the row owes points to procedure A", () => {
    expect(deadRowSettleHint(superseded(3_000), owed)).toBe(SUPERSEDED_CHARGE_GAP_HINT);
    expect(deadRowSettleHint(superseded(3_000), owed)).toContain(pointer("A"));
  });

  it("MUTATION: a charge that holds what the row has to send while the payment holds less points to procedure C, not A", () => {
    expect(deadRowSettleHint(superseded(0), { ownCents: 10_000, owedCents: 3_000 })).toBe(SUPERSEDED_PAYMENT_SHORT_HINT);
    // The payment holding less than the charge too: lowering the row to the charge would still not settle it.
    expect(deadRowSettleHint(superseded(3_000), { ownCents: 10_000, owedCents: 3_000 })).toBe(SUPERSEDED_PAYMENT_SHORT_HINT);
  });

  it("delta review 1: MUTATION: both short, the payment no shorter than the charge, points to procedure A", () => {
    // The charge holds $70.00 of the row's $100.00, and the payment as a whole $70.00 or more: lowering the row settles both.
    expect(deadRowSettleHint(superseded(3_000), { ownCents: 10_000, owedCents: 7_000 })).toBe(SUPERSEDED_CHARGE_GAP_HINT);
    expect(deadRowSettleHint(superseded(3_000), { ownCents: 10_000, owedCents: 8_000 })).toBe(SUPERSEDED_CHARGE_GAP_HINT);
  });

  it("one that holds exactly what the row owes is settled on screen, with no developer", () => {
    expect(deadRowSettleHint(superseded(0), owed)).toBe("Settle it with Paid another way.");
  });
});

describe("the marker procedure B leaves on the row", () => {
  it("says who closed it and why, and names the issue", () => {
    expect(DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER).toMatch(/^Closed by a developer's repair: nothing left owed/);
    expect(DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER).toContain("(#5268)");
  });
});

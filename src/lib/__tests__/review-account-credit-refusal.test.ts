/**
 * ALP-1056 (`INV-PAY-150`): an edit review's account credit is allocated past the card plan's merged hold-back
 * (`createBookingModificationCredit`), so a completion short of headroom names the cash that holds it: a replaced
 * card payment's refund, or an open card refund row, never "more than was ever captured". The figures are read in the
 * completion's own transaction, under the locks the writer took (`accountCreditWriteRefusal`).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
const mockReadCardPlanHeldBack = vi.fn();
vi.mock("@/lib/card-plan-held-back", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/card-plan-held-back")),
  readCardPlanHeldBack: (...args: unknown[]) => mockReadCardPlanHeldBack(...args),
}));

import type { CardPlanHeldBack } from "@/lib/card-plan-held-back";
import {
  accountCreditWriteRefusal,
  HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE,
  REVIEW_CREDIT_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE,
  settlementWriteRefusal,
  SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE,
} from "@/lib/manual-refund-task-settlement-refusal";
import { RefundAllocationExceedsCapturedError, RefundAllocationRacedError } from "@/lib/payment-transactions";

const tx = { tag: "completion-tx" } as never;
const heldBack = (supersededCents: number, owedCents: number): CardPlanHeldBack => ({
  superseded: { byTransaction: new Map(supersededCents ? [["txn-old", supersededCents]] : []), totalCents: supersededCents },
  byTransaction: new Map([["txn-change", supersededCents + owedCents]]),
  owedHeldCents: owedCents,
});

describe("an edit review's account credit refused for want of headroom", () => {
  beforeEach(() => mockReadCardPlanHeldBack.mockReset());

  // MUTATION: drop the `account-credit` branch in `settlementWriteRefusal` (or hand it no owed figure) and this reads
  // "more than was ever captured".
  it("names the open card refund row that owes the cash (409), read in the completion's transaction", async () => {
    mockReadCardPlanHeldBack.mockResolvedValueOnce(heldBack(0, 10_000));
    expect(await accountCreditWriteRefusal(tx, new RefundAllocationExceedsCapturedError(), "payment-1"))
      .toMatchObject({ status: 409, message: REVIEW_CREDIT_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE });
    expect(mockReadCardPlanHeldBack).toHaveBeenCalledWith(tx, "payment-1");
  });

  it("names a replaced card payment's refund when a superseded capture holds the cash", async () => {
    mockReadCardPlanHeldBack.mockResolvedValueOnce(heldBack(6_500, 0));
    expect(await accountCreditWriteRefusal(tx, new RefundAllocationExceedsCapturedError(), "payment-1"))
      .toMatchObject({ status: 409, message: SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE });
  });

  it("is still 'more than was ever captured' (400) when nothing is held back", async () => {
    mockReadCardPlanHeldBack.mockResolvedValueOnce(heldBack(0, 0));
    expect(await accountCreditWriteRefusal(tx, new RefundAllocationExceedsCapturedError(), "payment-1"))
      .toMatchObject({ status: 400, message: expect.stringContaining("more than was ever captured") });
  });

  it("reads nothing for another refusal, or with no payment to allocate against", async () => {
    expect(await accountCreditWriteRefusal(tx, new RefundAllocationRacedError(), "payment-1")).toMatchObject({ status: 409, message: expect.stringContaining("changed while you were closing") });
    expect(await accountCreditWriteRefusal(tx, new RefundAllocationExceedsCapturedError(), null)).toMatchObject({ status: 400 });
    expect(mockReadCardPlanHeldBack).not.toHaveBeenCalled();
  });

  // ALP-1061: a hand-back's local allocation reads the owed figure too, in its own words, never the credit's.
  it("the account-credit refusal asks for less credit, not a wait; a hand-back's names the other refund in its own words", () => {
    expect(settlementWriteRefusal(new RefundAllocationExceedsCapturedError(), { kind: "local-allocation" }, 0, 10_000)).toMatchObject({ status: 409, message: HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE });
    // Review (money lens): the other refund sending never frees room, so neither refusal is a wait.
    expect(REVIEW_CREDIT_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE).toContain("Lower the credit");
    for (const message of [REVIEW_CREDIT_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE, HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE]) expect(message).not.toMatch(/once that refund has gone through/);
  });
});

describe("the completion's account-credit write is refused through it", () => {
  // MUTATION: put `settlementWriteRefusal(error)` back in the catch and this fails. The realdb proof of the refusal in a
  // live transaction is `edit-credit-card-plan-hold-back.realdb.test.ts`.
  it("resolveManualRefundTask's catch around writeEditReviewAccountCredit hands it the route's payment, in the completion's tx", () => {
    const source = readFileSync(path.join(process.cwd(), "src/lib/manual-refund-task-resolution.ts"), "utf8");
    const write = source.indexOf("accountCredit = await writeEditReviewAccountCredit(");
    expect(write).toBeGreaterThan(0);
    const catchBlock = source.slice(source.indexOf("} catch (error) {", write), source.indexOf("// What the member was actually credited", write));
    expect(catchBlock).toContain("throw await accountCreditWriteRefusal(tx, error, creditRoute.allocateAgainstPaymentId)");
  });
});

/**
 * ALP-1033 (`INV-PAY-129`): a cancellation's card shortfall part is paid past the cash open card refund rows owe, as
 * the plan that raised it was (`readCardPlanHeldBack`). Short while such a row is open, the refusal says to wait on
 * that refund; only with none owed is it the part's dismissal. Against PostgreSQL:
 * `door-card-refund-attribution-more.realdb.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import {
  CARD_SHORTFALL_CHECK_NOTHING_TO_ALLOCATE_MESSAGE,
  CARD_SHORTFALL_NOTHING_TO_ALLOCATE_MESSAGE,
  CARD_SHORTFALL_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE,
} from "@/lib/cancel-card-refund-shortfall-settle";
import { HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES, settlementWriteRefusal } from "@/lib/manual-refund-task-settlement-refusal";
import { RefundAllocationExceedsCapturedError } from "@/lib/payment-transactions";
import { owedHeldCentsOn } from "@/lib/card-plan-held-back";

const short = () => new RefundAllocationExceedsCapturedError();
const checkPart = { kind: "local-allocation", cardShortfall: { nothingToAllocateMessage: CARD_SHORTFALL_CHECK_NOTHING_TO_ALLOCATE_MESSAGE } };
const bankPart = { kind: "local-allocation", cardShortfall: {} };

describe("a card shortfall part short of cash another open card refund owes", () => {
  it("MUTATION: waits on that refund (409) while any is owed, for either part", () => {
    expect(settlementWriteRefusal(short(), checkPart, 0, 1)).toMatchObject({ message: CARD_SHORTFALL_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE, status: 409 });
    expect(settlementWriteRefusal(short(), bankPart, 0, 10_000)).toMatchObject({ message: CARD_SHORTFALL_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE, status: 409 });
  });

  it("is the part's own dismissal once nothing is owed", () => {
    expect(settlementWriteRefusal(short(), checkPart, 0, 0)).toMatchObject({ message: CARD_SHORTFALL_CHECK_NOTHING_TO_ALLOCATE_MESSAGE, status: 400 });
    expect(settlementWriteRefusal(short(), bankPart)).toMatchObject({ message: CARD_SHORTFALL_NOTHING_TO_ALLOCATE_MESSAGE, status: 400 });
  });

  // ALP-1061: every hand-back completed under lock(1) now reads the owed cash too, so its refusal names that refund
  // in its own words (`HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES`), never the part's wait.
  it("words another hand-back's refusal as its own, never a card shortfall part's wait", () => {
    expect(settlementWriteRefusal(short(), { kind: "local-allocation" }, 0, 10_000)).toMatchObject({ status: 409, message: HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES.treasurer });
    expect(settlementWriteRefusal(short(), { kind: "local-allocation" }, 0, 0)).toMatchObject({ status: 400, message: expect.stringContaining("more than was ever captured") });
  });
});

// ALP-1047 review (money): a capacity race's part is allocated on its own charge alone (`onlyTransactionIds`), so its
// refusal reads only the cash owed there (`owedHeldCentsOn`), never a refund owed on another charge of the payment.
describe("owedHeldCentsOn: the owed cash an allocation's refusal reads", () => {
  const heldBack = {
    superseded: { byTransaction: new Map([["txn-race", 300]]), totalCents: 300 },
    byTransaction: new Map([["txn-race", 300], ["txn-other", 5_000]]),
    owedHeldCents: 5_000,
  };

  it("MUTATION: scoped to the race's charge, cash owed only on another charge counts nothing", () => {
    expect(owedHeldCentsOn(heldBack, ["txn-race"])).toBe(0);
    expect(settlementWriteRefusal(short(), checkPart, 300, owedHeldCentsOn(heldBack, ["txn-race"]))).toMatchObject({ message: CARD_SHORTFALL_CHECK_NOTHING_TO_ALLOCATE_MESSAGE, status: 400 });
  });

  it("scoped to a charge with owed cash, counts it net of that charge's superseded hold-back", () => {
    expect(owedHeldCentsOn({ ...heldBack, byTransaction: new Map([["txn-race", 1_300]]) }, ["txn-race"])).toBe(1_000);
  });

  it("unscoped, the whole payment's figure", () => {
    expect(owedHeldCentsOn(heldBack)).toBe(5_000);
  });
});

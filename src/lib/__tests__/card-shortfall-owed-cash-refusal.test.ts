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
import { settlementWriteRefusal } from "@/lib/manual-refund-task-settlement-refusal";
import { RefundAllocationExceedsCapturedError } from "@/lib/payment-transactions";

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

  it("never words another hand-back's refusal: only a card shortfall part reads the owed cash", () => {
    expect(settlementWriteRefusal(short(), { kind: "local-allocation" }, 0, 10_000)).toMatchObject({ status: 400, message: expect.stringContaining("more than was ever captured") });
  });
});

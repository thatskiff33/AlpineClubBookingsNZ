import { describe, expect, it, vi } from "vitest";
import { oweOnFailedLaterRow, raiseFailedLaterRow } from "@/lib/card-refund-failed-later-row";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";

const failure = { bookingId: "booking", paymentId: "payment", paymentTransactionId: "charge-1", paymentIntentId: "pi_1", stripeRefundId: "re_hand", amountCents: 12_000 };
const slices = [
  { paymentTransactionId: "charge-1", amountCents: 8_000, madeByOperationId: "debt-1" },
  { paymentTransactionId: "charge-2", amountCents: 2_000, madeByOperationId: "debt-2" },
];
const transaction = (count = 1) => ({
  paymentRecoveryOperation: {
    createMany: vi.fn<(args: unknown) => Promise<{ count: number }>>(async () => ({ count })),
    findUniqueOrThrow: vi.fn(async () => ({ id: "raised" })),
  },
});

describe("the row owing a card refund that failed after its answer", () => {
  it("keeps each debt's slices and sums only what they paid, leaving any goodwill out", async () => {
    const tx = transaction();
    expect(await raiseFailedLaterRow(tx as never, { failure, outcome: "raised-officer-answered", slices })).toEqual({
      outcome: "raised-officer-answered", operationId: "raised", bookingId: "booking", paymentIntentId: "pi_1", amountCents: 10_000, stripeRefundId: "re_hand",
    });
    expect(tx.paymentRecoveryOperation.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      amountCents: 10_000, allocationPlan: slices, attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, status: "PENDING",
      idempotencyKey: "card_refund_failed_later_re_hand", stripeKeyPrefix: "card_refund_failed_later_re_hand",
    })], skipDuplicates: true });
    expect(slices).toEqual([
      { paymentTransactionId: "charge-1", amountCents: 8_000, madeByOperationId: "debt-1" },
      { paymentTransactionId: "charge-2", amountCents: 2_000, madeByOperationId: "debt-2" },
    ]);
  });

  it("raises and alerts nothing when the failed refund already has its row", async () => {
    const tx = transaction(0);
    expect(await raiseFailedLaterRow(tx as never, { failure, outcome: "raised-officer-answered", slices })).toBeNull();
    expect(tx.paymentRecoveryOperation.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it.each([null, "original-debt"])("keeps the existing single-debt raise with maker %s", async (madeBy) => {
    const tx = transaction();
    expect(await raiseFailedLaterRow(tx as never, { failure, outcome: "raised", amountCents: 4_000, madeBy })).toMatchObject({ amountCents: 4_000 });
    expect(tx.paymentRecoveryOperation.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      amountCents: 4_000, allocationPlan: [{ paymentTransactionId: "charge-1", amountCents: 4_000, madeByOperationId: madeBy }], attempts: 0,
    })], skipDuplicates: true });
  });
});

// ALP-1347: what a closed card refund is still short of is owed on the same row.
describe("what is owed beside what the failure's own decision raised", () => {
  const more = [{ paymentTransactionId: "charge-1", amountCents: 1_500, madeByOperationId: "debt-3", carriedDebt: "part" }];
  const raised = (over: object = {}) => ({ id: "raised", status: "PENDING", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, lastError: "as decided", amountCents: 10_000, allocationPlan: slices, ...over });
  const decided = { outcome: "raised-officer-answered" as const, operationId: "raised", bookingId: "booking", paymentIntentId: "pi_1", amountCents: 10_000, stripeRefundId: "re_hand" };
  const over = (row: object | null, count = 1) => ({ paymentRecoveryOperation: { ...transaction().paymentRecoveryOperation, findUnique: vi.fn(async () => row), updateMany: vi.fn<(args: { where: object; data: object }) => Promise<{ count: number }>>(async () => ({ count })) } });
  const owes = (tx: ReturnType<typeof over>, said: typeof decided | undefined = decided, slicesOwed: typeof more = more) => oweOnFailedLaterRow(tx as never, { failure, slices: slicesOwed, decided: said });

  it("MUTATION: raises a row the app never sends where the decision raised none", async () => {
    const tx = over(null);
    expect(await owes(tx, undefined)).toMatchObject({ outcome: "raised-counted-at-close", operationId: "raised", amountCents: 1_500 });
    expect(tx.paymentRecoveryOperation.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ amountCents: 1_500, allocationPlan: more, attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS })], skipDuplicates: true });
  });

  it("MUTATION: adds it to the row just raised, on the plan and the tries that row was read with, and says the new total", async () => {
    const tx = over(raised());
    expect(await owes(tx)).toEqual({ ...decided, amountCents: 11_500 });
    expect(tx.paymentRecoveryOperation.createMany).not.toHaveBeenCalled();
    expect(tx.paymentRecoveryOperation.updateMany).toHaveBeenCalledWith({
      where: { id: "raised", status: "PENDING", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, allocationPlan: { equals: slices } },
      data: { amountCents: 11_500, allocationPlan: [...slices, ...more] },
    });
  });

  it("MUTATION: one debt is on one slice, and two alike are on keys of their own", async () => {
    const plan = [...slices, ...more];
    const named = over(raised({ allocationPlan: plan }));
    await owes(named);
    expect(named.paymentRecoveryOperation.updateMany.mock.calls[0]![0].data).toMatchObject({ amountCents: 13_000, allocationPlan: [...slices, { ...more[0], amountCents: 3_000 }] });
    const alike = over(raised({ allocationPlan: [slices[0]] }));
    await owes(alike, decided, [{ ...slices[0]! } as never]);
    expect(alike.paymentRecoveryOperation.updateMany.mock.calls[0]![0].data).toMatchObject({ allocationPlan: [slices[0], { ...slices[0], stripeKeySuffix: "refused1" }] });
  });

  it("MUTATION: a row the app would have sent waits for an officer instead, and its words say so", async () => {
    const tx = over(raised({ attempts: 0 }));
    expect(await owes(tx, { ...decided, outcome: "raised" as never })).toMatchObject({ outcome: "raised-counted-at-close", amountCents: 11_500 });
    expect(tx.paymentRecoveryOperation.updateMany.mock.calls[0]![0].data).toMatchObject({ attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, lastError: expect.stringContaining("The app does not send it.") });
  });

  it("MUTATION: leaves a row an earlier failure of the refund raised, and says where the write lost", async () => {
    const earlier = over(raised());
    expect(await owes(earlier, { ...decided, operationId: "another" })).toBeNull();
    expect(earlier.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
    expect(await owes(over(raised(), 0))).toBe("lost");
  });
});

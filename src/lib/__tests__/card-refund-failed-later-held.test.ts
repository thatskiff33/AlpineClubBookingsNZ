/**
 * #5535 (`INV-PAY-185`): a row the app stopped for a person because another refund still counted, and that refund fails
 * (`card-refund-failed-later-held.ts`). Who is told, about which row, what the row says, and that nothing here puts a row
 * back on the queue. The real-PostgreSQL proof, in both orders, is `card-refund-earlier-key.realdb.test.ts`.
 */
import { type PaymentRecoveryOperation, Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { FailedLaterCardRefundDebt } from "@/lib/card-refund-failed-later-copy";
import { failedLaterAlertMessage, failedLaterLastError, heldRowRefundFailedLastError, stillHeldLastError } from "@/lib/card-refund-failed-later-copy";
import { type FailureDecided, paymentBeforeFailures, tellOfHeldRows, whyNoRowIsRaised } from "@/lib/card-refund-failed-later-held";
import { APP_REFUND_HOLD_REASON, heldOnAppRefund, heldOnRefundsBeyondDebts, heldOnUnexplainedRefund, madeOutsideAppSentence, PAID_ANOTHER_WAY_AFTER_ASKING, TOLD_TO_PAY_BY_BANK, toldToPayByBank, UNEXPLAINED_REFUND_HOLD_REASON, unexplainedRefundsIn, REFUNDS_BEYOND_DEBTS_HOLD_REASON, refundsToCheckIn, refundsToCheckSentence, saysPayByBank, saysWaitingWillNotHelp, STILL_SENT_AFTER_ASKING, stoppedOnlyToAsk, STRIPE_MAY_HAVE_REFUNDED_BEFORE } from "@/lib/card-refund-hold-refunds";
import { lastErrorSuggestsStripeMayHaveRefunded } from "@/lib/card-refund-paid-another-way";
import { tryCardAgainRefusal } from "@/lib/card-refund-dead-row";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";

const OWED = 4_000;
const at = (minute: number) => new Date(Date.UTC(2026, 5, 20, 0, minute));
const slice = (over: object = {}) => ({ paymentTransactionId: "txn-1", amountCents: OWED, ...over });
const HOLD = `${refundsToCheckSentence(["re_own"])} ${APP_REFUND_HOLD_REASON} Leave it there while it counts.`;
const held = (over: Partial<PaymentRecoveryOperation> = {}) => ({
  id: "op-held", type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, idempotencyKey: "card_refund_failed_later_re_dash", stripeKeyPrefix: null,
  amountCents: OWED, allocationPlan: [slice()], bookingId: "b-1", paymentId: "pay-1", paymentTransactionId: null, paymentIntentId: "pi_1", createdAt: at(40), succeededAt: null, lastError: HOLD, ...over,
}) as PaymentRecoveryOperation;
const refund = (stripeRefundId: string, status = "failed", minute = 5) => ({ stripeRefundId, paymentTransactionId: "txn-1", amountCents: OWED, status, createdAt: at(minute), stripeCreatedAt: at(minute) });

function heldTx(rows: PaymentRecoveryOperation[], refunds = [refund("re_own"), refund("re_dash", "failed", 6)], written = 1) {
  return {
    paymentRecoveryOperation: {
      findMany: vi.fn(async () => rows),
      updateMany: vi.fn<(args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>>(async () => ({ count: written })),
    },
    payment: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: "pay-1", bookingId: "b-1", xeroInvoiceId: null, source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents: 20_000, refundedAmountCents: 0, additionalAmountCents: 0, additionalPaymentStatus: null,
        _count: { transactions: 1 }, transactions: [], recoveryOperations: rows, refunds, dashboardRefundAnswers: [],
        booking: { deletedAt: null, status: "PAID", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [] },
      })),
    },
  };
}
const tell = async (tx: ReturnType<typeof heldTx>, failures: FailureDecided[], debts: FailedLaterCardRefundDebt[] = [], before: Awaited<ReturnType<typeof paymentBeforeFailures>> = null) => {
  const told = await tellOfHeldRows(tx as never, { paymentId: "pay-1", paymentTransactionId: "txn-1", before, failures, debts });
  return "debts" in told ? told.debts : told;
};
const OWN = { stripeRefundId: "re_own", owedOn: ["op-held"] };
const debt = (outcome: FailedLaterCardRefundDebt["outcome"], over: Partial<FailedLaterCardRefundDebt> = {}): FailedLaterCardRefundDebt =>
  ({ outcome, operationId: "op-held", bookingId: "b-1", paymentIntentId: "pi_1", amountCents: OWED, stripeRefundId: "re_own", ...over });
const ON_HELD = debt("owed-on-held-row");
const words = (tx: ReturnType<typeof heldTx>) => tx.paymentRecoveryOperation.updateMany.mock.calls.map(([{ data }]) => data);

describe("the refund a held row was held for fails too", () => {
  it("MUTATION: tells the officers of that row, and only its words change: it is never put back on the queue", async () => {
    const tx = heldTx([held()]);
    expect(await tell(tx, [OWN])).toEqual([ON_HELD]);
    expect(words(tx)).toEqual([{ lastError: expect.stringContaining("Stripe has since reported re_own failed, so no money went back by it.") }]);
  });

  it("MUTATION: names as failed only the refunds that have, of those its hold sent the officers to", async () => {
    const tx = heldTx([held({ lastError: `${refundsToCheckSentence(["re_own", "re_part"])} ${APP_REFUND_HOLD_REASON}` })], [refund("re_own"), { ...refund("re_part", "succeeded", 6), amountCents: 1_000 }]);
    expect(await tell(tx, [OWN])).toEqual([ON_HELD]);
    expect(words(tx)).toEqual([{ lastError: expect.stringMatching(/^Stripe refunds to check: re_own, re_part\. Stripe has since reported re_own failed, .* Check each of the others in Stripe/) }]);
  });

  it("MUTATION: finds the row by the refund its hold names, where the amounts say the debt is on another one", async () => {
    expect(await tell(heldTx([held()]), [{ stripeRefundId: "re_own", owedOn: [] }])).toEqual([ON_HELD]);
    expect(await tell(heldTx([held()]), [{ stripeRefundId: "re_other", owedOn: [] }])).toEqual([]);
  });

  it("MUTATION: tells of a row held on the payment's debts taken together whichever refund on it fails, and of no other hold (INV-PAY-186)", async () => {
    const failed = [{ stripeRefundId: "re_dash", owedOn: [] }];
    const before = { failedRefundIds: ["re_dash"], payment: { ...(await heldTx([held()]).payment.findUniqueOrThrow()), refunds: [] } } as unknown as Awaited<ReturnType<typeof paymentBeforeFailures>>;
    const beyond = held({ lastError: `${refundsToCheckSentence(["re_own"])} ${REFUNDS_BEYOND_DEBTS_HOLD_REASON}` });
    const elsewhere = [refund("re_own", "succeeded", 5), refund("re_dash", "failed", 6)].map((each) => ({ ...each, paymentTransactionId: "txn-2" }));
    const tx = heldTx([beyond], elsewhere);
    expect(await tell(tx, failed, [], before)).toEqual([debt("owed-on-held-row", { stripeRefundId: "re_dash" })]);
    const text = String(words(tx)[0]?.lastError);
    expect(refundsToCheckIn(text)).toEqual(["re_own", "re_dash"]);
    expect(text).toContain("Stripe has since reported re_dash failed, so no money went back by it. Check each of the others in Stripe");
    expect(heldOnRefundsBeyondDebts(text)).toBe(true);
    // A redelivery is the first to see nothing.
    expect(await tell(heldTx([beyond], elsewhere), failed, [], null)).toEqual([]);
    expect(await tell(heldTx([held()], elsewhere), failed, [], before)).toEqual([]);
  });

  it("MUTATION: leaves a row that waits for an officer to explain a hand-made refund as it is where another refund fails, and tells of it where that one does (ALP-1242)", async () => {
    const waiting = held({ lastError: `${refundsToCheckSentence(["re_own"])} ${UNEXPLAINED_REFUND_HOLD_REASON}` });
    const before = { failedRefundIds: ["re_dash"], payment: { ...(await heldTx([held()]).payment.findUniqueOrThrow()), refunds: [] } } as unknown as Awaited<ReturnType<typeof paymentBeforeFailures>>;
    const elsewhere = [refund("re_own", "succeeded", 5), refund("re_dash", "failed", 6)].map((each) => ({ ...each, paymentTransactionId: "txn-2" }));
    // What nobody can explain is no less unexplained: the row still waits for the same answer, and is not to be paid by bank meanwhile.
    expect(await tell(heldTx([waiting], elsewhere), [{ stripeRefundId: "re_dash", owedOn: [] }], [], before)).toEqual([]);
    const tx = heldTx([waiting]);
    expect(await tell(tx, [{ stripeRefundId: "re_own", owedOn: [] }])).toEqual([{ ...ON_HELD, onlyAsked: "still-sent" }]);
    expect(heldOnUnexplainedRefund(String(words(tx)[0]?.lastError))).toBe(true);
    expect(words(tx)[0]?.lastError).toContain(STILL_SENT_AFTER_ASKING);
  });

  it("MUTATION: where the payment now holds less than such a row, tells of Paid another way for what it holds, not that the app still sends it (ALP-1242)", async () => {
    const short = async (lastError: string, refunds = [refund("re_own"), refund("re_dash", "failed", 6)], answers: object[] = [], refundedAmountCents = 17_000) => {
      const tx = heldTx([held({ lastError })], refunds);
      tx.payment.findUniqueOrThrow.mockResolvedValue({ ...(await tx.payment.findUniqueOrThrow()), refundedAmountCents, dashboardRefundAnswers: answers as never[] });
      const [told] = (await tell(tx, [{ stripeRefundId: "re_own", owedOn: [] }])) as FailedLaterCardRefundDebt[];
      const text = String(words(tx)[0]?.lastError);
      expect(text).toContain(told?.onlyAsked === "pay-by-bank" ? TOLD_TO_PAY_BY_BANK : PAID_ANOTHER_WAY_AFTER_ASKING);
      expect(text).not.toContain(STILL_SENT_AFTER_ASKING);
      return { told, text, row: { status: "FAILED", lastError: text } };
    };
    // Nothing is left to ask, so an officer pays it from here, and the app never does, however much room comes back.
    const last = await short(`${refundsToCheckSentence(["re_own"])} ${UNEXPLAINED_REFUND_HOLD_REASON}`);
    expect(last.told).toEqual({ ...ON_HELD, amountCents: 3_000, onlyAsked: "pay-by-bank" });
    expect([stoppedOnlyToAsk(last.row), toldToPayByBank(last.row)]).toEqual([false, true]);
    const roomAgain = await short(last.text, undefined, [], 0);
    expect([roomAgain.told?.onlyAsked, toldToPayByBank(roomAgain.row), roomAgain.text.split(TOLD_TO_PAY_BY_BANK).length]).toEqual(["pay-by-bank", true, 2]);
    // The transfer made so far may be less than what is owed now, so nobody is told not to pay again.
    expect(roomAgain.text).toContain("Add up what the member has had back");
    expect(roomAgain.text).not.toMatch(/do not pay again|now holds less/);
    // A replaced payment's refund closes by bank only whole, so nobody is told to pay part of it.
    const replaced = heldTx([held({ type: "REFUND_SUPERSEDED_PAYMENT", lastError: `${refundsToCheckSentence(["re_own"])} ${UNEXPLAINED_REFUND_HOLD_REASON}` })]);
    replaced.payment.findUniqueOrThrow.mockResolvedValue({ ...(await replaced.payment.findUniqueOrThrow()), refundedAmountCents: 17_000 });
    expect(await tell(replaced, [{ stripeRefundId: "re_own", owedOn: [] }])).toEqual([{ ...ON_HELD, amountCents: 3_000, onlyAsked: "see-row" }]);
    const see = String(words(replaced)[0]?.lastError);
    expect(see).toContain("Then do what this card refund says there before you pay anything.");
    expect([see.includes(TOLD_TO_PAY_BY_BANK), stoppedOnlyToAsk({ status: "FAILED", lastError: see })]).toEqual([false, true]);
    // Another is still to be answered for: that answer can leave a rest the payment can pay.
    const two = `${refundsToCheckSentence(["re_own", "re_hand"])} ${UNEXPLAINED_REFUND_HOLD_REASON}`;
    const counts = [refund("re_own"), { ...refund("re_hand", "succeeded", 7), amountCents: 100 }];
    const open = await short(two, counts);
    expect([open.told?.onlyAsked, stoppedOnlyToAsk(open.row)]).toEqual(["payment-short", true]);
    const done = await short(two, counts, [{ stripeRefundId: "re_hand", answered: true, source: "officer", paymentRecoveryOperationId: null, sliceIndex: null }]);
    expect(done.told?.onlyAsked).toBe("pay-by-bank");
  });

  it("MUTATION: an officer told to pay $30.00 of $80.00 by bank stays told beside another hold, however the row's words are rewritten, so the card is never tried for the $80.00 (ALP-1242)", () => {
    const before = `${refundsToCheckSentence(["re_own"])} ${UNEXPLAINED_REFUND_HOLD_REASON} ${TOLD_TO_PAY_BY_BANK} Why it was held before: ${REFUNDS_BEYOND_DEBTS_HOLD_REASON}`;
    const failed = heldRowRefundFailedLastError({ toCheck: ["re_own"], failed: ["re_own"], before, sizedOnLedger: false });
    const moved = stillHeldLastError("Its debt moved.", before, ["re_other"]);
    const payment = { recoveryOperations: [], refunds: [], dashboardRefundAnswers: [] } as never;
    const row = { id: "op-1", type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", paymentId: "p-1", amountCents: 8_000, idempotencyKey: "booking_modification_refund_m1", allocationPlan: [slice({ amountCents: 8_000 })], paymentTransactionId: null, paymentIntentId: null };
    for (const lastError of [failed, moved, stillHeldLastError("Its debt moved.", failed, [])]) {
      expect([heldOnRefundsBeyondDebts(lastError), saysPayByBank(lastError), lastError.split(TOLD_TO_PAY_BY_BANK).length]).toEqual([true, true, 2]);
      expect(tryCardAgainRefusal(payment, { ...row, lastError } as never, { unsent: [], ownCents: 8_000, owedCents: 8_000 } as never)).toContain("An officer was told to pay this another way, so the card cannot be tried again.");
    }
  });

  it("MUTATION: finds the row that owes the debt, where its hold names another refund or none", async () => {
    for (const lastError of [`${refundsToCheckSentence(["re_other"])} ${APP_REFUND_HOLD_REASON}`, null]) {
      const tx = heldTx([held({ lastError })]);
      expect(await tell(tx, [OWN])).toEqual([ON_HELD]);
      expect(refundsToCheckIn(String(words(tx)[0]?.lastError))).toEqual(lastError ? ["re_other", "re_own"] : ["re_own"]);
    }
  });

  it.each([
    ["has tries left, so its next run finds the refund failed and sends", held({ attempts: 1, nextRetryAt: at(60) })],
    ["is with a worker now", held({ status: "PROCESSING" })],
    ["owes nothing, as another refund pays it", held({ allocationPlan: [slice({ madeRefundId: "re_paid" })] as never })],
  ] as const)("MUTATION: leaves a row alone that %s", async (_why, row) => {
    const tx = heldTx([row], [refund("re_own"), refund("re_dash", "failed", 6), refund("re_paid", "succeeded", 7)]);
    expect(await tell(tx, [OWN])).toEqual([]);
    expect(tx.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
  });

  it("MUTATION: tells of a superseded charge's held row, which keeps no plan, over the null it read", async () => {
    const tx = heldTx([held({ type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-1" })]);
    const [told] = await tell(tx, [{ stripeRefundId: "re_own", owedOn: [] }]) as FailedLaterCardRefundDebt[];
    expect(told).toMatchObject({ outcome: "owed-on-held-row", operationId: "op-held", stripeRefundId: "re_own" });
    const { lastError, allocationPlan } = tx.paymentRecoveryOperation.updateMany.mock.calls[0]![0].where;
    expect(lastError).toBe(HOLD);
    expect((allocationPlan as { equals: unknown }).equals).toBe(Prisma.DbNull);
  });

  it("MUTATION: a held row whose own slice the failure moved is told of once, for all it owes, and by that decision where it says no more", async () => {
    const two = [slice({ amountCents: 1_000 }), slice({ amountCents: 1_500 })] as never;
    for (const amountCents of [1_000, OWED]) {
      expect(await tell(heldTx([held({ allocationPlan: two })]), [OWN], [debt("owed-on-held-row", { amountCents })])).toEqual([debt("owed-on-held-row", { amountCents: 2_500 })]);
    }
    // Nothing found to write: its own decision still tells of it.
    expect(await tell(heldTx([]), [OWN], [ON_HELD])).toEqual([ON_HELD]);
  });

  describe("another refund pays the row whose slice the failure moved", () => {
    const paidRow = () => held({ allocationPlan: [slice({ madeRefundId: "re_paid" })] as never });
    const refunds = [refund("re_own"), refund("re_paid", "succeeded", 7)];

    it("MUTATION: tells a person to add up, and not that it still owes, in the email and on the row alike", async () => {
      const tx = heldTx([paidRow()], refunds);
      expect(await tell(tx, [OWN], [ON_HELD])).toEqual([debt("re-planned-may-be-paid")]);
      expect(words(tx)).toEqual([{ lastError: stillHeldLastError(failedLaterLastError("re_own", "re-planned-may-be-paid"), HOLD, ["re_paid"]) }]);
      const text = String(words(tx)[0]?.lastError);
      expect(refundsToCheckIn(text)).toEqual(["re_own", "re_paid"]);
      expect(text).toContain("Stripe reported refund re_own failed. Another refund on this booking may already have paid the member what it was for");
      expect(text).not.toContain("still reads as owed");
      expect(heldOnAppRefund(text)).toBe(true);
    });

    it("MUTATION: writes that only over the row it read, and says so when someone wrote it meanwhile", async () => {
      const tx = heldTx([paidRow()], refunds, 0);
      expect(await tell(tx, [OWN], [ON_HELD])).toEqual({ lost: { stripeRefundId: "re_own", operationId: "op-held" } });
      expect(tx.paymentRecoveryOperation.updateMany.mock.calls[0]?.[0].where).toEqual({ id: "op-held", status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, lastError: HOLD, allocationPlan: { equals: [slice({ madeRefundId: "re_paid" })] } });
    });

    it("MUTATION: two of its slices moved in one delivery are one write, which names both failures", async () => {
      const tx = heldTx([paidRow()], refunds);
      await tell(tx, [OWN, { stripeRefundId: "re_dash", owedOn: ["op-held"] }], [ON_HELD, debt("owed-on-held-row", { stripeRefundId: "re_dash" })]);
      expect(words(tx)).toEqual([{ lastError: expect.stringContaining("Stripe reported refund re_own and re_dash failed.") }]);
    });
  });

  it("MUTATION: one delivery with both failures names one row once, whether it was just raised or was held before", async () => {
    // Raised dead by this delivery: its own words and alert already say it.
    const raised = debt("raised-may-be-paid", { stripeRefundId: "re_dash" });
    const born = heldTx([held({ status: "PENDING", lastError: null })]);
    expect(await tell(born, [OWN, { stripeRefundId: "re_dash", owedOn: [] }], [raised])).toEqual([raised]);
    expect(born.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
    // Held before, for both.
    const both = heldTx([held({ lastError: `${refundsToCheckSentence(["re_own", "re_dash"])} ${APP_REFUND_HOLD_REASON}` })]);
    expect(await tell(both, [{ stripeRefundId: "re_own", owedOn: [] }, { stripeRefundId: "re_dash", owedOn: [] }])).toEqual([{ ...ON_HELD, otherRefundIds: ["re_dash"] }]);
    expect(words(both)).toEqual([{ lastError: expect.stringContaining("Stripe has since reported re_own and re_dash failed") }]);
  });

  it("MUTATION: drops the alert that names the same row for no more, and keeps one for more", async () => {
    const counted = debt("owed-where-counted");
    expect(await tell(heldTx([held()]), [OWN], [counted])).toEqual([ON_HELD]);
    expect(await tell(heldTx([held()]), [OWN], [{ ...counted, amountCents: 5_000 }])).toEqual([{ ...counted, amountCents: 5_000 }, ON_HELD]);
    expect(await tell(heldTx([held()]), [OWN], [{ ...counted, operationId: "op-else" }])).toEqual([{ ...counted, operationId: "op-else" }, ON_HELD]);
  });

  describe("of equal debts, the refunds left count on others than they did", () => {
    // Two refunds had paid two debts. `re_counted` fails, and `re_left` pays the newer one, by amount: the older one owes.
    const newer = held({ id: "op-newer", createdAt: at(41), lastError: null });
    const refunds = [refund("re_counted", "failed", 45), refund("re_left", "succeeded", 46)];
    const beforeOf = (rows: PaymentRecoveryOperation[], ids = ["re_counted"]) => paymentBeforeFailures(heldTx(rows, refunds) as never, "pay-1", ids);
    const seen = [{ stripeRefundId: "re_counted", owedOn: [] }];
    const unnamed = (over: Partial<PaymentRecoveryOperation> = {}) => held({ lastError: null, ...over });

    it("MUTATION: tells of a held row that owes more than before the delivery, where no failure names it", async () => {
      const rows = [newer, unnamed()];
      const tx = heldTx(rows, refunds);
      expect(await tell(tx, seen, [], await beforeOf(rows))).toEqual([debt("owed-on-held-row", { stripeRefundId: "re_counted" })]);
      expect(words(tx)).toEqual([{ lastError: expect.stringContaining("Stripe has since reported re_counted failed") }]);
      // With two failed at once, no single one is its own: it names both.
      const two = [refund("re_counted", "failed", 45), refund("re_too", "failed", 46)];
      const together = await paymentBeforeFailures(heldTx(rows, two) as never, "pay-1", ["re_counted", "re_too"]);
      const told = await tell(heldTx([unnamed()], two), [...seen, { stripeRefundId: "re_too", owedOn: [] }], [], together);
      expect(told).toEqual([debt("owed-on-held-row", { stripeRefundId: "re_counted", otherRefundIds: ["re_too"] })]);
    });

    it("MUTATION: leaves alone one that owed as much before, has tries left, or was written by its own decision", async () => {
      const [trying, plain] = [[newer, unnamed({ attempts: 1, nextRetryAt: at(60) })], [newer, unnamed()]];
      const raised = debt("raised-may-be-paid", { stripeRefundId: "re_counted" });
      for (const [rows, before, debts] of [[plain, await beforeOf(plain, ["re_else"]), []], [trying, await beforeOf(trying), []], [plain, await beforeOf(plain), [raised]]] as const) {
        const tx = heldTx([...rows], refunds);
        expect(await tell(tx, seen, [...debts], before)).toEqual(debts);
        expect(tx.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
      }
    });

    it("MUTATION: reads back every refund the delivery failed, and nothing where it failed none", async () => {
      const both = [refund("re_own"), refund("re_dash", "failed", 6), refund("re_old", "failed", 7)];
      const before = await paymentBeforeFailures(heldTx([held()], both) as never, "pay-1", ["re_own", "re_dash"]);
      expect(before?.payment.refunds.map(({ stripeRefundId, status }) => [stripeRefundId, status])).toEqual([["re_own", "pending"], ["re_dash", "pending"], ["re_old", "failed"]]);
      const none = heldTx([held()]);
      expect(await paymentBeforeFailures(none as never, "pay-1", [])).toBeNull();
      expect(none.payment.findUniqueOrThrow).not.toHaveBeenCalled();
    });
  });

  it("MUTATION: writes only over the row it read, and says so when someone wrote it meanwhile", async () => {
    const tx = heldTx([held()], undefined, 0);
    expect(await tell(tx, [OWN])).toEqual({ lost: { stripeRefundId: "re_own", operationId: "op-held" } });
    expect(tx.paymentRecoveryOperation.updateMany.mock.calls[0]?.[0].where).toEqual({ id: "op-held", status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, lastError: HOLD, allocationPlan: { equals: [slice()] } });
  });

  it("MUTATION: a redelivery decides nothing, so it reads nothing and tells nobody again", async () => {
    const tx = heldTx([held()]);
    expect(await tell(tx, [])).toEqual([]);
    expect(tx.paymentRecoveryOperation.findMany).not.toHaveBeenCalled();
  });
});

describe("a refund the app did not make fails, and a row may owe the same money", () => {
  const notResent = debt("not-resent", { operationId: null, stripeRefundId: "re_dash" });
  const seen = [{ stripeRefundId: "re_dash", owedOn: [] }];
  const HOLD_ON_IT = `${refundsToCheckSentence(["re_dash"])} A refund made outside the app may already have paid this debt (INV-PAY-145).`;

  it("MUTATION: names the row, held or still trying, without touching it", async () => {
    for (const row of [held({ lastError: null }), held({ attempts: 0, status: "PENDING", lastError: null })]) {
      const tx = heldTx([row]);
      expect(await tell(tx, seen, [notResent])).toEqual([{ ...notResent, outcome: "not-resent-may-be-held", operationId: "op-held", rowOwesCents: OWED }]);
      expect(tx.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
    }
  });

  it("MUTATION: of two equal debts, names the row whose hold names the refund, or else one that is held", async () => {
    const trying = held({ id: "op-trying", attempts: 1, lastError: null });
    const plain = held({ id: "op-plain", lastError: null });
    const names = held({ id: "op-names", lastError: `${refundsToCheckSentence(["re_dash"])} ${APP_REFUND_HOLD_REASON}` });
    expect(await tell(heldTx([trying, plain, names]), seen, [notResent])).toEqual([expect.objectContaining({ operationId: "op-names" })]);
    expect(await tell(heldTx([trying, plain]), seen, [notResent])).toEqual([expect.objectContaining({ operationId: "op-plain" })]);
  });

  it("MUTATION: the row held on that refund says it has failed, and its alert is the only one that names the row", async () => {
    const tx = heldTx([held({ lastError: HOLD_ON_IT })]);
    expect(await tell(tx, seen, [notResent])).toEqual([{ ...notResent, outcome: "not-resent-may-be-held", operationId: "op-held", rowOwesCents: OWED }]);
    expect(words(tx)).toEqual([{ lastError: expect.stringContaining("Stripe has since reported re_dash failed") }]);
    // An officer's answer had set it aside: that message says where to settle the rest.
    const answered = { ...notResent, outcome: "not-resent-answered" as const };
    expect(await tell(heldTx([held({ lastError: HOLD_ON_IT })]), seen, [answered])).toEqual([answered]);
  });

  it("MUTATION: the row held on that refund is named whatever it owes, with what it owes, before one of the same amount", async () => {
    const less = held({ lastError: HOLD_ON_IT, allocationPlan: [slice({ amountCents: 1_000 })] as never });
    const same = held({ id: "op-same", lastError: null });
    for (const rows of [[less], [same, less]]) {
      expect(await tell(heldTx(rows), seen, [notResent])).toEqual([{ ...notResent, outcome: "not-resent-may-be-held", operationId: "op-held", rowOwesCents: 1_000 }]);
    }
    // Two rows held on it: one is named with the refund, and the other has an alert of its own.
    const other = held({ id: "op-same", lastError: HOLD_ON_IT });
    expect(await tell(heldTx([less, other]), seen, [notResent])).toEqual([{ ...notResent, outcome: "not-resent-may-be-held", operationId: "op-same", rowOwesCents: OWED }, debt("owed-on-held-row", { stripeRefundId: "re_dash", amountCents: 1_000 })]);
  });

  it("MUTATION: with the refund a row was held for failing in the same delivery, both are told of: each names its own refund", async () => {
    expect(await tell(heldTx([held()]), [...seen, OWN], [notResent])).toEqual([{ ...notResent, outcome: "not-resent-may-be-held", operationId: "op-held", rowOwesCents: OWED }, ON_HELD]);
  });

  it.each([
    ["owes another amount", held({ lastError: null, allocationPlan: [slice({ amountCents: 1_000 })] as never })],
    ["owes it on another charge", held({ lastError: null, allocationPlan: [slice({ paymentTransactionId: "txn-2" })] as never })],
  ])("MUTATION: leaves its words as they are where the open row %s", async (_why, row) => {
    expect(await tell(heldTx([row]), seen, [notResent])).toEqual([notResent]);
  });

  it("MUTATION: leaves the words of a refund an officer said paid nothing here as they are", async () => {
    const answered = { ...notResent, outcome: "not-resent-answered" as const };
    expect(await tell(heldTx([held()]), seen, [answered])).toEqual([answered]);
  });
});

describe("what the held row says then", () => {
  const said = (toCheck: string[], failed: string[], before: string | null = HOLD) => heldRowRefundFailedLastError({ toCheck, failed, before, sizedOnLedger: false });

  it("MUTATION: still names the refunds to check first, keeps the reason it was held, and is not read as a lost reply", () => {
    const text = said(["re_own", "re_2"], ["re_own"]);
    expect(refundsToCheckIn(text)).toEqual(["re_own", "re_2"]);
    expect(heldOnAppRefund(text)).toBe(true);
    expect(heldOnAppRefund(said(["re_own"], ["re_own"], null))).toBe(false);
    // Nothing sends either, so neither is told that the card is asked again (`paidAnotherWayRefusal`).
    for (const before of [HOLD, null]) expect(saysWaitingWillNotHelp(said(["re_own"], ["re_own"], before))).toBe(true);
    expect([saysWaitingWillNotHelp(HOLD), saysWaitingWillNotHelp(`${refundsToCheckSentence(["re_own"])} A refund made outside the app may have paid it.`), saysWaitingWillNotHelp(null)]).toEqual([true, false, false]);
    expect(lastErrorSuggestsStripeMayHaveRefunded(text)).toBe(false);
    expect(text).toContain("Check each of the others in Stripe: one that shows failed there paid nothing either.");
    expect(said(["re_own"], ["re_own"])).not.toContain("Check each of the others");
  });

  it("MUTATION: keeps the reason of a hold for the payment's debts taken together, once however often it is written (INV-PAY-186)", () => {
    const covered = `${refundsToCheckSentence(["re_own"])} ${REFUNDS_BEYOND_DEBTS_HOLD_REASON}`;
    const once = said(["re_own"], ["re_own"], covered);
    for (const text of [once, said(["re_own"], ["re_own"], once), stillHeldLastError(failedLaterLastError("re_own", "re-planned-may-be-paid"), covered, ["re_paid"])]) {
      expect(text.split(REFUNDS_BEYOND_DEBTS_HOLD_REASON)).toHaveLength(2);
      expect([heldOnRefundsBeyondDebts(text), heldOnAppRefund(text)]).toEqual([true, false]);
    }
    expect([heldOnRefundsBeyondDebts(said(["re_own"], ["re_own"])), heldOnRefundsBeyondDebts(null)]).toEqual([false, false]);
    expect(saysWaitingWillNotHelp(covered)).toBe(true);
  });

  it("MUTATION: still asks about the other hand-made refunds it waits on, beside another hold too, once however often it is written (ALP-1242)", () => {
    const alone = `${refundsToCheckSentence(["re_hand", "re_2"])} ${UNEXPLAINED_REFUND_HOLD_REASON}`;
    const beside = `${refundsToCheckSentence(["re_own", "re_hand"])} ${REFUNDS_BEYOND_DEBTS_HOLD_REASON} ${UNEXPLAINED_REFUND_HOLD_REASON}${madeOutsideAppSentence(["re_hand"])}`;
    for (const [covered, failed, asks] of [[alone, "re_2", ["re_hand", "re_2"]], [beside, "re_own", ["re_hand"]]] as const) {
      const once = said(refundsToCheckIn(covered), [failed], covered);
      for (const text of [covered, once, said(refundsToCheckIn(covered), [failed], once)]) {
        expect(text.split(UNEXPLAINED_REFUND_HOLD_REASON)).toHaveLength(2);
        expect(unexplainedRefundsIn(text)).toEqual(asks);
        expect(saysWaitingWillNotHelp(text)).toBe(true);
      }
    }
    expect(unexplainedRefundsIn(`${refundsToCheckSentence(["re_hand"])} Another hold.`)).toEqual([]);
    // One of the app's own that may now pay the slice joins the refunds to check, and is not said to be made by hand.
    const paid = stillHeldLastError(failedLaterLastError("re_own", "re-planned-may-be-paid"), alone, ["re_app"]);
    // Those words send an officer to pay it, so no answer sends it after them.
    expect([stoppedOnlyToAsk({ status: "FAILED", lastError: alone }), stoppedOnlyToAsk({ status: "FAILED", lastError: paid }), stoppedOnlyToAsk({ status: "FAILED", lastError: beside })]).toEqual([true, false, false]);
    expect([refundsToCheckIn(paid), unexplainedRefundsIn(paid)]).toEqual([["re_hand", "re_2", "re_app"], ["re_hand", "re_2"]]);
  });

  it.each([["which it still sends", "still-sent", STILL_SENT_AFTER_ASKING], ["which its payment is too short to send", "payment-short", PAID_ANOTHER_WAY_AFTER_ASKING]] as const)("MUTATION: says what to do with one the app had stopped only to ask, %s: on the row, however often it is written, and in the officers' alert (ALP-1242)", (_which, advice, said) => {
    const asks = `${refundsToCheckSentence(["re_hand", "re_2"])} ${UNEXPLAINED_REFUND_HOLD_REASON}`;
    const failed = (id: string, before: string) => heldRowRefundFailedLastError({ toCheck: ["re_hand", "re_2"], failed: [id], before, sizedOnLedger: false, onlyAsked: advice });
    const text = failed("re_2", failed("re_hand", asks));
    expect(stoppedOnlyToAsk({ status: "FAILED", lastError: text })).toBe(true);
    expect(unexplainedRefundsIn(text)).toEqual(["re_hand", "re_2"]);
    const alert = failedLaterAlertMessage({ outcome: "owed-on-held-row", operationId: "B", bookingId: "b-1", paymentIntentId: null, amountCents: 8_000, stripeRefundId: "re_hand", onlyAsked: advice }, "$80.00");
    for (const words of [text, alert]) {
      expect(words).toContain(said);
      expect(words).not.toContain("pay them another way");
    }
  });

  it("MUTATION: says it may have been paid already, and what to add up before paying", () => {
    expect(said(["re_own"], ["re_own"])).toMatch(/An officer may have paid it already, so it is not asked for again automatically\. Add up what the member has had back, by card and by bank transfer, .*before paying\. If they are still short, pay them another way and close it under .* If a bank transfer has already been made for this card refund and no card refund records that money yet, do not pay it again: record it with Paid another way\. .* Otherwise, if they have already had it all, .* never use Paid another way: /);
  });

  it("MUTATION: tells the officer of a row that offers no Paid another way where to write a transfer already made", () => {
    expect(said(["re_own"], ["re_own"])).toContain("If a transfer already made is not in Comments, write it there too, and do not pay it again.");
  });

  describe("on a row whose own request to Stripe had timed out", () => {
    const rewrites = {
      "still owed": (before: string | null) => said(["re_own"], ["re_own"], before),
      "paid by another refund": (before: string | null) => stillHeldLastError(failedLaterLastError("re_own", "re-planned-may-be-paid"), before, ["re_paid"]),
    };
    it.each(Object.entries(rewrites))("MUTATION: keeps that Stripe may have refunded it, so the card is still not tried again, once however often it is written (%s)", (_what, rewrite) => {
      for (const before of ["Request timed out", `${HOLD} Request timed out`, "StripeConnectionError: socket hang up"]) {
        const once = rewrite(before);
        expect(lastErrorSuggestsStripeMayHaveRefunded(once)).toBe(true);
        const twice = rewrite(once);
        for (const text of [once, twice]) expect(text.split(STRIPE_MAY_HAVE_REFUNDED_BEFORE)).toHaveLength(2);
        expect(tryCardAgainRefusal({ refunds: [], recoveryOperations: [] }, { ...held({ lastError: twice }), idempotencyKey: "booking_modification_refund_1", paymentTransaction: null }, { ownCents: OWED, owedCents: OWED })).toMatch(/^Stripe may have made this refund after all/);
      }
    });
    it.each(Object.entries(rewrites))("adds no such warning where nothing said so (%s)", (_what, rewrite) => {
      for (const before of [HOLD, "Stripe: card_declined", null]) expect(lastErrorSuggestsStripeMayHaveRefunded(rewrite(rewrite(before)))).toBe(false);
    });
  });

  // The close of a superseded refund with no plan comes back once the failed refund does (#4858, #4492), so its officer waits.
  it.each([["no plan", null, true], ["a plan", [slice()], false]])("MUTATION: tells the officer of a superseded refund with %s whether to wait for the card", async (_what, allocationPlan, waits) => {
    const tx = heldTx([held({ type: "REFUND_SUPERSEDED_PAYMENT", paymentTransactionId: "txn-1", allocationPlan: allocationPlan as never, lastError: `${refundsToCheckSentence(["re_own"])} Another refund on this card charge counts.` })]);
    expect(await tell(tx, [OWN])).toHaveLength(1);
    const text = String(words(tx)[0]?.lastError);
    expect([text.includes("do not pay it yet: the app refuses Paid another way on this row until the failed refund has gone back to the card (#4492)."), saysWaitingWillNotHelp(text)]).toEqual([waits, !waits]);
  });

  it("MUTATION: keeps the warning that a part close may have settled some of what the row reads as owing", () => {
    const warning = "after a part close the figure can include what that close recorded as no longer owed, so check its record before paying.";
    expect(said(["re_own"], ["re_own"], failedLaterLastError("re_dash", "raised-after-paid-another-way"))).toContain(warning);
    expect(said(["re_own"], ["re_own"])).not.toContain(warning);
  });

  it("MUTATION: a second refund that fails on it is added, and the first is still named", async () => {
    const first = said(["re_own", "re_2"], ["re_own"]);
    const tx = heldTx([held({ lastError: first })], [refund("re_own"), refund("re_2", "failed", 6)]);
    expect(await tell(tx, [{ stripeRefundId: "re_2", owedOn: [] }])).toEqual([debt("owed-on-held-row", { stripeRefundId: "re_2" })]);
    const second = String(words(tx)[0]?.lastError);
    expect(refundsToCheckIn(second)).toEqual(["re_own", "re_2"]);
    expect(second).toContain("Stripe has since reported re_own and re_2 failed, so no money went back by them.");
    expect(heldOnAppRefund(second)).toBe(true);
  });
});

it("MUTATION: the audit line says why a failure raises no row, and never that nothing is owed while a row owes it", () => {
  const why = (over: Partial<Parameters<typeof whyNoRowIsRaised>[0]>, owing = false) => whyNoRowIsRaised({ stillPaid: "paid", movedDebt: null, owedOn: [], failingToo: [], ...over }, owing);
  expect(why({ owedOn: ["op-held"] })).toBe("what is still owed of what it was made for is on card refund op-held, so no new one is raised");
  expect(why({ failingToo: ["re_dash"] })).toBe("what it was made for was paid by refund re_dash, which has failed too and whose failure owes it, so no new one is raised");
  expect(why({ movedDebt: "still-owed" })).toContain("which owes it or has settled it, so no new one is raised");
  expect(why({})).toBe("what it was made for was paid by another refund, so nothing more is owed");
  for (const over of [{}, { owedOn: ["op-held"] }, { failingToo: ["re_dash"] }, { movedDebt: "still-owed" as const }]) expect(why(over, true)).toContain("the one that had counted it owes that amount again");
});

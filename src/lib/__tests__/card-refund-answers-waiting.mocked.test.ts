/** ALP-1203 (`INV-PAY-190`): the Stuck States list of card refunds an officer's answer put back in the queue. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ rows: vi.fn(), live: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: { paymentRecoveryOperation: { findMany: db.rows } } }));
vi.mock("@/lib/card-refund-dashboard-answer-store", () => ({ liveAnswersOnPayments: db.live }));

import { listAnsweredRefundsWaiting } from "@/lib/card-refund-answers-waiting";
import { releasedByAnswersAbout } from "@/lib/card-refund-hold-refunds";
import { formatBookingReference } from "@/lib/booking-reference";

const now = new Date("2026-07-01T00:00:00.000Z");
const later = new Date(now.getTime() + 60_000);
const row = (over: object = {}) => ({
  id: "row-1", bookingId: "booking-1", paymentId: "pay-1", type: "REFUND_BOOKING_MODIFICATION", amountCents: 8_000,
  allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 3_000 }, { paymentTransactionId: "txn-1", amountCents: 5_000, madeRefundId: "re_hand" }],
  paymentTransaction: null, nextRetryAt: later, lastError: releasedByAnswersAbout(["re_hand"]), ...over,
});
const answer = (over: object = {}) => ({ id: "answer-1", paymentId: "pay-1", stripeRefundId: "re_hand", amountCents: 5_000, answered: true, source: "officer", ...over });

describe("card refunds an answer released and the app has not asked Stripe for", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.rows.mockResolvedValue([row()]);
    db.live.mockResolvedValue([answer()]);
  });

  it("shows the rest that goes, when, and the answer an Undo takes back", async () => {
    expect(await listAnsweredRefundsWaiting(now)).toEqual([{
      operationId: "row-1", bookingId: "booking-1", bookingReference: formatBookingReference("booking-1"), sendCents: 3_000, sendAt: later.toISOString(),
      answers: [{ answerId: "answer-1", stripeRefundId: "re_hand", amountCents: 5_000 }],
    }]);
  });

  it("gives no time once a row is due, and the row's own amount where it kept no plan", async () => {
    db.rows.mockResolvedValue([row({ allocationPlan: null, nextRetryAt: now })]);
    expect(await listAnsweredRefundsWaiting(now)).toMatchObject([{ sendCents: 8_000, sendAt: null }]);
  });

  it.each([
    ["an open question", { answered: false }],
    ["the app's own match", { source: "automatic" }],
    ["an answer on another payment", { paymentId: "pay-2" }],
    ["an answer about a refund that did not release it", { stripeRefundId: "re_other" }],
  ])("offers no Undo for %s", async (_name, over) => {
    db.live.mockResolvedValue([answer(over)]);
    expect(await listAnsweredRefundsWaiting(now)).toMatchObject([{ operationId: "row-1", answers: [] }]);
  });

  it("still lists the row where the answers cannot be read, and reads them once per payment", async () => {
    db.rows.mockResolvedValue([row(), row({ id: "row-2" })]);
    db.live.mockResolvedValue(null);
    expect((await listAnsweredRefundsWaiting(now)).map(({ operationId, answers }) => [operationId, answers])).toEqual([["row-1", []], ["row-2", []]]);
    expect(db.live).toHaveBeenCalledExactlyOnceWith(["pay-1"]);
  });

  it("reads no answers when nothing waits", async () => {
    db.rows.mockResolvedValue([]);
    expect(await listAnsweredRefundsWaiting()).toEqual([]);
    expect(db.live).not.toHaveBeenCalled();
  });
});

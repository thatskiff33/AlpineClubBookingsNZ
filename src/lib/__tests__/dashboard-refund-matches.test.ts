/**
 * #5535 (`INV-PAY-176`): the dashboard refunds the app matched by itself, as the Stuck States list and the officers'
 * email read them. The rule for what can be undone has its own witness (`card-refund-closed-match-undo.test.ts`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const db = vi.hoisted(() => ({ findMany: vi.fn(), answered: vi.fn(async (): Promise<{ stripeRefundId: string }[]> => []), findFirst: vi.fn(), refunds: vi.fn(), reserved: vi.fn(), cameOff: vi.fn(async (): Promise<string[]> => []) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    cardRefundDashboardAnswer: { findMany: (args: { where: { paymentId?: object } }) => (args.where.paymentId ? db.answered : db.findMany)(args), findFirst: db.findFirst, create: vi.fn(), updateMany: vi.fn() },
    paymentRefund: { findMany: db.refunds } },
}));
vi.mock("@/lib/card-plan-held-back", () => ({ readUnrowedReservedCentsByPayment: db.reserved }));
vi.mock("@/lib/card-refund-still-owed-origin", () => ({ cardRefundCameOffRowIds: db.cameOff }));
const sendToAdmins = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email/admin-alerts-shared", () => ({ sendToAdmins }));
vi.mock("@/lib/email-theme", async (original) => ({ ...((await original()) as typeof import("@/lib/email-theme")), renderEmailHtml: async (render: () => string) => render() }));
vi.mock("@/lib/app-url", async (original) => ({ ...((await original()) as typeof import("@/lib/app-url")), getAppBaseUrl: () => "https://bookings.example.org" }));
vi.mock("@/lib/club-format-server", async () => {
  const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
  return { clubFormatValues: async () => CLUB_FORMAT_TEST };
});

import { ALERT_WITHDRAWN } from "@/lib/admin-alert-once-replayable";
import { MATCH_NOTHING_LEFT, MATCH_TOO_LITTLE_LEFT } from "@/lib/card-refund-closed-match-undo";
import { listDashboardRefundMatches, readDashboardRefundMatch } from "@/lib/dashboard-refund-matches";
import { sendAdminDashboardRefundMatchedAlert } from "@/lib/email/admin-alerts-dashboard-refund-matched";

const NOW = new Date("2026-06-30T00:00:00.000Z");
const MATCHED = new Date("2026-06-20T01:01:00.000Z");
const REFUNDED = new Date("2026-06-20T01:00:00.000Z");

function record(over: { status?: string; tookCents?: number; organisation?: { name: string; email: string | null } } = {}) {
  const { status = "SUCCEEDED", tookCents = 20_000, organisation } = over;
  return {
    id: "ans-1",
    stripeRefundId: "re_dash",
    amountCents: 8_000,
    createdAt: MATCHED,
    operation: {
      id: "op-1",
      status,
      idempotencyKey: "payment_recovery_modification_refund_mod-1",
      booking: {
        id: "abcdef12ghij",
        member: organisation ? null : { firstName: "Jane", lastName: "Example" },
        organisation: organisation ?? null,
      },
    },
    payment: {
      id: "pay-1", bookingId: "abcdef12ghij", xeroInvoiceId: null, source: "STRIPE", status: "PARTIALLY_REFUNDED",
      amountCents: tookCents, refundedAmountCents: 8_000, additionalAmountCents: 0, additionalPaymentStatus: null, _count: { transactions: 1 }, transactions: [],
      booking: { deletedAt: null, status: "PAID", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [] },
      recoveryOperations: [{
        id: "op-1", type: "REFUND_BOOKING_MODIFICATION", status, idempotencyKey: "payment_recovery_modification_refund_mod-1", amountCents: 8_000,
        allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_dash" }],
        paymentTransactionId: null, paymentIntentId: "pi_1", createdAt: new Date("2026-06-20T00:00:00.000Z"), succeededAt: null, lastError: null,
      }],
      refunds: [{ stripeRefundId: "re_dash", paymentTransactionId: "txn-1", amountCents: 8_000, status: "succeeded", createdAt: REFUNDED, stripeCreatedAt: REFUNDED }],
      dashboardRefundAnswers: [{ stripeRefundId: "re_dash", answered: true, source: "automatic", paymentRecoveryOperationId: "op-1" }],
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.refunds.mockResolvedValue([{ stripeRefundId: "re_dash", stripeCreatedAt: REFUNDED }]);
  db.reserved.mockResolvedValue(new Map());
  sendToAdmins.mockResolvedValue({ deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0 });
});

describe("the refunds matched automatically", () => {
  it("MUTATION: lists only the app's own standing matches of the last 90 days, newest first", async () => {
    db.findMany.mockResolvedValue([record()]);
    expect(await listDashboardRefundMatches(NOW)).toEqual([{
      answerId: "ans-1", operationId: "op-1", stripeRefundId: "re_dash", amountCents: 8_000,
      bookingId: "abcdef12ghij", bookingReference: "ABCDEF12", memberName: "Jane Example",
      refundMadeAt: "2026-06-20T01:00:00.000Z", matchedAt: "2026-06-20T01:01:00.000Z", closed: true, sending: false, undoRefusal: null, holdsLess: false, alsoPaidBy: null, owedElsewhereCents: 0, alsoPaidLate: false, notClosable: false, equalDebt: false,
    }]);
    expect(db.findMany.mock.calls[0][0]).toMatchObject({
      where: { source: "automatic", answered: true, undoneAt: null, paymentRecoveryOperationId: { not: null }, createdAt: { gte: new Date("2026-04-01T00:00:00.000Z") } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
  });

  it("says a card refund is open, or being sent, and names a school's organisation", async () => {
    db.refunds.mockResolvedValue([{ stripeRefundId: "re_dash", stripeCreatedAt: null }]);
    db.findMany.mockResolvedValue([record({ status: "FAILED" }), record({ status: "PROCESSING", organisation: { name: "Example School", email: null } })]);
    expect(await listDashboardRefundMatches(NOW)).toMatchObject([
      { closed: false, sending: false, refundMadeAt: null },
      { closed: false, sending: true, memberName: "Example School" },
    ]);
  });

  it("MUTATION: says why a match cannot be undone", async () => {
    db.findFirst.mockResolvedValue(record({ tookCents: 8_000 }));
    expect(await readDashboardRefundMatch("ans-1", NOW)).toMatchObject({ undoRefusal: MATCH_NOTHING_LEFT });
  });

  it("MUTATION: counts a late charge's refund on its way back, and the closed row its debt came off as no other debt", async () => {
    const own = record();
    own.operation.idempotencyKey = "card_refund_still_owed_op-0";
    own.payment.recoveryOperations.push({ ...own.payment.recoveryOperations[0], id: "op-0", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 } as never] });
    db.findFirst.mockResolvedValue(own);
    db.cameOff.mockResolvedValue(["op-0"]);
    expect(await readDashboardRefundMatch("ans-1", NOW)).toMatchObject({ equalDebt: false, undoRefusal: null });
    db.cameOff.mockResolvedValue([]);
    db.reserved.mockResolvedValue(new Map([["pay-1", 5_000]]));
    expect(await readDashboardRefundMatch("ans-1", NOW)).toMatchObject({ equalDebt: true, undoRefusal: MATCH_TOO_LITTLE_LEFT });
  });

  // The match paid what another hand-made refund had left. Stripe failed that one since, so its answer is no longer live; its mark stays.
  it("MUTATION: can be undone where the rest of its cut was a hand-made refund Stripe has failed since, and not where the app sent it", async () => {
    const cutFrom = [{ paymentTransactionId: "txn-1", amountCents: 13_000, stripeKey: "whole" }];
    const cut = record();
    cut.payment.recoveryOperations[0]!.amountCents = 13_000;
    cut.payment.recoveryOperations[0]!.allocationPlan = [
      { paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_dash", cutFrom } as never,
      { paymentTransactionId: "txn-1", amountCents: 5_000, madeRefundId: "re_failed", cutFrom } as never,
    ];
    db.findFirst.mockResolvedValue(cut);
    db.answered.mockResolvedValue([{ stripeRefundId: "re_dash" }, { stripeRefundId: "re_failed" }]);
    expect(await readDashboardRefundMatch("ans-1", NOW)).toMatchObject({ undoRefusal: null });
    expect(db.answered).toHaveBeenCalledWith(expect.objectContaining({ where: { paymentId: { in: ["pay-1"] } } })); // undone answers too
    db.answered.mockResolvedValue([{ stripeRefundId: "re_dash" }]);
    expect(await readDashboardRefundMatch("ans-1", NOW)).toMatchObject({ undoRefusal: expect.stringContaining("$50.00 has already gone back to the card") });
  });

  it("reads nothing more when there is no match", async () => {
    db.findMany.mockResolvedValue([]);
    expect(await listDashboardRefundMatches(NOW)).toEqual([]);
    expect(db.refunds).not.toHaveBeenCalled();
  });
});

describe("the officers' email of a match", () => {
  const send = () => sendAdminDashboardRefundMatchedAlert({ kind: "dashboard-refund-matched", answerId: "ans-1" });

  it("MUTATION: goes to those who fix payments, names the refund, and leads to Undo and never to another refund", async () => {
    db.findFirst.mockResolvedValue(record());
    await send();
    expect(db.findFirst.mock.calls[0][0].where).toMatchObject({ id: "ans-1", source: "automatic", undoneAt: null });
    const [email] = sendToAdmins.mock.calls[0];
    expect(email).toMatchObject({
      templateName: "admin-dashboard-refund-matched",
      preferenceKey: "adminPaymentFailure",
      subject: expect.stringMatching(/^Stripe refund of \$80\.00 matched to booking ABCDEF12$/),
      templateData: { memberName: "Jane Example", refundAmount: "$80.00", stripeRefundId: "re_dash" },
    });
    const text = email.html.replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    expect(text).toContain('find it under "Refunds matched automatically" and choose Undo match. The app says what is then owed before you confirm, and nothing is sent by itself.');
    expect(text).toContain("If it can no longer be undone, the list says why and what to do. If it is not there within 90 days of this email, the match no longer stands: someone has undone it, or Stripe failed the refund.");
    expect(text).toContain('The app now counts this $80.00 as paid back and will not send it again. If this is right, nobody needs paying. If the card refund is still listed under "Card refunds Stripe gave up on", close it there with Nothing left owed.');
    expect(text).not.toContain("This booking has another");
    expect(text).toContain("Do not make another refund in Stripe.");
    expect(text).toContain("https://bookings.example.org/admin/system/stuck-states");
  });

  it("MUTATION: gives the reason instead of offering an Undo the app would refuse", async () => {
    db.findFirst.mockResolvedValue(record({ tookCents: 8_000 }));
    await send();
    const { correctionNote } = sendToAdmins.mock.calls[0][0].templateData;
    expect(correctionNote).toBe(`If this refund was for something else, the match can't be undone. ${MATCH_NOTHING_LEFT} Check Stripe and the bank for another payment of this debt, not counting Stripe refund re_dash. If there is none, the member is still out of pocket: pay them another way, not in Stripe, and record it in your accounts, because the app will not record it. If there is one, there is nothing to pay. Do not make another refund in Stripe.`);
  });

  it("MUTATION: warns when the booking has another card refund of the same amount", async () => {
    const two = record();
    two.payment.recoveryOperations.push({ ...two.payment.recoveryOperations[0], id: "op-2", idempotencyKey: "payment_recovery_modification_refund_mod-2", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 } as never] });
    db.findFirst.mockResolvedValue(two);
    await send();
    expect(sendToAdmins.mock.calls[0][0].templateData.correctionNote).toContain("This booking has another $80.00 card refund. If the Stripe refund was meant for that one, keep the match: beside that refund, the two need one $80.00 payment between them, and it may already have been made. Undo only if it paid neither.");
  });

  it("MUTATION: says what to pay in each case, in place of the general advice, where the match can't be undone either", async () => {
    const two = record({ tookCents: 8_000 });
    two.payment.recoveryOperations.push({ ...two.payment.recoveryOperations[0], id: "op-2", idempotencyKey: "payment_recovery_modification_refund_mod-2", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 } as never] });
    db.findFirst.mockResolvedValue(two);
    await send();
    const { correctionNote } = sendToAdmins.mock.calls[0][0].templateData;
    expect(correctionNote).toBe(`If this refund was for something else, the match can't be undone. ${MATCH_NOTHING_LEFT} This booking has another $80.00 card refund. If Stripe refund re_dash was meant for that one, do not pay this one: the two need one more $80.00 payment between them. Check Stripe and the bank for it, not counting Stripe refund re_dash. If you find it, pay nothing and tell whoever looks after the site: the app may still list the other card refund as owed, or send it. If you don't, and the other card refund is listed under Card refunds Stripe gave up on as still owed, settle it from its row. If the row shows less than $80.00, or can't be settled there, pay nothing yet and tell whoever looks after the site. If it is not listed as still owed, pay nothing yet: the app may still be sending it, so tell whoever looks after the site. If Stripe refund re_dash was for something else altogether, check for a payment of this card refund, not counting Stripe refund re_dash or a payment of the other one. If there is one, pay nothing. If there is none, pay the member $80.00 another way, not in Stripe, and record it in your accounts, because the app will not record it. Do not make another refund in Stripe.`);
  });

  it("MUTATION: is withdrawn when the match was undone before it went", async () => {
    db.findFirst.mockResolvedValue(null);
    expect(await send()).toBe(ALERT_WITHDRAWN);
    expect(sendToAdmins).not.toHaveBeenCalled();
  });
});

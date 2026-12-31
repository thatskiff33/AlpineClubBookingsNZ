import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/member-money/internal/application-read", async (original) => ({
  ...((await original()) as typeof import("@/lib/member-money/internal/application-read")),
  lockMemberMoneyPayment: vi.fn(),
  readMemberMoneyApplicationState: vi.fn(),
}));
vi.mock("@/lib/member-money/internal/post", () => ({ postMemberMoneyEvent: vi.fn(), reverseMemberMoneyJournal: vi.fn(), releaseMemberMoneyRefundReservation: vi.fn() }));
vi.mock("@/lib/member-money/internal/refund-family", async (original) => ({
  ...((await original()) as typeof import("@/lib/member-money/internal/refund-family")),
  refundAnswerChain: vi.fn(),
  refundFamilyTip: vi.fn(),
}));
vi.mock("@/lib/member-money/internal/refund-reservations", async (original) => ({
  ...((await original()) as typeof import("@/lib/member-money/internal/refund-reservations")),
  claimCardRefundSlice: vi.fn(),
}));
vi.mock("@/lib/member-money/internal/refund-obligation-map", async (original) => ({
  ...((await original()) as typeof import("@/lib/member-money/internal/refund-obligation-map")),
  resolveCardRefundSliceObligations: vi.fn(),
}));
vi.mock("@/lib/member-money/internal/refund-obligations", () => ({ refundDebtor: vi.fn() }));

import { lockMemberMoneyPayment, readMemberMoneyApplicationState } from "@/lib/member-money/internal/application-read";
import { dashboardAnswers, postCardRefundCash } from "@/lib/member-money/internal/refund-cash";
import { refundAnswerChain, refundFamilyTip } from "@/lib/member-money/internal/refund-family";
import { claimCardRefundSlice } from "@/lib/member-money/internal/refund-reservations";
import { resolveCardRefundSliceObligations } from "@/lib/member-money/internal/refund-obligation-map";
import { refundDebtor } from "@/lib/member-money/internal/refund-obligations";
import { MemberMoneyPlanError, type MemberMoneyPostingContext } from "@/lib/member-money/internal/plan";
import { reverseMemberMoneyJournal, postMemberMoneyEvent } from "@/lib/member-money/internal/post";
import logger from "@/lib/logger";

const context = { zone: "Pacific/Auckland" } as MemberMoneyPostingContext;
const at = new Date("2026-06-30T00:00:00.000Z");
const refund = { stripeRefundId: "re_x", stripePaymentIntentId: "pi_1", amountCents: 5_000, status: "succeeded", stripeCreatedAt: at, createdAt: at, updatedAt: at };
const standing = { id: "answer-journal", reversedBy: null, applications: [{ id: "application-1" }], lines: [] };
function fixture() {
  const db = {
    payment: { findUnique: vi.fn().mockResolvedValue({ bookingId: "booking-1", booking: { lodgeId: "lodge-1" } }) },
    paymentRefund: { findMany: vi.fn().mockResolvedValue([refund]) },
    paymentRecoveryOperation: { findMany: vi.fn() },
    cardRefundDashboardAnswer: { findMany: vi.fn().mockResolvedValue([{ stripeRefundId: "re_x", undoneAt: at, operation: null }]) },
    memberMoneyEvent: { findUnique: vi.fn(async ({ where }: { where: { eventKey: string } }) =>
      where.eventKey === "refund-answer:re_x" ? { journal: standing } : { id: "cash-event", journal: { id: "cash-journal", reversedBy: null, applications: [], lines: [] } }) },
    memberMoneyRefundReservationRelease: { findMany: vi.fn().mockResolvedValue([
      { reservation: { attemptKey: "slice-key", fundingJournalId: "funding-open", fundingJournal: { reversedBy: null } } },
      { reservation: { attemptKey: "old-key", fundingJournalId: "funding-reversed", fundingJournal: { reversedBy: { id: "already-reversed" } } } },
    ]) },
    $executeRaw: vi.fn<(sql: TemplateStringsArray) => Promise<number>>().mockResolvedValue(0),
  };
  vi.mocked(refundAnswerChain).mockResolvedValue({ live: "refund-answer:re_x", next: "refund-answer:re_x:2" } as never);
  return { db, tx: db as unknown as Prisma.TransactionClient };
}
const input = { paymentId: "pay-1", attemptKeys: new Map<string, string>() };
beforeEach(() => vi.clearAllMocks());

describe("answer journal catch-up and Undo (INV-PAY-176, INV-PAY-190)", () => {
  it("reverses the answer before its live funding, names only this Undo's officer, and leaves cash standing", async () => {
    const { tx } = fixture();
    await expect(postCardRefundCash(tx, context, { ...input, undone: { stripeRefundId: "re_x", memberId: "officer-1" } })).resolves.toBe(2);
    expect(vi.mocked(reverseMemberMoneyJournal).mock.calls.map(([, , request]) => ({ journal: request.reversesJournalId, origin: request.origin, actor: request.actorMemberId }))).toEqual([
      { journal: "answer-journal", origin: "OFFICER", actor: "officer-1" },
      { journal: "funding-open", origin: "OFFICER", actor: "officer-1" },
    ]);
    expect(postMemberMoneyEvent).not.toHaveBeenCalled();
    expect(lockMemberMoneyPayment).toHaveBeenCalledWith(tx, "booking-1");
  });

  it("does not attribute an older answer's catch-up reversal to a different Undo", async () => {
    const { tx } = fixture();
    await postCardRefundCash(tx, context, { ...input, undone: { stripeRefundId: "re_other", memberId: "officer-2" } });
    expect(reverseMemberMoneyJournal).toHaveBeenCalledTimes(2);
    for (const [, , request] of vi.mocked(reverseMemberMoneyJournal).mock.calls) expect(request.actorMemberId).toBeNull();
  });

  it("rolls a refused catch-up back to its savepoint while keeping the refund recorded", async () => {
    const { db, tx } = fixture();
    vi.mocked(reverseMemberMoneyJournal).mockRejectedValueOnce(new MemberMoneyPlanError(["reservation cap"]));
    const error = vi.spyOn(logger, "error");
    await expect(postCardRefundCash(tx, context, { ...input, undone: { stripeRefundId: "re_x", memberId: "officer-1" } })).resolves.toBe(0);
    expect(db.$executeRaw.mock.calls.map(([sql]) => Array.from(sql as unknown as TemplateStringsArray).join(""))).toEqual([
      "SAVEPOINT member_money_catch_up", "ROLLBACK TO SAVEPOINT member_money_catch_up", "RELEASE SAVEPOINT member_money_catch_up",
      "SAVEPOINT member_money_catch_up", "ROLLBACK TO SAVEPOINT member_money_catch_up", "RELEASE SAVEPOINT member_money_catch_up",
    ]);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ stripeRefundId: "re_x" }), expect.any(String));
    error.mockRestore();
  });

  it("propagates an infrastructure fault so the caller can roll back the answer", async () => {
    const { db, tx } = fixture();
    vi.mocked(reverseMemberMoneyJournal).mockRejectedValueOnce(new Error("database disconnected"));
    await expect(postCardRefundCash(tx, context, input)).rejects.toThrow("database disconnected");
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("does not query inactive journals or lock bookings without a posted charge", async () => {
    const { db, tx } = fixture();
    await expect(postCardRefundCash(tx, { inactive: "unusable-currency", detail: "test" }, input)).resolves.toBe(0);
    expect(db.payment.findUnique).not.toHaveBeenCalled();
    db.memberMoneyEvent.findUnique.mockResolvedValueOnce(null as never);
    await expect(postCardRefundCash(tx, context, input)).resolves.toBe(0);
    expect(lockMemberMoneyPayment).not.toHaveBeenCalled();
    expect(db.paymentRefund.findMany).not.toHaveBeenCalled();
  });

  it("a catch-up with no live journal answer leaves no reservation behind", async () => {
    const { db, tx } = fixture();
    vi.mocked(refundAnswerChain).mockResolvedValue({ live: null, next: "refund-answer:re_x" } as never);
    await expect(postCardRefundCash(tx, context, input)).resolves.toBe(0);
    expect(reverseMemberMoneyJournal).not.toHaveBeenCalled();
    expect(db.$executeRaw).toHaveBeenCalledTimes(6);
  });

  it("preserves a live answer regardless of whether an older undone record sorts before or after it", async () => {
    const { db, tx } = fixture();
    const live = { stripeRefundId: "re_x", undoneAt: null, operation: { id: "A" } };
    const undone = { stripeRefundId: "re_x", undoneAt: at, operation: null };
    for (const rows of [[live, undone], [undone, live]]) {
      db.cardRefundDashboardAnswer.findMany.mockResolvedValueOnce(rows as never);
      expect((await dashboardAnswers(tx, "pay-1")).get("re_x")).toEqual({ live });
    }
    expect(db.cardRefundDashboardAnswer.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { paymentId: "pay-1", answered: true } }));
  });
});

describe("one dashboard refund answering several marked slices", () => {
  function splitFixture(source = "officer") {
    const { db, tx } = fixture();
    const rows = [3_000, 2_000].map((amountCents, index) => ({
      id: `row-${index}`, bookingId: "booking-1", paymentIntentId: "pi_1", type: "REFUND_BOOKING_MODIFICATION",
      idempotencyKey: `payment_recovery_modification_refund_${index}`, stripeKeyPrefix: `modify_dates_refund_${index}`,
      amountCents: 8_000, allocationPlan: [
        { paymentTransactionId: "txn-1", amountCents: 8_000 - amountCents },
        { paymentTransactionId: "txn-1", amountCents, madeRefundId: "re_x" },
      ],
    }));
    const reservations = rows.map((row, index) => ({
      id: `reservation-${index}`, obligationId: `obligation-${index}`, amountCents: row.allocationPlan[1].amountCents,
      capture: "pi_1", attemptKey: `${row.stripeKeyPrefix}_txn-1_${row.allocationPlan[1].amountCents}`,
    }));
    db.cardRefundDashboardAnswer.findMany.mockResolvedValue([{ stripeRefundId: "re_x", undoneAt: null, operation: rows[0], source, answeredByMemberId: "officer-1" }] as never);
    db.paymentRecoveryOperation.findMany.mockResolvedValue(rows);
    db.memberMoneyEvent.findUnique.mockResolvedValue({ id: "cash-event", journal: {
      id: "cash-journal", reversedBy: null, applications: [], lines: [{ debtorKind: "MEMBER", memberId: "member-1", organisationId: null }],
    } } as never);
    vi.mocked(refundAnswerChain).mockResolvedValue({ live: null, next: "refund-answer:re_x" } as never);
    vi.mocked(readMemberMoneyApplicationState).mockResolvedValue({
      reservations, obligations: reservations.map((r, index) => ({ id: r.obligationId, key: `refund-obligation:${index}` })),
    } as never);
    vi.mocked(resolveCardRefundSliceObligations).mockResolvedValue(["edit-0", "edit-1"].map((id) => ({ scope: "modification", id })) as never);
    vi.mocked(refundDebtor).mockResolvedValue({ kind: "MEMBER", memberId: "member-1" });
    vi.mocked(refundFamilyTip).mockImplementation(async (_tx, _context, _booking, rootKey) => ({ key: rootKey, debtorKind: "MEMBER", memberId: "member-1", organisationId: null }) as never);
    return { db, tx, reservations };
  }

  it.each(["officer", "automatic"])("posts only marked cents once, with %s attribution, leaving the unsent rest out", async (source) => {
    const { tx } = splitFixture(source);
    await expect(postCardRefundCash(tx, context, { ...input, justAnswered: new Set(["re_x"]) })).resolves.toBe(1);
    expect(postMemberMoneyEvent).toHaveBeenCalledOnce();
    expect(postMemberMoneyEvent).toHaveBeenCalledWith(tx, context, expect.objectContaining({
      eventKey: "refund-answer:re_x", kind: "TRANSFER", origin: source === "officer" ? "OFFICER" : "APP",
      legs: [
        expect.objectContaining({ account: "REFUND_PAYABLE", side: "DEBIT", amountCents: 3_000 }),
        expect.objectContaining({ account: "REFUND_PAYABLE", side: "DEBIT", amountCents: 2_000 }),
        expect.objectContaining({ account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: 5_000 }),
      ],
      applications: [
        expect.objectContaining({ amountCents: 3_000, reservationAttemptKey: "modify_dates_refund_0_txn-1_3000" }),
        expect.objectContaining({ amountCents: 2_000, reservationAttemptKey: "modify_dates_refund_1_txn-1_2000" }),
      ],
    }));
    expect(claimCardRefundSlice).toHaveBeenCalledTimes(2);
    // Each marked slice is its row's second, so each claims under that slice's debt and not its row's first (ALP-1262).
    for (const [, , claim] of vi.mocked(claimCardRefundSlice).mock.calls) expect(claim.obligation).toEqual({ scope: "modification", id: "edit-1" });
    expect(reverseMemberMoneyJournal).not.toHaveBeenCalled();
  });

  it.each(["capture", "amount"])("posts no partial answer when one reservation's %s disagrees", async (field) => {
    const { tx, reservations } = splitFixture();
    if (field === "capture") reservations[1].capture = "pi_other";
    else reservations[1].amountCents = 1_999;
    await expect(postCardRefundCash(tx, context, input)).resolves.toBe(0);
    expect(postMemberMoneyEvent).not.toHaveBeenCalled();
  });

  it("leaves the answer unapplied when one marked debt is not journalled", async () => {
    const { tx } = splitFixture();
    vi.mocked(resolveCardRefundSliceObligations).mockResolvedValueOnce([{ scope: "modification", id: "edit-0" }, null] as never);
    await expect(postCardRefundCash(tx, context, input)).resolves.toBe(0);
    expect(claimCardRefundSlice).not.toHaveBeenCalled();
    expect(postMemberMoneyEvent).not.toHaveBeenCalled();
  });
});

/**
 * Real-PostgreSQL proof of the reopen cap on a cancellation's own hand-back (`INV-PAY-118`, `INV-PAY-175`; Sekreton
 * ALP-907, from the money review of `INV-PAY-137`).
 *
 * The sequence the review found, through the real doors on a joiner's booking the group organiser paid for by
 * internet banking (`INV-PAY-137`: the only payment a cancellation hand-back AND an approved appeal's bank part can
 * both reach, since an appeal on a payment marked paid by hand is refused):
 * 1. the organiser's settle puts $45.00 on the joiner's payment mirror, nothing refunded;
 * 2. the joiner's own cancel raises its hand-back C for the policy's $22.50 (`cancelBooking`);
 * 3. an officer dismisses C, the club keeping it or as raised in error (`dismissHandBackWithReason`);
 * 4. a refund appeal is approved for $30.00 through the real route: its ceiling is the whole $45.00, because a
 *    dismissed hand-back is not open, so hand-back A is raised;
 * 5. the officer puts C back on the queue (`reopenManualRefundTask`).
 * Before the fix step 5 put C back for its whole $22.50, promising $52.50 back on a $45.00 payment. Now (owner
 * decision, 18 Dec 2026) it goes back for the $15.00 the appeal left free: the task, its journal debt and its audit
 * row carry $15.00, the audit row records both amounts, and the queue, "Refunds owed" and the journal move by that
 * $15.00 and no more. It is refused only when nothing is free (an appeal approved for the whole $45.00), and then
 * nothing moves. With nothing promised since the dismissal, or an appeal small enough to leave C's amount free, it
 * goes back as it was dismissed.
 *
 * Ordinary Vitest runs skip the whole file. `concurrency-lock-races.realdb.test.ts` imports it and
 * `scripts/ci/kept-change-realdb.sh` names it; it owns and cleans its own `race-alp907-` fixtures.
 */
import { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { netCollectedPaymentSelect } from "@/lib/additional-ledger-gap";
import { getNetCollectedCashParts, refundsOwedOfCashParts } from "@/lib/payment-net-collected";
import type { HandBackDismissReason } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { cleanHistories, historyNames, seedHistoryFixtures } from "@/lib/__tests__/support/booking-ledger-history";
import { createGroupHistory, GROUP_CHILD_CENTS, groupHistory, settleGroupHistory } from "@/lib/__tests__/support/booking-ledger-group-history";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { raceSession } from "@/lib/__tests__/support/race-session-double";
import { backendPid, raiseRaceTransactionBudget, untilBlockedBy } from "@/lib/__tests__/support/race-lock-waits";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";

vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-alp907-";
const NAMES = historyNames(PREFIX);
/** The policy's card-tier half of the joiner's $45.00: what the cancel promises the organiser back. */
const CANCEL_CENTS = GROUP_CHILD_CENTS / 2;
/** An appeal that, with C, promises more than the payment holds. */
const APPEAL_CENTS = 3_000;
/** What that appeal leaves free on the payment: the amount C goes back for. */
const FREE_CENTS = GROUP_CHILD_CENTS - APPEAL_CENTS;
let sequence = 0;

let prisma: PrismaClient;
let doors: typeof import("@/lib/manual-refund-task-dismiss-reason");
let reopenDoor: typeof import("@/lib/manual-refund-task-reopen");

/** Steps 1 and 2: a joiner's settled place, then the joiner's own cancel and its hand-back C. */
async function cancelledJoiner(): Promise<{ bookingId: string; cancelTaskId: string }> {
  const g = groupHistory(PREFIX, `g${++sequence}`, "INTERNET_BANKING", 1);
  await createGroupHistory(prisma, NAMES, g);
  await settleGroupHistory(g);
  const [bookingId] = g.children;
  expect(await payment(bookingId!)).toEqual({ status: "SUCCEEDED", amountCents: GROUP_CHILD_CENTS, refundedAmountCents: 0, manuallyMarkedPaidAt: null });
  const { cancelBooking } = await import("@/lib/booking-cancel");
  expect((await cancelBooking(bookingId!, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "credit")).status).toBe(200);
  const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId, occurrenceKey: null }, select: { id: true, amountCents: true, kind: true } });
  expect(task).toMatchObject({ amountCents: CANCEL_CENTS, kind: "CANCELLED_BOOKING_HAND_BACK" });
  return { bookingId: bookingId!, cancelTaskId: task.id };
}

/** Step 3, through the four-way Dismiss's own door (`INV-PAY-175`). */
const dismiss = (taskId: string, reason: HandBackDismissReason) =>
  doors.dismissHandBackWithReason({ taskId, reason, note: `Officer's note: ${reason}`, handedBackInCash: null, actingMemberId: NAMES.officerId }, CLUB_FORMAT_TEST);

/** The member's appeal, still to be reviewed. */
async function fileAppeal(bookingId: string, cents: number): Promise<string> {
  const requestId = `${bookingId}-appeal`;
  await prisma.refundRequest.create({ data: { id: requestId, bookingId, memberId: NAMES.memberId, reason: "ALP-907 appeal", requestedAmountCents: cents } });
  return requestId;
}

/** An officer approves the appeal through the real admin route; answers the route's status. */
async function putApproval(requestId: string, cents: number): Promise<{ status: number; body: unknown }> {
  const email = await import("@/lib/email");
  const spy = vi.spyOn(email, "sendEmail").mockResolvedValue(undefined as never);
  raceSession.current = { user: { id: NAMES.officerId, role: "ADMIN" } };
  try {
    const { PUT } = await import("@/app/api/admin/refund-requests/[id]/route");
    const response = await PUT(new NextRequest(`http://localhost/api/admin/refund-requests/${requestId}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "APPROVED", approvedAmountCents: cents, notifyMember: false }),
    }), { params: Promise.resolve({ id: requestId }) });
    return { status: response.status, body: await response.json() };
  } finally {
    raceSession.current = null;
    spy.mockRestore();
  }
}

/** Step 4: the member's appeal approved through the real admin route, its bank part raised by the approval. */
async function approveAppeal(bookingId: string, cents: number): Promise<string> {
  const requestId = await fileAppeal(bookingId, cents);
  const answer = await putApproval(requestId, cents);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  const task = await prisma.manualRefundTask.findUniqueOrThrow({ where: { occurrenceKey: `refund-request-hand-back:${requestId}` }, select: { id: true, amountCents: true, status: true } });
  expect(task).toMatchObject({ amountCents: cents, status: "OPEN" });
  return task.id;
}

/** Step 5. */
const reopen = (taskId: string) => reopenDoor.reopenManualRefundTask({ taskId, actingMemberId: NAMES.officerId, note: "dismissed by mistake" });

const taskRow = (taskId: string) =>
  prisma.manualRefundTask.findUniqueOrThrow({ where: { id: taskId }, select: { status: true, amountCents: true, raisedAmountCents: true } });

/** The reopen's audit rows for one task: the amounts each recorded. */
const reopenAudits = async (taskId: string) =>
  (await prisma.auditLog.findMany({ where: { entityId: taskId, action: "booking-payment.manual-refund-task.reopen" }, orderBy: { createdAt: "asc" }, select: { metadata: true } }))
    .map((row) => {
      const { amountCents, dismissedAmountCents, reopenedAmountCents } = row.metadata as Record<string, unknown>;
      return { amountCents, dismissedAmountCents, reopenedAmountCents };
    });

/** What the journal still owes on each live refund debt of one hand-back task (a kept one's is live and owes nothing). */
async function liveDebts(bookingId: string, taskId: string): Promise<number[]> {
  const { memberMoneyEventKeys } = await import("@/lib/member-money");
  const { readMemberMoneyApplicationState } = await import("@/lib/member-money/internal/application-read");
  const { memberMoneyApplicationTotals } = await import("@/lib/member-money/internal/application-state");
  const debts = await prisma.memberMoneyObligation.findMany({
    where: { obligationKey: { startsWith: memberMoneyEventKeys.refundObligation("hand-back", taskId) }, journal: { reversedBy: null } },
    select: { obligationKey: true, faceCents: true },
  });
  const families = memberMoneyApplicationTotals(await prisma.$transaction((tx) => readMemberMoneyApplicationState(tx, bookingId))).families;
  return debts.map((debt) => debt.faceCents - (families.get(debt.obligationKey)?.paid ?? 0)).filter((owedCents) => owedCents !== 0);
}

const payment = (bookingId: string) =>
  prisma.payment.findUniqueOrThrow({ where: { bookingId }, select: { status: true, amountCents: true, refundedAmountCents: true, manuallyMarkedPaidAt: true } });

/**
 * What the treasurer sees for the booking: the queue (its open tasks), this payment's part of Net Collected and of
 * "Refunds owed" (`getNetCollectedCashParts`, the one per-payment rule both read), and the journal's refund payable.
 */
async function books(bookingId: string) {
  const queue = (await prisma.manualRefundTask.findMany({ where: { bookingId, status: "OPEN" }, select: { amountCents: true } }))
    .map((task) => task.amountCents).sort();
  const parts = getNetCollectedCashParts(await prisma.payment.findUniqueOrThrow({ where: { bookingId }, select: netCollectedPaymentSelect }));
  const refundPayable = (await prisma.memberMoneyLine.findMany({ where: { bookingId, account: "REFUND_PAYABLE" }, select: { side: true, amountCents: true } }))
    .reduce((sum, line) => sum + (line.side === "CREDIT" ? 1 : -1) * line.amountCents, 0);
  return { queue, netCollectedCashCents: parts.heldCashCents, refundsOwedCents: refundsOwedOfCashParts(parts), refundPayable };
}

(RUN ? describe : describe.skip)("ALP-907: a dismissed cancellation hand-back reopened after an appeal took its cash, against PostgreSQL", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "cancellation hand-back reopen cap (ALP-907)");
    ({ prisma } = await import("@/lib/prisma"));
    doors = await import("@/lib/manual-refund-task-dismiss-reason");
    reopenDoor = await import("@/lib/manual-refund-task-reopen");
    await cleanHistories(prisma, PREFIX);
    await seedHistoryFixtures(prisma, PREFIX);
    // The approval route's door: a signed-in officer holding the admin access role (removed with the member).
    await prisma.member.update({ where: { id: NAMES.officerId }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
  }, 300_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.refundRequest.deleteMany({ where: { bookingId: { startsWith: PREFIX } } });
    await cleanHistories(prisma, PREFIX);
  }, 120_000);

  for (const reason of ["club-keeps", "raised-in-error"] as const) {
    it(`dismissed (${reason}), then an appeal approved for $30.00: it goes back for the $15.00 still free, and only that moves`, async () => {
      const { bookingId, cancelTaskId } = await cancelledJoiner();
      expect(await books(bookingId)).toEqual({ queue: [CANCEL_CENTS], netCollectedCashCents: GROUP_CHILD_CENTS - CANCEL_CENTS, refundsOwedCents: CANCEL_CENTS, refundPayable: CANCEL_CENTS });

      await dismiss(cancelTaskId, reason);
      expect(await books(bookingId)).toEqual({ queue: [], netCollectedCashCents: GROUP_CHILD_CENTS, refundsOwedCents: 0, refundPayable: 0 });

      // Step 4: the approval's ceiling nets only OPEN hand-backs, so the dismissed C leaves the whole $45.00 free.
      await approveAppeal(bookingId, APPEAL_CENTS);
      expect(await books(bookingId)).toEqual({ queue: [APPEAL_CENTS], netCollectedCashCents: GROUP_CHILD_CENTS - APPEAL_CENTS, refundsOwedCents: APPEAL_CENTS, refundPayable: APPEAL_CENTS });

      // Step 5: C's $22.50 is more than the $15.00 the appeal left, so it goes back for $15.00, and the answer says the
      // refund is the group organiser's (`INV-PAY-137`).
      // MUTATION (applied 18 Dec 2026, then undone): with `reopenForLess` answering null (the cap dropped) this
      // reopens for the full $22.50: the queue reads $30.00 and $22.50 on a $45.00 payment and the journal's refund
      // payable $52.50, and every assertion from here fails.
      expect(await reopen(cancelTaskId)).toMatchObject({
        status: "OPEN", reopenedForLess: { dismissedCents: CANCEL_CENTS, reopenedCents: FREE_CENTS, raisedCents: FREE_CENTS, payee: "organiser" },
      });

      expect(await taskRow(cancelTaskId)).toEqual({ status: "OPEN", amountCents: FREE_CENTS, raisedAmountCents: FREE_CENTS });
      // Everything promised back is now the whole payment and not a cent more; the journal owes what the queue does.
      expect(await books(bookingId)).toEqual({ queue: [FREE_CENTS, APPEAL_CENTS], netCollectedCashCents: 0, refundsOwedCents: GROUP_CHILD_CENTS, refundPayable: GROUP_CHILD_CENTS });
      expect(await liveDebts(bookingId, cancelTaskId)).toEqual([FREE_CENTS]);
      expect(await reopenAudits(cancelTaskId)).toEqual([{ amountCents: FREE_CENTS, dismissedAmountCents: CANCEL_CENTS, reopenedAmountCents: FREE_CENTS }]);
      expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 0 });

      // Dismissed the same way and put back once more, it is the $15.00 task it now is: no second reduction, one debt.
      await dismiss(cancelTaskId, reason);
      expect(await books(bookingId)).toEqual({ queue: [APPEAL_CENTS], netCollectedCashCents: GROUP_CHILD_CENTS - APPEAL_CENTS, refundsOwedCents: APPEAL_CENTS, refundPayable: APPEAL_CENTS });
      expect(await reopen(cancelTaskId)).toMatchObject({ status: "OPEN", reopenedForLess: null });
      expect(await taskRow(cancelTaskId)).toEqual({ status: "OPEN", amountCents: FREE_CENTS, raisedAmountCents: FREE_CENTS });
      expect(await books(bookingId)).toEqual({ queue: [FREE_CENTS, APPEAL_CENTS], netCollectedCashCents: 0, refundsOwedCents: GROUP_CHILD_CENTS, refundPayable: GROUP_CHILD_CENTS });
      expect(await liveDebts(bookingId, cancelTaskId)).toEqual([FREE_CENTS]);
    }, 300_000);

    it(`dismissed (${reason}), then an appeal approved for the whole $45.00: nothing is free, so the reopen is refused and nothing moves`, async () => {
      const { bookingId, cancelTaskId } = await cancelledJoiner();
      await dismiss(cancelTaskId, reason);
      await approveAppeal(bookingId, GROUP_CHILD_CENTS);
      const afterAppeal = await books(bookingId);
      expect(afterAppeal).toEqual({ queue: [GROUP_CHILD_CENTS], netCollectedCashCents: 0, refundsOwedCents: GROUP_CHILD_CENTS, refundPayable: GROUP_CHILD_CENTS });

      // The one refusal left: a ceiling of 0, in plain words, naming the group organiser whose money it is.
      // MUTATION: dropping the `ceiling <= 0` refusal reopens it for $0.00 and fails here.
      await expect(reopen(cancelTaskId)).rejects.toMatchObject({ status: 409, message: reopenDoor.REOPEN_EXCEEDS_CASH_ORGANISER_MESSAGE });

      expect(await taskRow(cancelTaskId)).toEqual({ status: "DISMISSED", amountCents: CANCEL_CENTS, raisedAmountCents: CANCEL_CENTS });
      expect(await books(bookingId)).toEqual(afterAppeal);
      expect(await liveDebts(bookingId, cancelTaskId)).toEqual([]);
      expect(await reopenAudits(cancelTaskId)).toEqual([]);
      expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 0 });
    }, 300_000);
  }

  it("CONTROL: with nothing promised since the dismissal, the cancellation's hand-back reopens and is owed again", async () => {
    const { bookingId, cancelTaskId } = await cancelledJoiner();
    await dismiss(cancelTaskId, "club-keeps");

    expect(await reopen(cancelTaskId)).toMatchObject({ status: "OPEN", reopenedForLess: null });

    expect(await taskRow(cancelTaskId)).toEqual({ status: "OPEN", amountCents: CANCEL_CENTS, raisedAmountCents: CANCEL_CENTS });
    expect(await books(bookingId)).toEqual({ queue: [CANCEL_CENTS], netCollectedCashCents: GROUP_CHILD_CENTS - CANCEL_CENTS, refundsOwedCents: CANCEL_CENTS, refundPayable: CANCEL_CENTS });
    expect(await reopenAudits(cancelTaskId)).toEqual([{ amountCents: CANCEL_CENTS, dismissedAmountCents: undefined, reopenedAmountCents: undefined }]);
  }, 300_000);

  it("CONTROL: an appeal that leaves C's amount free does not reduce the reopen; both are owed within the payment", async () => {
    const { bookingId, cancelTaskId } = await cancelledJoiner();
    await dismiss(cancelTaskId, "raised-in-error");
    const appealCents = GROUP_CHILD_CENTS - CANCEL_CENTS; // exactly what C leaves: the ceiling is inclusive
    await approveAppeal(bookingId, appealCents);

    expect(await reopen(cancelTaskId)).toMatchObject({ status: "OPEN", reopenedForLess: null });

    expect(await books(bookingId)).toEqual({ queue: [appealCents, CANCEL_CENTS].sort(), netCollectedCashCents: 0, refundsOwedCents: GROUP_CHILD_CENTS, refundPayable: GROUP_CHILD_CENTS });
  }, 300_000);

  /**
   * Both doors queued behind a held `lock(1)` in a fixed order, then let go: the first takes the cash, and the second,
   * reading under `lock(1)` and the Payment row, sees it taken. The reopen first takes its whole $22.50, so the
   * approval's $30.00 is past the $22.50 left and is refused; the approval first leaves $15.00, and the reopen goes
   * back for that. Either way no more than the $45.00 payment is promised back. MUTATION: reading the reopen's cap
   * before `lock(1)` lets the reopen queued behind the approval read the payment as it was, so it goes back for the
   * whole $22.50 and $52.50 is promised back on the $45.00 payment.
   */
  for (const first of ["reopen", "approval"] as const) {
    it(`RACE: the reopen and an appeal's approval, ${first} first behind a held lock(1): never more than the payment is promised back`, async () => {
      const { bookingId, cancelTaskId } = await cancelledJoiner();
      await dismiss(cancelTaskId, "raised-in-error");
      const requestId = await fileAppeal(bookingId, APPEAL_CENTS);
      const restoreBudget = raiseRaceTransactionBudget(prisma);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let holderPid!: (pid: number) => void;
      const pid = new Promise<number>((resolve) => { holderPid = resolve; });
      try {
        const holder = prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          holderPid(await backendPid(tx));
          await gate;
        }, { maxWait: 30_000, timeout: 120_000 });
        const held = await pid;
        const doors = {
          reopen: () => reopen(cancelTaskId).then((answer) => answer.reopenedForLess?.reopenedCents ?? ("ok" as const), (err: unknown) => err),
          approval: () => putApproval(requestId, APPEAL_CENTS).then((answer) => (answer.status === 200 ? "ok" as const : answer)),
        };
        const second = first === "reopen" ? "approval" : "reopen";
        const firstRun = doors[first]();
        await untilBlockedBy(prisma, [held], 1);
        const secondRun = doors[second]();
        await untilBlockedBy(prisma, [held], 2);
        release();
        await holder;
        const answers = { [first]: await firstRun, [second]: await secondRun } as Record<"reopen" | "approval", unknown>;

        expect(answers[first]).toBe("ok");
        // The approval took $30.00 first, so the reopen, reading under the locks, goes back for the $15.00 left.
        if (second === "reopen") expect(answers.reopen).toBe(FREE_CENTS);
        // The reopen took $22.50 first, so the approval's ceiling is the $22.50 left: refused, never clamped.
        else expect(answers.approval).toMatchObject({ status: 400, body: { error: expect.stringContaining("exceeds maximum refundable") } });
        const open = await prisma.manualRefundTask.findMany({ where: { bookingId, status: "OPEN" }, select: { amountCents: true } });
        const promised = open.reduce((sum, task) => sum + (task.amountCents ?? 0), 0);
        const paid = await payment(bookingId);
        expect(open.map((task) => task.amountCents).sort()).toEqual(first === "reopen" ? [CANCEL_CENTS] : [FREE_CENTS, APPEAL_CENTS]);
        expect(promised).toBeLessThanOrEqual(paid.amountCents - paid.refundedAmountCents);
        expect((await books(bookingId)).refundPayable).toBe(promised);
      } finally {
        release?.();
        restoreBudget();
      }
    }, 300_000);
  }
});

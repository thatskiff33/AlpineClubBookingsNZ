/**
 * Real-PostgreSQL proof that an approved appeal's card refund is counted by the refund cash cap from the approval's
 * commit, not from Stripe's answer (`INV-PAY-118`, `INV-PAY-130`; Sekreton ALP-921, from the money review of #5829).
 *
 * The approval plans its card refund under `lock(1)` and the Payment row, then asks Stripe after the commit. Until
 * Stripe answers the refund has not moved `refundedAmountCents`, so the cap's card part must come from the refund's
 * recovery row (`openCardRefundOwedCents`). The approval now writes that row in its claim, as the cancellation does,
 * so it is there for the next capped reader. Each case holds the first appeal's Stripe call on a gate, through the real
 * route and the shared Stripe double, while a second capped reader runs:
 *
 * - Case A: a second appeal on the same card payment is approved while the first's refund is held.
 * - Case B: a disputed card payment's cancellation hand-back (`cancelRefundDisposition` hands a disputed capture to
 *   the treasurer), dismissed, the dispute then won, is reopened while the appeal's refund is held.
 * - M1 (#5877 review): two equal appeals, the first's refund made after the second's row was raised; the cap read
 *   while the second is held, between the first's refund being recorded and its row closing, and after.
 * - ALP-1004: the same as Case B for an EDIT hand-back, dismissed after the cancel for a lost dispute, reopened by the
 *   officer while a $400.00 appeal's refund is held or after Stripe refused it. Its cap read no card refund still owed,
 *   so it reopened for $100.00: $500.00 promised on $400.00. A $300.00 appeal leaves its $100.00 free. And an edit
 *   review refunded by hand waits on the Payment row while a writer holding only that row (the failed-later card
 *   refund debt, #4104) commits a debt, then reads it and is refused.
 * - ALP-1034: a dismissed bank refund void follow-up on an INTERNET_BANKING payment holding a card capture, reopened
 *   while a writer holding only the Payment row commits a card refund debt: it waits on the row, then is refused. With
 *   less owed, its amount is still free and it reopens.
 * - L4 and M2 (#5877 review): the runner's same-key call held while the inline attempt closes the row; and the
 *   card part's Xero note when only the runner makes the refund.
 *
 * Before the fix both readers counted the held refund's cash as free and promised it again. Now each is refused and
 * nothing is raised. The rest prove the money goes back exactly once: a refund Stripe makes (row closed, refunded
 * total moved once, one note, nothing owed, even with the recovery runner replaying the same row mid-flight), a refund
 * Stripe refuses (still owed once, on its next key), and a row that cannot be written (the whole claim rolled back).
 *
 * Ordinary Vitest runs skip the whole file. `concurrency-lock-races.realdb.test.ts` imports it and
 * `scripts/ci/kept-change-realdb.sh` names it; it owns and cleans its own `race-alp921-` fixtures.
 */
import { NextRequest } from "next/server";
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { netCollectedPaymentSelect } from "@/lib/additional-ledger-gap";
import { getNetCollectedCashParts, refundsOwedOfCashParts } from "@/lib/payment-net-collected";
import { buildRefundRequestRefundRecoveryIdempotencyKey } from "@/lib/payment-recovery-keys";
import { cleanHistories, createHistoryBooking, historyNames, raiseHistoryReview, seedHistoryFixtures, settleHistoryByCard } from "@/lib/__tests__/support/booking-ledger-history";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { waitUntilReal } from "@/lib/__tests__/helpers/clock";
import { raceSession } from "@/lib/__tests__/support/race-session-double";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { memberMoneyTestContext } from "@/lib/__tests__/support/member-money-fixtures";
import { releaseOnDisconnect } from "@/lib/__tests__/support/release-on-disconnect";
import { postHandBackObligation } from "@/lib/member-money/doors";
import { memberMoneyEventKeys } from "@/lib/member-money";
import { editRefundHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { bankRefundVoidFollowUpOccurrenceKey } from "@/lib/bank-refund-void-follow-up-key";
import { REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_OWED_MESSAGE } from "@/lib/edit-financial-review-refund-refusals";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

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
const PREFIX = "race-alp921-";
const NAMES = historyNames(PREFIX);
/** The history booking's four $100.00 nights, settled by card. */
const PAID_CENTS = 40_000;
const OPENED = new Date("2026-06-20T00:00:00.000Z");
let sequence = 0;
let prisma: PrismaClient;

/** A card booking settled for $400.00, nothing refunded. */
async function cardBooking(): Promise<string> {
  const id = `${PREFIX}${++sequence}`;
  const night = { priceCents: 10_000, priceSource: "SOLD" as const };
  await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: PAID_CENTS, source: "STRIPE", intent: `pi_${id}` }, guests: [[night, night], [night, night]] });
  await settleHistoryByCard(id, PAID_CENTS);
  return id;
}

async function fileAppeal(bookingId: string, tag: string, cents: number): Promise<string> {
  const requestId = `${bookingId}-appeal-${tag}`;
  await prisma.refundRequest.create({ data: { id: requestId, bookingId, memberId: NAMES.memberId, reason: "ALP-921 appeal", requestedAmountCents: cents } });
  return requestId;
}

/** An officer approves the appeal through the real admin route. */
async function putApproval(requestId: string, cents: number): Promise<{ status: number; body: Record<string, unknown> }> {
  const email = await import("@/lib/email");
  const spy = vi.spyOn(email, "sendEmail").mockResolvedValue(undefined as never);
  raceSession.current = { user: { id: NAMES.officerId, role: "ADMIN" } };
  try {
    const { PUT } = await import("@/app/api/admin/refund-requests/[id]/route");
    const response = await PUT(new NextRequest(`http://localhost/api/admin/refund-requests/${requestId}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "APPROVED", approvedAmountCents: cents, notifyMember: false }),
    }), { params: Promise.resolve({ id: requestId }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  } finally {
    raceSession.current = null;
    spy.mockRestore();
  }
}

type RefundArgs = Parameters<NonNullable<typeof stripeRaceHooks.refund>>[0];

/** When Stripe made each key's refund, in whole seconds: a replay of the key is answered with the original. */
const madeAtByKey = new Map<string, number>();

/**
 * Stripe's answer for one key: the same refund id, and the same `created`, for the same key, as Stripe replays an
 * idempotent request. #5877 review M1: `created` follows the order the calls are answered in, on the clock the rows'
 * `createdAt` is stamped by (the host's; the test's own clock is frozen), so a refund answered after another appeal's
 * row was raised reads as made after it, and a wrong attribution can show.
 */
async function stripeRefund(args: RefundArgs, status = "succeeded") {
  const key = args.idempotencyKey ?? "";
  if (!madeAtByKey.has(key)) {
    const [{ seconds }] = await prisma.$queryRaw<[{ seconds: number }]>`SELECT floor(extract(epoch FROM clock_timestamp()))::int AS seconds`;
    madeAtByKey.set(key, seconds);
  }
  return {
    id: `re_${key}`.slice(0, 200), object: "refund", amount: args.amountCents, currency: "nzd", status,
    created: madeAtByKey.get(key), payment_intent: args.paymentIntentId, charge: `ch_${args.paymentIntentId}`, metadata: args.metadata ?? {},
  };
}

type Hold = { reached: Promise<void>; release: () => void };

/**
 * Stripe's refund calls, each answered at once unless a hold is waiting for it: `hold(fragment)` holds the NEXT call
 * whose key contains `fragment` until `release()`, and `reached` resolves once that call is in flight. A key's first
 * answer fixes its `created`, so a held call is made when it is released. `calls` lists every key asked.
 */
function refundGates(status = "succeeded") {
  const waiting: Array<{ fragment: string; arrive: () => void; gate: Promise<void> }> = [];
  const calls: string[] = [];
  stripeRaceHooks.refund = async (args) => {
    const key = args.idempotencyKey ?? "";
    calls.push(key);
    const index = waiting.findIndex((each) => key.includes(each.fragment));
    if (index >= 0) {
      const [hold] = waiting.splice(index, 1);
      hold!.arrive();
      await hold!.gate;
    }
    return stripeRefund(args, status);
  };
  return {
    calls,
    hold(fragment: string): Hold {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let arrive!: () => void;
      const reached = new Promise<void>((resolve) => { arrive = resolve; });
      waiting.push({ fragment, arrive, gate });
      return { reached, release };
    },
  };
}

/** Stripe holding its answer to the first call for `requestId`; every other call, a replay of its key included, is answered at once. */
function holdFirstRefundOf(requestId: string, status = "succeeded") {
  const gates = refundGates(status);
  return { ...gates.hold(requestId), calls: gates.calls };
}

/** The approval cap's ceiling for the payment, read as the next approval would read it (`refundAppealApprovalCeiling`). */
async function ceiling(bookingId: string): Promise<number> {
  const { refundAppealApprovalCeiling } = await import("@/lib/edit-refund-hand-back");
  const paid = await payment(bookingId);
  return prisma.$transaction(async (tx) => (await refundAppealApprovalCeiling(tx, { id: paid.id, bookingId })).ceilingCents);
}

/** The card refund notes queued on the payment. */
const cardNotes = async (bookingId: string) =>
  prisma.xeroSyncOperation.findMany({ where: { localModel: "Payment", localId: (await payment(bookingId)).id, entityType: "CREDIT_NOTE" }, select: { requestPayload: true } });

const payment = (bookingId: string) =>
  prisma.payment.findUniqueOrThrow({ where: { bookingId }, select: { id: true, amountCents: true, refundedAmountCents: true } });

const recoveryRow = (requestId: string) =>
  prisma.paymentRecoveryOperation.findUnique({
    where: { idempotencyKey: buildRefundRequestRefundRecoveryIdempotencyKey(requestId) },
    select: { status: true, amountCents: true, allocationPlan: true },
  });

/** "Refunds owed" and Net Collected for the payment: the one per-payment rule the screens read. */
async function owed(bookingId: string) {
  const parts = getNetCollectedCashParts(await prisma.payment.findUniqueOrThrow({ where: { bookingId }, select: netCollectedPaymentSelect }));
  return { heldCashCents: parts.heldCashCents, refundsOwedCents: refundsOwedOfCashParts(parts) };
}

/**
 * Everything promised back on the payment: refunded, owed on a card refund, or open on the queue. ALP-1004: the card
 * part alone from the cash parts, whose "Refunds owed" already counts an open hand-back.
 */
async function promised(bookingId: string): Promise<number> {
  const paid = await payment(bookingId);
  const open = await prisma.manualRefundTask.findMany({ where: { bookingId, status: "OPEN" }, select: { amountCents: true } });
  const parts = getNetCollectedCashParts(await prisma.payment.findUniqueOrThrow({ where: { bookingId }, select: netCollectedPaymentSelect }));
  return paid.refundedAmountCents + parts.cardRefundOwedCents + open.reduce((sum, task) => sum + (task.amountCents ?? 0), 0);
}

(RUN ? describe : describe.skip)("ALP-921: an approved appeal's card refund counted by the cap while Stripe has not answered, against PostgreSQL", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "appeal card refund in-flight cap (ALP-921)");
    ({ prisma } = await import("@/lib/prisma"));
    await cleanup();
    await seedHistoryFixtures(prisma, PREFIX);
    // The approval route's door: a signed-in officer holding the admin access role (removed with the member).
    await prisma.member.update({ where: { id: NAMES.officerId }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
  }, 300_000);

  afterEach(() => resetStripeRaceHooks());

  afterAll(async () => {
    resetStripeRaceHooks();
    if (prisma) await cleanup();
  }, 120_000);

  async function cleanup() {
    // The approvals' audit rows are keyed by request id, which restarts at the same `race-alp921-<n>` each time the
    // file runs; CI runs it twice on one database (imported by the harness, and by name), so a row left behind is
    // counted as a second approval of the same request.
    await prisma.auditLog.deleteMany({ where: { entityId: { startsWith: PREFIX } } });
    await prisma.refundRequest.deleteMany({ where: { bookingId: { startsWith: PREFIX } } });
    await prisma.stripeDispute.deleteMany({ where: { stripeDisputeId: { startsWith: `dp_${PREFIX}` } } });
    await cleanHistories(prisma, PREFIX);
  }

  it("Case A: a second appeal approved while the first's card refund is held is refused, and only the first is paid", async () => {
    const bookingId = await cardBooking();
    await prisma.booking.update({ where: { id: bookingId }, data: { status: "CANCELLED" } });
    const first = await fileAppeal(bookingId, "1", 30_000);
    const second = await fileAppeal(bookingId, "2", 20_000);
    const stripe = holdFirstRefundOf(first);

    const firstRun = putApproval(first, 30_000);
    await stripe.reached;

    // Before this fix the row was written after Stripe answered, so the second approval read $400.00 free and was
    // approved (200): $500.00 promised back on a $400.00 payment.
    const secondAnswer = await putApproval(second, 20_000);
    expect(secondAnswer.status).toBe(400);
    expect(secondAnswer.body.error).toContain("exceeds maximum refundable of $100.00");
    expect(await prisma.refundRequest.findUniqueOrThrow({ where: { id: second }, select: { status: true } })).toEqual({ status: "PENDING" });
    expect(await recoveryRow(second)).toBeNull();
    // The held refund's $300.00 is owed from the claim's commit: its row is there before Stripe answers.
    expect(await recoveryRow(first)).toMatchObject({ status: "PENDING", amountCents: 30_000 });
    expect(await owed(bookingId)).toEqual({ heldCashCents: PAID_CENTS - 30_000, refundsOwedCents: 30_000 });

    stripe.release();
    expect((await firstRun).status).toBe(200);
    expect(stripe.calls.filter((key) => key.includes(second))).toEqual([]);
    expect(await recoveryRow(first)).toMatchObject({ status: "SUCCEEDED" });
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 30_000 });
    expect(await owed(bookingId)).toEqual({ heldCashCents: PAID_CENTS - 30_000, refundsOwedCents: 0 });
    expect(await promised(bookingId)).toBe(30_000);
  }, 300_000);

  it("Case B: a disputed card payment's dismissed cancellation hand-back, dispute won, is not reopened over the held refund", async () => {
    const bookingId = await cardBooking();
    const disputeId = `dp_${bookingId}`;
    const capture = await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: `${bookingId}-payment`, stripePaymentIntentId: `pi_${bookingId}` }, select: { id: true } });
    await prisma.stripeDispute.create({ data: { stripeDisputeId: disputeId, stripeChargeId: `ch_${bookingId}`, stripePaymentIntentId: `pi_${bookingId}`,
      paymentTransactionId: capture.id, paymentId: `${bookingId}-payment`, bookingId, amountCents: PAID_CENTS, currency: "nzd", reason: "fraudulent",
      status: "OPEN", stripeStatus: "needs_response", stripeCreatedAt: OPENED, lastEventCreatedAt: OPENED, stripeEventId: `evt_${disputeId}`,
      openedAlertedAt: OPENED } });

    // The cancel hands a disputed capture's refund to the treasurer: no card refund, one hand-back C.
    const { cancelBooking } = await import("@/lib/booking-cancel");
    expect((await cancelBooking(bookingId, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
    const handBack = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId, kind: "CANCELLED_BOOKING_HAND_BACK" }, select: { id: true, amountCents: true } });
    expect(handBack.amountCents).toBeGreaterThan(0);
    expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId } })).toBe(0);

    // The dispute is lost and the officer dismisses C; Stripe later records it won. Written directly: the webhook's
    // own late-win reopen is another capped reader, and this case is the officer's reopen.
    await prisma.stripeDispute.update({ where: { stripeDisputeId: disputeId }, data: { status: "LOST", stripeStatus: "lost" } });
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    await resolveManualRefundTask({ taskId: handBack.id, resolution: "dismissed", note: "Dispute lost", actingMemberId: NAMES.officerId, recordedNightPrices: null }, CLUB_FORMAT_TEST);
    await prisma.stripeDispute.update({ where: { stripeDisputeId: disputeId }, data: { status: "WON", stripeStatus: "won" } });

    // An appeal for the whole $400.00, approved by card: C is dismissed, so all of it reads free.
    const appeal = await fileAppeal(bookingId, "1", PAID_CENTS);
    const stripe = holdFirstRefundOf(appeal);
    const approval = putApproval(appeal, PAID_CENTS);
    await stripe.reached;

    // Before this fix the reopen read the whole $400.00 free and put C back for its full amount: more than the
    // payment holds promised back.
    const { reopenManualRefundTask } = await import("@/lib/manual-refund-task-reopen");
    await expect(reopenManualRefundTask({ taskId: handBack.id, actingMemberId: NAMES.officerId, note: "dispute won" })).rejects.toMatchObject({ status: 409 });
    expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: handBack.id }, select: { status: true } })).toEqual({ status: "DISMISSED" });

    stripe.release();
    expect((await approval).status).toBe(200);
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: PAID_CENTS });
    expect(await promised(bookingId)).toBe(PAID_CENTS);
  }, 300_000);

  /**
   * ALP-1004: a $100.00 EDIT hand-back on a disputed card payment (raised with its debt, as the edit doors raise it
   * under `lock(1)`), the booking then cancelled, the dispute lost and the hand-back dismissed by the officer (the one
   * dismissal after a cancel the rules allow), and the dispute later won. Written directly, as Case B does: the
   * webhook's late-win reopen is another door, and these cases are the officer's.
   */
  async function dismissedEditHandBack(): Promise<{ bookingId: string; editId: string }> {
    const bookingId = await cardBooking();
    const disputeId = `dp_${bookingId}`;
    const editId = await raiseEditHandBack(bookingId);
    const cancelledAt = new Date("2026-06-25T00:00:00.000Z");
    await prisma.booking.update({ where: { id: bookingId }, data: { status: "CANCELLED" } });
    await prisma.bookingEvent.create({ data: { bookingId, type: "CANCELLED", occurredAt: cancelledAt, createdAt: cancelledAt } });
    const capture = await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: `${bookingId}-payment`, stripePaymentIntentId: `pi_${bookingId}` }, select: { id: true } });
    await prisma.stripeDispute.create({ data: { stripeDisputeId: disputeId, stripeChargeId: `ch_${bookingId}`, stripePaymentIntentId: `pi_${bookingId}`,
      paymentTransactionId: capture.id, paymentId: `${bookingId}-payment`, bookingId, amountCents: PAID_CENTS, currency: "nzd", reason: "fraudulent",
      status: "LOST", stripeStatus: "lost", stripeCreatedAt: OPENED, lastEventCreatedAt: OPENED, stripeEventId: `evt_${disputeId}`,
      openedAlertedAt: OPENED, closedAlertedAt: OPENED } });
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    await resolveManualRefundTask({ taskId: editId, resolution: "dismissed", note: "Dispute lost", actingMemberId: NAMES.officerId, recordedNightPrices: null }, CLUB_FORMAT_TEST);
    expect(await editTask(editId)).toEqual({ status: "DISMISSED", amountCents: 10_000 });
    await prisma.stripeDispute.update({ where: { stripeDisputeId: disputeId }, data: { status: "WON", stripeStatus: "won" } });
    return { bookingId, editId };
  }

  /** A $100.00 open EDIT hand-back with its debt, raised under `lock(1)` as the edit doors raise it. */
  async function raiseEditHandBack(bookingId: string): Promise<string> {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      const task = await tx.manualRefundTask.create({ data: {
        bookingId, paymentId: `${bookingId}-payment`, amountCents: 10_000, raisedAmountCents: 10_000, kind: "CANCELLED_BOOKING_HAND_BACK",
        occurrenceKey: editRefundHandBackOccurrenceKey(`${bookingId}-mod-1`), createdAt: new Date("2026-06-21T00:00:00.000Z"),
        reason: `Booking ${bookingId} lowered by a date change while its card payment is disputed by the cardholder.`,
      } });
      await postHandBackObligation(tx, memberMoneyTestContext(), { bookingId, taskId: task.id, amountCents: 10_000, origin: "APP", debtorRead: "booking-row" });
      return task.id;
    });
  }

  const editTask = (taskId: string) => prisma.manualRefundTask.findUniqueOrThrow({ where: { id: taskId }, select: { status: true, amountCents: true } });
  const officerReopen = async (taskId: string) =>
    (await import("@/lib/manual-refund-task-reopen")).reopenManualRefundTask({ taskId, actingMemberId: NAMES.officerId, note: "Dispute won" });
  const reopenAudits = (taskId: string) => prisma.auditLog.count({ where: { entityId: taskId, action: "booking-payment.manual-refund-task.reopen" } });
  /** The hand-back's refund debt still standing in the journal (the dismissal withdrew it; a reopen posts it again). */
  const liveHandBackDebts = (taskId: string) => prisma.memberMoneyEvent.count({ where: {
    eventKey: { startsWith: memberMoneyEventKeys.refundObligation("hand-back", taskId) }, journal: { reversedBy: null },
  } });

  /** The reopen refused, and nothing it would write written: no audit row, no debt, the task as dismissed. */
  async function expectReopenRefused(editId: string) {
    await expect(officerReopen(editId)).rejects.toMatchObject({ status: 409 });
    expect(await editTask(editId)).toEqual({ status: "DISMISSED", amountCents: 10_000 });
    expect(await reopenAudits(editId)).toBe(0);
    expect(await liveHandBackDebts(editId)).toBe(0);
  }

  it("ALP-1004 Case 1: a dismissed edit hand-back is not reopened while a $400.00 appeal's card refund is held", async () => {
    const { bookingId, editId } = await dismissedEditHandBack();
    const appeal = await fileAppeal(bookingId, "1", PAID_CENTS);
    const stripe = holdFirstRefundOf(appeal);
    const approval = putApproval(appeal, PAID_CENTS);
    try {
      await stripe.reached;
      // The appeal's $400.00 is owed on its row from the claim's commit.
      expect(await recoveryRow(appeal)).toMatchObject({ status: "PENDING", amountCents: PAID_CENTS });
      // Before this fix the edit's cap read the whole $400.00 free and reopened it for $100.00: $500.00 promised.
      await expectReopenRefused(editId);
      expect(await promised(bookingId)).toBe(PAID_CENTS);
    } finally {
      stripe.release();
    }
    expect((await approval).status).toBe(200);
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: PAID_CENTS });
    expect(await promised(bookingId)).toBe(PAID_CENTS);
    // Once the refund is made nothing is free either.
    await expectReopenRefused(editId);
  }, 300_000);

  it("ALP-1004 Case 2: a dismissed edit hand-back is not reopened over a $400.00 appeal's card refund Stripe refused", async () => {
    const { bookingId, editId } = await dismissedEditHandBack();
    const appeal = await fileAppeal(bookingId, "1", PAID_CENTS);
    stripeRaceHooks.refund = async (args) => stripeRefund(args, "failed");
    const answer = await putApproval(appeal, PAID_CENTS);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ cardRefundOwedCents: PAID_CENTS, cardRefundRefusedCents: PAID_CENTS });
    expect(await recoveryRow(appeal)).toMatchObject({ status: "PENDING", amountCents: PAID_CENTS });
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 0 });

    // Before this fix the refused refund's cash read free: reopened for $100.00, $500.00 promised on $400.00.
    await expectReopenRefused(editId);
    expect(await promised(bookingId)).toBe(PAID_CENTS);
  }, 300_000);

  it("ALP-1004 control: a $300.00 appeal leaves the edit hand-back's $100.00 free, held or made", async () => {
    // Reopened while the $300.00 refund is held: $300.00 owed on the row, $100.00 free.
    const held = await dismissedEditHandBack();
    const heldAppeal = await fileAppeal(held.bookingId, "1", 30_000);
    const stripe = holdFirstRefundOf(heldAppeal);
    const approval = putApproval(heldAppeal, 30_000);
    try {
      await stripe.reached;
      expect(await recoveryRow(heldAppeal)).toMatchObject({ status: "PENDING", amountCents: 30_000 });
      await officerReopen(held.editId);
      expect(await editTask(held.editId)).toEqual({ status: "OPEN", amountCents: 10_000 });
    } finally {
      stripe.release();
    }
    expect((await approval).status).toBe(200);
    expect(await reopenAudits(held.editId)).toBe(1);
    expect(await liveHandBackDebts(held.editId)).toBe(1);
    expect(await payment(held.bookingId)).toMatchObject({ refundedAmountCents: 30_000 });
    expect(await promised(held.bookingId)).toBe(PAID_CENTS);

    // Reopened after the $300.00 refund is made: the refunded total, not the row, now counts it.
    const made = await dismissedEditHandBack();
    const madeAppeal = await fileAppeal(made.bookingId, "1", 30_000);
    stripeRaceHooks.refund = async (args) => stripeRefund(args);
    expect((await putApproval(madeAppeal, 30_000)).status).toBe(200);
    expect(await recoveryRow(madeAppeal)).toMatchObject({ status: "SUCCEEDED" });
    await officerReopen(made.editId);
    expect(await editTask(made.editId)).toEqual({ status: "OPEN", amountCents: 10_000 });
    expect(await promised(made.bookingId)).toBe(PAID_CENTS);
  }, 300_000);

  /** Sessions waiting on `pid`, directly or through another waiter. */
  async function waitingOn(pid: number): Promise<number> {
    const [{ count }] = await prisma.$queryRaw<[{ count: number }]>`
      SELECT count(*)::int AS count FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    return count;
  }

  /**
   * The writer: the Payment row alone, no lock(1), as the failed-later card refund debt is kept owed (#4104). It leaves
   * $350.00 owed by card on the payment, and holds its transaction open until `commit`, which also disconnects it.
   */
  async function cardDebtWriter(bookingId: string, paymentId: string): Promise<{ held: Promise<number>; commit: () => Promise<void> }> {
    const { PrismaClient: Client } = await import("@prisma/client");
    const { createPrismaPgAdapter } = await import("@/lib/prisma-adapter");
    const writerClient = releaseOnDisconnect(new Client<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(RACE_DB_URL) }));
    let release!: () => void;
    const committing = new Promise<void>((resolve) => { release = resolve; });
    let holding!: (pid: number) => void;
    const held = new Promise<number>((resolve) => { holding = resolve; });
    const writer = writerClient.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM "Payment" WHERE "id" = ${paymentId} FOR NO KEY UPDATE`;
      await tx.paymentRecoveryOperation.create({ data: {
        type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", bookingId, paymentId, paymentIntentId: `pi_${bookingId}`,
        amountCents: 35_000, idempotencyKey: `${bookingId}-failed-later-debt`, nextRetryAt: new Date(0),
      } });
      const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
      holding(pid);
      await committing;
    }, { timeout: 60_000, maxWait: 10_000 });
    return {
      held,
      commit: async () => {
        release();
        try { await writer; } finally { await writerClient.$disconnect(); }
      },
    };
  }

  it("ALP-1004 race: a by-hand edit review waits on the Payment row for a card refund debt, then is refused and stays OPEN", async () => {
    // A $400.00 card capture on a payment settled by hand (internet banking), so its edit review is refunded by hand.
    const bookingId = await cardBooking();
    await prisma.payment.update({ where: { bookingId }, data: { source: "INTERNET_BANKING" } });
    await prisma.bookingModification.create({ data: { id: `${bookingId}-mod`, bookingId, memberId: NAMES.officerId, modificationType: "BATCH_MODIFY", previousData: {}, newData: {} } });
    const reviewId = await raiseHistoryReview(prisma, NAMES, bookingId, `${bookingId}-g2`, `${bookingId}-mod`);
    const paid = await payment(bookingId);

    // $350.00 owed by card, so $50.00 is free and the review's $100.00 is not.
    const writer = await cardDebtWriter(bookingId, paid.id);

    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    let review: Promise<unknown> | undefined;
    try {
      const writerPid = await writer.held;
      review = resolveManualRefundTask(
        { taskId: reviewId, resolution: "completed", note: "ALP-1004 review", actingMemberId: NAMES.officerId, confirmedAmountCents: 10_000, direction: "REFUND_TO_MEMBER", recordedNightPrices: null },
        CLUB_FORMAT_TEST,
      );
      review.catch(() => undefined);
      // The review queues behind the writer's Payment row before reading its cap; nothing it read yet saw the debt.
      await waitUntilReal(async () => (await waitingOn(writerPid)) > 0, "the review never waited on the writer's Payment row");
    } finally {
      await writer.commit();
    }

    // Read after the writer commits, the cap counts the debt: refused before the claim, in the card wording.
    await expect(review).rejects.toMatchObject({ status: 400, message: REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_OWED_MESSAGE });
    expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: reviewId }, select: { status: true } })).toEqual({ status: "OPEN" });
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 0 });
    expect(await prisma.paymentRefund.count({ where: { paymentId: paid.id } })).toBe(0);
    expect(await prisma.paymentTransaction.aggregate({ where: { paymentId: paid.id }, _sum: { refundedAmountCents: true } }))
      .toEqual({ _sum: { refundedAmountCents: 0 } });
  }, 300_000);

  it("ALP-1004 race: an edit hand-back dismissed as raised in error waits on the Payment row for a card refund debt, then is not reopened", async () => {
    // No cancellation and no lost dispute. The reopen still takes the Payment row before the cap reads: first with every
    // journal edit hand-back (`isDisputeLossHandBack` covers them all), then again in `reopenCashCeiling`. Removing
    // only the second leaves this green; removing both turns it red ($450.00 promised on $400.00).
    const bookingId = await cardBooking();
    const editId = await raiseEditHandBack(bookingId);
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    await resolveManualRefundTask(
      { taskId: editId, resolution: "dismissed", dismissReason: "raised-in-error", note: "Raised in error", actingMemberId: NAMES.officerId, recordedNightPrices: null },
      CLUB_FORMAT_TEST,
    );
    expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: editId }, select: { status: true, dismissalOutcome: true } }))
      .toEqual({ status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR" });
    // $350.00 owed by card, so $50.00 is free and the hand-back's $100.00 is not.
    const writer = await cardDebtWriter(bookingId, `${bookingId}-payment`);

    let reopen: Promise<unknown> | undefined;
    try {
      const writerPid = await writer.held;
      reopen = officerReopen(editId);
      reopen.catch(() => undefined);
      // The reopen queues behind the writer's Payment row before reading its cap.
      await waitUntilReal(async () => (await waitingOn(writerPid)) > 0, "the reopen never waited on the writer's Payment row");
    } finally {
      await writer.commit();
    }

    // Read after the writer commits, the cap counts the debt: refused, nothing written.
    await expect(reopen).rejects.toMatchObject({ status: 409 });
    expect(await editTask(editId)).toEqual({ status: "DISMISSED", amountCents: 10_000 });
    expect(await reopenAudits(editId)).toBe(0);
    expect(await liveHandBackDebts(editId)).toBe(0);
  }, 300_000);

  /**
   * ALP-1034 (`INV-PAY-117`, `INV-ADDPAY-042`): a $100.00 bank refund to re-confirm (the follow-up a voided bank refund
   * note raises, after the void took that refund back out of the payment) on an INTERNET_BANKING payment that also
   * holds a $400.00 card capture, dismissed by the officer through the real door. Its id carries the prefix, so its
   * audit rows are cleaned with the file's.
   */
  async function dismissedVoidFollowUp(): Promise<{ bookingId: string; taskId: string; paymentId: string }> {
    const bookingId = await cardBooking();
    const paymentId = `${bookingId}-payment`;
    await prisma.payment.update({ where: { id: paymentId }, data: { source: "INTERNET_BANKING" } });
    const taskId = `${bookingId}-void-follow-up`;
    await prisma.manualRefundTask.create({ data: {
      id: taskId, bookingId, paymentId, amountCents: 10_000, raisedAmountCents: 10_000, kind: "CANCELLED_BOOKING_HAND_BACK",
      occurrenceKey: bankRefundVoidFollowUpOccurrenceKey(paymentId, `cn-${bookingId}`), createdAt: new Date("2026-06-21T00:00:00.000Z"),
      reason: `Booking ${bookingId}: the bank refund's credit note was voided in Xero. Re-confirm whether the money went to the member.`,
    } });
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    await resolveManualRefundTask({ taskId, resolution: "dismissed", note: "Not owed after all", actingMemberId: NAMES.officerId, recordedNightPrices: null }, CLUB_FORMAT_TEST);
    expect(await editTask(taskId)).toEqual({ status: "DISMISSED", amountCents: 10_000 });
    return { bookingId, taskId, paymentId };
  }

  it("ALP-1034 race: a dismissed bank refund void follow-up waits on the Payment row for a card refund debt, then is not reopened", async () => {
    // Before the fix its cap read the task's payment snapshot, took no Payment row and counted no card refund still
    // owed: the whole $400.00 read free, so it reopened ($450.00 promised on $400.00).
    const { REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE } = await import("@/lib/manual-refund-task-reopen");
    const { bookingId, taskId, paymentId } = await dismissedVoidFollowUp();
    // $350.00 owed by card, so $50.00 is free and the follow-up's $100.00 is not.
    const writer = await cardDebtWriter(bookingId, paymentId);

    let reopen: Promise<unknown> | undefined;
    try {
      const writerPid = await writer.held;
      reopen = officerReopen(taskId);
      reopen.catch(() => undefined);
      // The reopen queues behind the writer's Payment row before reading its cap.
      await waitUntilReal(async () => (await waitingOn(writerPid)) > 0, "the reopen never waited on the writer's Payment row");
    } finally {
      await writer.commit();
    }

    // Read after the writer commits, the cap counts the debt: refused, nothing written.
    await expect(reopen).rejects.toMatchObject({ status: 409, message: REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE });
    expect(await editTask(taskId)).toEqual({ status: "DISMISSED", amountCents: 10_000 });
    expect(await reopenAudits(taskId)).toBe(0);
    expect(await promised(bookingId)).toBe(35_000);
  }, 300_000);

  it("ALP-1034 control: with $300.00 owed by card, a dismissed void follow-up's $100.00 is still free and it reopens", async () => {
    const { bookingId, taskId, paymentId } = await dismissedVoidFollowUp();
    await prisma.paymentRecoveryOperation.create({ data: {
      type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", bookingId, paymentId, paymentIntentId: `pi_${bookingId}`,
      amountCents: 30_000, idempotencyKey: `${bookingId}-owed-card-refund`, nextRetryAt: new Date(0),
    } });

    await officerReopen(taskId);
    expect(await editTask(taskId)).toEqual({ status: "OPEN", amountCents: 10_000 });
    expect(await reopenAudits(taskId)).toBe(1);
    expect(await promised(bookingId)).toBe(PAID_CENTS);
  }, 300_000);

  it("the recovery runner replaying the row while the inline refund is held: one refund, one note, the row closed once", async () => {
    const bookingId = await cardBooking();
    await prisma.booking.update({ where: { id: bookingId }, data: { status: "CANCELLED" } });
    const appeal = await fileAppeal(bookingId, "1", 25_000);
    const stripe = holdFirstRefundOf(appeal);
    const approval = putApproval(appeal, 25_000);
    await stripe.reached;

    // The runner claims the open row and replays the same frozen slice under the same key; Stripe answers it with the
    // refund the held call will be answered with.
    const { processPaymentRecoveryOperations } = await import("@/lib/payment-recovery");
    await processPaymentRecoveryOperations({ limit: 50 });
    stripe.release();
    expect((await approval).status).toBe(200);

    const keys = stripe.calls.filter((key) => key.includes(appeal));
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
    expect(await recoveryRow(appeal)).toMatchObject({ status: "SUCCEEDED" });
    expect(await prisma.paymentRefund.count({ where: { payment: { bookingId } } })).toBe(1);
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 25_000 });
    expect(await owed(bookingId)).toEqual({ heldCashCents: PAID_CENTS - 25_000, refundsOwedCents: 0 });
    // One Xero note for the card part: the replay's and the approval's ask for the same note (#5877 review M2).
    expect(await cardNotes(bookingId)).toHaveLength(1);
  }, 300_000);

  it("Stripe refuses the appeal's refund: the approval stands and the amount is still owed once, on its next key", async () => {
    const bookingId = await cardBooking();
    await prisma.booking.update({ where: { id: bookingId }, data: { status: "CANCELLED" } });
    const appeal = await fileAppeal(bookingId, "1", 15_000);
    stripeRaceHooks.refund = async (args) => stripeRefund(args, "failed");

    const answer = await putApproval(appeal, 15_000);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ cardRefundOwedCents: 15_000, cardRefundRefusedCents: 15_000, cardRefundQueued: true });
    const row = await recoveryRow(appeal);
    expect(row).toMatchObject({ status: "PENDING", amountCents: 15_000 });
    expect((row!.allocationPlan as Array<{ stripeKeySuffix?: string }>).every((slice) => slice.stripeKeySuffix)).toBe(true);
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 0 });
    expect(await owed(bookingId)).toEqual({ heldCashCents: PAID_CENTS - 15_000, refundsOwedCents: 15_000 });
    expect(await promised(bookingId)).toBe(15_000);
  }, 300_000);

  it("a recovery row that cannot be written rolls the whole claim back: the request stays PENDING and nothing is owed", async () => {
    const bookingId = await cardBooking();
    await prisma.booking.update({ where: { id: bookingId }, data: { status: "CANCELLED" } });
    const appeal = await fileAppeal(bookingId, "1", 10_000);
    const recovery = await import("@/lib/payment-recovery");
    const spy = vi.spyOn(recovery, "enqueueRefundRequestRefundRecovery").mockRejectedValueOnce(new Error("database refused the row"));
    let asked = 0;
    stripeRaceHooks.refund = async (args) => { asked += 1; return stripeRefund(args); };
    try {
      const answer = await putApproval(appeal, 10_000);
      expect(answer.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(asked).toBe(0);
    expect(await prisma.refundRequest.findUniqueOrThrow({ where: { id: appeal }, select: { status: true, approvedAmountCents: true } })).toEqual({ status: "PENDING", approvedAmountCents: null });
    expect(await recoveryRow(appeal)).toBeNull();
    expect(await prisma.memberMoneyObligation.count({ where: { obligationKey: { startsWith: `refund-obligation|refund-request|${appeal}` } } })).toBe(0);
    expect(await promised(bookingId)).toBe(0);

    // Approved again once the database answers: one refund, as if the first try never happened.
    stripeRaceHooks.refund = async (args) => stripeRefund(args);
    expect((await putApproval(appeal, 10_000)).status).toBe(200);
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 10_000 });
  }, 300_000);
  // #5877 review M1: two appeals of the same amount on one charge hold the same slice. The first's refund, made
  // after the second's row was raised, must stay the first's: read as the second's, the second reads as paid while
  // its own refund is unmade, and the cap frees its cash for a third appeal.
  it("M1: two equal appeals, the first's refund made after the second's row: the cap still counts the second, and a third is refused", async () => {
    const bookingId = await cardBooking();
    await prisma.booking.update({ where: { id: bookingId }, data: { status: "CANCELLED" } });
    const appealA = await fileAppeal(bookingId, "a", 15_000);
    const appealB = await fileAppeal(bookingId, "b", 15_000);
    const appealC = await fileAppeal(bookingId, "c", 25_000);
    const gates = refundGates();
    const heldA = gates.hold(appealA);
    const heldB = gates.hold(appealB);

    const approvalA = putApproval(appealA, 15_000);
    await heldA.reached;
    const approvalB = putApproval(appealB, 15_000);
    await heldB.reached;
    expect(await recoveryRow(appealB)).toMatchObject({ status: "PENDING", amountCents: 15_000 });
    expect(await ceiling(bookingId)).toBe(10_000);

    // A's refund is recorded, then its close is held: the capped read between the two.
    const close = await import("@/lib/pre-persisted-refund-close");
    const realClose = close.closePrePersistedRefundRow;
    let closing!: () => void;
    const closeReached = new Promise<void>((resolve) => { closing = resolve; });
    let letClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { letClose = resolve; });
    const closeSpy = vi.spyOn(close, "closePrePersistedRefundRow").mockImplementationOnce(async (args) => {
      closing();
      await closeGate;
      return realClose(args);
    });
    try {
      heldA.release();
      await closeReached;
      expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 15_000 });
      expect(await recoveryRow(appealA)).toMatchObject({ status: "PENDING" });
      expect(await ceiling(bookingId)).toBe(10_000);
      letClose();
      expect((await approvalA).status).toBe(200);
    } finally {
      closeSpy.mockRestore();
    }

    // A's row closes, so B, still held, must still owe its $150.00. Unmarked, A's refund is read as B's: the ceiling
    // then reads $250.00 and C is approved, $550.00 promised on $400.00 (the mutation probe's red).
    expect(await recoveryRow(appealA)).toMatchObject({ status: "SUCCEEDED" });
    expect(await ceiling(bookingId)).toBe(10_000);
    expect(await owed(bookingId)).toEqual({ heldCashCents: PAID_CENTS - 30_000, refundsOwedCents: 15_000 });
    const answerC = await putApproval(appealC, 25_000);
    expect(answerC.status).toBe(400);
    expect(answerC.body.error).toContain("exceeds maximum refundable of $100.00");
    expect(await recoveryRow(appealC)).toBeNull();
    // What keeps it A's: each slice marked with the refund that made it, in the close.
    expect(((await recoveryRow(appealA))!.allocationPlan as Array<{ madeRefundId?: string }>).every((slice) => slice.madeRefundId)).toBe(true);

    heldB.release();
    expect((await approvalB).status).toBe(200);
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 30_000 });
    expect(await owed(bookingId)).toEqual({ heldCashCents: PAID_CENTS - 30_000, refundsOwedCents: 0 });
    expect(await promised(bookingId)).toBe(30_000);
  }, 300_000);

  // #5877 review L4: the other ordering of the runner against the inline attempt. The runner's call is held, the
  // inline answer lands first and closes the row while the runner still holds its claim; the runner's answer then
  // arrives, and neither its mark nor its fenced completion writes anything.
  it("L4: the inline attempt closes the row while the runner's same-key call is held; the runner then writes nothing", async () => {
    const bookingId = await cardBooking();
    await prisma.booking.update({ where: { id: bookingId }, data: { status: "CANCELLED" } });
    const appeal = await fileAppeal(bookingId, "1", 25_000);
    const gates = refundGates();
    const inline = gates.hold(appeal);
    const approval = putApproval(appeal, 25_000);
    await inline.reached;

    const runnerCall = gates.hold(appeal);
    const { processPaymentRecoveryOperations } = await import("@/lib/payment-recovery");
    const runner = processPaymentRecoveryOperations({ limit: 50 });
    await runnerCall.reached;
    expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: buildRefundRequestRefundRecoveryIdempotencyKey(appeal) }, select: { status: true } }))
      .toEqual({ status: "PROCESSING" });

    inline.release();
    expect((await approval).status).toBe(200);
    const closed = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: buildRefundRequestRefundRecoveryIdempotencyKey(appeal) } });
    expect(closed).toMatchObject({ status: "SUCCEEDED", processingStartedAt: null });

    runnerCall.release();
    await runner;
    expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: buildRefundRequestRefundRecoveryIdempotencyKey(appeal) } })).toEqual(closed);
    const keys = gates.calls.filter((key) => key.includes(appeal));
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
    expect(await prisma.paymentRefund.count({ where: { payment: { bookingId } } })).toBe(1);
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 25_000 });
    expect(await owed(bookingId)).toEqual({ heldCashCents: PAID_CENTS - 25_000, refundsOwedCents: 0 });
  }, 300_000);

  // #5877 review M2: the approval's own note is sized by what Stripe has made, so when its attempt makes nothing (a
  // crash before Stripe is asked, or a throw before any answer) the card part's note is left to the runner's replay.
  it("M2: the inline attempt makes nothing and the runner makes the refund: the card part's note is queued once, by the replay", async () => {
    const bookingId = await cardBooking();
    await prisma.booking.update({ where: { id: bookingId }, data: { status: "CANCELLED" } });
    const appeal = await fileAppeal(bookingId, "1", 20_000);
    let inlineTried = false;
    stripeRaceHooks.refund = async (args) => {
      if (!inlineTried) {
        inlineTried = true;
        throw new Error("Stripe unreachable before the refund was asked");
      }
      return stripeRefund(args);
    };
    expect((await putApproval(appeal, 20_000)).status).toBe(200);
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 0 });
    expect(await cardNotes(bookingId)).toHaveLength(0);
    expect(await prisma.auditLog.count({ where: { action: "refund-request.approve", entityId: appeal } })).toBe(1);

    const { processPaymentRecoveryOperations } = await import("@/lib/payment-recovery");
    await processPaymentRecoveryOperations({ limit: 50 });
    expect(await recoveryRow(appeal)).toMatchObject({ status: "SUCCEEDED" });
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 20_000 });
    const notes = await cardNotes(bookingId);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.requestPayload).toMatchObject({ refundAmountCents: 20_000 });

    // A second replay asks again and finds the same note.
    await prisma.paymentRecoveryOperation.update({ where: { idempotencyKey: buildRefundRequestRefundRecoveryIdempotencyKey(appeal) }, data: { status: "PENDING", nextRetryAt: new Date(0), succeededAt: null } });
    await processPaymentRecoveryOperations({ limit: 50 });
    expect(await cardNotes(bookingId)).toHaveLength(1);
  }, 300_000);
});

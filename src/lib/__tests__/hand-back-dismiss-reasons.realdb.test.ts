import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { postHandBackObligation } from "@/lib/member-money/doors";
import { memberMoneyEventKeys } from "@/lib/member-money";
import { readMemberMoneyApplicationState } from "@/lib/member-money/internal/application-read";
import { memberMoneyConservationProblems } from "@/lib/member-money/internal/application-state";
import { editRefundHandBackOccurrenceKey, openTaskOwedCents } from "@/lib/manual-refund-task-settlement-rules";
import type { HandBackDismissReason } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { memberMoneyTestContext } from "./support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

/**
 * #5355 (`INV-PAY-175`, owner decisions of 14 Nov 2026, comment 6863722255, and 15 Nov 2026, comment 6888293958, on
 * #4516): THE FOUR-WAY DISMISS OF A BANK OR CASH HAND-BACK, on PostgreSQL through the real doors
 * (`dismissHandBackWithReason`, `reopenManualRefundTask`, `cancelBooking`).
 *
 * - Each answer on a real cash cancel records what it is: paid another way pays the debt (R14), the member declined
 *   closes it out to booking revenue on the booking's tax treatment (Q4), raised in error withdraws it exactly, and
 *   not now records nothing in the money records and leaves the task OPEN and owed. Each journal balances, and the
 *   census (hand-back classes, report v3 and the charge comparison) finds nothing on the booking.
 * - Put back on the queue, a kept or erroneous hand-back then marked paid ends exactly where a straight Mark paid does;
 *   kept twice, it posts the second close-out under the chain's next key.
 * - Netting (`INV-PAY-117`): a paid cancel nets a set-aside edit refund, and nets a duplicate dismissed as raised in
 *   error only once.
 * - A hand-back the journal holds no debt for (review MEDIUM 1), on a cancel made before M4d (R04 posted, no R05, the
 *   refund a credit on the member's receivable): kept, an unapplied close-out takes the receivable to 0 and revenue to
 *   the retained part plus the hand-back; reopened, it is owed as the cancel left it; marked paid, it ends where a
 *   straight Mark paid does. The census finds nothing at any step. Without R01, nothing posts.
 * - A reopen an older server left unfinished is finished by the next door (review MEDIUM 2).
 * - A second keep repeats the first close-out's tax split, whatever the club's rate is by then (review LOW 6).
 * - Races (`INV-LOCK-001`..`003`): every pair has one winner; the loser writes no batch and no audit row, and the
 *   batches and balances are the winner's alone. A Dismiss and a reopen never contend for one claim: a Dismiss claims
 *   an OPEN task and a reopen a DISMISSED one, so on either status one of them fails its status guard at once. Raced
 *   on a dismissed task, the only outcomes are the two serial orders (the reopen alone, or the reopen then the new
 *   answer), which the last race checks.
 *
 * DATABASE_URL must point at the race database before any import builds the Prisma client.
 */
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

/**
 * A CANCEL MADE BEFORE M4d (#4516), for the proofs of review MEDIUM 1: the cancel posted its R04 (charges reversed, the
 * retained part charged, the refund left as a credit on the member's receivable) and raised its hand-back task, and no
 * R05 moved that credit to refund payable. The journal is append-only, so a posted R05 cannot be taken away again;
 * while `preM4d.cancelling` is set the real cancel runs with only that one posting left out. Everything else in this
 * file posts through the real `postHandBackObligation`.
 */
const preM4d = vi.hoisted(() => ({ cancelling: false }));
vi.mock("@/lib/member-money/internal/hand-backs", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/member-money/internal/hand-backs");
  const postHandBackObligation: typeof real.postHandBackObligation = async (...args) => (preM4d.cancelling ? null : real.postHandBackObligation(...args));
  return { ...real, postHandBackObligation };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const PREFIX = "race-5355-";
const names = historyNames(PREFIX);
const context = memberMoneyTestContext();
const FOUR_WAY_TIMEOUT = 60_000;
let db: PrismaClient;
let doors: typeof import("@/lib/manual-refund-task-dismiss-reason");
let resolution: typeof import("@/lib/manual-refund-task-resolution");
let reopenDoor: typeof import("@/lib/manual-refund-task-reopen");
let censusStore: typeof import("@/lib/booking-ledger-projection-census-store");
let sequence = 0;

/** A booking paid $200.00 by internet banking, settled through the real mark-paid door (which posts its R01). */
async function settledBankBooking(): Promise<string> {
  const id = `${PREFIX}${++sequence}`;
  await createHistoryBooking(db, names, id, { payment: { amountCents: 20_000, source: "INTERNET_BANKING" } });
  const { markBookingPaymentManuallySettled } = await import("@/lib/payment-reconciliation");
  await markBookingPaymentManuallySettled({ bookingId: id, actingAdminMemberId: names.officerId, note: "paid by bank", expectedAmountCents: 20_000, notifyMember: false, format: CLUB_FORMAT_TEST });
  expect(await eventOf(memberMoneyEventKeys.bookingCharge(id))).not.toBeNull();
  return id;
}

/** That booking cancelled through the real door: its cash hand-back task (the policy's $100.00) and its R05. */
async function cashCancel(): Promise<{ id: string; taskId: string }> {
  const id = await settledBankBooking();
  const { cancelBooking } = await import("@/lib/booking-cancel");
  expect((await cancelBooking(id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
  const task = await db.manualRefundTask.findFirstOrThrow({ where: { bookingId: id }, select: { id: true, amountCents: true } });
  expect(task.amountCents).toBe(10_000);
  expect(await eventOf(memberMoneyEventKeys.refundObligation("hand-back", task.id))).not.toBeNull();
  return { id, taskId: task.id };
}

/**
 * That booking cancelled through the real door as a cancel made before M4d left it: R04 posted, the $100.00 hand-back
 * task raised, no R05. The member's receivable carries the refund as a credit, and revenue holds the retained $100.00.
 */
async function preM4dCashCancel(): Promise<{ id: string; taskId: string }> {
  const id = await settledBankBooking();
  const { cancelBooking } = await import("@/lib/booking-cancel");
  preM4d.cancelling = true;
  try {
    expect((await cancelBooking(id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
  } finally {
    preM4d.cancelling = false;
  }
  const task = await db.manualRefundTask.findFirstOrThrow({ where: { bookingId: id }, select: { id: true, amountCents: true } });
  expect(task.amountCents).toBe(10_000);
  // Raised before the journal's first hand-back event, as every such task was: the census reads the era from that.
  await db.manualRefundTask.update({ where: { id: task.id }, data: { createdAt: BEFORE_HAND_BACK_ERA } });
  expect(await eventOf(memberMoneyEventKeys.cancellation(id, 0))).not.toBeNull();
  expect(await eventOf(memberMoneyEventKeys.refundObligation("hand-back", task.id))).toBeNull();
  expect(await owedAndKept(id)).toEqual({ receivable: -RETAINED_CENTS, revenue: RETAINED_CENTS });
  return { id, taskId: task.id };
}

/** An edit's refund hand-back on a live booking, raised with its R05 under `lock(1)` as the edit raises it. */
async function editHandBack(bookingId: string, cents: number, mod: string): Promise<string> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const task = await tx.manualRefundTask.create({ data: {
      bookingId, paymentId: `${bookingId}-payment`, amountCents: cents, raisedAmountCents: cents, kind: "CANCELLED_BOOKING_HAND_BACK",
      occurrenceKey: editRefundHandBackOccurrenceKey(`${bookingId}-${mod}`), reason: `Booking ${bookingId} lowered by an edit (#5355 proof).`,
    } });
    await postHandBackObligation(tx, context, { bookingId, taskId: task.id, amountCents: cents, origin: "APP", debtorRead: "booking-row" });
    return task.id;
  });
}

const answer = (taskId: string, reason: HandBackDismissReason, handedBackInCash: boolean | null = null) =>
  doors.dismissHandBackWithReason({ taskId, reason, note: `Officer's note: ${reason}`, handedBackInCash, actingMemberId: names.officerId }, CLUB_FORMAT_TEST);
const markPaid = (taskId: string) => resolution.resolveManualRefundTask({ taskId, resolution: "completed", note: null, actingMemberId: names.officerId,
  confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", handedBackInCash: false, recordedNightPrices: null }, CLUB_FORMAT_TEST);
const reopen = (taskId: string) => reopenDoor.reopenManualRefundTask({ taskId, actingMemberId: names.officerId, note: "Put back: wrong answer" });
const eventOf = (eventKey: string) => db.memberMoneyEvent.findUnique({ where: { eventKey }, include: { journal: { include: { reversedBy: true, applications: true, lines: true } } } });
const taskRow = (taskId: string) => db.manualRefundTask.findUniqueOrThrow({ where: { id: taskId } });
const state = (id: string) => db.$transaction((tx) => readMemberMoneyApplicationState(tx, id));
const batches = (bookingId: string) => db.memberMoneyJournal.count({ where: { lines: { some: { bookingId } } } });
const audits = (taskId: string) => db.auditLog.count({ where: { entityType: "ManualRefundTask", entityId: taskId } });

/** Signed balance (debit positive) of every account on the booking's journal lines. */
async function balances(bookingId: string): Promise<Record<string, number>> {
  const lines = await db.memberMoneyLine.findMany({ where: { bookingId }, select: { account: true, side: true, amountCents: true } });
  const out: Record<string, number> = {};
  for (const line of lines) out[line.account] = (out[line.account] ?? 0) + (line.side === "DEBIT" ? 1 : -1) * line.amountCents;
  return Object.fromEntries(Object.entries(out).filter(([, cents]) => cents !== 0).sort(([a], [b]) => a.localeCompare(b)));
}

/** A day before any hand-back event in this database: when a cancel made before M4d raised its task. */
const BEFORE_HAND_BACK_ERA = new Date("2026-01-01T00:00:00.000Z");

/** What a $200.00 booking's cancel retains under the fixture's policy: the other $100.00 is the hand-back. */
const RETAINED_CENTS = 10_000;

/**
 * The member's receivable on the booking (a credit, negative, is money the club owes them) and the revenue it has
 * earned, GST included (a revenue line's amount is net of its tax, which sits on the tax account).
 */
async function owedAndKept(bookingId: string): Promise<{ receivable: number; revenue: number }> {
  const revenueLines = await db.memberMoneyLine.findMany({ where: { bookingId, account: "BOOKING_REVENUE" }, select: { side: true, amountCents: true, grossCents: true } });
  const revenue = revenueLines.reduce((sum, line) => sum + (line.side === "CREDIT" ? 1 : -1) * (line.grossCents ?? line.amountCents), 0);
  return { receivable: (await balances(bookingId)).MEMBER_RECEIVABLE ?? 0, revenue };
}

/**
 * Every journal on the booking balances, its applications conserve, and the census finds nothing on it. `ignore`
 * names legacy identities a fixture cannot satisfy (an edit hand-back raised with no real edit leaves `PRICE` apart).
 */
async function expectConsistent(bookingId: string, ignore: readonly string[] = []): Promise<void> {
  const journals = await db.memberMoneyJournal.findMany({ where: { lines: { some: { bookingId } } }, select: { id: true, lines: { select: { side: true, amountCents: true } } } });
  for (const journal of journals) {
    expect(journal.lines.reduce((sum, line) => sum + (line.side === "DEBIT" ? line.amountCents : -line.amountCents), 0)).toBe(0);
  }
  expect(memberMoneyConservationProblems(await state(bookingId))).toEqual([]);
  const report = await censusStore.censusBookingLedgerProjection(db);
  expect(report.integrity.findings.filter((finding) => finding.bookingId === bookingId).map((finding) => `${finding.kind} ${finding.lineId}`)).toEqual([]);
  expect(report.disagreements.filter((row) => row.bookingId === bookingId && !ignore.includes(row.identity)).map((row) => `${row.identity} ${row.columnCents}/${row.ledgerCents}`)).toEqual([]);
}

async function cleanup() {
  await cleanHistories(db, PREFIX);
}

(RUN ? describe : describe.skip)("#5355 the four-way Dismiss of a bank or cash hand-back, on PostgreSQL", { timeout: FOUR_WAY_TIMEOUT }, () => {
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "four-way hand-back Dismiss");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
    doors = await import("@/lib/manual-refund-task-dismiss-reason");
    resolution = await import("@/lib/manual-refund-task-resolution");
    reopenDoor = await import("@/lib/manual-refund-task-reopen");
    censusStore = await import("@/lib/booking-ledger-projection-census-store");
    await cleanup();
    await seedHistoryFixtures(db, PREFIX);
  }, FOUR_WAY_TIMEOUT);
  afterAll(async () => {
    if (!db) return;
    await cleanup();
  }, FOUR_WAY_TIMEOUT);

  describe("each answer on a cash cancel's $100.00 hand-back", () => {
    it("paid another way (cash): COMPLETED, R14 Dr refund payable / Cr cash applied to its R05, off the payment, no longer owed", async () => {
      const { id, taskId } = await cashCancel();

      await answer(taskId, "paid-another-way", true);

      expect(await taskRow(taskId)).toMatchObject({ status: "COMPLETED", amountCents: 10_000, dismissalOutcome: null, note: "Officer's note: paid-another-way" });
      const r14 = await eventOf(memberMoneyEventKeys.handBackPaid(taskId));
      expect(r14?.journal?.lines.map((l) => `${l.side} ${l.account} ${l.amountCents}`).sort()).toEqual(["CREDIT CASH 10000", "DEBIT REFUND_PAYABLE 10000"]);
      expect(r14?.journal?.applications.reduce((sum, a) => sum + a.amountCents, 0)).toBe(10_000);
      expect((await db.payment.findUniqueOrThrow({ where: { bookingId: id } })).refundedAmountCents).toBe(10_000);
      expect(openTaskOwedCents([await taskRow(taskId)]).handBackCents).toBe(0);
      expect(await db.auditLog.findFirst({ where: { entityId: taskId, action: "booking-payment.manual-refund-task.complete" }, select: { metadata: true } }))
        .toMatchObject({ metadata: expect.objectContaining({ dismissReason: "paid-another-way" }) });
      await expectConsistent(id);
    });

    it("member declined: DISMISSED as CLUB_KEEPS, the debt closed out to booking revenue taxed as the booking was, nothing refunded", async () => {
      const { id, taskId } = await cashCancel();
      const before = await balances(id);

      await answer(taskId, "club-keeps");

      expect(await taskRow(taskId)).toMatchObject({ status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS" });
      const closeOut = await eventOf(memberMoneyEventKeys.refundCloseOut(taskId));
      const lines = closeOut?.journal?.lines ?? [];
      expect(lines.filter((l) => l.account === "REFUND_PAYABLE").map((l) => `${l.side} ${l.amountCents}`)).toEqual(["DEBIT 10000"]);
      const revenue = lines.filter((l) => l.account === "BOOKING_REVENUE");
      expect(revenue.map((l) => `${l.side} ${l.grossCents}`)).toEqual(["CREDIT 10000"]);
      // Q4: GST as on the original booking: the booking's own charge line's tax code, at its rate.
      const charge = (await eventOf(memberMoneyEventKeys.bookingCharge(id)))!.journal!.lines.find((l) => l.account === "BOOKING_REVENUE")!;
      expect(revenue[0]!.taxCode).toBe(charge.taxCode);
      expect(Math.abs(revenue[0]!.taxCents! - (charge.taxCents! * revenue[0]!.grossCents!) / charge.grossCents!)).toBeLessThanOrEqual(1);
      // The refund payable it owed is gone, nothing went to bank or cash, and the payment refunded nothing.
      const after = await balances(id);
      expect(after.REFUND_PAYABLE ?? 0).toBe((before.REFUND_PAYABLE ?? 0) + 10_000);
      expect([after.BANK, after.CASH]).toEqual([before.BANK, before.CASH]);
      expect((await db.payment.findUniqueOrThrow({ where: { bookingId: id } })).refundedAmountCents).toBe(0);
      expect(openTaskOwedCents([await taskRow(taskId)]).handBackCents).toBe(0);
      // Q1: the member's booking page reads it as declined (`readCardShortfallTaskStatuses`, the narrative's input).
      const { readCardShortfallTaskStatuses } = await import("@/lib/cancel-card-refund-shortfall-status");
      expect(await readCardShortfallTaskStatuses(id)).toEqual({ declined: { bankPart: false, handBackCents: 10_000 } });
      await expectConsistent(id);
    });

    it("raised in error: DISMISSED as RAISED_IN_ERROR, its R05 reversed exactly, the journal as before the raise", async () => {
      const { id, taskId } = await cashCancel();
      const r05 = memberMoneyEventKeys.refundObligation("hand-back", taskId);
      const raise = (await eventOf(r05))!.journal!;
      const before = await balances(id);

      await answer(taskId, "raised-in-error");

      expect(await taskRow(taskId)).toMatchObject({ status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR" });
      expect((await eventOf(r05))?.journal?.reversedBy).not.toBeNull();
      const after = await balances(id);
      for (const line of raise.lines) {
        expect(after[line.account] ?? 0).toBe((before[line.account] ?? 0) - (line.side === "DEBIT" ? 1 : -1) * line.amountCents);
      }
      expect(await eventOf(memberMoneyEventKeys.refundCloseOut(taskId))).toBeNull();
      expect(openTaskOwedCents([await taskRow(taskId)]).handBackCents).toBe(0);
      await expectConsistent(id);
    });

    it("not now: OPEN and still owed, the reason and note recorded and audited, no journal batch and no status change", async () => {
      const { id, taskId } = await cashCancel();
      const batchesBefore = await batches(id);

      await answer(taskId, "not-now");

      expect(await taskRow(taskId)).toMatchObject({ status: "OPEN", dismissalOutcome: null, completedAt: null, setAsideNote: "Officer's note: not-now", setAsideByMemberId: names.officerId });
      expect((await taskRow(taskId)).setAsideAt).toBeInstanceOf(Date);
      expect(await batches(id)).toBe(batchesBefore);
      expect(openTaskOwedCents([await taskRow(taskId)]).handBackCents).toBe(10_000);
      expect(await db.auditLog.count({ where: { entityId: taskId, action: "booking-payment.manual-refund-task.set-aside" } })).toBe(1);
      // Still payable as before; the completion's claim clears the set-aside (review LOW 7).
      // MUTATION: dropping CLEARED_SET_ASIDE from the resolution claim leaves a COMPLETED row reading as set aside.
      await markPaid(taskId);
      expect(await taskRow(taskId)).toMatchObject({ status: "COMPLETED", setAsideAt: null, setAsideNote: null, setAsideByMemberId: null });
      await expectConsistent(id);
    });
  });

  describe("put back on the queue (reopen)", () => {
    it("kept, reopened, then marked paid ends exactly where a straight Mark paid does; so does raised in error", async () => {
      const straight = await cashCancel();
      await markPaid(straight.taskId);
      const expected = await balances(straight.id);

      for (const first of ["club-keeps", "raised-in-error"] as const) {
        const { id, taskId } = await cashCancel();
        await answer(taskId, first);
        await reopen(taskId);
        expect(await taskRow(taskId)).toMatchObject({ status: "OPEN", dismissalOutcome: null });
        // MUTATION: skipping the close-out reversal on reopen leaves the debt paid by the close-out: R14 then posts unapplied.
        await markPaid(taskId);
        expect((await eventOf(memberMoneyEventKeys.handBackPaid(taskId)))?.journal?.applications.reduce((sum, a) => sum + a.amountCents, 0)).toBe(10_000);
        expect(await balances(id)).toEqual(expected);
        await expectConsistent(id);
      }
    });

    it("kept twice: the second close-out posts under the chain's next key, and the books equal one keep", async () => {
      const once = await cashCancel();
      await answer(once.taskId, "club-keeps");
      const expected = await balances(once.id);

      const { id, taskId } = await cashCancel();
      await answer(taskId, "club-keeps");
      await reopen(taskId);
      const reversal = (await eventOf(memberMoneyEventKeys.refundCloseOut(taskId)))?.journal?.reversedBy?.id;
      expect(reversal).toBeDefined();
      await answer(taskId, "club-keeps");

      // MUTATION: keying the close-out on its base (not the chain tip) posts nothing the second time: the debt stays open.
      expect(await eventOf(`${memberMoneyEventKeys.refundCloseOut(taskId)}|after|${reversal}`)).not.toBeNull();
      expect(await balances(id)).toEqual(expected);
      await expectConsistent(id);
    });
  });

  describe("a hand-back the journal holds no debt for (review MEDIUM 1)", () => {
    /** A cash hand-back's task row alone, no R05, on a booking whose R01 is not in the journal. */
    const bareTask = async (id: string) => (await db.manualRefundTask.create({ data: {
      bookingId: id, paymentId: `${id}-payment`, amountCents: 10_000, raisedAmountCents: 10_000, kind: "CANCELLED_BOOKING_HAND_BACK",
      reason: `Booking ${id} cancelled, refund by hand.` } })).id;

    it("member declined on a cancel made before M4d (R04, no R05): an unapplied close-out, the receivable back to 0, revenue the retained part plus $100.00", async () => {
      const { id, taskId } = await preM4dCashCancel();
      const before = await balances(id);

      await answer(taskId, "club-keeps");

      expect(await taskRow(taskId)).toMatchObject({ status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS" });
      const lines = (await eventOf(memberMoneyEventKeys.refundCloseOut(taskId)))?.journal?.lines ?? [];
      // MUTATION: returning "nothing" when no R05 is live leaves the kept money out of revenue: no close-out at all.
      expect(lines.filter((l) => l.account === "MEMBER_RECEIVABLE").map((l) => `${l.side} ${l.amountCents}`)).toEqual(["DEBIT 10000"]);
      expect(lines.filter((l) => l.account === "BOOKING_REVENUE").map((l) => `${l.side} ${l.grossCents ?? l.amountCents}`)).toEqual(["CREDIT 10000"]);
      expect(lines.some((l) => l.account === "REFUND_PAYABLE" || l.account === "BANK" || l.account === "CASH")).toBe(false);
      // The credit the cancel left on the member's receivable is what the club kept: nothing is owed either way, and
      // revenue holds what the cancel retained plus the hand-back the member declined.
      expect(await owedAndKept(id)).toEqual({ receivable: 0, revenue: RETAINED_CENTS + 10_000 });
      const after = await balances(id);
      expect([after.BANK, after.CASH]).toEqual([before.BANK, before.CASH]);
      expect((await db.payment.findUniqueOrThrow({ where: { bookingId: id } })).refundedAmountCents).toBe(0);
      await expectConsistent(id);
    });

    it("before M4d: kept, reopened, then marked paid ends where a straight Mark paid of such a cancel does, the books consistent at each step", async () => {
      const straight = await preM4dCashCancel();
      await markPaid(straight.taskId);
      // Paid by bank with no debt to answer: R14 posts unapplied against the receivable's credit, which it clears.
      expect(await owedAndKept(straight.id)).toEqual({ receivable: 0, revenue: RETAINED_CENTS });
      expect((await db.payment.findUniqueOrThrow({ where: { bookingId: straight.id } })).refundedAmountCents).toBe(10_000);
      await expectConsistent(straight.id);
      const expected = await balances(straight.id);

      const { id, taskId } = await preM4dCashCancel();
      const cancelled = await balances(id);
      await answer(taskId, "club-keeps");
      expect(await owedAndKept(id)).toEqual({ receivable: 0, revenue: RETAINED_CENTS + 10_000 });
      await expectConsistent(id);

      await reopen(taskId);
      // MUTATION: skipping the close-out reversal on reopen leaves the club keeping money the queue says it owes.
      expect((await eventOf(memberMoneyEventKeys.refundCloseOut(taskId)))?.journal?.reversedBy).toBeTruthy();
      expect(await taskRow(taskId)).toMatchObject({ status: "OPEN", dismissalOutcome: null });
      // Owed again exactly as the cancel left it, and no R05 invented for a debt the journal never held.
      expect(await balances(id)).toEqual(cancelled);
      expect(await owedAndKept(id)).toEqual({ receivable: -10_000, revenue: RETAINED_CENTS });
      expect(await eventOf(memberMoneyEventKeys.refundObligation("hand-back", taskId))).toBeNull();
      await expectConsistent(id);

      await markPaid(taskId);
      expect(await taskRow(taskId)).toMatchObject({ status: "COMPLETED", dismissalOutcome: null });
      expect(await owedAndKept(id)).toEqual({ receivable: 0, revenue: RETAINED_CENTS });
      expect(await balances(id)).toEqual(expected);
      await expectConsistent(id);
    });

    it("before M4d: raised in error posts nothing (there is no debt to withdraw), and put back it is owed as before", async () => {
      const { id, taskId } = await preM4dCashCancel();
      const cancelled = await balances(id);
      const batchesBefore = await batches(id);

      await answer(taskId, "raised-in-error");

      expect(await taskRow(taskId)).toMatchObject({ status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR" });
      expect(await batches(id)).toBe(batchesBefore);
      await expectConsistent(id);

      await reopen(taskId);
      expect(await batches(id)).toBe(batchesBefore);
      expect(await balances(id)).toEqual(cancelled);
      await expectConsistent(id);
    });

    it("no R01 (the journal is not active for the booking): member declined posts nothing", async () => {
      const id = `${PREFIX}${++sequence}`;
      await createHistoryBooking(db, names, id, { payment: { amountCents: 20_000, source: "INTERNET_BANKING" } });
      expect(await eventOf(memberMoneyEventKeys.bookingCharge(id))).toBeNull();
      const taskId = await bareTask(id);

      await answer(taskId, "club-keeps");

      expect(await taskRow(taskId)).toMatchObject({ status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS" });
      expect(await eventOf(memberMoneyEventKeys.refundCloseOut(taskId))).toBeNull();
      expect(await batches(id)).toBe(0);
    });
  });

  describe("a reopen an older server left unfinished (review MEDIUM 2)", () => {
    /** What the old colour's reopen writes: OPEN, the closure cleared, the outcome (and any close-out) left as they were. */
    const oldColourReopen = (taskId: string) => db.manualRefundTask.update({ where: { id: taskId },
      data: { status: "OPEN", completedAt: null, completedByMemberId: null } });
    const finishAudits = async (taskId: string) => (await db.auditLog.findMany({ where: { entityId: taskId, action: "booking-payment.manual-refund-task.reopen" }, select: { metadata: true } }))
      .filter((row) => (row.metadata as { finishesOlderReopen?: string } | null)?.finishesOlderReopen === "true").length;

    it("kept, reopened by the old colour, then marked paid: the door finishes the reopen first and ends equal to a straight Mark paid", async () => {
      const straight = await cashCancel();
      await markPaid(straight.taskId);
      const expected = await balances(straight.id);

      const { id, taskId } = await cashCancel();
      await answer(taskId, "club-keeps");
      await oldColourReopen(taskId);
      expect(await taskRow(taskId)).toMatchObject({ status: "OPEN", dismissalOutcome: "CLUB_KEEPS" });
      expect((await eventOf(memberMoneyEventKeys.refundCloseOut(taskId)))?.journal?.reversedBy).toBeNull();

      await markPaid(taskId);

      // MUTATION: dropping assertNoUnfinishedReopen from the resolution door leaves the close-out live and posts R14 unapplied.
      expect(await taskRow(taskId)).toMatchObject({ status: "COMPLETED", dismissalOutcome: null });
      expect((await eventOf(memberMoneyEventKeys.refundCloseOut(taskId)))?.journal?.reversedBy).not.toBeNull();
      expect((await eventOf(memberMoneyEventKeys.handBackPaid(taskId)))?.journal?.applications.reduce((sum, a) => sum + a.amountCents, 0)).toBe(10_000);
      expect(await balances(id)).toEqual(expected);
      expect(await finishAudits(taskId)).toBe(1);
      await expectConsistent(id);
    });

    it("raised in error, reopened by the old colour (which restored the debt), then set aside: the outcome is cleared and nothing posts twice", async () => {
      const { id, taskId } = await cashCancel();
      await answer(taskId, "raised-in-error");
      await reopen(taskId);
      // The old colour restored the debt as the new one does, and left the outcome: put it back as the old colour leaves it.
      await db.manualRefundTask.update({ where: { id: taskId }, data: { dismissalOutcome: "RAISED_IN_ERROR" } });
      const batchesBefore = await batches(id);

      await answer(taskId, "not-now");

      expect(await taskRow(taskId)).toMatchObject({ status: "OPEN", dismissalOutcome: null, setAsideNote: "Officer's note: not-now" });
      expect(await batches(id)).toBe(batchesBefore);
      expect(await finishAudits(taskId)).toBe(1);
      expect(openTaskOwedCents([await taskRow(taskId)]).handBackCents).toBe(10_000);
      await expectConsistent(id);
    });
  });

  describe("a second keep's tax (review LOW 6)", () => {
    it("kept, reopened, the club's tax rate edited, kept again: the second close-out repeats the first's split", async () => {
      const { id, taskId } = await cashCancel();
      await answer(taskId, "club-keeps");
      const first = (await eventOf(memberMoneyEventKeys.refundCloseOut(taskId)))!.journal!.lines.find((l) => l.account === "BOOKING_REVENUE")!;
      expect(first.taxCents).toBeGreaterThan(0);
      await reopen(taskId);
      const reversal = (await eventOf(memberMoneyEventKeys.refundCloseOut(taskId)))!.journal!.reversedBy!.id;
      const periods = await db.clubTaxSettings.findMany();
      try {
        if (periods.length === 0) await db.clubTaxSettings.create({ data: { id: `${PREFIX}tax`, taxRateBasisPoints: 900, effectiveFrom: new Date("2000-01-01") } });
        else await db.clubTaxSettings.updateMany({ data: { taxRateBasisPoints: 900 } });

        await answer(taskId, "club-keeps");
      } finally {
        if (periods.length === 0) await db.clubTaxSettings.deleteMany({ where: { id: `${PREFIX}tax` } });
        else for (const period of periods) await db.clubTaxSettings.update({ where: { id: period.id }, data: { taxRateBasisPoints: period.taxRateBasisPoints } });
      }

      const second = (await eventOf(`${memberMoneyEventKeys.refundCloseOut(taskId)}|after|${reversal}`))!.journal!.lines.find((l) => l.account === "BOOKING_REVENUE")!;
      // MUTATION: always splitting afresh on the tax anchor date gives the second keep the edited rate's tax.
      expect([second.taxCode, second.grossCents, second.netCents, second.taxCents]).toEqual([first.taxCode, first.grossCents, first.netCents, first.taxCents]);
      await expectConsistent(id);
    });
  });

  describe("netting and paid-cancel sizing (INV-PAY-117)", () => {
    it("a set-aside edit refund is still owed: the paid cancel nets it, exactly as an open one", async () => {
      const open = await settledBankBooking();
      await editHandBack(open, 5_000, "a");
      const setAside = await settledBankBooking();
      const setAsideTask = await editHandBack(setAside, 5_000, "a");
      await answer(setAsideTask, "not-now");

      const { cancelBooking } = await import("@/lib/booking-cancel");
      for (const id of [open, setAside]) expect((await cancelBooking(id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
      const cancelTask = (id: string) => db.manualRefundTask.findFirstOrThrow({ where: { bookingId: id, occurrenceKey: null }, select: { amountCents: true } });
      // MUTATION: counting a set-aside task as no longer owed sizes the cancel off the full $200.00.
      expect((await cancelTask(setAside)).amountCents).toBe((await cancelTask(open)).amountCents);
      expect((await cancelTask(setAside)).amountCents).toBeLessThan(10_000);
    });

    it("a duplicate edit refund dismissed as raised in error is not counted twice: the cancel nets only the one still owed", async () => {
      const single = await settledBankBooking();
      await editHandBack(single, 5_000, "a");
      const duplicated = await settledBankBooking();
      await editHandBack(duplicated, 5_000, "a");
      const duplicate = await editHandBack(duplicated, 5_000, "b");
      await answer(duplicate, "raised-in-error");
      expect(await taskRow(duplicate)).toMatchObject({ status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR" });

      const { cancelBooking } = await import("@/lib/booking-cancel");
      for (const id of [single, duplicated]) expect((await cancelBooking(id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
      const cancelTask = (id: string) => db.manualRefundTask.findFirstOrThrow({ where: { bookingId: id, occurrenceKey: null }, select: { amountCents: true } });
      expect((await cancelTask(duplicated)).amountCents).toBe((await cancelTask(single)).amountCents);
      await expectConsistent(duplicated, ["PRICE"]);
    });
  });

  describe("races: one winner, and the loser writes no batch and no audit row", () => {
    const race = async (taskId: string, bookingId: string, a: () => Promise<unknown>, b: () => Promise<unknown>) => {
      const batchesBefore = await batches(bookingId);
      const settled = await Promise.allSettled([a(), b()]);
      return { settled, newBatches: (await batches(bookingId)) - batchesBefore, audits: await audits(taskId) };
    };
    const rejected = (settled: PromiseSettledResult<unknown>[]) => settled.filter((result) => result.status === "rejected") as PromiseRejectedResult[];

    it.each([
      ["member declined", "club-keeps"],
      ["raised in error", "raised-in-error"],
    ] as const)("%s against Mark paid", async (_label, reason) => {
      // What each winner alone leaves: its batch count and the booking's final balances.
      const solo = async (door: (taskId: string) => Promise<unknown>) => {
        const alone = await cashCancel();
        const before = await batches(alone.id);
        await door(alone.taskId);
        return { newBatches: (await batches(alone.id)) - before, balances: await balances(alone.id) };
      };
      const paidAlone = await solo(markPaid);
      const answeredAlone = await solo((taskId) => answer(taskId, reason));
      const { id, taskId } = await cashCancel();
      const auditsBefore = await audits(taskId);

      const { settled, newBatches, audits: after } = await race(taskId, id, () => answer(taskId, reason), () => markPaid(taskId));

      expect(rejected(settled)).toHaveLength(1);
      expect(rejected(settled)[0]!.reason).toMatchObject({ status: 409 });
      expect(after - auditsBefore).toBe(1);
      const row = await taskRow(taskId);
      // The loser wrote nothing: the batches and balances are exactly the winner's alone.
      const winner = row.status === "COMPLETED" ? paidAlone : answeredAlone;
      expect(newBatches).toBe(winner.newBatches);
      expect(await balances(id)).toEqual(winner.balances);
      const r14 = await eventOf(memberMoneyEventKeys.handBackPaid(taskId));
      const closeOut = await eventOf(memberMoneyEventKeys.refundCloseOut(taskId));
      const withdrawn = (await eventOf(memberMoneyEventKeys.refundObligation("hand-back", taskId)))?.journal?.reversedBy;
      if (row.status === "COMPLETED") expect([r14 !== null, closeOut !== null, Boolean(withdrawn)]).toEqual([true, false, false]);
      else expect([r14 !== null, closeOut !== null, Boolean(withdrawn)]).toEqual([false, reason === "club-keeps", reason === "raised-in-error"]);
      await expectConsistent(id);
    });

    it("two officers with different reasons: one outcome is recorded, and only its entry posts", async () => {
      const { id, taskId } = await cashCancel();
      const auditsBefore = await audits(taskId);

      const { settled, newBatches, audits: after } = await race(taskId, id, () => answer(taskId, "club-keeps"), () => answer(taskId, "raised-in-error"));

      expect(rejected(settled)).toHaveLength(1);
      expect(after - auditsBefore).toBe(1);
      // One entry posted: the close-out or the withdrawal, one batch, never both.
      expect(newBatches).toBe(1);
      const row = await taskRow(taskId);
      const closeOut = await eventOf(memberMoneyEventKeys.refundCloseOut(taskId));
      const withdrawn = Boolean((await eventOf(memberMoneyEventKeys.refundObligation("hand-back", taskId)))?.journal?.reversedBy);
      expect(row.status).toBe("DISMISSED");
      expect([closeOut !== null, withdrawn]).toEqual(row.dismissalOutcome === "CLUB_KEEPS" ? [true, false] : [false, true]);
      await expectConsistent(id);
    });

    it("not now against Mark paid: Mark paid always lands; a not now that lost writes no audit row", async () => {
      const { id, taskId } = await cashCancel();

      const { settled } = await race(taskId, id, () => answer(taskId, "not-now"), () => markPaid(taskId));

      expect(settled[1]!.status).toBe("fulfilled");
      // LOW 7: the completion's claim clears a "not now" that landed first, so a closed row never reads as set aside.
      expect(await taskRow(taskId)).toMatchObject({ status: "COMPLETED", setAsideAt: null, setAsideNote: null, setAsideByMemberId: null });
      const setAsideAudits = await db.auditLog.count({ where: { entityId: taskId, action: "booking-payment.manual-refund-task.set-aside" } });
      expect(setAsideAudits).toBe(settled[0]!.status === "fulfilled" ? 1 : 0);
      if (settled[0]!.status === "rejected") expect(settled[0]!.reason).toMatchObject({ status: 409 });
      await expectConsistent(id);
    });

    it("a new answer against a reopen of a kept hand-back: the reopen always lands, and the books are one of the two serial orders", async () => {
      // What each serial order leaves: put back and still owed (the cancel's own state), or put back then raised in error.
      const errorAlone = await cashCancel();
      await answer(errorAlone.taskId, "raised-in-error");
      const reopenedThenError = await balances(errorAlone.id);
      const { id, taskId } = await cashCancel();
      const reopenedOnly = await balances(id);
      await answer(taskId, "club-keeps");

      const { settled } = await race(taskId, id, () => reopen(taskId), () => answer(taskId, "raised-in-error"));

      // A reopen claims DISMISSED and a Dismiss claims OPEN: the reopen cannot lose, and the answer lands only after it.
      expect(settled[0]!.status).toBe("fulfilled");
      const row = await taskRow(taskId);
      expect((await eventOf(memberMoneyEventKeys.refundCloseOut(taskId)))?.journal?.reversedBy).toBeTruthy();
      const withdrawn = Boolean((await eventOf(memberMoneyEventKeys.refundObligation("hand-back", taskId)))?.journal?.reversedBy);
      if (settled[1]!.status === "rejected") {
        expect(settled[1]!.reason).toMatchObject({ status: 409 });
        expect(row).toMatchObject({ status: "OPEN", dismissalOutcome: null });
        expect(withdrawn).toBe(false);
        expect(await balances(id)).toEqual(reopenedOnly);
      } else {
        expect(row).toMatchObject({ status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR" });
        expect(withdrawn).toBe(true);
        expect(await balances(id)).toEqual(reopenedThenError);
      }
      await expectConsistent(id);
    });
  });
});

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
 * - Races (`INV-LOCK-001`..`003`): every pair has one winner; the loser writes no batch and no audit row.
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
      // Still payable as before.
      await markPaid(taskId);
      expect(await taskRow(taskId)).toMatchObject({ status: "COMPLETED" });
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
      const { id, taskId } = await cashCancel();
      const auditsBefore = await audits(taskId);

      const { settled, audits: after } = await race(taskId, id, () => answer(taskId, reason), () => markPaid(taskId));

      expect(rejected(settled)).toHaveLength(1);
      expect(rejected(settled)[0]!.reason).toMatchObject({ status: 409 });
      expect(after - auditsBefore).toBe(1);
      const row = await taskRow(taskId);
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

      const { settled, audits: after } = await race(taskId, id, () => answer(taskId, "club-keeps"), () => answer(taskId, "raised-in-error"));

      expect(rejected(settled)).toHaveLength(1);
      expect(after - auditsBefore).toBe(1);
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
      expect(await taskRow(taskId)).toMatchObject({ status: "COMPLETED" });
      const setAsideAudits = await db.auditLog.count({ where: { entityId: taskId, action: "booking-payment.manual-refund-task.set-aside" } });
      expect(setAsideAudits).toBe(settled[0]!.status === "fulfilled" ? 1 : 0);
      if (settled[0]!.status === "rejected") expect(settled[0]!.reason).toMatchObject({ status: 409 });
      await expectConsistent(id);
    });
  });
});

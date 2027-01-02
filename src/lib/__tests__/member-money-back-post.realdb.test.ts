/**
 * Real-PostgreSQL proof of the member-money trial run (#4521, Ledger M9 part 2a).
 *
 * Every history is made by the real writers (`support/booking-ledger-history.ts`)
 * and left as the live app holds it, journal and all. The trial must then rebuild
 * the same balances from the booking's records alone, by account, booking and
 * refund debt; date each event by its own record; list what it cannot prove; give
 * the same report twice; stay safe beside a live refund and a live cancel; and
 * leave no row behind, in any table.
 *
 * Skipped unless `RUN_CONCURRENCY_RACE_TESTS=1`; it reuses the guarded, disposable
 * loopback PostgreSQL the shard provisions (#1881), and cleans its own fixtures.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { releaseBookingJournalForTeardown } from "@/lib/__tests__/support/booking-financial-history-teardown";
import { createGroupHistory, groupHistory, settleGroupHistory } from "@/lib/__tests__/support/booking-ledger-group-history";
import {
  buildBookingLedgerHistories, cleanHistories, createHistoryBooking, createLegacyRefundedCancellation, HISTORIES, historyNames, parkHistoryStrand, postHistoryEdit,
  seedHistoryFixtures, settleHistoryByCard, stripAllLines, type HistoryName,
} from "@/lib/__tests__/support/booking-ledger-history";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { tableContentHashes } from "@/lib/__tests__/support/table-content-hashes";
import { bookingsCreditRowsWhere } from "@/lib/member-credit-booking-rows";
import { BANK_REFUND_VOID_MARKER_KEY } from "@/lib/bank-refund-void-marker";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import type { CardRefundObligationRef } from "@/lib/member-money/doors";
import { isGroupOutcome, joinerIdsOf } from "@/lib/member-money-back-post-group-report";
import type { TrialOutcome } from "@/lib/member-money-back-post-report";
import { REFUND_UNCOLLECT_KEY_PREFIX } from "@/lib/member-money/internal/keys";
import { formatCents } from "@/lib/utils";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-4521t-";
const NAMES = historyNames(PREFIX);

let prisma: PrismaClient;
let trial: typeof import("@/lib/member-money-back-post");
let steps: typeof import("@/lib/member-money-back-post-booking");
let credit: typeof import("@/lib/member-money-back-post-credit");

const named = (name: string) => `${PREFIX}${name}`;
type Client = Parameters<typeof import("@/lib/member-money-back-post").runMemberMoneyTrial>[0]["client"];
const run = (bookingIds: string[], client: Client = prisma) => trial.runMemberMoneyTrial({ client, bookingIds, pauseMs: 0 });
const runOne = async (bookingId: string, client?: Client): Promise<TrialOutcome> => {
  const { outcomes } = await run([bookingId], client);
  // One with account credit on it is tried with its member's, and every other booking that credit touched.
  return outcomes.find((outcome) => "bookingId" in outcome && outcome.bookingId === bookingId) 
    ?? outcomes.find((outcome) => isGroupOutcome(outcome) && joinerIdsOf(outcome)?.includes(bookingId)) ?? never(bookingId);
};
const never = (bookingId: string): never => { throw new Error(`the run says nothing of ${bookingId}`); };

/** What the journal says of a booking: each account, each refund debt still open, and the day and kind of each event. */
async function projection(db: Prisma.TransactionClient, bookingId: string) {
  const lines = await db.memberMoneyLine.findMany({ where: { bookingId }, include: { obligation: { select: { obligationKey: true } }, journal: { select: { event: { select: { eventKey: true, effectiveAt: true } } } } } });
  const add = (into: Record<string, number>, key: string, line: (typeof lines)[number]) => { into[key] = (into[key] ?? 0) + (line.side === "DEBIT" ? line.amountCents : -line.amountCents); };
  const accounts: Record<string, number> = {};
  const debts: Record<string, number> = {};
  for (const line of lines) {
    add(accounts, line.account, line);
    if (line.account === "REFUND_PAYABLE") add(debts, line.obligation!.obligationKey, line);
  }
  const moved = Object.fromEntries(Object.entries(accounts).filter(([, cents]) => cents !== 0));
  const days = [...new Map(lines.map((line) => [line.journal.event.eventKey, line.journal.event.effectiveAt.toISOString()])).entries()];
  return { accounts: moved, debts, days };
}

/** Post one booking's history as the trial does, look inside before it is rolled back, and leave nothing. */
async function look(bookingId: string) {
  const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
  const context = { journal: await resolveBookingMoneyPostingContext(), currency: "NZD", acknowledgements: [], wholeHistory: true as const, money: (cents: number) => formatCents(cents, CLUB_FORMAT_TEST) };
  const seen: { outcome?: TrialOutcome; journal?: Awaited<ReturnType<typeof projection>> } = {};
  await prisma.$transaction(async (tx) => {
    // One with account credit on it is posted with its member's, as the run does.
    const onCredit = (await tx.memberCredit.count({ where: bookingsCreditRowsWhere([bookingId]) })) > 0;
    const tried = onCredit ? await credit.postCreditSubject(tx, { bookingId }, credit.noFindings(), context) : null;
    if (tried && tried.kind !== "JUDGED") throw new Error(`the credit subject came to ${tried.kind}`);
    seen.outcome = tried ? tried.outcomes.find((outcome) => "bookingId" in outcome && outcome.bookingId === bookingId) : await steps.postBookingHistory(tx, bookingId, context);
    seen.journal = await projection(tx, bookingId);
    throw new Error("rolled back by the test");
  }, { timeout: 30_000 }).catch((error: Error) => { if (error.message !== "rolled back by the test") throw error; });
  return { outcome: seen.outcome!, journal: seen.journal! };
}

async function paidByCard(name: string, cents = 20_000): Promise<string> {
  const id = named(name);
  await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${id}` } });
  await settleHistoryByCard(id, cents);
  return id;
}

async function cancel(bookingId: string, refundMethod: "card" | "credit" = "card"): Promise<void> {
  later();
  const { cancelBooking } = await import("@/lib/booking-cancel");
  expect((await cancelBooking(bookingId, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, refundMethod)).status).toBe(200);
}

/** The frozen clock moved on a minute: a rule that orders two events is not proved by two of one instant. */
const later = () => vi.setSystemTime(new Date(Date.now() + 60_000));

/** A guest taken off by the real removal door, at the lodge's 50% refund tier, its refund debt raised and committed. */
async function removeGuest(bookingId: string, guestId: string, settlementMethod: "card" | "credit" = "card"): Promise<void> {
  later();
  const { removeBookingGuestInTransaction } = await import("@/lib/booking-guest-removal-service");
  const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
  const journal = await resolveBookingMoneyPostingContext();
  await prisma.$transaction((tx) => removeBookingGuestInTransaction({ tx, bookingId, guestId, actorMemberId: NAMES.officerId, actorRole: "ADMIN", settlementMethod, today: new Date("2026-07-01T00:00:00.000Z"),
    format: CLUB_FORMAT_TEST, journal, yearEndMonth: 3 }), { timeout: 30_000 });
}

async function paidInCash(name: string, guests = 2): Promise<string> {
  const id = named(name);
  const night = { priceCents: 5_000, priceSource: "SOLD" as const };
  await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: guests * 10_000, source: "INTERNET_BANKING" }, guests: Array.from({ length: guests }, () => [night, night]) });
  later();
  const { markBookingPaymentManuallySettled } = await import("@/lib/payment-reconciliation");
  await markBookingPaymentManuallySettled({ bookingId: id, actingAdminMemberId: NAMES.officerId, note: "cash", expectedAmountCents: guests * 10_000, notifyMember: false, format: CLUB_FORMAT_TEST });
  return id;
}

async function payHandBack(bookingId: string): Promise<void> {
  later();
  const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId, status: "OPEN" }, orderBy: { createdAt: "asc" } });
  const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
  await resolveManualRefundTask({ taskId: task.id, resolution: "completed", note: null, actingMemberId: NAMES.officerId, confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST);
}

/** A cancelled card booking whose $100.00 refund Stripe has made. */
async function cancelledAndRefunded(name: string): Promise<string> {
  const id = await paidByCard(name);
  await cancel(id);
  await reserveQueuedRefund(id, { scope: "cancellation", id });
  await makeQueuedRefund(id);
  return id;
}

/** The booking's one queued card refund, funded before it is sent, as the live runner does. */
async function reserveQueuedRefund(id: string, obligation: CardRefundObligationRef): Promise<void> {
  later();
  const row = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: id } });
  const [slice] = row.allocationPlan as Array<{ paymentTransactionId: string; amountCents: number }>;
  const doors = await import("@/lib/member-money/doors");
  const { slices, senderKeyPrefix } = doors.recoveryRowSlices(row);
  const journal = await doors.resolveBookingMoneyPostingContext();
  await prisma.$transaction((tx) => doors.reserveCardRefundSlice(tx, journal, { paymentId: row.paymentId, obligation, attemptKey: slices[0]!.attemptKey,
    senderKeyPrefix, paymentTransactionId: slice!.paymentTransactionId, amountCents: slice!.amountCents, planAttemptKeys: [slices[0]!.attemptKey] }));
}

/** That refund made by Stripe, recorded as the runner records it: the row marks the refund it sent. */
async function makeQueuedRefund(id: string): Promise<void> {
  later();
  const row = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: id } });
  const [slice] = row.allocationPlan as Array<{ paymentTransactionId: string; amountCents: number }>;
  const doors = await import("@/lib/member-money/doors");
  const { recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions");
  const { slices } = doors.recoveryRowSlices(row);
  const journal = await doors.resolveBookingMoneyPostingContext();
  await recordStripeRefundsAgainstTransaction({ paymentId: row.paymentId, paymentTransactionId: slice!.paymentTransactionId, fallbackPaymentIntentId: `pi_${id}`, store: prisma, journal,
    refunds: [{ id: `re_${id}`, amount: slice!.amountCents, currency: "nzd", status: "succeeded", created: null }], attemptKeys: new Map([[`re_${id}`, slices[0]!.attemptKey]]) });
  await prisma.paymentRecoveryOperation.update({ where: { id: row.id }, data: { status: "SUCCEEDED", succeededAt: new Date(), allocationPlan: [{ ...slice!, madeRefundId: `re_${id}` }] } });
}

(RUN ? describe : describe.skip)("the member-money trial run, against PostgreSQL and the real writers (#4521)", () => {
  let built: Record<HistoryName, string>;

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Member-money trial run");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    trial = await import("@/lib/member-money-back-post");
    steps = await import("@/lib/member-money-back-post-booking");
    credit = await import("@/lib/member-money-back-post-credit");
    await cleanHistories(prisma, PREFIX);
    await seedHistoryFixtures(prisma, PREFIX);
    built = await buildBookingLedgerHistories(prisma, PREFIX, { keepLines: true });
  }, 300_000);

  afterAll(async () => {
    if (!prisma) return;
    await cleanHistories(prisma, PREFIX);
  }, 120_000);

  describe("rebuilds what the live app posted", () => {
    it.each(HISTORIES.filter((name) => name !== "legacy-card-refunds"))("%s: the same balances by account, booking and debt, with its old lines gone and with them kept", async (name) => {
      const id = built[name];
      const live = await projection(prisma, id);
      expect(live.days.length, "the live app posted this history").toBeGreaterThan(0);
      // Made by the real writers a minute apart, and right as it stands.
      expect(await runOne(id), "the live booking").toMatchObject({ kind: "ALREADY_POSTED" });
      // Its journal gone and its old ledger lines kept, as a booking made between the two ledgers holds.
      await releaseBookingJournalForTeardown(prisma, [id]);
      const kept = await look(id);
      await stripAllLines(prisma, id);
      const stripped = await look(id);
      for (const { outcome, journal } of [kept, stripped]) {
        expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "READY" });
        expect(journal.accounts).toEqual(live.accounts);
        expect(journal.debts).toEqual(live.debts);
      }
      if (name === "ib-credit") expect(stripped.outcome).toMatchObject({ notes: [{ kind: "DAY_NOT_PROVED", cents: 15_000 }], money: { leftOwingCents: 0, credit: { spentCents: 5_000, givenBackCents: 0 } } });
    }, 60_000);

    it("a cancelled booking's card refund pays the debt its row names, and one the row does not mark posts with no debt", async () => {
      const id = await cancelledAndRefunded("card-debt");
      const live = await projection(prisma, id);
      expect(live.debts).toEqual({ [`refund-obligation|cancellation|${id}`]: 0 });
      await stripAllLines(prisma, id);
      const marked = await look(id);
      expect(marked.outcome).toMatchObject({ kind: "READY", notes: [], money: { chargeCents: 10_000, receiptCents: 20_000, cardRefundCents: 10_000, leftOwingCents: 0 } });
      expect(marked.journal.accounts).toEqual(live.accounts);
      expect(marked.journal.debts).toEqual(live.debts);

      const row = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: id } });
      const [slice] = row.allocationPlan as Array<Record<string, unknown>>;
      const unmarked = { ...slice!, madeRefundId: undefined };
      await prisma.paymentRecoveryOperation.update({ where: { id: row.id }, data: { allocationPlan: [unmarked] as Prisma.InputJsonValue } });
      const guessless = await look(id);
      expect(guessless.outcome).toMatchObject({ kind: "READY", notes: [{ kind: "UNAPPLIED_REFUND", cents: 10_000 }], money: { leftOwingCents: 0 } });
      expect(guessless.journal.debts).toEqual({});
    }, 60_000);

    it("a card refund still to send is a debt still owed, and one the treasurer paid by bank is paid", async () => {
      const id = await paidByCard("still-to-send");
      await cancel(id);
      const owed = await projection(prisma, id);
      await stripAllLines(prisma, id);
      const waiting = await look(id);
      expect(waiting.outcome).toMatchObject({ kind: "READY", notes: [{ kind: "REFUND_STILL_OWED", cents: 10_000 }] });
      expect(waiting.journal.debts).toEqual(owed.debts);

      const row = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: id } });
      await prisma.paymentRecoveryOperation.update({ where: { id: row.id }, data: { status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, lastError: "card_declined" } });
      const { closeCardRefundPaidAnotherWay } = await import("@/lib/card-refund-paid-another-way");
      await closeCardRefundPaidAnotherWay({ operationId: row.id, amountCents: 10_000, paidBack: "full", expectedOwedCents: 10_000, note: "Bank transfer", actingMemberId: NAMES.officerId });
      const closed = await look(id);
      expect(closed.outcome).toMatchObject({ kind: "READY", notes: [], money: { handBackCents: 10_000, cardRefundCents: 0, leftOwingCents: 0 } });
      expect(closed.journal.debts).toEqual({ [`refund-obligation|cancellation|${id}`]: 0 });
    }, 60_000);

    it("a booking the journal already holds whole is said to be posted already, and posts nothing", async () => {
      const id = await paidByCard("already");
      const live = await projection(prisma, id);
      const again = await look(id);
      expect(again.outcome).toMatchObject({ kind: "ALREADY_POSTED", money: { chargeCents: 20_000, leftOwingCents: 0 } });
      expect(again.journal.days).toEqual(live.days);
    }, 60_000);
  });

  describe("a booking the live journal holds in its own expected state", () => {
    it("cash cancelled at 50%, the hand-back still open: collected $200.00 on a charge of $100.00, and nothing is wrong", async () => {
      const id = named("live-open-hand-back");
      await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "INTERNET_BANKING" } });
      const { markBookingPaymentManuallySettled } = await import("@/lib/payment-reconciliation");
      await markBookingPaymentManuallySettled({ bookingId: id, actingAdminMemberId: NAMES.officerId, note: "cash", expectedAmountCents: 20_000, notifyMember: false, format: CLUB_FORMAT_TEST });
      await cancel(id);
      const expected = { money: { chargeCents: 10_000, receiptCents: 20_000, leftOwingCents: 0 }, notes: expect.arrayContaining([{ kind: "REFUND_STILL_OWED", cents: 10_000 }]) };
      expect(await runOne(id)).toMatchObject({ kind: "ALREADY_POSTED", ...expected });
      await stripAllLines(prisma, id);
      expect(await runOne(id)).toMatchObject({ kind: "READY", ...expected });
    }, 60_000);

    it("a card payment cancelled to account credit, and one whose card refund is queued", async () => {
      const credited = await paidByCard("live-to-credit");
      await cancel(credited, "credit");
      expect(await runOne(credited)).toMatchObject({ kind: "ALREADY_POSTED", money: { chargeCents: 10_000, receiptCents: 20_000, leftOwingCents: 0 } });
      const queued = await paidByCard("live-queued");
      await cancel(queued);
      const reserved = await prisma.memberMoneyRefundReservation.count({ where: { attemptKey: { contains: (await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: queued } })).stripeKeyPrefix ?? "" }, release: null } });
      expect(reserved, "the live cancel reserved the refund it queued").toBeGreaterThan(0);
      expect(await runOne(queued)).toMatchObject({ kind: "ALREADY_POSTED", notes: [{ kind: "REFUND_STILL_OWED", cents: 10_000 }] });
      // The row closed with no refund marked: the same reservation is now one nothing answers.
      await prisma.paymentRecoveryOperation.updateMany({ where: { bookingId: queued }, data: { status: "SUCCEEDED", succeededAt: new Date() } });
      expect(await runOne(queued)).toMatchObject({ kind: "LEFT_OUT" });
    }, 60_000);
  });

  describe("a live booking cut, then part refunded, time passing between each step", () => {
    /** The live booking's figures, and that stripping it and running its history gives the same ones. */
    const rightBothWays = async (id: string, money: object, owedCents: number) => {
      const live = await runOne(id);
      expect(live, JSON.stringify(live)).toMatchObject({ kind: "ALREADY_POSTED", money });
      const noted = live.kind === "ALREADY_POSTED" ? live.notes.find((note) => note.kind === "REFUND_STILL_OWED")?.cents ?? 0 : -1;
      expect(noted).toBe(owedCents);
      const journal = await projection(prisma, id);
      await stripAllLines(prisma, id);
      const stripped = await look(id);
      expect(stripped.outcome, JSON.stringify(stripped.outcome)).toMatchObject({ kind: "READY", money });
      expect(stripped.journal.accounts).toEqual(journal.accounts);
    };
    const uncollected = (id: string) => prisma.memberMoneyEvent.count({ where: { eventKey: { startsWith: REFUND_UNCOLLECT_KEY_PREFIX }, journal: { is: { applications: { some: { sourceLine: { is: { bookingId: id } } } } } } } });

    it.each(["queued", "made"])("$200.00 by card, a guest off, $50.00 refunded: its refund %s", async (refund) => {
      const id = await paidByCard(`part-card-${refund}`);
      await removeGuest(id, `${id}-g2`);
      const edit = await prisma.bookingModification.findFirstOrThrow({ where: { bookingId: id } });
      await reserveQueuedRefund(id, { scope: "modification", id: edit.id });
      expect(await uncollected(id)).toBe(1);
      if (refund === "made") await makeQueuedRefund(id);
      await rightBothWays(id, { chargeCents: 10_000, receiptCents: 20_000, cardRefundCents: refund === "made" ? 5_000 : 0, leftOwingCents: -5_000 }, refund === "made" ? 0 : 5_000);
    }, 60_000);

    it("the same in cash, its $50.00 hand-back paid: a finished booking is not listed for good", async () => {
      const id = await paidInCash("part-cash");
      await removeGuest(id, `${id}-g2`);
      await payHandBack(id);
      expect(await uncollected(id)).toBe(1);
      await rightBothWays(id, { chargeCents: 10_000, receiptCents: 20_000, handBackCents: 5_000, leftOwingCents: -5_000 }, 0);
    }, 60_000);

    it("two guests off, the first $50.00 hand-back paid and the second still open", async () => {
      const id = await paidInCash("part-cash-twice", 3);
      for (const guest of ["g2", "g3"]) {
        await removeGuest(id, `${id}-${guest}`);
        if (guest === "g2") await payHandBack(id);
      }
      await rightBothWays(id, { chargeCents: 10_000, receiptCents: 30_000, handBackCents: 5_000, leftOwingCents: -10_000 }, 5_000);
    }, 60_000);

    it("the guest's $50.00 given back as account credit", async () => {
      const id = await paidByCard("part-to-credit");
      await removeGuest(id, `${id}-g2`, "credit");
      const live = await runOne(id);
      expect(live, JSON.stringify(live)).toMatchObject({ kind: "ALREADY_POSTED", money: { chargeCents: 10_000, receiptCents: 20_000 } });
    }, 60_000);

    it.each(["card", "cash"])("a guest off and refunded, then the rest cancelled, by %s", async (by) => {
      const id = by === "card" ? await paidByCard("part-then-cancelled-card") : await paidInCash("part-then-cancelled-cash");
      await removeGuest(id, `${id}-g2`);
      if (by === "card") {
        await reserveQueuedRefund(id, { scope: "modification", id: (await prisma.bookingModification.findFirstOrThrow({ where: { bookingId: id } })).id });
        await makeQueuedRefund(id);
      } else await payHandBack(id);
      await cancel(id);
      const live = await runOne(id);
      expect(live, JSON.stringify(live)).toMatchObject({ kind: "ALREADY_POSTED", money: { receiptCents: 20_000 } });
      await stripAllLines(prisma, id);
      const stripped = await runOne(id);
      if (live.kind !== "ALREADY_POSTED") return;
      expect(stripped, JSON.stringify(stripped)).toMatchObject({ kind: "READY", money: live.money });
    }, 60_000);

    it("a second collection made after the cut is explained by none of it", async () => {
      const id = await paidByCard("collected-again");
      await removeGuest(id, `${id}-g2`);
      const collection = await prisma.memberMoneyEvent.findFirstOrThrow({ where: { journal: { is: { applications: { some: { obligation: { is: { kind: "CHARGE" } }, sourceLine: { is: { bookingId: id } } } } } } }, select: { id: true } });
      expect(await runOne(id)).toMatchObject({ kind: "ALREADY_POSTED" });
      later();
      /** The same collection, as one recorded after the cut: the journal is append-only, so it is moved inside the trial's own rolled-back transaction. */
      const movedOn = new Proxy(prisma, { get: (target, key) => key !== "$transaction" ? Reflect.get(target, key) : (work: (tx: Prisma.TransactionClient) => Promise<unknown>, options: object) => prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.$executeRaw`UPDATE "MemberMoneyEvent" SET "recordedAt" = ${new Date()} WHERE id = ${collection.id}`;
        await tx.$executeRaw`SET LOCAL session_replication_role = origin`;
        return work(tx);
      }, options) }) as Client;
      expect(await runOne(id, movedOn)).toMatchObject({ kind: "LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS", gaps: expect.arrayContaining([expect.objectContaining({ identity: expect.stringContaining("OVER_COLLECTED"), ledgerCents: 0 })]) });
    }, 60_000);
  });

  describe("a booking that was never a sale", () => {
    /** Confirmed for $0.00 as the create door does it: its charge posted, and a paid event for nothing. */
    const confirmedForNothing = async (name: string, priceCents: number, creditCents: number, { paymentRow = true, standing = false } = {}) => {
      const id = named(name);
      const night = { priceCents: priceCents / 4, priceSource: "SOLD" as const };
      await createHistoryBooking(prisma, NAMES, id, { payment: null, guests: [[night, night], [night, night]] });
      if (creditCents > 0) {
        await prisma.memberCredit.create({ data: { memberId: NAMES.memberId, amountCents: creditCents, type: "ADMIN_ADJUSTMENT", description: `${PREFIX} opening balance` } });
        const { applyCreditToBooking } = await import("@/lib/member-credit");
        await prisma.$transaction((tx) => applyCreditToBooking(NAMES.memberId, creditCents, id, tx, CLUB_FORMAT_TEST));
      }
      await prisma.booking.update({ where: { id }, data: { status: "PAID" } });
      const { createZeroPriceConfirmationPayment } = await import("@/lib/booking-zero-price-payment");
      if (paymentRow) await prisma.$transaction((tx) => createZeroPriceConfirmationPayment(tx, { bookingId: id, creditAppliedCents: creditCents }));
      const { postStoredBookingConfirmationLedgerLines } = await import("@/lib/booking-ledger-confirmation-sync");
      const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
      const journal = await resolveBookingMoneyPostingContext();
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await postStoredBookingConfirmationLedgerLines(tx, id, journal);
      });
      await prisma.bookingEvent.create({ data: { bookingId: id, type: "MEMBER_PAID", amountCents: 0, occurredAt: new Date() } });
      if (!standing) await cancel(id, creditCents > 0 ? "credit" : "card");
      return id;
    };

    it.each([
      ["with its $0.00 payment row", { paymentRow: true }, { kind: "READY", money: { chargeCents: 0, leftOwingCents: 0 } }],
      ["with no payment row", { paymentRow: false }, { kind: "NOT_A_SALE", receivedCents: 0, givenBackCents: 0 }],
    ])("free, then cancelled, %s: $0.00 in the live journal, and never left out with its old lines gone", async (_name, options, stripped) => {
      const id = await confirmedForNothing(`free-${options.paymentRow}`, 0, 0, options);
      expect(await runOne(id)).toMatchObject({ kind: "ALREADY_POSTED", money: { chargeCents: 0, receiptCents: 0, leftOwingCents: 0 } });
      await stripAllLines(prisma, id);
      expect(await runOne(id)).toMatchObject(stripped);
    }, 60_000);

    it("free and still standing: its $0.00 charge, which has no money line to count it by, is said to be posted", async () => {
      const standing = await confirmedForNothing("free-standing", 0, 0, { standing: true });
      expect(await runOne(standing)).toMatchObject({ kind: "ALREADY_POSTED", money: { chargeCents: 0 } });
      await stripAllLines(prisma, standing);
      expect(await runOne(standing)).toMatchObject({ kind: "READY", money: { chargeCents: 0 } });
    }, 60_000);

    it("account credit paid all of it: the same $0.00 event, and a sale", async () => {
      const id = await confirmedForNothing("all-credit", 20_000, 20_000);
      await stripAllLines(prisma, id);
      const outcome = await runOne(id);
      expect(outcome, JSON.stringify(outcome)).not.toMatchObject({ kind: "NOT_A_SALE" });
      // Given back whole by a full-refund tier, the event is all that says so.
      await prisma.memberCredit.updateMany({ where: { restoredFromBookingId: id }, data: { amountCents: 20_000 } });
      expect(await runOne(id)).not.toMatchObject({ kind: "NOT_A_SALE" });
    }, 60_000);

    it("marked paid by mistake, taken back, then paid: right as the live journal holds it", async () => {
      const id = await paidInCash("mistake-then-paid");
      const { markBookingPaymentManuallySettled, reverseManualBookingPayment } = await import("@/lib/payment-reconciliation");
      later();
      await reverseManualBookingPayment({ bookingId: id, actingAdminMemberId: NAMES.officerId, note: "wrong booking" });
      // The live journal keeps the charge, so while it waits it reads as still owed.
      expect(await runOne(id)).toMatchObject({ kind: "ALREADY_POSTED", money: { chargeCents: 20_000, receiptCents: 0 }, notes: [{ kind: "STILL_OWED", cents: 20_000 }] });
      later();
      await markBookingPaymentManuallySettled({ bookingId: id, actingAdminMemberId: NAMES.officerId, note: "cash", expectedAmountCents: 20_000, notifyMember: false, format: CLUB_FORMAT_TEST });
      const live = await runOne(id);
      expect(live, JSON.stringify(live)).toMatchObject({ kind: "ALREADY_POSTED", money: { chargeCents: 20_000, receiptCents: 20_000, leftOwingCents: 0 } });
      await stripAllLines(prisma, id);
      expect(await runOne(id)).toMatchObject({ kind: "READY", money: { chargeCents: 20_000, receiptCents: 20_000, leftOwingCents: 0 }, notes: [] });
    }, 60_000);

    it.each(["waiting for its transfer", "cancelled since"])("marked paid by mistake and taken back, %s: no sale, and what it is asked for is said", async (state) => {
      const id = await paidInCash(state === "cancelled since" ? "mistake-cancelled" : "mistake-waiting");
      later();
      const { reverseManualBookingPayment } = await import("@/lib/payment-reconciliation");
      await reverseManualBookingPayment({ bookingId: id, actingAdminMemberId: NAMES.officerId, note: "wrong booking" });
      if (state === "cancelled since") await cancel(id);
      await stripAllLines(prisma, id);
      const outcome = await runOne(id);
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "NOT_A_SALE", receivedCents: 0, givenBackCents: 0, awaitingCents: state === "cancelled since" ? 0 : 20_000 });
    }, 60_000);
  });

  describe("a sale the old ledger cannot confirm is never called one that was not", () => {
    it.each(["still to send", "made"])("paid and cancelled before the app kept events, its old lines gone, its card refund %s: no day for it, and its dollars are in the total", async (refund) => {
      const id = refund === "made" ? await cancelledAndRefunded("no-events-made") : await paidByCard("no-events-owed");
      if (refund !== "made") await cancel(id);
      await stripAllLines(prisma, id);
      await prisma.bookingEvent.deleteMany({ where: { bookingId: id } });
      const trialRun = await run([id]);
      expect(trialRun.outcomes).toMatchObject([{ kind: "LEFT_OUT", reason: "DATE_UNKNOWN", figures: { receivedCents: 20_000 } }]);
      const { trialNeedsAttention, trialTotals } = await import("@/lib/member-money-back-post-report");
      expect(trialNeedsAttention(trialRun)).toBe(true);
      expect(trialTotals(trialRun.outcomes).leftOutMoney.receivedCents).toBe(20_000);
    }, 60_000);

    it("paid by card, refunded in full in Stripe, then cancelled, its old lines gone: a sale with no charge on record", async () => {
      const id = await paidByCard("refunded-then-cancelled");
      const capture = await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: `${id}-payment` }, select: { id: true } });
      const { recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions");
      await recordStripeRefundsAgainstTransaction({ paymentId: `${id}-payment`, paymentTransactionId: capture.id, store: prisma, refunds: [{ id: `re_${id}`, amount: 20_000, currency: "nzd", status: "succeeded", created: null }] });
      await cancel(id);
      expect(await prisma.bookingEvent.count({ where: { bookingId: id, type: "MEMBER_PAID" } })).toBe(1);
      await stripAllLines(prisma, id);
      expect(await runOne(id)).toMatchObject({ kind: "LEFT_OUT", reason: "SALE_WITHOUT_CHARGE", figures: { receivedCents: 20_000, refundedCents: 20_000 } });
    }, 60_000);
  });

  describe("each event on the day its own record says", () => {
    const MARCH = new Date("2026-03-10T00:00:00.000Z");
    const APRIL = new Date("2026-04-15T00:00:00.000Z");
    const MAY = new Date("2026-05-20T00:00:00.000Z");
    let id: string;

    beforeAll(async () => {
      const today = new Date();
      id = named("three-months");
      vi.setSystemTime(MARCH);
      await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "INTERNET_BANKING" } });
      const { markBookingPaymentManuallySettled } = await import("@/lib/payment-reconciliation");
      await markBookingPaymentManuallySettled({ bookingId: id, actingAdminMemberId: NAMES.officerId, note: "cash", expectedAmountCents: 20_000, notifyMember: false, format: CLUB_FORMAT_TEST });
      vi.setSystemTime(APRIL);
      await postHistoryEdit(prisma, NAMES, id, `${id}-edit`, { removeGuestId: `${id}-g2`, changeFeeCents: 1_500 });
      vi.setSystemTime(MAY);
      await cancel(id);
      vi.setSystemTime(today);
      await releaseBookingJournalForTeardown(prisma, [id]);
    }, 60_000);

    const months = (days: [string, string][]) => Object.fromEntries(days.map(([key, day]) => [key.split(/[:|]/).slice(0, key.startsWith("refund-obligation") ? 2 : 1).join("|"), day.slice(0, 7)]));

    it.each(["kept", "stripped"])("confirmed in March, edited in April and cancelled in May, its old lines %s: each event in its own month", async (lines) => {
      if (lines === "stripped") await stripAllLines(prisma, id);
      const { outcome, journal } = await look(id);
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "READY" });
      expect(months(journal.days)).toMatchObject({ "booking-charge": "2026-03", receipt: "2026-03", "back-post": "2026-04", cancellation: "2026-05", "refund-obligation|hand-back": "2026-05" });
      expect(journal.days.filter(([, day]) => !["2026-03", "2026-04", "2026-05"].includes(day.slice(0, 7)))).toEqual([]);
    }, 60_000);

    it("booked in March by bank transfer, its payment row written then, and paid in April: the money is April's", async () => {
      const today = new Date();
      const late = named("paid-later");
      vi.setSystemTime(MARCH);
      await createHistoryBooking(prisma, NAMES, late, { payment: { amountCents: 20_000, source: "INTERNET_BANKING", xeroInvoiceId: `${late}-invoice` } });
      await prisma.paymentTransaction.create({ data: { paymentId: `${late}-payment`, source: "INTERNET_BANKING", kind: "PRIMARY", status: "PENDING", amountCents: 20_000, reason: "internet_banking_booking_payment" } });
      vi.setSystemTime(APRIL);
      const { syncInternetBankingPaymentsForPaidInvoice } = await import("@/lib/xero-inbound/invoice-paid-effects");
      await syncInternetBankingPaymentsForPaidInvoice({ invoiceID: `${late}-invoice`, invoiceNumber: `INV-${late}`, status: "PAID", amountPaid: 200, payments: [{ paymentID: `${late}-xpay`, amount: 200 }] } as never, [`${late}-payment`], CLUB_FORMAT_TEST);
      vi.setSystemTime(today);
      expect(await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: `${late}-payment` } })).toMatchObject({ status: "SUCCEEDED", createdAt: MARCH });
      await stripAllLines(prisma, late);
      const { outcome, journal } = await look(late);
      expect(outcome).toMatchObject({ kind: "READY", notes: [{ kind: "DAY_NOT_PROVED", cents: 20_000 }] });
      expect(months(journal.days)).toMatchObject({ "booking-charge": "2026-04", receipt: "2026-04" });
    }, 60_000);

    it("with no confirming event the charge takes the day of the first money, and with no money the day it was made", async () => {
      const undated = await paidByCard("no-event");
      await stripAllLines(prisma, undated); // dates its booking to 2020
      await prisma.bookingEvent.deleteMany({ where: { bookingId: undated } });
      await prisma.paymentTransaction.updateMany({ where: { payment: { bookingId: undated } }, data: { createdAt: MARCH } });
      const chargeDay = async () => (await look(undated)).journal.days.find(([key]) => key.startsWith("booking-charge"))?.[1];
      expect(await chargeDay()).toBe(MARCH.toISOString());
      // Stripe's own record of the charge is the better day.
      await prisma.stripeBalanceTransactionEvidence.create({ data: { id: `txn_${undated}`, type: "charge", reportingCategory: "charge", amountCents: 20_000, feeCents: 0, netCents: 20_000, currency: "nzd",
        feeDetails: [], sourceId: `ch_${undated}`, paymentIntentId: `pi_${undated}`, stripeCreatedAt: APRIL } });
      expect(await chargeDay()).toBe(APRIL.toISOString());
      await prisma.stripeBalanceTransactionEvidence.deleteMany({ where: { id: `txn_${undated}` } });
      await prisma.paymentTransaction.updateMany({ where: { payment: { bookingId: undated } }, data: { status: "FAILED" } });
      const dates = await import("@/lib/member-money-back-post-dates");
      expect((await prisma.$transaction((tx) => dates.readBookingChargeDates(tx, undated))).charge.toISOString()).toBe("2020-01-01T00:00:00.000Z");
    }, 60_000);

    it("a cancellation no event dates is left out, never dated by the run", async () => {
      const cancelled = await paidByCard("undated-cancel");
      await cancel(cancelled);
      await releaseBookingJournalForTeardown(prisma, [cancelled]);
      await prisma.bookingEvent.deleteMany({ where: { bookingId: cancelled, type: "CANCELLED" } });
      expect(await runOne(cancelled)).toMatchObject({ kind: "LEFT_OUT", reason: "DATE_UNKNOWN", detail: "no event says when the booking was cancelled" });
    }, 60_000);
  });

  describe("what it lists, and never guesses", () => {
    it("one Stripe charge named as both charges, and one recorded on another booking, each under its own reason", async () => {
      const twice = await paidByCard("named-twice");
      await stripAllLines(prisma, twice);
      await prisma.paymentTransaction.deleteMany({ where: { payment: { bookingId: twice } } });
      const extra = { additionalPaymentIntentId: `pi_${twice}`, additionalAmountCents: 500, additionalPaymentStatus: "SUCCEEDED" };
      await prisma.payment.update({ where: { bookingId: twice }, data: extra });
      expect(await runOne(twice)).toMatchObject({ kind: "LEFT_OUT", reason: "ONE_CHARGE_NAMED_TWICE", detail: expect.stringContaining(`pi_${twice}`), figures: { priceCents: 20_000, payment: { cents: 20_000 } } });
      await prisma.payment.update({ where: { bookingId: twice }, data: { additionalPaymentIntentId: null, additionalAmountCents: 0, additionalPaymentStatus: null } });
      expect(await runOne(twice)).toMatchObject({ kind: "READY" });

      const elsewhere = named("charge-elsewhere");
      await createHistoryBooking(prisma, NAMES, elsewhere, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${elsewhere}` } });
      await settleHistoryByCard(elsewhere, 20_000);
      await stripAllLines(prisma, elsewhere);
      const { id: rowId } = await prisma.paymentTransaction.findFirstOrThrow({ where: { payment: { bookingId: elsewhere } } });
      await prisma.paymentTransaction.update({ where: { id: rowId }, data: { paymentId: `${twice}-payment` } });
      expect(await runOne(elsewhere)).toMatchObject({ kind: "LEFT_OUT", reason: "CHARGE_ON_ANOTHER_PAYMENT", detail: expect.stringContaining(`${twice}-payment`) });
      await prisma.paymentTransaction.update({ where: { id: rowId }, data: { paymentId: `${elsewhere}-payment` } });
      expect(await runOne(elsewhere)).toMatchObject({ kind: "READY" });
    }, 60_000);

    it("a voided bank refund note nobody answered leaves the booking out whole; an answered one does not (D2)", async () => {
      const id = built["cash-cancel-handback"];
      await stripAllLines(prisma, id);
      expect(await runOne(id)).toMatchObject({ kind: "READY" });
      const link = await prisma.xeroObjectLink.create({ data: { localModel: "Payment", localId: `${id}-payment`, xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${id}-note`, role: "REFUND_CREDIT_NOTE", active: false, metadata: { status: "VOIDED" } } });
      expect(await runOne(id)).toMatchObject({ kind: "LEFT_OUT", reason: "HAND_BACK_QUESTION", detail: expect.stringContaining(`${id}-note`) });
      await prisma.xeroObjectLink.update({ where: { id: link.id }, data: { metadata: { status: "VOIDED", [BANK_REFUND_VOID_MARKER_KEY]: { outcome: "answered", at: "2026-06-01T00:00:00.000Z" } } } });
      expect(await runOne(id)).toMatchObject({ kind: "READY" });
      await prisma.xeroObjectLink.delete({ where: { id: link.id } });
    }, 60_000);

    it("a refund only the total remembers, and a night with no price, keep the back-post's own reasons with both figures", async () => {
      const legacy = named("unproven-refund");
      await createLegacyRefundedCancellation(prisma, NAMES, legacy);
      expect(await runOne(legacy)).toMatchObject({ kind: "LEFT_OUT", reason: "LEGACY_REFUND_UNPROVEN", gaps: [{ columnCents: 10_000, ledgerCents: 0, deltaCents: 10_000 }] });
      const unpriced = await paidByCard("unpriced");
      await parkHistoryStrand(prisma, NAMES, unpriced, `${unpriced}-g2`);
      await stripAllLines(prisma, unpriced);
      expect(await runOne(unpriced)).toMatchObject({ kind: "LEFT_OUT", reason: "UNPRICED_NIGHT", figures: { priceCents: 20_000 } });
      const short = await paidByCard("does-not-add-up");
      await stripAllLines(prisma, short);
      await prisma.bookingGuestNight.updateMany({ where: { bookingGuestId: `${short}-g2` }, data: { priceCents: 4_000 } });
      expect(await runOne(short)).toMatchObject({ kind: "LEFT_OUT", reason: "CONFIRMATION_DOES_NOT_RECONCILE", gaps: [{ columnCents: 20_000, ledgerCents: 18_000, deltaCents: 2_000 }] });
    }, 60_000);

    it("a booking never confirmed is no sale, and says what its bank transfer is still asked for", async () => {
      const id = named("never-confirmed");
      await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "INTERNET_BANKING" } });
      expect(await runOne(id)).toEqual({ kind: "NOT_A_SALE", bookingId: id, receivedCents: 0, givenBackCents: 0, awaitingCents: 20_000, acknowledgementsGone: [] });
    }, 60_000);
  });

  it("the journal's own checks run before the rollback: a broken entry is refused with them, and reads as ready without", async () => {
    const id = await paidByCard("broken-entry");
    await stripAllLines(prisma, id);
    await paidByCard("journal-has-an-event"); // the broken event is copied from one
    /** The trial's client, each transaction left with an event that has no journal just before the checks would run. */
    const breaking = (checks: "run" | "skipped"): Client => new Proxy(prisma, { get: (target, key) => key !== "$transaction" ? Reflect.get(target, key)
      : (work: (tx: Prisma.TransactionClient) => Promise<unknown>, options: object) => prisma.$transaction((tx) => work(new Proxy(tx, { get: (inner, name) => name !== "$executeRaw" ? Reflect.get(inner, name)
        : async (sql: TemplateStringsArray, ...values: unknown[]) => {
          if (!sql.join("").includes("SET CONSTRAINTS ALL IMMEDIATE")) return inner.$executeRaw(sql, ...values);
          await inner.$executeRaw`INSERT INTO "MemberMoneyEvent" SELECT (jsonb_populate_record(null::"MemberMoneyEvent", to_jsonb(e) || '{"id":"broken","eventKey":"broken"}')).* FROM "MemberMoneyEvent" e LIMIT 1`;
          return checks === "run" ? inner.$executeRaw(sql, ...values) : 0;
        } })), options) }) as Client;
    expect(await runOne(id, breaking("skipped"))).toMatchObject({ kind: "READY" });
    expect(await runOne(id, breaking("run"))).toMatchObject({ kind: "LEFT_OUT", reason: "JOURNAL_REFUSED", figures: { priceCents: 20_000 } });
  }, 60_000);

  it("two runs over every booking give one report, try a paid group once and whole, and leave every table as it was", async () => {
    for (const id of Object.values(built)) await stripAllLines(prisma, id);
    const group = groupHistory(PREFIX, "paid", "STRIPE", 2);
    await createGroupHistory(prisma, NAMES, group);
    await settleGroupHistory(group);
    const sequences = () => prisma.$queryRaw<Array<{ name: string; at: bigint | null }>>`SELECT sequencename AS name, last_value AS at FROM pg_sequences ORDER BY 1`;
    const [before, sequencesBefore] = [await tableContentHashes(prisma), await sequences()];
    const whole = () => trial.runMemberMoneyTrial({ client: prisma, pauseMs: 0 });
    const [first, second] = [await whole(), await whole()];
    expect({ ...second, locks: [] }).toEqual({ ...first, locks: [] });
    expect(first.outcomes.filter(isGroupOutcome)).toMatchObject([{ kind: "GROUP_ALREADY_POSTED", settlementId: group.settlement, organiserBookingId: group.organiser, payments: [{ cents: 9_000, by: "card", which: "current" }], joiners: group.children.map((bookingId) => ({ bookingId })) }]);
    expect(first.outcomes.some((outcome) => "bookingId" in outcome && group.children.includes(outcome.bookingId))).toBe(false);
    expect(first.outcomes.filter((outcome) => outcome.kind === "READY").length).toBeGreaterThanOrEqual(HISTORIES.length);
    expect(await tableContentHashes(prisma)).toEqual(before);
    const moved = (await sequences()).filter(({ name, at }) => sequencesBefore.find((sequence) => sequence.name === name)?.at !== at).map(({ name }) => name);
    expect(moved.filter((name) => name !== "PaymentTransaction_insertionSeq_seq")).toEqual([]);
    const limited = await trial.runMemberMoneyTrial({ client: prisma, limit: 2, pauseMs: 0 });
    // The first two subjects, the second a booking with account credit: with it come its member's own line and the bookings that credit touched.
    expect(first.outcomes).toEqual(expect.arrayContaining(limited.outcomes));
    expect(limited.outcomes.slice(0, 2)).toEqual(first.outcomes.slice(0, 2));
    expect(limited.outcomes.length).toBeLessThan(first.outcomes.length);
  }, 180_000);

  describe("beside a live writer on the same booking", () => {
    it.each([1, 2])("a live card refund (run %i) is recorded once, and the trial saves nothing", async (attempt) => {
      const id = await paidByCard(`race-refund-${attempt}`);
      await stripAllLines(prisma, id);
      const capture = await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: `${id}-payment` }, select: { id: true } });
      const { recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions");
      const [outcome] = await Promise.all([runOne(id), recordStripeRefundsAgainstTransaction({ paymentId: `${id}-payment`, paymentTransactionId: capture.id, store: prisma,
        refunds: [{ id: `re_${id}`, amount: 4_000, currency: "nzd", status: "succeeded", created: null }] })]);
      // Whichever went first, the trial saw the booking whole: before the refund, or after it.
      expect(outcome).toMatchObject({ kind: "READY" });
      expect([0, 4_000]).toContain(outcome!.kind === "READY" ? outcome!.money.cardRefundCents : -1);
      expect(await prisma.memberMoneyLine.count({ where: { bookingId: id } })).toBe(0);
      expect(await prisma.paymentRefund.count({ where: { paymentId: `${id}-payment` } })).toBe(1);
      expect(await runOne(id)).toMatchObject({ kind: "READY", money: { cardRefundCents: 4_000 } });
    }, 60_000);

    it.each([1, 2])("a live cancel (run %i) goes through, and the trial sees the booking before it or after it", async (attempt) => {
      const id = await paidByCard(`race-cancel-${attempt}`);
      await stripAllLines(prisma, id);
      const [outcome] = await Promise.all([runOne(id), cancel(id)]);
      expect(outcome).toMatchObject({ kind: "READY" });
      expect([20_000, 10_000]).toContain(outcome!.kind === "READY" ? outcome!.money.chargeCents : -1);
      expect(await prisma.memberMoneyLine.count({ where: { bookingId: id } })).toBe(0);
      expect(await runOne(id)).toMatchObject({ kind: "READY", money: { chargeCents: 10_000 } });
    }, 60_000);

    it("a booking another writer holds past the wait limit is listed to run again, then is ready", async () => {
      const id = await paidByCard("race-held");
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      let taken: () => void = () => undefined;
      const locked = new Promise<void>((resolve) => (taken = resolve));
      const holder = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "Payment" WHERE "bookingId" = ${id} FOR UPDATE`;
        taken();
        await held;
      }, { timeout: 60_000 });
      await locked;
      expect(await runOne(id)).toMatchObject({ kind: "LEFT_OUT", reason: "LOCK_TIMEOUT" });
      release();
      await holder;
      expect(await runOne(id)).toMatchObject({ kind: "ALREADY_POSTED" });
    }, 60_000);
  });
});

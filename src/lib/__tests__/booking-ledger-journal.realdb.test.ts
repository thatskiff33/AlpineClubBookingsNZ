/**
 * Ledger M3b (#4627) against real PostgreSQL: the booking doors post their
 * legacy lines into the member-money journal, once, in the same transaction.
 *
 * Bookings are made and confirmed by the real writers the back-post proof uses
 * (`booking-ledger-history.ts`: the card settle, the edit chokepoint), then
 * cancelled through the cancellation chokepoint under `lock(1)` as every cancel
 * path is. Member merge is the real `executeMemberMerge`. A merge that arrives
 * while a settle still holds the booking row waits on that settle's own backend
 * (`arrivingWhilePaused`, #4869), not on a count of every lock waiter. The judge
 * is the database's own deferred checks at each commit, and then the census's
 * JOURNAL comparison over what was posted.
 *
 * Ordinary Vitest runs skip the file; CI's real-PostgreSQL job runs it against
 * the guarded loopback race database. It cleans its own namespaced rows,
 * releasing the immutable journal rows through the teardown support.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from "vitest";

import type { BookingJournalContext } from "@/lib/member-money/doors";
import type { BookingPriceRebase } from "@/lib/booking-review-price-rebase";

import {
  cleanHistories,
  createHistoryBooking,
  historyNames,
  postHistoryEdit,
  seedHistoryFixtures,
  settleHistoryByCard,
} from "./support/booking-ledger-history";
import { realElapsedMs } from "./helpers/clock";
import { memberMoneyTestContext } from "./support/member-money-fixtures";
import { arrivingWhilePaused, clearPauses, expectFulfilled, pauseIn, previewMerge } from "./support/member-merge-race";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-4627-";
const names = historyNames(PREFIX);
const LOSER = `${PREFIX}loser`;
const MASTER = `${PREFIX}master`;
/** Member merge is a Full Admin's (`actorIsFullAdmin`). */
const ADMIN = `${PREFIX}admin`;
const ORGANISATION = `${PREFIX}school`;
/** The context a door resolves before its transaction; the chokepoints this suite drives take it as a value. */
const JOURNAL = memberMoneyTestContext();
/** Two guests, two nights each, at 50.00: what `createHistoryBooking` makes. */
const PRICE = 20_000;

let prisma: PrismaClient;
let confirmationSync: typeof import("@/lib/booking-ledger-confirmation-sync");
let cancellationSync: typeof import("@/lib/booking-ledger-cancellation-sync");
let doors: typeof import("@/lib/member-money/doors");
let census: typeof import("@/lib/booking-ledger-projection-census-store");
let merge: typeof import("@/lib/member-merge");
let lodgeLock: typeof import("@/lib/lodge-capacity-lock");
let modificationSync: typeof import("@/lib/booking-ledger-modification-sync");
let moneyKeys: typeof import("@/lib/member-money")["memberMoneyEventKeys"];
let sequence = 0;

async function newBooking(owner: { memberId?: string; organisationId?: string } = {}): Promise<string> {
  const id = `${PREFIX}b${++sequence}`;
  await createHistoryBooking(prisma, names, id, { payment: { amountCents: PRICE, source: "STRIPE", intent: `pi_${id}` } });
  if (owner.memberId || owner.organisationId) {
    await prisma.booking.update({ where: { id }, data: { memberId: owner.memberId ?? null, organisationId: owner.organisationId ?? null } });
  }
  return id;
}

/**
 * Where the merge-against-settle case stops the settle: the charge is posted and
 * this transaction still holds the booking row. Unarmed, `pauseIn` does nothing,
 * so the other settles in this file run straight through.
 */
const SETTLE_PAUSE = "ledger-settle";

/** A settle as the settle body runs one: lock(1), the lodge key, a status-guarded PAID claim, then the confirmation poster. */
async function settleDoor(bookingId: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lodgeLock.acquireLodgeCapacityLock(tx, names.lodgeId);
    const claimed = await tx.booking.updateMany({ where: { id: bookingId, status: "PAYMENT_PENDING" }, data: { status: "PAID" } });
    if (claimed.count === 0) return false;
    await confirmationSync.postStoredBookingConfirmationLedgerLines(tx, bookingId, JOURNAL);
    await pauseIn(SETTLE_PAUSE, tx);
    return true;
  }, { maxWait: 30_000, timeout: 60_000 });
}

/** A cancel as every cancel path runs one: lock(1), a status-guarded claim, then the cancellation poster. */
async function cancelDoor(bookingId: string, keptCents = 0, journal: BookingJournalContext = JOURNAL): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const claimed = await tx.booking.updateMany({ where: { id: bookingId, status: { not: "CANCELLED" } }, data: { status: "CANCELLED" } });
    if (claimed.count === 0) return false;
    await cancellationSync.postCancellationLedgerLines({
      store: tx, journal, bookingId, lodgeId: names.lodgeId, keptCents, site: "race-4627",
    });
    return true;
  }, { maxWait: 30_000, timeout: 60_000 });
}

async function journalEvents(bookingId: string) {
  return prisma.memberMoneyEvent.findMany({
    where: { journal: { lines: { some: { bookingId } } } },
    orderBy: { recordedAt: "asc" },
    select: { eventKey: true, kind: true },
  });
}

/** Signed receivable per debtor on the booking (Dr positive). */
async function receivable(bookingId: string): Promise<Record<string, number>> {
  const legs = await prisma.memberMoneyLine.findMany({
    where: { bookingId, account: "MEMBER_RECEIVABLE" },
    select: { side: true, amountCents: true, memberId: true, organisationId: true },
  });
  const out: Record<string, number> = {};
  for (const leg of legs) {
    const who = leg.memberId ?? leg.organisationId ?? "?";
    out[who] = (out[who] ?? 0) + (leg.side === "DEBIT" ? leg.amountCents : -leg.amountCents);
  }
  return out;
}

/** A phase with no figure reads "not finished": it had not completed, or never began, so a stall shows which step it was in (#5350). */
function describeSettlePhases(phases: { startMs?: number; lockWaitMs?: number; bodyMs?: number }, totalMs: number): string {
  const ms = (value: number | undefined) => (value === undefined ? "not finished" : `${Math.round(value)} ms`);
  return `start ${ms(phases.startMs)}; wait for lock(1) ${ms(phases.lockWaitMs)}; body ${ms(phases.bodyMs)}; total ${Math.round(totalMs)} ms`;
}

/**
 * Every other backend holding `pg_advisory_xact_lock(1)` in this database
 * right now, for a failure message only (#5350): pid, application name, state,
 * how long its transaction has been open and the start of its current query.
 * Advisory locks are per database, so a lock(1) held in another database on
 * the same server is left out. It never throws, so a diagnostic read cannot
 * change the test's verdict.
 */
async function lock1HoldersOtherThan(pid: number): Promise<string> {
  try {
    const rows = await prisma.$queryRaw<{ pid: number; application_name: string; state: string | null; xact_ms: number | null; query: string }[]>`
      SELECT a.pid, a.application_name, a.state,
        (extract(epoch FROM clock_timestamp() - a.xact_start) * 1000)::float8 AS xact_ms,
        left(a.query, 200) AS query
      FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'advisory' AND l.classid = 0 AND l.objid = 1 AND l.objsubid = 1
        AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND l.granted AND l.pid <> ${pid}`;
    if (rows.length === 0) return "none";
    return rows.map((row) => `pid ${row.pid} (${row.application_name || "no application_name"}, ${row.state ?? "no state"}, `
      + `transaction open ${row.xact_ms === null ? "?" : Math.round(row.xact_ms)} ms): ${row.query}`).join("; ");
  } catch (error) {
    return `could not read pg_locks: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * M4b (#4516): the card settle's receipt, posted once in the settle's transaction beside the capture. Its cash
 * debit is the full capture, its credit lands on the owner's receivable (so `receivable` nets it), and the settle
 * collects it on the charge. Cash already received stays credited until M4c's refund posts the money back.
 */
async function cardReceipt(bookingId: string) {
  const receipts = await prisma.memberMoneyEvent.findMany({ where: { eventKey: moneyKeys.capture(`pi_${bookingId}`) }, select: { kind: true } });
  const cash = await prisma.memberMoneyLine.aggregate({ where: { bookingId, account: "STRIPE_CLEARING", side: "DEBIT" }, _sum: { amountCents: true } });
  const collected = await prisma.memberMoneyApplication.aggregate({
    where: { journal: { event: { eventKey: moneyKeys.collect(moneyKeys.capture(`pi_${bookingId}`)) } } }, _sum: { amountCents: true } });
  return { receipts: receipts.map((r) => r.kind), cashCents: cash._sum.amountCents ?? 0, collectedCents: collected._sum.amountCents ?? 0 };
}
const SETTLED_RECEIPT = { receipts: ["RECEIPT"], cashCents: PRICE, collectedCents: PRICE };

/** The census's JOURNAL result and any unbridged line for one booking, from the census's own row read. */
async function judged(bookingId: string) {
  const row = await census.readBookingLedgerCensusRow(prisma, bookingId);
  const evaluation = census.evaluateWithJournal(row!);
  return {
    journal: evaluation.identities.find((identity) => identity.identity === "JOURNAL")!,
    unbridged: evaluation.integrity.filter((finding) => finding.kind === "UNBRIDGED_CHARGE_LINE"),
  };
}

async function expectAgreed(bookingId: string) {
  const { journal, unbridged } = await judged(bookingId);
  expect(journal.status, `JOURNAL on ${bookingId}: ${JSON.stringify(journal)}`).toBe("AGREE");
  expect(unbridged).toEqual([]);
}

(RUN ? describe : describe.skip)("booking doors post into the member-money journal — real PostgreSQL (#4627)", { timeout: 180_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Booking ledger journal");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    confirmationSync = await import("@/lib/booking-ledger-confirmation-sync");
    cancellationSync = await import("@/lib/booking-ledger-cancellation-sync");
    doors = await import("@/lib/member-money/doors");
    census = await import("@/lib/booking-ledger-projection-census-store");
    merge = await import("@/lib/member-merge");
    lodgeLock = await import("@/lib/lodge-capacity-lock");
    modificationSync = await import("@/lib/booking-ledger-modification-sync");
    ({ memberMoneyEventKeys: moneyKeys } = await import("@/lib/member-money"));
    await cleanup();
    await seedHistoryFixtures(prisma, PREFIX);
    for (const id of [LOSER, MASTER]) {
      await prisma.member.create({
        data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Merge", lastName: id === LOSER ? "Duplicate" : "Survivor", ageTier: "ADULT" },
      });
    }
    await prisma.member.create({
      data: {
        id: ADMIN, email: `${ADMIN}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Merge", lastName: "Admin",
        ageTier: "ADULT", role: "ADMIN", canLogin: true, accessRoles: { create: { role: "ADMIN" } },
      },
    });
    await prisma.organisation.create({ data: { id: ORGANISATION, name: "Race 4627 School" } });
  }, 120_000);

  async function cleanup() {
    await cleanHistories(prisma, PREFIX);
    await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: { in: [LOSER, MASTER, ADMIN] } }, { actorMemberId: ADMIN }, { targetId: { in: [LOSER, MASTER] } }] } });
    await prisma.memberAccessRole.deleteMany({ where: { memberId: ADMIN } });
    await prisma.member.deleteMany({ where: { id: { in: [LOSER, MASTER, ADMIN] } } });
    await prisma.organisation.deleteMany({ where: { id: ORGANISATION } });
    await prisma.clubTaxSettings.deleteMany({});
    await prisma.clubFormatSettings.deleteMany({ where: { currencyCode: "JPY" } });
  }

  afterAll(async () => {
    clearPauses();
    if (prisma) await cleanup();
  }, 120_000);

  it("R01: the real card settle posts its lines once, each bridged, as one CHARGE batch the census agrees with", async () => {
    const id = await newBooking();
    await settleHistoryByCard(id, PRICE);
    // The settle's capture receipt posts in the same transaction (M4b, #4516); both are recorded at its commit instant.
    const events = await journalEvents(id);
    expect(events.sort((a, b) => a.eventKey.localeCompare(b.eventKey))).toEqual([
      { eventKey: `booking-charge:${id}`, kind: "CHARGE" }, { eventKey: `capture:pi_${id}`, kind: "RECEIPT" }]);
    expect(await cardReceipt(id)).toEqual(SETTLED_RECEIPT);
    const legacy = await prisma.bookingLedgerLine.findMany({ where: { bookingId: id, side: "CHARGE" }, select: { id: true, memberMoneySourceLink: { select: { id: true } } } });
    expect(legacy).toHaveLength(4);
    expect(legacy.every((line) => line.memberMoneySourceLink !== null)).toBe(true);
    // The charge's debit less the receipt's credit for the same full capture: paid in full.
    expect(await receivable(id)).toEqual({ [names.memberId]: 0 });
    const revenue = await prisma.memberMoneyLine.findMany({ where: { bookingId: id, account: "BOOKING_REVENUE" }, select: { side: true, grossCents: true, chargeIdentity: true } });
    expect(revenue).toEqual([{ side: "CREDIT", grossCents: PRICE, chargeIdentity: `booking:${id}:charge` }]);
    await expectAgreed(id);

    // A retry of the confirmation, and of the journal call itself, posts nothing more.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await confirmationSync.postStoredBookingConfirmationLedgerLines(tx, id, JOURNAL);
      expect(await doors.postBookingLedgerJournal(tx, JOURNAL, {
        bookingId: id, lodgeId: names.lodgeId, event: { kind: "confirmation" },
        postingKeys: (await tx.bookingLedgerLine.findMany({ where: { bookingId: id }, select: { postingKey: true } })).map((line) => line.postingKey!),
      })).toBeNull();
    });
    expect(await journalEvents(id)).toHaveLength(2); // R01 and its receipt
    expect(await cardReceipt(id)).toEqual(SETTLED_RECEIPT);
  });

  it("R02/R03 then R04: an edit with a change fee and the cancellation correct whole components, once each", async () => {
    const id = await newBooking();
    await settleHistoryByCard(id, PRICE);
    await postHistoryEdit(prisma, names, id, `${id}-edit`, { removeGuestId: `${id}-g2`, changeFeeCents: 2_500 });
    expect((await journalEvents(id)).map((event) => event.eventKey).sort()).toEqual([`booking-charge:${id}`, `capture:pi_${id}`, `modification:${id}-edit`]);
    // The edit's new charge less the settle's receipt (M4b): the member is in credit by what the edit took off.
    expect(await receivable(id)).toEqual({ [names.memberId]: PRICE - 10_000 + 2_500 - PRICE });
    await expectAgreed(id);

    // Kept below the change fee: the fee is reversed too, and what is kept becomes the cancellation fee.
    expect(await cancelDoor(id, 1_000)).toBe(true);
    expect((await journalEvents(id)).map((event) => event.eventKey)).toContain(`cancellation:${id}:0`);
    // What is kept less the receipt (M4b): the rest of the cash stays credited until M4c's refund posts it back.
    expect(await receivable(id)).toEqual({ [names.memberId]: 1_000 - PRICE });
    await expectAgreed(id);

    // The cancellation replayed (its lines are already posted) posts nothing more.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await cancellationSync.postCancellationLedgerLines({ store: tx, journal: JOURNAL, bookingId: id, lodgeId: names.lodgeId, keptCents: 1_000, site: "race-4627" });
    });
    expect(await journalEvents(id)).toHaveLength(4); // R01, its receipt, R02/R03 and R04
    expect(await cardReceipt(id)).toEqual(SETTLED_RECEIPT);
    await expectAgreed(id);
  });

  it("a booking confirmed before M3b posts nothing at its later edits: M9 back-posts it whole", async () => {
    const id = await newBooking();
    await settleHistoryByCard(id, PRICE);
    const { releaseBookingJournalForTeardown } = await import("./support/booking-financial-history-teardown");
    await releaseBookingJournalForTeardown(prisma, [id]);
    await postHistoryEdit(prisma, names, id, `${id}-edit`, { removeGuestId: `${id}-g2`, changeFeeCents: 0 });
    expect(await journalEvents(id)).toEqual([]);
    expect((await judged(id)).journal.status).toBe("NOT_APPLICABLE");
  });

  it("a refused posting rolls the settle back: no PAID, no legacy line, no journal row", async () => {
    const id = await newBooking();
    // A tax setting that starts after today: a fresh split is refused, never guessed (D3).
    await prisma.clubTaxSettings.create({ data: { id: "default", gstRegistered: true, taxRateBasisPoints: 1500, effectiveFrom: new Date("2099-01-01T00:00:00.000Z") } });
    try {
      const { markBookingPaymentSucceeded } = await import("@/lib/payment-reconciliation");
      await expect(markBookingPaymentSucceeded({ bookingId: id, paymentIntentId: `pi_${id}`, amountCents: PRICE, paymentMethodId: null, format: (await import("./support/club-format-fixture")).CLUB_FORMAT_TEST }))
        .rejects.toThrow(/tax setting starts on 2099-01-01/);
    } finally {
      await prisma.clubTaxSettings.deleteMany({});
    }
    expect((await prisma.booking.findUniqueOrThrow({ where: { id }, select: { status: true } })).status).toBe("PAYMENT_PENDING");
    expect(await prisma.bookingLedgerLine.count({ where: { bookingId: id } })).toBe(0);
    expect(await journalEvents(id)).toEqual([]);
  });

  it("an organisation-owned booking posts the organisation as the debtor", async () => {
    const id = await newBooking({ organisationId: ORGANISATION });
    await settleHistoryByCard(id, PRICE);
    // The settle's receipt names the organisation too (M4b), so its full capture clears the charge.
    expect(await receivable(id)).toEqual({ [ORGANISATION]: 0 });
    expect(await cardReceipt(id)).toEqual(SETTLED_RECEIPT);
    const receiptCredit = await prisma.memberMoneyLine.findFirstOrThrow({ where: { bookingId: id, account: "MEMBER_RECEIVABLE", side: "CREDIT", journal: { event: { kind: "RECEIPT" } } } });
    expect(receiptCredit).toMatchObject({ debtorKind: "ORGANISATION", organisationId: ORGANISATION, memberId: null, amountCents: PRICE });
    const obligation = await prisma.memberMoneyObligation.findUniqueOrThrow({ where: { obligationKey: `booking-charge:${id}` } });
    expect(obligation).toMatchObject({ debtorKind: "ORGANISATION", organisationId: ORGANISATION, memberId: null, faceCents: PRICE });
    await expectAgreed(id);
  });

  it("receipt against cancel: whichever wins lock(1), each event posts at most once and the census agrees", async () => {
    for (let trial = 0; trial < 4; trial += 1) {
      const id = await newBooking();
      // Each order is started first in turn; lock(1) decides who actually goes first.
      const settleFirst = trial % 2 === 0;
      const first = settleFirst ? settleDoor(id) : cancelDoor(id);
      const second = settleFirst ? cancelDoor(id) : settleDoor(id);
      const [a, b] = await Promise.all([first, second]);
      const [settled, cancelled] = settleFirst ? [a, b] : [b, a];
      expect(cancelled).toBe(true);
      const keys = (await journalEvents(id)).map((event) => event.eventKey);
      expect(new Set(keys).size).toBe(keys.length);
      if (settled) {
        expect([...keys].sort()).toEqual([`booking-charge:${id}`, `cancellation:${id}:0`]);
        expect(await receivable(id)).toEqual({ [names.memberId]: 0 });
        await expectAgreed(id);
      } else {
        expect(keys).toEqual([]);
        expect((await judged(id)).journal.status).toBe("NOT_APPLICABLE");
      }
    }
  });

  it("edit against cancel: serialised on lock(1), nothing double-posted or stranded", async () => {
    for (let trial = 0; trial < 3; trial += 1) {
      const id = await newBooking();
      await settleHistoryByCard(id, PRICE);
      await Promise.allSettled([
        postHistoryEdit(prisma, names, id, `${id}-edit`, { reprice: { guestId: `${id}-g1`, stayDate: new Date("2027-08-01T00:00:00.000Z"), priceCents: 7_000 }, changeFeeCents: 0 }),
        cancelDoor(id),
      ]);
      const keys = (await journalEvents(id)).map((event) => event.eventKey);
      expect(new Set(keys).size).toBe(keys.length);
      expect(keys).toContain(`cancellation:${id}:0`);
      // Charge cancelled to 0; the settle's receipt (M4b) keeps the full capture credited until M4c refunds it.
      expect(await receivable(id)).toEqual({ [names.memberId]: -PRICE });
      expect(await cardReceipt(id)).toEqual(SETTLED_RECEIPT);
      await expectAgreed(id);
    }
  });

  it("merge against a settle of a booking the merged-away member owns: the transfer waits for the settle and moves its charge", async () => {
    const id = await newBooking({ memberId: LOSER });
    const execute = await previewMerge(MASTER, LOSER, ADMIN);
    // The merge reaches the owner move and waits on the booking row the settle holds.
    const { held: settled, arrived: merged } = await arrivingWhilePaused(prisma, SETTLE_PAUSE, () => settleDoor(id), execute);
    expectFulfilled(settled);
    expect(settled).toEqual({ status: "fulfilled", value: true });
    expectFulfilled(merged);

    expect(await receivable(id)).toEqual({ [LOSER]: 0, [MASTER]: PRICE });
    const transfer = await prisma.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey: `merge:${LOSER}:${MASTER}` }, select: { kind: true, actorMemberId: true } });
    expect(transfer).toEqual({ kind: "ADJUSTMENT", actorMemberId: ADMIN });
    // The charge is still exactly the booking's: the transfer moved the debt, not the revenue.
    await expectAgreed(id);

    // A later door posts to the survivor, as the booking's owner now is.
    expect(await cancelDoor(id)).toBe(true);
    expect(await receivable(id)).toEqual({ [LOSER]: 0, [MASTER]: 0 });
    await expectAgreed(id);
  });

  it("#4516 review M2: a part \"Paid another way\" close the club keeps the rest of agrees, its close-out read against its record", async () => {
    const id = await newBooking();
    expect(await settleDoor(id)).toBe(true);
    expect(await cancelDoor(id, 4_000)).toBe(true);
    const owed = PRICE - 4_000;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await doors.postRefundObligation(tx, JOURNAL, { bookingId: id, scope: "cancellation", id, amountCents: owed, origin: "APP", debtorRead: "booking-row" });
    });
    const record = await prisma.manualRefundTask.create({ data: { bookingId: id, kind: "CANCELLED_BOOKING_HAND_BACK", status: "COMPLETED", reason: "Paid another way (race 4516)",
      amountCents: 10_000, raisedAmountCents: owed, occurrenceKey: `card-refund-paid-another-way:${id}-row`, completedAt: new Date(), completedByMemberId: names.officerId } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await doors.postPaidAnotherWayClose(tx, JOURNAL, { bookingId: id, debts: [{ obligation: { scope: "cancellation", id }, amountCents: 10_000, restCents: owed - 10_000 }], recordId: record.id, amountCents: 10_000,
        restCents: owed - 10_000, rest: "club-keeps", attemptKeys: [], transactionIds: [], closedAt: new Date(), actorMemberId: names.officerId });
    });
    expect(await prisma.memberMoneyEvent.count({ where: { eventKey: moneyKeys.refundCloseOut(record.id) } })).toBe(1);
    await expectAgreed(id);
    // A record that says the club kept less than the journal retained disagrees.
    await prisma.manualRefundTask.update({ where: { id: record.id }, data: { raisedAmountCents: owed - 500 } });
    expect((await judged(id)).journal).toMatchObject({ status: "DISAGREE", deltaCents: 500 });
    // Put back, so the whole-population census below judges only what the doors posted.
    await prisma.manualRefundTask.update({ where: { id: record.id }, data: { raisedAmountCents: owed } });
    await expectAgreed(id);
  });

  it("a $0 confirmation posts R01 as a ZERO event, so the booking's later money posts and agrees", async () => {
    const id = `${PREFIX}b${++sequence}`;
    const free = { priceCents: 0, priceSource: "SOLD" } as const;
    await createHistoryBooking(prisma, names, id, { payment: { amountCents: 0, source: "STRIPE", intent: `pi_${id}` }, guests: [[free, free], [free, free]] });
    expect(await settleDoor(id)).toBe(true);
    expect(await prisma.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey: `booking-charge:${id}` }, select: { kind: true } }))
      .toEqual({ kind: "ZERO" });
    await postHistoryEdit(prisma, names, id, `${id}-edit`, { reprice: { guestId: `${id}-g1`, stayDate: new Date("2027-08-01T00:00:00.000Z"), priceCents: 7_000 }, changeFeeCents: 0 });
    expect((await journalEvents(id)).map((event) => event.eventKey)).toEqual([`modification:${id}-edit`]);
    expect(await receivable(id)).toEqual({ [names.memberId]: 7_000 });
    await expectAgreed(id);
  });

  it("a review task reopened and closed again posts both closures, each its own R21 batch", async () => {
    const id = await newBooking();
    await settleHistoryByCard(id, PRICE);
    const task = `${id}-task`;
    const rebase = (previous: number, next: number): BookingPriceRebase => ({
      previousTotalPriceCents: previous, previousDiscountCents: 0, previousPromoAdjustmentCents: 0, previousFinalPriceCents: previous,
      newTotalPriceCents: next, newDiscountCents: 0, newPromoAdjustmentCents: 0, newFinalPriceCents: next, promoRemoved: false,
    });
    const close = async (guestId: string, previous: number, next: number) => {
      await prisma.bookingGuestNight.updateMany({ where: { bookingGuestId: guestId, stayDate: new Date("2027-08-02T00:00:00.000Z") }, data: { priceCents: 5_000 - (previous - next) } });
      const history = await prisma.bookingModification.create({
        data: { bookingId: id, memberId: names.officerId, modificationType: "PRICE_REBASE", previousData: {}, newData: {}, priceDiffCents: 0, changeFeeCents: 0 },
        select: { id: true },
      });
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await modificationSync.postReviewClosureLedgerLines({
          store: tx, journal: JOURNAL, bookingId: id, lodgeId: names.lodgeId, manualRefundTaskId: task,
          rebase: rebase(previous, next), rebaseHistoryId: history.id, settlement: null, note: null, officerMemberId: names.officerId,
        });
      });
    };
    await close(`${id}-g1`, PRICE, PRICE - 1_000); // dismissed, re-priced
    await close(`${id}-g2`, PRICE - 1_000, PRICE - 2_500); // reopened, completed, re-priced again
    const closures = (await journalEvents(id)).map((event) => event.eventKey).filter((key) => key.startsWith(`review-close:${task}:`));
    expect(closures).toHaveLength(2);
    // The re-priced charge less the settle's receipt (M4b): the 2500 taken off is owed back, which M4c refunds.
    expect(await receivable(id)).toEqual({ [names.memberId]: PRICE - 2_500 - PRICE });
    expect(await cardReceipt(id)).toEqual(SETTLED_RECEIPT);
    await expectAgreed(id);
  });

  it("R26: the back-post fills a door's logged gap on a journal booking, and the journal follows", async () => {
    const id = await newBooking();
    await settleHistoryByCard(id, PRICE);
    // An edit whose door wrote its rows and logged a gap: no ledger line, no journal batch.
    vi.setSystemTime(new Date(Date.now() + 60_000));
    await prisma.bookingGuestNight.updateMany({ where: { bookingGuestId: `${id}-g1`, stayDate: new Date("2027-08-02T00:00:00.000Z") }, data: { priceCents: 3_000 } });
    await prisma.booking.update({ where: { id }, data: { totalPriceCents: PRICE - 2_000, finalPriceCents: PRICE - 2_000 } });
    await prisma.bookingModification.create({
      data: { bookingId: id, memberId: names.officerId, modificationType: "BATCH_MODIFY", previousData: {}, newData: {}, priceDiffCents: -2_000, changeFeeCents: 0 },
    });
    expect((await judged(id)).journal.status).toBe("AGREE"); // nothing bridged is missing yet; the legacy gap is the census's coverage
    const { runBookingLedgerBackPost } = await import("@/lib/booking-ledger-back-post");
    const run = await runBookingLedgerBackPost({ client: prisma, apply: true, bookingIds: [id] });
    expect(run.outcomes[0]).toMatchObject({ kind: "POSTED", journalBatches: 1 });
    expect((await journalEvents(id)).map((event) => event.eventKey).some((key) => key.startsWith("back-post:"))).toBe(true);
    // The back-posted charge less the settle's receipt (M4b): the 2000 taken off is owed back, which M4c refunds.
    expect(await receivable(id)).toEqual({ [names.memberId]: PRICE - 2_000 - PRICE });
    expect(await cardReceipt(id)).toEqual(SETTLED_RECEIPT);
    await expectAgreed(id);
  });

  it("a club whose currency no card can be charged in: the settle and the cancel go ahead, nothing posts, the census says why", async () => {
    await prisma.clubFormatSettings.create({ data: { id: "default", currencyCode: "JPY", locale: "ja-JP" } });
    try {
      const journal = await doors.resolveBookingMoneyPostingContext();
      expect(journal).toMatchObject({ inactive: "unusable-currency" });
      const id = await newBooking();
      await settleHistoryByCard(id, PRICE);
      expect((await prisma.booking.findUniqueOrThrow({ where: { id }, select: { status: true } })).status).toBe("PAID");
      expect(await cancelDoor(id, 0, journal)).toBe(true);
      expect(await prisma.bookingLedgerLine.count({ where: { bookingId: id, anchorKind: "CANCELLATION" } })).toBeGreaterThan(0);
      expect(await journalEvents(id)).toEqual([]);
      const { getClubFormat } = await import("@/lib/club-format-settings");
      const { bookingJournalInactiveReason } = await import("@/lib/member-money");
      const report = await census.censusBookingLedgerProjection(prisma, { journalInactive: bookingJournalInactiveReason(await getClubFormat()) });
      expect(report.integrity.counts.JOURNAL_INACTIVE).toBe(1);
    } finally {
      await prisma.clubFormatSettings.deleteMany({ where: { currencyCode: "JPY" } });
    }
  });

  it("an inactive spell heals: an edit skipped while inactive is filled by the next event, so the cancel succeeds", async () => {
    const id = await newBooking();
    await settleHistoryByCard(id, PRICE); // R01 while active
    await prisma.clubFormatSettings.create({ data: { id: "default", currencyCode: "JPY", locale: "ja-JP" } });
    try {
      const inactive = await doors.resolveBookingMoneyPostingContext();
      expect(inactive).toMatchObject({ inactive: "unusable-currency" });
      await postHistoryEdit(prisma, names, id, `${id}-edit`, { removeGuestId: `${id}-g2`, changeFeeCents: 0, journal: inactive });
    } finally {
      await prisma.clubFormatSettings.deleteMany({ where: { currencyCode: "JPY" } });
    }
    expect((await judged(id)).unbridged.length).toBeGreaterThan(0); // the edit's lines, written while inactive
    // Active again: the cancellation first fills the skipped edit, then reverses the live stay.
    const active = await doors.resolveBookingMoneyPostingContext();
    expect(await cancelDoor(id, 0, active)).toBe(true);
    const keys = (await journalEvents(id)).map((event) => event.eventKey);
    expect(keys.some((key) => key.startsWith("back-post:"))).toBe(true);
    expect(keys).toContain(`cancellation:${id}:0`);
    // Charge cancelled to 0; the receipt the active settle posted (M4b) keeps the capture credited until M4c refunds it.
    expect(await receivable(id)).toEqual({ [names.memberId]: -PRICE });
    expect(await cardReceipt(id)).toEqual(SETTLED_RECEIPT);
    await expectAgreed(id);
  });

  it("a journal-era booking confirmed while inactive gets its R01 from the back-post, and the census clears", async () => {
    // The journal era begins with an R01: post one first, so this test stands alone.
    await settleHistoryByCard(await newBooking(), PRICE);
    vi.setSystemTime(new Date(Date.now() + 60_000));
    const id = await newBooking();
    await prisma.clubFormatSettings.create({ data: { id: "default", currencyCode: "JPY", locale: "ja-JP" } });
    try {
      await settleHistoryByCard(id, PRICE); // the settle goes ahead and posts nothing
    } finally {
      await prisma.clubFormatSettings.deleteMany({ where: { currencyCode: "JPY" } });
    }
    const { evaluateWithJournal, readBookingLedgerCensusRow } = census;
    const flagged = evaluateWithJournal((await readBookingLedgerCensusRow(prisma, id))!).integrity.map((finding) => finding.kind);
    expect(flagged).toContain("CONFIRMED_WITHOUT_R01");
    const { runBookingLedgerBackPost } = await import("@/lib/booking-ledger-back-post");
    // The dry run reports exactly what --apply commits: no legacy line, one journal batch (the R01).
    const dry = await runBookingLedgerBackPost({ client: prisma, apply: false, bookingIds: [id] });
    expect(dry.outcomes[0]).toMatchObject({ kind: "JOURNAL_ONLY", journalBatches: 1 });
    expect(dry.totals).toMatchObject({ journalOnly: 1, journalBatches: 1, nothingToPost: 0 });
    expect(await prisma.memberMoneyEvent.count({ where: { eventKey: `booking-charge:${id}` } })).toBe(0);
    const run = await runBookingLedgerBackPost({ client: prisma, apply: true, bookingIds: [id] });
    expect(run.outcomes[0]?.kind).toBe("JOURNAL_ONLY");
    expect(run.outcomes[0]).toMatchObject({ journalBatches: 1 });
    expect(await prisma.memberMoneyEvent.count({ where: { eventKey: `booking-charge:${id}` } })).toBe(1);
    expect(evaluateWithJournal((await readBookingLedgerCensusRow(prisma, id))!).integrity).toEqual([]);
    await expectAgreed(id);
  });

  it("a member merge refuses while the journal is inactive, rather than lose its D4 transfer", async () => {
    const [from, to] = [`${PREFIX}inactive-loser`, `${PREFIX}inactive-master`];
    for (const memberId of [from, to]) {
      await prisma.member.create({ data: { id: memberId, email: `${memberId}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Merge", lastName: memberId, ageTier: "ADULT" } });
    }
    await prisma.clubFormatSettings.create({ data: { id: "default", currencyCode: "JPY", locale: "ja-JP" } });
    try {
      const preview = await merge.buildMemberMergePreview({ masterId: to, loserId: from, actorMemberId: ADMIN });
      await expect(merge.executeMemberMerge({
        masterId: to, loserId: from, actorMemberId: ADMIN, previewToken: preview.previewToken, confirmationText: preview.confirmationPhrase,
      })).rejects.toMatchObject({ code: "journal_inactive", statusCode: 409 });
      expect(await prisma.member.count({ where: { id: from } })).toBe(1);
    } finally {
      await prisma.clubFormatSettings.deleteMany({ where: { currencyCode: "JPY" } });
      await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: { in: [from, to] } }, { memberId: { in: [from, to] } }] } });
      await prisma.member.deleteMany({ where: { id: { in: [from, to] } } });
    }
  });

  it("a group settle of 40 children posts each child's R01 inside the settle's bounded transaction", async () => {
    const organiserId = await newBooking();
    await settleDoor(organiserId);
    const groupId = `${PREFIX}group`;
    const settlementId = `${PREFIX}settlement`;
    const intent = `pi_${PREFIX}combined`;
    await prisma.groupBooking.create({ data: { id: groupId, organiserBookingId: organiserId,
      organiserMemberId: names.memberId, joinCode: groupId, paymentMode: "ORGANISER_PAYS" } });
    await prisma.groupBookingSettlement.create({ data: { id: settlementId, groupBookingId: groupId,
      source: "STRIPE", status: "PENDING", amountCents: 40 * PRICE, stripePaymentIntentId: intent } });
    const ids: string[] = [];
    for (let child = 0; child < 40; child += 1) ids.push(await newBooking());
    await prisma.booking.updateMany({ where: { id: { in: ids } }, data: { parentBookingId: organiserId, organiserSettled: true, status: "PAID" } });
    await prisma.payment.updateMany({ where: { bookingId: { in: ids } }, data: { status: "SUCCEEDED", stripePaymentIntentId: null } });
    const children = await prisma.booking.findMany({
      where: { id: { in: ids } }, select: { id: true, lodgeId: true, finalPriceCents: true, payment: { select: { changeFeeCents: true } } },
    });
    const groupSync = await import("@/lib/booking-ledger-group-settlement-sync");
    // Imported here, not at the top: `db-transaction` loads `@/lib/prisma`, which
    // must not bind before `beforeAll` points DATABASE_URL at the race database.
    const { LOCK1_HOLDER_TRANSACTION_BUDGET } = await import("@/lib/db-transaction");
    // The judge is the settle's own budget, not a stopwatch (#5213). Prisma
    // rolls back a transaction whose body outruns `timeout` (P2028), so this
    // committing with 40 R01s proves the 40 R01 postings fit that budget under
    // lock(1). It is not a proof that the whole settle fits: the real settle
    // also upserts payments, flips each child to PAID and reconciles beds in
    // the same transaction (#5350). A wall-clock bound measured around the call
    // also counted the `maxWait` queue for a connection, and failed busy
    // runners (40.5 s) with nothing wrong.
    //
    // The verdict is only whether the transaction commits. The timings and the
    // lock(1) holders below are diagnostics for a failure (#5350): they say how
    // long the transaction took to start, how long it waited for lock(1) and how
    // long the postings ran, and which other backends held lock(1) as it began
    // to wait. They never decide the result. In a local probe on Prisma 7.10.1,
    // `timeout` did not interrupt a blocked lock wait, so if Vitest's own
    // timeout ends the test first, `onTestFailed` prints the same diagnostics.
    const calledAt = process.hrtime.bigint();
    const phases: { startMs?: number; lockWaitMs?: number; bodyMs?: number } = {};
    let holdersAtWait: Promise<string> = Promise.resolve("not read: the transaction never reached its lock(1) wait");
    let diagnosed = false;
    onTestFailed(async () => {
      if (diagnosed) return;
      console.error(`The 40-child group settle test failed (#5350). Where the time went: ${describeSettlePhases(phases, realElapsedMs(calledAt))}`
        + `\nOther lock(1) holders as it began to wait: ${await holdersAtWait}`);
    });
    const failure = await prisma.$transaction(async (tx) => {
      phases.startMs = realElapsedMs(calledAt);
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      // Read on another pooled connection while this one waits, so the read
      // adds nothing to the wait it describes.
      holdersAtWait = lock1HoldersOtherThan(pid);
      const waitFrom = process.hrtime.bigint();
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      phases.lockWaitMs = realElapsedMs(waitFrom);
      const bodyFrom = process.hrtime.bigint();
      await groupSync.postGroupSettlementLedgerLines({
        store: tx, journal: JOURNAL, settlement: { id: settlementId, source: "STRIPE", amountCents: 40 * PRICE }, children,
      });
      // Match the live writer: the receipt posts before the settlement gets its paidAt stamp.
      await tx.groupBookingSettlement.update({ where: { id: settlementId }, data: { status: "SUCCEEDED", paidAt: new Date() } });
      phases.bodyMs = realElapsedMs(bodyFrom);
    }, LOCK1_HOLDER_TRANSACTION_BUDGET).then(() => undefined, (error: unknown) => ({ error }));
    const totalMs = realElapsedMs(calledAt);
    const holders = await holdersAtWait;
    if (failure) {
      diagnosed = true;
      const reason = failure.error instanceof Error ? failure.error.message : String(failure.error);
      throw new Error([
        `The 40-child group settle's transaction did not commit on LOCK1_HOLDER_TRANSACTION_BUDGET (${JSON.stringify(LOCK1_HOLDER_TRANSACTION_BUDGET)}): ${reason}`,
        `Where the time went (#5350): ${describeSettlePhases(phases, totalMs)}`,
        `Other lock(1) holders as it began to wait: ${holders}`,
      ].join("\n"), { cause: failure.error });
    }
    expect(await prisma.memberMoneyEvent.count({ where: { eventKey: { in: ids.map((id) => `booking-charge:${id}`) } } })).toBe(40);
    const receipt = await prisma.memberMoneyEvent.findUniqueOrThrow({
      where: { eventKey: moneyKeys.groupReceipt(settlementId) }, include: { journal: { include: { lines: true } } },
    });
    expect(receipt.journal!.lines.filter((line) => line.side === "DEBIT")).toEqual([
      expect.objectContaining({ account: "STRIPE_CLEARING", amountCents: 40 * PRICE }),
    ]);
    expect(receipt.journal!.lines.filter((line) => line.side === "CREDIT").map((line) => [line.bookingId, line.amountCents]).sort())
      .toEqual(ids.map((id) => [id, PRICE]).sort());
    expect(await prisma.memberMoneyApplication.count({ where: { sourceLine: { journalId: receipt.journal!.id } } })).toBe(40);
    const { readGroupSettlementCensus } = await import("@/lib/member-money");
    expect(await prisma.$transaction((tx) => readGroupSettlementCensus(tx, settlementId))).toEqual([]);
  });

  it("the census reports zero JOURNAL differences and no unbridged line on the whole population", async () => {
    const report = await census.censusBookingLedgerProjection(prisma);
    expect(report.identities.JOURNAL.applicable).toBeGreaterThan(0);
    expect(report.identities.JOURNAL.disagree).toBe(0);
    expect(report.disagreements.filter((row) => row.identity === "JOURNAL")).toEqual([]);
    expect(report.integrity.counts.UNBRIDGED_CHARGE_LINE).toBe(0);
  });
});

/**
 * Real-PostgreSQL proof of the member-money trial run on paid groups (#4521, Ledger M9 part 2b): one payment and every joiner
 * it paid for, posted and judged in one transaction that always rolls back.
 *
 * Every group is made by the real writers (`support/booking-ledger-group-history.ts`) and left as the live app holds it. The
 * trial must call it posted already, and once its lines and journal are stripped must rebuild the same balances by account,
 * joiner and debt. One joiner who cannot be proved leaves the whole group out. A group paid twice needs the app's own join
 * and pay steps, so those cases are in `member-money-group-refunds.realdb.test.ts`.
 *
 * Skipped unless `RUN_CONCURRENCY_RACE_TESTS=1`; it reuses the guarded, disposable loopback PostgreSQL the shard provisions
 * (#1881), and cleans its own fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  buildGroupLedgerHistories, cancelGroupHistory, createGroupHistory, GROUP_CHILD_CENTS, GROUP_HISTORIES, GROUP_NIGHT_CENTS, groupHistory, groupHistoryStripe, reserveGroupChildReduction, runGroupChildRefund,
  settleGroupHistory, stripGroupLines, type GroupHistory, type GroupHistoryName,
} from "@/lib/__tests__/support/booking-ledger-group-history";
import { cleanHistories, historyNames, parkHistoryStrand, postHistoryEdit, seedHistoryFixtures } from "@/lib/__tests__/support/booking-ledger-history";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { groupProjection, lookAtGroup } from "@/lib/__tests__/support/member-money-group-trial";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { tableContentHashes } from "@/lib/__tests__/support/table-content-hashes";
import type { TrialGroupOutcome } from "@/lib/member-money-back-post-group-report";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-1441-";
const NAMES = historyNames(PREFIX);
/** Half of each joiner's share goes back: the fixture's one cancellation tier. */
const HALF = GROUP_CHILD_CENTS / 2;
const SECOND_NIGHT = new Date("2027-10-02T00:00:00.000Z");

let prisma: PrismaClient;
let trial: typeof import("@/lib/member-money-back-post");

const run = (bookingIds?: string[]) => trial.runMemberMoneyTrial({ client: prisma, bookingIds, pauseMs: 0 });
const look = (g: GroupHistory) => lookAtGroup(prisma, g.settlement);
const moneyOf = (outcome: TrialGroupOutcome, bookingId: string) => (outcome.kind === "GROUP_LEFT_OUT" || outcome.kind === "GROUP_NOTHING_PAID_FOR" ? undefined : outcome.joiners.find((joiner) => joiner.bookingId === bookingId)?.money);
const notesOf = (outcome: TrialGroupOutcome, bookingId: string) => (outcome.kind === "GROUP_LEFT_OUT" || outcome.kind === "GROUP_NOTHING_PAID_FOR" ? undefined : outcome.joiners.find((joiner) => joiner.bookingId === bookingId)?.notes);
const later = () => vi.setSystemTime(new Date(Date.now() + 60_000));

async function settled(key: string, source: "STRIPE" | "INTERNET_BANKING" = "STRIPE", joiners = 2): Promise<GroupHistory> {
  const g = groupHistory(PREFIX, key, source, joiners);
  await createGroupHistory(prisma, NAMES, g);
  await settleGroupHistory(g);
  return g;
}

async function clean(): Promise<void> {
  await prisma.xeroObjectLink.deleteMany({ where: { xeroObjectId: { startsWith: PREFIX } } });
  await cleanHistories(prisma, PREFIX);
}

/** The joiner cancels at 50%: the app raises the debt, and its one refund out of the organiser's payment is made. */
async function cancelJoiner(bookingId: string): Promise<void> {
  later();
  const { cancelBooking } = await import("@/lib/booking-cancel");
  expect((await cancelBooking(bookingId, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST)).status).toBe(200);
  const debt = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId, idempotencyKey: { contains: "cancel" } } });
  await runGroupChildRefund(prisma, debt.id, groupHistoryStripe());
}

/** Held to the live ledger both ways: as it stands, and rebuilt from the records once its lines and journal are gone. */
async function sameBothWays(g: GroupHistory) {
  const live = await groupProjection(prisma, g.settlement);
  expect(Object.keys(live.days).length, "the live app posted this history").toBeGreaterThan(0);
  const held = await look(g);
  expect(held.outcome, JSON.stringify(held.outcome)).toMatchObject({ kind: "GROUP_ALREADY_POSTED" });
  expect(held.journal).toEqual(live);
  await stripGroupLines(prisma, g);
  expect((await groupProjection(prisma, g.settlement)).balances, "nothing of it is left").toEqual({});
  const stripped = await look(g);
  expect(stripped.outcome, JSON.stringify(stripped.outcome)).toMatchObject({ kind: "GROUP_READY" });
  expect(stripped.journal.balances).toEqual(live.balances);
  expect(stripped.journal.debts).toEqual(live.debts);
  return stripped;
}

(RUN ? describe : describe.skip)("the member-money trial run of a paid group, against PostgreSQL and the real writers (#4521)", () => {
  let built: Record<GroupHistoryName, GroupHistory>;

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Member-money group trial run");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    trial = await import("@/lib/member-money-back-post");
    await clean();
    await seedHistoryFixtures(prisma, PREFIX);
    built = await buildGroupLedgerHistories(prisma, NAMES, PREFIX, { keepLines: true });
  }, 300_000);

  afterAll(async () => {
    if (prisma) await clean();
  }, 120_000);

  describe("rebuilds what the live app posted", () => {
    it.each(GROUP_HISTORIES.filter((name) => name !== "group-legacy-cancel"))("%s: the same balances by account, joiner and debt, live and from its records alone", async (name) => {
      await sameBothWays(built[name]);
    }, 60_000);

    it("a combined refund from before each joiner had their own is left out whole, live and stripped, with its dollars", async () => {
      const g = built["group-legacy-cancel"];
      const out = { kind: "GROUP_LEFT_OUT", reason: "GROUP_REFUND_NOT_RECORDED", detail: "$45.00 went back in one old combined refund, with no refund record for each joiner", joiner: null };
      expect((await look(g)).outcome).toMatchObject(out);
      await stripGroupLines(prisma, g);
      const { outcome, journal } = await look(g);
      expect(outcome).toMatchObject(out);
      expect(journal.balances).toEqual({});
    }, 60_000);

    it("$90.00 by card for two joiners, one cancelled and $22.50 sent back: both owe nothing, the club holds $67.50, and the receipt is the paid day's", async () => {
      vi.setSystemTime(new Date("2026-05-20T00:00:00.000Z"));
      const g = await settled("example");
      vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
      const [stays, cancelled] = g.children as [string, string];
      await cancelJoiner(cancelled);
      const { outcome, journal } = await sameBothWays(g);
      expect(moneyOf(outcome, stays)).toEqual({ chargeCents: 4_500, receiptCents: 4_500, cardRefundCents: 0, handBackCents: 0, leftOwingCents: 0 });
      expect(moneyOf(outcome, cancelled)).toEqual({ chargeCents: 2_250, receiptCents: 4_500, cardRefundCents: 2_250, handBackCents: 0, leftOwingCents: 0 });
      expect(journal.balances["group STRIPE_CLEARING"]! + journal.balances[`${cancelled} STRIPE_CLEARING`]!).toBe(6_750);
      expect(journal.days[`group-receipt:${g.settlement}`]).toBe("2026-05-20");
      expect(journal.debts).toEqual({ [`refund-obligation|cancellation|${cancelled}`]: 0 });
    }, 60_000);

    it("a bank-paid group cancelled, then the organiser repaid: owed until the treasurer pays it, and paid from then on", async () => {
      const g = await settled("repaid", "INTERNET_BANKING");
      await cancelGroupHistory(NAMES, g);
      const owed = await look(g);
      expect(notesOf(owed.outcome, g.children[0]!)).toEqual([{ kind: "REFUND_STILL_OWED", cents: HALF }]);
      expect(moneyOf(owed.outcome, g.children[0]!)).toMatchObject({ handBackCents: 0 });
      later();
      const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: g.organiser } });
      const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
      await resolveManualRefundTask({ taskId: task.id, resolution: "completed", note: "Paid the organiser", actingMemberId: NAMES.officerId, confirmedAmountCents: 2 * HALF, direction: null, recordedNightPrices: null }, CLUB_FORMAT_TEST);
      const { outcome } = await sameBothWays(g);
      for (const id of g.children) {
        expect(moneyOf(outcome, id)).toMatchObject({ chargeCents: HALF, receiptCents: GROUP_CHILD_CENTS, handBackCents: HALF, leftOwingCents: 0 });
        expect(notesOf(outcome, id)).toEqual([]);
      }
      expect(outcome).toMatchObject({ notes: [{ kind: "DAY_NOT_PROVED", cents: 2 * GROUP_CHILD_CENTS }] });
    }, 60_000);

    /** The joiner's second night goes up $10.00 by the edit door, and the organiser pays the extra invoice Xero holds for it. */
    async function payExtra(joiner: string) {
      await postHistoryEdit(prisma, NAMES, joiner, `${joiner}-rise`, { reprice: { guestId: `${joiner}-g1`, stayDate: SECOND_NIGHT, priceCents: GROUP_NIGHT_CENTS + 1_000 }, changeFeeCents: 0 });
      const invoiceID = `${joiner}-extra-invoice`;
      await prisma.xeroObjectLink.create({ data: { localModel: "BookingModification", localId: `${joiner}-rise`, xeroObjectType: "INVOICE", xeroObjectId: invoiceID, role: "SUPPLEMENTARY_INVOICE", metadata: { organiserBilling: true, priceDiffCents: 1_000, changeFeeCents: 0 } } });
      later();
      const { syncOrganiserExtraInvoiceCash } = await import("@/lib/organiser-extra-receipt");
      await syncOrganiserExtraInvoiceCash({ invoiceID, amountPaid: 10, amountDue: 0, total: 10 });
      return prisma.paymentTransaction.findFirstOrThrow({ where: { payment: { bookingId: joiner }, xeroInvoiceId: invoiceID } });
    }

    it("an extra the organiser paid later for one joiner has its own receipt, on its own day", async () => {
      const g = await settled("extra", "INTERNET_BANKING");
      const [dearer] = g.children as [string];
      const extra = await payExtra(dearer);
      const { outcome, journal } = await sameBothWays(g);
      expect(moneyOf(outcome, dearer)).toEqual({ chargeCents: 5_500, receiptCents: 5_500, cardRefundCents: 0, handBackCents: 0, leftOwingCents: 0 });
      expect(notesOf(outcome, dearer)).toEqual([{ kind: "DAY_NOT_PROVED", cents: 1_000 }]);
      expect(Object.keys(journal.days).filter((key) => key.includes(extra.id)).length).toBeGreaterThan(0);
    }, 60_000);

    it("and a cancelled group's hand-back is funded from that extra as the live cancel funded it", async () => {
      const g = await settled("extra-cancelled", "INTERNET_BANKING");
      await payExtra(g.children[0]!);
      await cancelGroupHistory(NAMES, g);
      const { outcome } = await sameBothWays(g);
      expect(notesOf(outcome, g.children[0]!)).toContainEqual({ kind: "REFUND_STILL_OWED", cents: 2_750 });
    }, 60_000);

    it("a joiner with account credit: it is said to be coming, and the organiser's money is not collected ahead of it", async () => {
      const g = await settled("credit", "INTERNET_BANKING");
      const [onCredit, other] = g.children as [string, string];
      await postHistoryEdit(prisma, NAMES, onCredit, `${onCredit}-rise`, { reprice: { guestId: `${onCredit}-g1`, stayDate: SECOND_NIGHT, priceCents: GROUP_NIGHT_CENTS + 1_000 }, changeFeeCents: 0 });
      await stripGroupLines(prisma, g);
      await prisma.memberCredit.create({ data: { memberId: NAMES.memberId, amountCents: 1_000, type: "ADMIN_ADJUSTMENT", description: `${PREFIX} opening balance` } });
      const { applyCreditToBooking } = await import("@/lib/member-credit");
      await prisma.$transaction((tx) => applyCreditToBooking(NAMES.memberId, 1_000, onCredit, tx, CLUB_FORMAT_TEST));
      await prisma.payment.update({ where: { bookingId: onCredit }, data: { creditAppliedCents: 1_000 } });
      const { outcome, journal } = await look(g);
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "GROUP_READY" });
      expect(notesOf(outcome, onCredit)).toEqual([{ kind: "CREDIT_TO_COME", cents: 1_000 }]);
      expect(moneyOf(outcome, onCredit)).toMatchObject({ chargeCents: 5_500, receiptCents: 4_500, leftOwingCents: 0 });
      expect(journal.days).not.toHaveProperty([`group-collect:${g.settlement}:${onCredit}`]);
      expect(moneyOf(outcome, other)).toMatchObject({ leftOwingCents: 0 });
    }, 60_000);
  });

  describe("never half a group", () => {
    it("one joiner has a night with no price: the whole $90.00 is left out, naming them, with the other joiner's figures beside", async () => {
      const g = await settled("unpriced");
      const [fine, unpriced] = g.children as [string, string];
      await parkHistoryStrand(prisma, NAMES, unpriced, `${unpriced}-g1`);
      await stripGroupLines(prisma, g);
      const trialRun = await run([fine]);
      expect(trialRun.outcomes).toMatchObject([{ kind: "GROUP_LEFT_OUT", settlementId: g.settlement, reason: "GROUP_JOINER_LEFT_OUT", joiner: { bookingId: unpriced, reason: "UNPRICED_NIGHT" },
        detail: expect.stringContaining(`joiner ${unpriced}'s $45.00 place cannot be proved, so all $90.00 of the group is left out`), figures: [{ receivedCents: 4_500 }, { receivedCents: 4_500 }] }]);
      const { trialNeedsAttention, trialTotals } = await import("@/lib/member-money-back-post-report");
      expect(trialNeedsAttention(trialRun)).toBe(true);
      expect(trialTotals(trialRun.outcomes)).toMatchObject({ bookings: 0, groups: { leftOut: 1 }, leftOutMoney: { receivedCents: 9_000 }, readyMoney: { receiptCents: 0 } });
    }, 60_000);

    it("the organiser's payment and the joiners' places do not add up, or nothing says which day it was paid", async () => {
      const g = await settled("short");
      await stripGroupLines(prisma, g);
      await prisma.groupBookingSettlement.update({ where: { id: g.settlement }, data: { amountCents: 13_500 } });
      expect((await look(g)).outcome).toMatchObject({ reason: "GROUP_SHARES_DO_NOT_RECONCILE", detail: "the organiser paid $135.00, the joiners' places add to $90.00", gaps: [{ columnCents: 13_500, ledgerCents: 9_000, deltaCents: 4_500 }] });
      await prisma.groupBookingSettlement.update({ where: { id: g.settlement }, data: { amountCents: 9_000, paidAt: null } });
      expect((await look(g)).outcome).toMatchObject({ reason: "DATE_UNKNOWN", detail: "nothing stored says when the organiser paid" });
    }, 60_000);

    it("a bank-paid group cancelled before its hand-back had a record: nothing says whether the organiser was repaid", async () => {
      const g = await settled("no-task", "INTERNET_BANKING");
      await cancelGroupHistory(NAMES, g);
      await stripGroupLines(prisma, g);
      await prisma.manualRefundTask.deleteMany({ where: { bookingId: g.organiser } });
      expect((await look(g)).outcome).toMatchObject({ kind: "GROUP_LEFT_OUT", reason: "GROUP_REFUND_NOT_RECORDED", detail: "$45.00 went back to the organiser by bank transfer, and the hand-back records name $0.00 of it by joiner" });
    }, 60_000);

    it("a joiner cancelled by the organiser with no event to date it is left out, never dated by the run", async () => {
      const g = await settled("undated", "INTERNET_BANKING");
      await cancelGroupHistory(NAMES, g);
      await stripGroupLines(prisma, g);
      expect((await look(g)).outcome).toMatchObject({ kind: "GROUP_READY" });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: g.children[1]!, type: "REFUNDED" } });
      expect((await look(g)).outcome).toMatchObject({ reason: "GROUP_JOINER_LEFT_OUT", joiner: { bookingId: g.children[1], reason: "DATE_UNKNOWN" } });
    }, 60_000);

    it("two refunds of different amounts are each put to their own debt, and two of one amount leave the group out", async () => {
      const g = await settled("two-refunds");
      const [joiner] = g.children as [string];
      await runGroupChildRefund(prisma, (await reserveGroupChildReduction(prisma, NAMES, g, joiner, 1_500)).id, groupHistoryStripe());
      const { outcome: single } = await look(g);
      expect(moneyOf(single, joiner)).toMatchObject({ chargeCents: 3_000, cardRefundCents: 1_500 });
      await cancelJoiner(joiner); // half of the $30.00 left: $15.00 again
      await stripGroupLines(prisma, g);
      expect((await look(g)).outcome).toMatchObject({ reason: "GROUP_REFUND_NOT_RECORDED", detail: `joiner ${joiner}: no record says which card refund paid which debt: $15.00 and $15.00 owed back and closed, $15.00 and $15.00 refunded` });
    }, 60_000);

    it("$10.00 and then $17.50 sent back: each refund pays the debt of its own amount", async () => {
      const g = await settled("apart");
      const [joiner] = g.children as [string];
      await runGroupChildRefund(prisma, (await reserveGroupChildReduction(prisma, NAMES, g, joiner, 1_000)).id, groupHistoryStripe());
      await cancelJoiner(joiner);
      const { journal } = await sameBothWays(g);
      expect(Object.values(journal.debts)).toEqual([0, 0]);
    }, 60_000);
  });

  describe("a joiner whose place is free", () => {
    /** As the create leaves one: $0.00 confirmed at once, by the app's own payment row and confirmation lines. */
    async function joinFree(g: GroupHistory, joiner: string): Promise<void> {
      const { createZeroPriceConfirmationPayment } = await import("@/lib/booking-zero-price-payment");
      const { postStoredBookingConfirmationLedgerLines } = await import("@/lib/booking-ledger-confirmation-sync");
      const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
      const journal = await resolveBookingMoneyPostingContext();
      await prisma.bookingGuestNight.updateMany({ where: { bookingGuest: { bookingId: joiner } }, data: { priceCents: 0 } });
      await prisma.bookingGuest.updateMany({ where: { bookingId: joiner }, data: { priceCents: 0 } });
      await prisma.groupBookingSettlement.update({ where: { id: g.settlement }, data: { amountCents: GROUP_CHILD_CENTS * (g.children.length - 1) } });
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await createZeroPriceConfirmationPayment(tx, { bookingId: joiner, creditAppliedCents: 0 });
        await tx.booking.update({ where: { id: joiner }, data: { status: "PAID", totalPriceCents: 0, finalPriceCents: 0 } });
        await tx.bookingEvent.create({ data: { bookingId: joiner, type: "MEMBER_PAID", occurredAt: new Date() } });
        await postStoredBookingConfirmationLedgerLines(tx, joiner, journal);
      });
    }

    it("is ready with the group the organiser paid for, live and from its records alone", async () => {
      const g = groupHistory(PREFIX, "free", "STRIPE", 2);
      await createGroupHistory(prisma, NAMES, g);
      await joinFree(g, g.children[1]!);
      await settleGroupHistory(g, GROUP_CHILD_CENTS);
      const { outcome } = await sameBothWays(g);
      expect(moneyOf(outcome, g.children[1]!)).toMatchObject({ chargeCents: 0, receiptCents: 0, leftOwingCents: 0 });
    }, 60_000);

    it("does not turn a payment that came too late for anyone into a group that does not add up", async () => {
      const g = groupHistory(PREFIX, "free-late", "STRIPE", 2);
      await createGroupHistory(prisma, NAMES, g);
      await joinFree(g, g.children[1]!);
      const { markGroupSettlementIntentRefunded } = await import("@/lib/group-settlement");
      expect(await markGroupSettlementIntentRefunded(g.pi!)).toEqual({ outcome: "recorded" });
      const { outcome } = await look(g);
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "GROUP_ALREADY_POSTED", payments: [{ which: "paid for nobody" }], joiners: [{ bookingId: g.children[1] }] });
    }, 60_000);
  });

  describe("the run", () => {
    it("the same group whichever joiner is asked for, and one still to be paid for is an ordinary booking", async () => {
      const g = await settled("asked");
      const both = await run([...g.children]);
      expect(both.outcomes.map((outcome) => outcome.kind)).toEqual(["GROUP_ALREADY_POSTED"]);
      expect(both.locks.map((lock) => lock.of)).toEqual([g.settlement]);
      const unpaid = groupHistory(PREFIX, "unpaid", "STRIPE", 1);
      await createGroupHistory(prisma, NAMES, unpaid);
      expect((await run([...unpaid.children])).outcomes).toMatchObject([{ kind: "NOT_A_SALE", bookingId: unpaid.children[0], receivedCents: 0 }]);
      // The webhook's own mark on a payment that came too late for anyone.
      const { markGroupSettlementIntentRefunded } = await import("@/lib/group-settlement");
      expect(await markGroupSettlementIntentRefunded(unpaid.pi!)).toEqual({ outcome: "recorded" });
      expect((await look(unpaid)).outcome).toMatchObject({ kind: "GROUP_NOTHING_PAID_FOR", payments: [{ cents: GROUP_CHILD_CENTS, which: "paid for nobody" }] });
    }, 60_000);

    it("two whole runs give one report, each paid group in it once, and leave every table as it was", async () => {
      for (const g of Object.values(built)) await stripGroupLines(prisma, g);
      const before = await tableContentHashes(prisma);
      const [first, second] = [await run(), await run()];
      expect({ ...second, locks: [] }).toEqual({ ...first, locks: [] });
      const groups = first.outcomes.flatMap((outcome) => ("settlementId" in outcome ? [outcome] : []));
      expect(groups.filter((group) => group.settlementId === built["group-card"].settlement)).toMatchObject([{ kind: "GROUP_READY" }]);
      expect(new Set(groups.map((group) => group.settlementId)).size).toBe(groups.length);
      const alone = new Set(first.outcomes.flatMap((outcome) => ("bookingId" in outcome ? [outcome.bookingId] : [])));
      for (const g of Object.values(built)) expect(g.children.filter((id) => alone.has(id))).toEqual([]);
      expect(await tableContentHashes(prisma)).toEqual(before);
    }, 180_000);
  });

  describe("beside a live writer on the same group", () => {
    const journalled = (g: GroupHistory) => prisma.memberMoneyLine.count({ where: { bookingId: { in: g.children } } });

    it.each([1, 2])("the organiser's payment settles (run %i): once, and the trial saw the group before it or after it", async (attempt) => {
      const g = groupHistory(PREFIX, `race-settle-${attempt}`, "STRIPE", 2);
      await createGroupHistory(prisma, NAMES, g);
      const [{ outcomes }] = await Promise.all([run([...g.children]), settleGroupHistory(g)]);
      for (const outcome of outcomes) expect(["NOT_A_SALE", "GROUP_ALREADY_POSTED"], JSON.stringify(outcome)).toContain(outcome.kind);
      expect(await prisma.memberMoneyEvent.count({ where: { eventKey: { startsWith: `group-receipt:${g.settlement}` } } })).toBe(1);
      expect((await run([...g.children])).outcomes).toMatchObject([{ kind: "GROUP_ALREADY_POSTED" }]);
    }, 60_000);

    it.each([1, 2])("a joiner's card refund is recorded (run %i): once, and the trial saves nothing", async (attempt) => {
      const g = await settled(`race-refund-${attempt}`);
      const debt = await reserveGroupChildReduction(prisma, NAMES, g, g.children[0]!, 1_500);
      await stripGroupLines(prisma, g);
      const [{ outcomes }] = await Promise.all([run([g.children[0]!]), runGroupChildRefund(prisma, debt.id, groupHistoryStripe())]);
      expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "GROUP_READY" }]);
      expect([0, 1_500]).toContain(moneyOf(outcomes[0] as TrialGroupOutcome, g.children[0]!)!.cardRefundCents);
      expect(await journalled(g)).toBe(0);
      expect(await prisma.paymentRefund.count({ where: { payment: { bookingId: g.children[0]! } } })).toBe(1);
      expect(moneyOf((await look(g)).outcome, g.children[0]!)).toMatchObject({ cardRefundCents: 1_500, leftOwingCents: 0 });
    }, 60_000);

    it.each([["STRIPE", 1], ["INTERNET_BANKING", 2]] as const)("the organiser cancels a group paid by %s (run %i): it goes through, and the trial saves nothing", async (source, attempt) => {
      const g = await settled(`race-cancel-${attempt}`, source);
      await stripGroupLines(prisma, g);
      const [{ outcomes }] = await Promise.all([run([g.children[0]!]), cancelGroupHistory(NAMES, g)]);
      // The cancel takes one joiner at a time, so between two of them a run can find a group whose refunds are not all recorded.
      expect(["GROUP_READY", "GROUP_LEFT_OUT"], JSON.stringify(outcomes)).toContain(outcomes[0]!.kind);
      expect(await prisma.booking.count({ where: { id: { in: g.children }, status: "CANCELLED" } })).toBe(2);
      expect(await journalled(g)).toBe(0);
      const after = (await look(g)).outcome;
      expect(after, JSON.stringify(after)).toMatchObject({ kind: "GROUP_READY" });
      for (const id of g.children) expect(moneyOf(after, id)).toMatchObject({ chargeCents: HALF, leftOwingCents: 0 });
    }, 60_000);

    it("records another writer holds past the wait limit leave the group out to run again, with its dollars unread", async () => {
      const g = await settled("race-held");
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      let taken: () => void = () => undefined;
      const locked = new Promise<void>((resolve) => (taken = resolve));
      const holder = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "Payment" WHERE "bookingId" = ${g.children[1]!} FOR UPDATE`;
        taken();
        await held;
      }, { timeout: 60_000 });
      await locked;
      expect((await run([g.children[0]!])).outcomes).toMatchObject([{ kind: "GROUP_LEFT_OUT", reason: "LOCK_TIMEOUT", figures: null }]);
      release();
      await holder;
      expect((await run([g.children[0]!])).outcomes).toMatchObject([{ kind: "GROUP_ALREADY_POSTED" }]);
    }, 60_000);
  });
});

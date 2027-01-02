/**
 * Real-PostgreSQL proof of the member-money trial run over old account credit (#4521, Ledger M9 part 3).
 *
 * Every history is made by the app's own credit writers (`support/member-money-credit-history.ts`) and left as the live
 * app holds it. The trial must call it posted already, and with its journal and its old ledger lines gone must rebuild
 * the same balances by account, booking and credit, each on its own day. What cannot be proved is listed row by row, and
 * so is each later row that needs it. Random histories, races, whole runs and the time they take are in
 * `member-money-back-post-credit-runs.realdb.test.ts`.
 *
 * Skipped unless `RUN_CONCURRENCY_RACE_TESTS=1`; it reuses the guarded, disposable loopback PostgreSQL the shard provisions
 * (#1881), and cleans its own fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { releaseBookingJournalForTeardown, releaseMemberJournalsForTeardown } from "@/lib/__tests__/support/booking-financial-history-teardown";
import { createGroupHistory, groupHistory, settleGroupHistory, stripGroupLines } from "@/lib/__tests__/support/booking-ledger-group-history";
import { postHistoryEdit } from "@/lib/__tests__/support/booking-ledger-history";
import { CreditHistory } from "@/lib/__tests__/support/member-money-credit-history";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import type { TrialCreditOutcome } from "@/lib/member-money-back-post-credit-report";
import { isCreditOutcome } from "@/lib/member-money-back-post-credit-report";
import { isGroupOutcome } from "@/lib/member-money-back-post-group-report";
import type { TrialOutcome } from "@/lib/member-money-back-post-report";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

// The cancel asks Xero first whether its correction note was touched; here it never was.
vi.mock("@/lib/xero-credit-note-correction", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/xero-credit-note-correction")), assertXeroCreditNoteCorrectionUntouched: async ({ noteId }: { noteId: string }) => ({ noteId, number: null, voided: false, totalCents: null }) }));

let prisma: PrismaClient;
let t: CreditHistory;

const creditOf = (outcomes: readonly TrialOutcome[], memberId: string): TrialCreditOutcome => outcomes.find((each): each is TrialCreditOutcome => isCreditOutcome(each) && each.memberId === memberId)!;
const bookingOf = (outcomes: readonly TrialOutcome[], id: string) => outcomes.find((each) => !isCreditOutcome(each) && !isGroupOutcome(each) && each.bookingId === id)!;
const rowsOf = (outcome: TrialCreditOutcome) => (outcome.kind === "CREDIT_LEFT_OUT" ? outcome.rows.map(({ cents, reason }) => [cents, reason]) : []);

/** Held to the live ledger both ways: as it stands, and rebuilt from the records alone. */
async function sameBothWays(memberId: string, bookingIds: string[]) {
  const live = await t.projection([memberId], bookingIds);
  expect(Object.keys(live.days).length, "the live app posted this history").toBeGreaterThan(0);
  const held = await t.look({ memberId });
  expect(held.outcomes.map((each) => each.kind), JSON.stringify(held.outcomes)).toEqual([...bookingIds.map(() => "ALREADY_POSTED"), "CREDIT_ALREADY_POSTED"]);
  await t.strip([memberId], bookingIds);
  expect((await t.projection([memberId], bookingIds)).balances, "nothing of it is left").toEqual({});
  const stripped = await t.look({ memberId });
  expect(stripped.outcomes.map((each) => each.kind), JSON.stringify(stripped.outcomes)).toEqual([...bookingIds.map(() => "READY"), "CREDIT_READY"]);
  expect(stripped.journal.balances).toEqual(live.balances);
  expect(stripped.journal.days).toEqual(live.days);
  expect(stripped.tries, "nothing had to be left out").toBe(1);
  return stripped.outcomes;
}

(RUN ? describe : describe.skip)("the trial run over old account credit, against PostgreSQL and the real writers (#4521)", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Member-money credit trial");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    t = new CreditHistory(prisma, "race-4521c-");
    await t.clean();
    await t.seed();
  }, 120_000);
  afterAll(async () => { await t?.clean(); }, 120_000);

  describe("rebuilds what the live app posted", () => {
    it("$100.00 given, $60.00 spent on a $200.00 booking: $40.00 left, as the app says, and nothing is saved", async () => {
      const m = await t.member("example");
      await t.grant(m, 10_000);
      const booking = await t.book(m, "example", 6_000);
      const outcomes = await sameBothWays(m, [booking]);
      expect(bookingOf(outcomes, booking)).toMatchObject({ money: { chargeCents: 20_000, receiptCents: 14_000, leftOwingCents: 0, credit: { spentCents: 6_000, givenBackCents: 0 } } });
      expect(creditOf(outcomes, m)).toEqual({ kind: "CREDIT_READY", memberId: m, ledgerCents: 4_000, appCents: 4_000, notes: [], money: { givenCents: 10_000, spentCents: 6_000, cameBackCents: 0, takenOffCents: 0 } });
      expect((await t.projection([m], [booking])).balances).toEqual({});
    }, 60_000);

    it("more spent than the charge stands at today, cancelled at half with the credit restored: $120.00 on a booking that kept $100.00", async () => {
      const m = await t.member("peak");
      await t.grant(m, 12_000);
      const booking = await t.book(m, "peak", 12_000);
      await t.cancel(booking);
      const outcomes = await sameBothWays(m, [booking]);
      expect(creditOf(outcomes, m)).toMatchObject({ ledgerCents: 10_000, appCents: 10_000, money: { spentCents: 12_000, cameBackCents: 10_000 } });
    }, 60_000);

    it("a reduction credited to account, and credit given back in part", async () => {
      const m = await t.member("reduced");
      await t.grant(m, 9_000);
      const reduced = await t.book(m, "reduced", 5_000);
      await t.removeGuest(reduced);
      const given = await t.book(m, "given-back", 3_000);
      await t.giveBack(m, given, 1_000);
      const outcomes = await sameBothWays(m, [given, reduced]);
      expect(bookingOf(outcomes, given)).toMatchObject({ notes: [{ kind: "STILL_OWED", cents: 1_000 }], money: { credit: { spentCents: 3_000, givenBackCents: 1_000 } } });
    }, 60_000);

    it("LIMIT: $180.00 spent, then a guest off for $50.00 back, all before the old ledger: the first price is nowhere, so the member is listed, and with the old lines there they are ready", async () => {
      const m = await t.member("cut-since");
      await t.grant(m, 18_000);
      const booking = await t.book(m, "cut-since", 18_000);
      await t.removeGuest(booking);
      expect((await t.look({ memberId: m })).outcomes.map((each) => each.kind)).toEqual(["ALREADY_POSTED", "CREDIT_ALREADY_POSTED"]);
      await releaseMemberJournalsForTeardown(prisma, [m]);
      await releaseBookingJournalForTeardown(prisma, [booking]);
      const withLines = (await t.look({ memberId: m })).outcomes;
      expect(withLines.map((each) => each.kind), JSON.stringify(withLines)).toEqual(["READY", "CREDIT_READY"]);
      await t.strip([m], [booking]);
      const without = (await t.look({ memberId: m })).outcomes;
      expect(without, JSON.stringify(without)).toMatchObject([{ kind: "LEFT_OUT", reason: "CREDIT_LEFT_OUT" }, { kind: "CREDIT_LEFT_OUT", rows: expect.arrayContaining([expect.objectContaining({ cents: -18_000, reason: "over the live charge" })]) }]);
    }, 60_000);

    it("the same with the rest of the $100.00 given back: what came back says what was spent", async () => {
      const m = await t.member("let-go");
      await t.grant(m, 18_000);
      const booking = await t.book(m, "let-go", 18_000);
      await t.removeGuest(booking);
      await t.giveBack(m, booking, 8_000);
      await sameBothWays(m, [booking]);
    }, 60_000);

    it("officers' deductions, one cancelled, and an opening credit reversed", async () => {
      const m = await t.member("officers");
      await t.grant(m, 5_000);
      await t.cancelDeduction(m, (await t.deduct(m, 1_000)).requestId);
      await t.deduct(m, 500, "Another");
      const opening = await t.opening(m, 700);
      await t.opening(m, 700);
      await t.reverseOpening(m, opening, 700);
      const outcomes = await sameBothWays(m, []);
      expect(creditOf(outcomes, m)).toMatchObject({ ledgerCents: 5_200, money: { givenCents: 6_400, takenOffCents: 1_200 } });
    }, 60_000);

    it("a deduction that corrects its credit's Xero note, cancelled: taken from that credit and given back to it", async () => {
      const m = await t.member("noted");
      await t.grant(m, 3_000);
      const noted = await t.grant(m, 2_000, "Second");
      await prisma.memberCredit.update({ where: { id: noted }, data: { xeroCreditNoteId: `${t.prefix}noted` } });
      const taken = await t.deduct(m, 4_000);
      expect(await prisma.memberCredit.findMany({ where: { deductionCorrectionLine: { isNot: null }, memberId: m }, select: { amountCents: true } })).toEqual([{ amountCents: -1_000 }]);
      await t.deduct(m, 200, "Before it was cancelled");
      await t.cancelDeduction(m, taken.requestId);
      const outcomes = await sameBothWays(m, []);
      expect(creditOf(outcomes, m)).toMatchObject({ ledgerCents: 4_800, money: { givenCents: 5_000, takenOffCents: 200 } });
    }, 60_000);

    it("a deduction over two Xero notes, cancelled once the first was corrected: only the second's cents come back (#5551)", async () => {
      const m = await t.member("part-cancel");
      await t.grant(m, 500, "No note");
      for (const [cents, name] of [[1_000, "First"], [2_000, "Second"]] as const) {
        const id = await t.grant(m, cents, name);
        await prisma.memberCredit.update({ where: { id }, data: { xeroCreditNoteId: `${t.prefix}part-${name}` } });
      }
      const taken = await t.deduct(m, 3_300);
      const lines = { where: { correction: { requestId: taken.requestId } } } as const;
      // As the worker leaves it: the first note's line recorded, the second's refused by Xero.
      const first = await prisma.adminCreditDeductionCorrectionLine.updateMany({ where: { ...lines.where, xeroCreditNoteId: `${t.prefix}part-First` }, data: { completedAt: new Date() } });
      expect(first.count).toBe(1);
      const unfinished = await prisma.adminCreditDeductionCorrectionLine.findFirstOrThrow({ where: { ...lines.where, completedAt: null } });
      await t.cancelDeduction(m, taken.requestId);
      expect(await prisma.adminCreditDeductionCorrection.findUniqueOrThrow({ where: { requestId: taken.requestId } })).toMatchObject({ status: "COMPLETED", cancelledAt: expect.any(Date) });
      const outcomes = await sameBothWays(m, []);
      const keptCents = 3_300 - unfinished.amountCents;
      expect(creditOf(outcomes, m)).toMatchObject({ ledgerCents: 3_500 - keptCents, money: { givenCents: 3_500, takenOffCents: keptCents } });
    }, 60_000);

    it("credit spent in Xero outside the app and put back, and a booking's part let go for one", async () => {
      const m = await t.member("outside");
      const mirrored = await t.grant(m, 4_000);
      await t.outsideSpend(mirrored, `${t.prefix}mirrored`, 4_000, 1_000);
      await t.outsideSpend(mirrored, `${t.prefix}mirrored`, 4_000, 3_000);
      await t.outsideSpend(mirrored, `${t.prefix}mirrored`, 4_000, 1_000);
      await t.deduct(m, 3_000, "Spend the rest");
      const converged = await t.grant(m, 5_000, "Second");
      const booking = await t.book(m, "outside", 2_000);
      await t.converge(converged, `${t.prefix}converged`, booking, 5_000, 2_000);
      const outcomes = await sameBothWays(m, [booking]);
      expect(creditOf(outcomes, m)).toMatchObject({ ledgerCents: 3_000, appCents: 3_000 });
      expect(bookingOf(outcomes, booking)).toMatchObject({ money: { credit: { spentCents: 2_000, givenBackCents: 2_000 } }, notes: [{ kind: "STILL_OWED", cents: 2_000 }] });
    }, 60_000);

    it("a review's share given back as account credit is counted once", async () => {
      const m = await t.member("review");
      await t.grant(m, 8_000);
      const booking = await t.book(m, "review", 8_000);
      await t.removeGuest(booking);
      const outcomes = await sameBothWays(m, [booking]);
      const back = (await prisma.memberCredit.findMany({ where: { memberId: m, amountCents: { gt: 0 }, OR: [{ sourceBookingId: booking }, { appliedToBookingId: booking }] } })).reduce((sum, row) => sum + row.amountCents, 0);
      expect(bookingOf(outcomes, booking)).toMatchObject({ money: { chargeCents: 10_000, receiptCents: 12_000, credit: { spentCents: 8_000, givenBackCents: back } } });
    }, 60_000);

    it("a group joiner's own account credit, with the whole group: the organiser pays what the credit left", async () => {
      const m = await t.member("joiner");
      const group = groupHistory(t.prefix, "credit", "INTERNET_BANKING", 2);
      await createGroupHistory(prisma, t.names, group);
      await settleGroupHistory(group);
      const [dearer, other] = group.children as [string, string];
      await prisma.booking.update({ where: { id: dearer }, data: { memberId: m } });
      await postHistoryEdit(prisma, { ...t.names, memberId: m }, dearer, `${dearer}-rise`, { reprice: { guestId: `${dearer}-g1`, stayDate: new Date("2027-10-02T00:00:00.000Z"), priceCents: 3_250 }, changeFeeCents: 0 });
      await stripGroupLines(prisma, group);
      await t.grant(m, 1_500);
      await t.spend(m, dearer, 1_000);
      await t.strip([m], []);
      const { outcomes, journal } = await t.look({ bookingId: other });
      expect(outcomes, JSON.stringify(outcomes)).toMatchObject([
        { kind: "GROUP_READY", settlementId: group.settlement, joiners: expect.arrayContaining([
          expect.objectContaining({ bookingId: dearer, money: expect.objectContaining({ chargeCents: 5_500, receiptCents: 4_500, leftOwingCents: 0, credit: { spentCents: 1_000, givenBackCents: 0 } }) }),
          expect.objectContaining({ bookingId: other, money: expect.objectContaining({ leftOwingCents: 0 }) }),
        ]) },
        { kind: "CREDIT_READY", memberId: m, ledgerCents: 500, appCents: 500 },
      ]);
      expect(journal.balances[`${dearer} MEMBER_RECEIVABLE`]).toBeUndefined();
      // Were the credit unprovable, the whole group would go with it: half of one payment is never posted.
      await prisma.adminCreditAdjustmentRequest.updateMany({ where: { memberId: m }, data: { description: " " } });
      const without = await t.look({ bookingId: other });
      expect(without.outcomes, JSON.stringify(without.outcomes)).toMatchObject([
        { kind: "GROUP_LEFT_OUT", reason: "GROUP_JOINER_LEFT_OUT", joiner: { bookingId: dearer, reason: "CREDIT_LEFT_OUT" } },
        { kind: "CREDIT_LEFT_OUT", memberId: m, ledgerCents: 0, appCents: 500, rows: [{ cents: 1_500, reason: "incomplete approval" }, { cents: -1_000, reason: "older unposted lot" }] },
      ]);
      expect(without.journal.balances).toEqual({});
    }, 60_000);

    it("members merged before the ledger: both their credit, in the name of the one who was kept", async () => {
      const [keeper, loser] = [await t.member("keeper"), await t.member("loser")];
      await t.grant(keeper, 2_000);
      await t.grant(loser, 3_000);
      const booking = await t.book(loser, "merged", 1_000);
      await t.strip([keeper, loser], [booking]);
      await t.merge(keeper, loser);
      const { outcomes } = await t.look({ memberId: keeper });
      expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "READY", bookingId: booking, money: { leftOwingCents: 0 } }, { kind: "CREDIT_READY", memberId: keeper, ledgerCents: 4_000, appCents: 4_000 }]);
    }, 60_000);

    it("merged since, with the booking's charge in the journal under the other name: that credit is listed, and the rest stands", async () => {
      const [keeper, loser] = [await t.member("keeper-2"), await t.member("loser-2")];
      await t.grant(loser, 3_000);
      const booking = await t.book(loser, "merged-since", 0);
      await t.strip([loser], [booking]);
      // Charged and paid in the live journal, its credit from before.
      await prisma.booking.update({ where: { id: booking }, data: { createdAt: new Date() } });
      const { backPostBooking } = await import("@/lib/booking-ledger-back-post");
      const { trialContext } = await import("@/lib/__tests__/support/member-money-credit-history");
      const context = await trialContext();
      await prisma.$transaction((tx) => backPostBooking(tx, booking, context), { timeout: 30_000 });
      const credit = await import("@/lib/member-credit");
      const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
      t.tick();
      await prisma.$transaction((tx) => credit.applyCreditToBooking(loser, 1_000, booking, tx, CLUB_FORMAT_TEST));
      await prisma.payment.update({ where: { bookingId: booking }, data: { creditAppliedCents: 1_000 } });
      await t.merge(keeper, loser);
      const { outcomes } = await t.look({ memberId: keeper });
      expect(rowsOf(creditOf(outcomes, keeper)), JSON.stringify(outcomes)).toEqual([[-1_000, "merged member"]]);
      expect(bookingOf(outcomes, booking)).toMatchObject({ kind: "LEFT_OUT", reason: "CREDIT_LEFT_OUT" });
    }, 60_000);
  });

  describe("nothing to post", () => {
    it("$20.00 spent on a booking cancelled unpaid and all returned blocks no later spend", async () => {
      const m = await t.member("never-sold");
      await t.grant(m, 10_000);
      const unsold = await t.book(m, "never-sold", 2_000, { settle: false });
      await t.cancel(unsold);
      const sold = await t.book(m, "sold-after", 9_000);
      await t.strip([m], [unsold, sold]);
      const { outcomes, tries } = await t.look({ memberId: m });
      expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "NOT_A_SALE", bookingId: unsold }, { kind: "READY", bookingId: sold },
        { kind: "CREDIT_READY", ledgerCents: 1_000, appCents: 1_000, notes: [{ kind: "NEVER_SOLD", cents: 2_000 }] }]);
      expect(tries).toBe(1);
    }, 60_000);

    it("$20.00 on a booking not paid yet is a note, and a later spend does not take it", async () => {
      const m = await t.member("not-paid");
      const first = await t.grant(m, 2_000);
      const unpaid = await t.book(m, "not-paid", 2_000, { settle: false });
      const second = await t.grant(m, 1_500, "Second");
      const paid = await t.book(m, "paid-after", 1_000);
      await t.strip([m], [unpaid, paid]);
      const { outcomes, journal } = await t.look({ memberId: m });
      expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "NOT_A_SALE", bookingId: unpaid, awaitingCents: 18_000 }, { kind: "READY", bookingId: paid },
        { kind: "CREDIT_READY", ledgerCents: 2_500, appCents: 500, notes: [{ kind: "ON_A_BOOKING_NOT_PAID", cents: 2_000 }] }]);
      expect(journal.balances).toMatchObject({ [`credit ${first}`]: -2_000, [`credit ${second}`]: -500 });
    }, 60_000);
  });

  describe("never guessed", () => {
    it("a booking no record dates is left out with the $80.00 it gave back, and so is the spend that needs it", async () => {
      const m = await t.member("undated");
      const source = await t.book(m, "a-undated", 0);
      await t.cancel(source);
      const later = await t.book(m, "b-needs-it", 5_000);
      const apart = await t.book(m, "c-apart", 0);
      await t.strip([m], [source, later, apart]);
      await prisma.bookingEvent.deleteMany({ where: { bookingId: source, type: "CANCELLED" } });
      const { outcomes, journal } = await t.look({ memberId: m });
      expect(outcomes, JSON.stringify(outcomes)).toMatchObject([
        { kind: "LEFT_OUT", bookingId: source, reason: "DATE_UNKNOWN" },
        { kind: "LEFT_OUT", bookingId: later, reason: "CREDIT_LEFT_OUT", detail: `$50.00 of account credit spent on it cannot be proved (member ${m})`, figures: { creditSpentCents: 5_000 } },
        { kind: "CREDIT_LEFT_OUT", ledgerCents: 0, appCents: 5_000, problems: [], rows: [
          { cents: 10_000, reason: "booking left out", waitsFor: source, detail: expect.stringContaining("is DATE_UNKNOWN") },
          { cents: -5_000, reason: "older unposted lot", waitsFor: null, detail: expect.stringContaining("which is left out") },
        ] },
      ]);
      expect(journal.balances).toEqual({});
      // A booking with no credit on it is no part of this.
      expect(outcomes.some((each) => "bookingId" in each && each.bookingId === apart)).toBe(false);
    }, 60_000);

    it("what a left-out spend took is nobody else's: the next spend takes the next credit", async () => {
      const m = await t.member("held");
      const first = await t.grant(m, 6_000);
      const broken = await t.book(m, "a-broken", 6_000);
      const second = await t.grant(m, 4_000, "Second");
      const fine = await t.book(m, "b-fine", 4_000);
      await t.cancel(broken);
      await t.strip([m], [broken, fine]);
      await prisma.bookingEvent.deleteMany({ where: { bookingId: broken, type: "CANCELLED" } });
      const { outcomes, journal } = await t.look({ memberId: m });
      expect(bookingOf(outcomes, fine), JSON.stringify(outcomes)).toMatchObject({ kind: "READY", money: { leftOwingCents: 0 } });
      expect(journal.balances[`credit ${first}`]).toBe(-6_000);
      expect(journal.balances[`credit ${second}`]).toBeUndefined();
    }, 60_000);

    it("a grant from before officers chose an account is goodwill, said so; the member's own money with no account is listed", async () => {
      const m = await t.member("old-grants");
      const old = await t.grant(m, 10_000, "Old grant");
      await prisma.adminCreditAdjustmentRequest.update({ where: { id: (await prisma.memberCredit.findUniqueOrThrow({ where: { id: old } })).approvalRequestId! }, data: { grantAccount: null } });
      await t.strip([m], []);
      expect(creditOf((await t.look({ memberId: m })).outcomes, m)).toMatchObject({ kind: "CREDIT_READY", notes: [{ kind: "GOODWILL_ASSUMED", cents: 10_000 }] });
      await prisma.adminCreditAdjustmentRequest.updateMany({ where: { memberId: m }, data: { grantAccount: "MEMBER_OWN_MONEY" } });
      expect(creditOf((await t.look({ memberId: m })).outcomes, m)).toMatchObject({ kind: "CREDIT_LEFT_OUT", rows: [{ reason: "incomplete approval", detail: "it was the member's own money, and the app did not keep which account it arrived in" }] });
    }, 60_000);

    it("a deduction two credits on one note could each have paid is listed, and so is a later row that needs either", async () => {
      const m = await t.member("shared-note");
      const pair = [await t.grant(m, 1_000), await t.grant(m, 1_000, "Second")];
      await prisma.memberCredit.updateMany({ where: { id: { in: pair } }, data: { xeroCreditNoteId: `${t.prefix}shared` } });
      await t.deduct(m, 1_400);
      await t.strip([m], []);
      expect(creditOf((await t.look({ memberId: m })).outcomes, m)).toMatchObject({ rows: [{ cents: -1_400, reason: "over remaining", detail: "it could have come from more than one credit, and the app did not keep which" }] });
      await t.grant(m, 500, "Third");
      const booking = await t.book(m, "shared-note", 700);
      await t.strip([m], [booking]);
      expect(rowsOf(creditOf((await t.look({ memberId: m })).outcomes, m))).toEqual([[-1_400, "over remaining"], [-700, "older unposted lot"]]);
      // Had it taken all they held, there would be nothing to choose.
      const all = await t.member("shared-note-all");
      const both = [await t.grant(all, 1_000), await t.grant(all, 1_000, "Second")];
      await prisma.memberCredit.updateMany({ where: { id: { in: both } }, data: { xeroCreditNoteId: `${t.prefix}shared-all` } });
      await t.deduct(all, 2_000);
      await sameBothWays(all, []);
    }, 60_000);

    it("a booking with two restores, as before #1636, is left out with every credit row on it", async () => {
      const m = await t.member("twice");
      await t.grant(m, 4_000);
      const booking = await t.book(m, "twice", 4_000);
      await t.cancel(booking);
      const restored = await prisma.memberCredit.findUniqueOrThrow({ where: { restoredFromBookingId: booking } });
      t.tick();
      await prisma.memberCredit.create({ data: { memberId: m, amountCents: 500, type: "CANCELLATION_REFUND", description: restored.description, sourceBookingId: booking } });
      await t.strip([m], [booking]);
      const { outcomes } = await t.look({ memberId: m });
      expect(creditOf(outcomes, m), JSON.stringify(outcomes)).toMatchObject({ kind: "CREDIT_LEFT_OUT", ledgerCents: 4_000, rows: [-4_000, 2_000, 8_000, 500].map((cents) => ({ cents, reason: "booking left out" })) });
    }, 60_000);

    it("credit the journal holds at other cents than the app is found by the balance, and its bookings go with it", async () => {
      const m = await t.member("moved");
      const grant = await t.grant(m, 5_000);
      const booking = await t.book(m, "moved", 1_000);
      await prisma.memberCredit.update({ where: { id: grant }, data: { amountCents: 5_100 } });
      const { outcomes } = await t.look({ memberId: m });
      expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "LEFT_OUT", bookingId: booking, reason: "CREDIT_LEFT_OUT" },
        { kind: "CREDIT_LEFT_OUT", ledgerCents: 4_000, appCents: 4_100, rows: [], problems: expect.arrayContaining([`credit row ${grant} is $51.00, and the journal holds $50.00 for it`]) }]);
    }, 60_000);
  });
});

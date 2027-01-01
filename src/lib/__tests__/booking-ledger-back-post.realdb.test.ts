/**
 * Real-PostgreSQL proof of the booking-ledger back-post (#3583 PR 2; design
 * `docs/design/booking-ledger.md` §6, §7).
 *
 * Histories are built by the real writers and their lines deleted
 * (`support/booking-ledger-history.ts`), which is what a booking made before
 * #3580–#3582 holds. The back-post must post every one of them so the census
 * finds nothing to say — confirmation exact and inexact, card, internet-banking
 * and credit settlement, a refund, a cancellation and its hand-back, an edit
 * from before #3582 beside one from after it, a review closure and a change fee
 * — list the booking it cannot post with its reason and post nothing for it,
 * post nothing on a second run, and stay one set of lines when a live edit or
 * refund races it on the same booking. Since #3854 it also posts a group
 * organiser's settled children — card and Internet Banking settles, organiser
 * cancels under a frozen pre-#3653 card plan and an Internet Banking plan, and
 * #3653 refunds — through the live group posters' keys, so a live cancel,
 * replay or refund after (or racing) it posts nothing twice, and a child it
 * cannot post (shares that do not reconcile, a #3653 refund whose retry is
 * exhausted) is listed `CANNOT POST` and holds the census's gate, live and
 * after the back-post (#3854 F1, K1, K2).
 *
 * Skipped unless `RUN_CONCURRENCY_RACE_TESTS=1`; it reuses the guarded,
 * disposable loopback PostgreSQL the shard provisions (#1881), and cleans its
 * own `race-3583b-` fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { BookingLedgerCensusReport } from "@/lib/booking-ledger-projection-census-report";
import {
  buildBookingLedgerHistories,
  cleanHistories,
  createHistoryBooking,
  createLegacyRefundedCancellation,
  historyNames,
  historyPromoCodePrefix,
  parkHistoryStrand,
  postHistoryEdit,
  seedHistoryFixtures,
  settleHistoryByCard,
  storeRefundEvidence,
  stripAllLines,
  type HistoryName,
} from "@/lib/__tests__/support/booking-ledger-history";
import {
  buildGroupLedgerHistories,
  buildPromoHandBackGroup,
  cancelGroupHistory,
  createGroupHistory,
  GROUP_CHILD_CENTS,
  GROUP_NIGHT_CENTS,
  groupHistory,
  groupHistoryStripe,
  reserveGroupChildReduction,
  runGroupChildRefund,
  settleGroupHistory,
  stripGroupLines,
  type GroupHistory,
  type GroupHistoryName,
} from "@/lib/__tests__/support/booking-ledger-group-history";
import { moneyOutsideLedgerSnapshot } from "@/lib/__tests__/support/money-outside-ledger-snapshot";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { RESTORED_CREDIT_PREFIX } from "@/lib/member-credit-booking-rows";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-3583b-";
const NAMES = historyNames(PREFIX);

let prisma: PrismaClient;
let backPost: typeof import("@/lib/booking-ledger-back-post");
let censusStore: typeof import("@/lib/booking-ledger-projection-census-store");

async function census(): Promise<BookingLedgerCensusReport> {
  return censusStore.censusBookingLedgerProjection(prisma);
}

/** Everything the report says about one booking, so another suite's rows cannot colour it. */
function about(report: BookingLedgerCensusReport, bookingId: string) {
  return {
    disagreements: report.disagreements.filter((row) => row.bookingId === bookingId),
    coverage: Object.entries(report.coverage).flatMap(([kind, ids]) => (ids.includes(bookingId) ? [kind] : [])),
    integrity: report.integrity.findings.filter((finding) => finding.bookingId === bookingId).map((finding) => finding.kind),
    classes: Object.entries(report.classes).flatMap(([name, entry]) =>
      entry.instances.filter((instance) => instance.bookingId === bookingId).map((instance) => `${name}:${instance.identity}`),
    ),
  };
}

const NOTHING = { disagreements: [], coverage: [], integrity: [], classes: [] };

async function runOne(bookingId: string, apply: boolean) {
  const run = await backPost.runBookingLedgerBackPost({ client: prisma, apply, bookingIds: [bookingId] });
  return run.outcomes[0]!;
}

async function lines(bookingId: string) {
  return prisma.bookingLedgerLine.findMany({
    where: { bookingId },
    orderBy: { id: "asc" },
    select: { id: true, kind: true, anchorKind: true, anchorId: true, quantity: true, amountCents: true, postingKey: true, reversesLineId: true },
  });
}

(RUN ? describe : describe.skip)("the booking-ledger back-post, against PostgreSQL and the real writers (#3583)", () => {
  let built: Record<HistoryName, string>;

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Booking-ledger back-post");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    backPost = await import("@/lib/booking-ledger-back-post");
    censusStore = await import("@/lib/booking-ledger-projection-census-store");
    await cleanHistories(prisma, PREFIX);
    await seedHistoryFixtures(prisma, PREFIX);
    built = await buildBookingLedgerHistories(prisma, PREFIX);
  }, 300_000);

  afterAll(async () => {
    if (!prisma || process.env.KEEP_3583B === "1") return;
    await cleanHistories(prisma, PREFIX);
  }, 120_000);

  it("before the back-post, the census holds the gate on every history: the gap is real", async () => {
    const report = await census();
    for (const id of Object.values(built)) {
      const found = about(report, id);
      expect(found.coverage.length + found.disagreements.length, id).toBeGreaterThan(0);
    }
  });

  it("the dry run reports what --apply would post, and commits nothing", async () => {
    const before = await prisma.bookingLedgerLine.count({ where: { bookingId: { in: Object.values(built) } } });
    for (const id of Object.values(built)) {
      const outcome = await runOne(id, false);
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "POSTED", lineIds: [] });
    }
    expect(await prisma.bookingLedgerLine.count({ where: { bookingId: { in: Object.values(built) } } })).toBe(before);
  }, 120_000);

  it("--apply posts every history so the census finds nothing to say, each through the live posters' own keys", async () => {
    for (const id of Object.values(built)) {
      const before = new Set((await lines(id)).map((line) => line.id));
      const outcome = await runOne(id, true);
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "POSTED" });
      // The run names every line it inserted, so they can be found again.
      const inserted = (await lines(id)).map((line) => line.id).filter((lineId) => !before.has(lineId)).sort();
      if (outcome.kind === "POSTED") expect(outcome.lineIds, id).toEqual(inserted);
    }
    const report = await census();
    for (const [name, id] of Object.entries(built)) {
      const expected = name === "cash-cancel-handback" ? { ...NOTHING, classes: ["REFUND_MIRROR_HAND_BACK:REFUNDED"] } : NOTHING;
      expect(about(report, id), name).toEqual(expected);
    }

    // Exact and inexact strands alike: one line per guest-night, confirmation-keyed.
    const inexact = await lines(built.inexact);
    const nights = inexact.filter((line) => line.kind === "GUEST_NIGHT");
    expect(nights).toHaveLength(4);
    expect(nights.every((line) => line.quantity === 1 && line.postingKey?.startsWith(`confirmation:${built.inexact}:night:`))).toBe(true);
    // ...so a later closure can read the live ledger as a before side (decision A).
    const { findPostedChargeLines } = await import("@/lib/booking-ledger-read");
    const { pricingSideFromLiveLedger } = await import("@/lib/booking-ledger-modification-posting");
    const guests = await prisma.bookingGuest.findMany({ where: { bookingId: built.inexact }, select: { id: true, isMember: true } });
    expect(pricingSideFromLiveLedger(await findPostedChargeLines(prisma, built.inexact), guests, 0)).not.toBeNull();

    // The pre-#3582 removal is posted on its own row, keyed by the edit's key
    // functions; the date shift that posted live is untouched.
    const edits = await lines(built["card-refund-edits"]);
    const removal = edits.filter((line) => line.anchorId === `${built["card-refund-edits"]}-removal`);
    expect(removal.map((line) => [line.kind, line.amountCents])).toEqual([
      ["GUEST_NIGHT", -5_000],
      ["GUEST_NIGHT", -5_000],
    ]);
    expect(removal.every((line) => line.postingKey?.startsWith("reversal:") && line.reversesLineId !== null)).toBe(true);
    // ...its stored narration lines were read only to check that total.
    const stored = await prisma.bookingModification.findUniqueOrThrow({ where: { id: `${built["card-refund-edits"]}-removal` }, select: { priceLines: true } });
    expect(stored.priceLines).not.toBeNull();

    // The closure's re-price, from before #3582, posts on its own PRICE_REBASE row.
    const rebase = await prisma.bookingModification.findFirstOrThrow({ where: { bookingId: built["review-closure"], modificationType: "PRICE_REBASE" }, select: { id: true } });
    const repriced = (await lines(built["review-closure"])).filter((line) => line.anchorId === rebase.id);
    expect(repriced.map((line) => line.amountCents).sort((a, b) => a - b)).toEqual([-5_000, 2_000]);
    expect(repriced.map((line) => line.postingKey?.split(":")[0]).sort()).toEqual(["modification", "reversal"]);

    // The change fee posts under the edit's own key.
    const fee = await lines(built["change-fee"]);
    expect(fee.filter((line) => line.kind === "CHANGE_FEE").map((line) => [line.postingKey, line.amountCents])).toEqual([
      [`modification:${built["change-fee"]}-fee:change-fee`, 1_500],
    ]);

    // The cancellation took the stay back and kept the policy's half; the hand-back paid the rest.
    const cancelled = await lines(built["cash-cancel-handback"]);
    expect(cancelled.filter((line) => line.kind === "CANCELLATION_FEE").map((line) => line.amountCents)).toEqual([10_000]);
    expect(cancelled.filter((line) => line.kind === "BANK_REFUND").map((line) => line.amountCents)).toEqual([-10_000]);
  }, 120_000);

  it("a second --apply posts nothing new", async () => {
    const before = await prisma.bookingLedgerLine.count({ where: { bookingId: { startsWith: PREFIX } } });
    for (const id of Object.values(built)) expect(await runOne(id, true), id).toMatchObject({ kind: "NOTHING_TO_POST" });
    expect(await prisma.bookingLedgerLine.count({ where: { bookingId: { startsWith: PREFIX } } })).toBe(before);
  }, 120_000);

  it("two unposted edits anchor on the later one, and a second and third run find nothing left (review M1)", async () => {
    const id = built["two-edits"];
    const rows = await lines(id);
    expect(rows.filter((line) => line.anchorId === `${id}-e1`)).toEqual([]);
    expect(rows.filter((line) => line.anchorId === `${id}-e2`).map((line) => [line.kind, line.amountCents]).sort()).toEqual([
      ["CHANGE_FEE", 500],
      ["GUEST_NIGHT", -5_000],
      ["GUEST_NIGHT", -5_000],
      ["GUEST_NIGHT", -5_000],
      ["GUEST_NIGHT", 6_000],
    ]);
    for (const run of [2, 3]) expect(await runOne(id, true), `run ${run}`).toMatchObject({ kind: "NOTHING_TO_POST" });
    expect(about(await census(), id)).toEqual(NOTHING);
  }, 120_000);

  it("a refused live edit with no later posted edit stays coverage, and the back-post then posts it", async () => {
    const id = built["two-edits"];
    // As a refused edit leaves it: its rows written, its price moved, no line.
    const nightsBefore = await prisma.bookingGuestNight.findFirstOrThrow({ where: { bookingGuestId: `${id}-g1`, stayDate: new Date("2027-08-01T00:00:00.000Z") } });
    await prisma.bookingGuestNight.update({ where: { id: nightsBefore.id }, data: { priceCents: 4_000 } });
    await prisma.booking.update({ where: { id }, data: { totalPriceCents: { decrement: 1_000 }, finalPriceCents: { decrement: 1_000 } } });
    vi.setSystemTime(new Date(Date.now() + 60_000));
    await prisma.bookingModification.create({
      data: { id: `${id}-refused`, bookingId: id, memberId: NAMES.officerId, modificationType: "GUEST_UPDATE", previousData: {}, newData: {}, priceDiffCents: -1_000 },
    });
    expect(about(await census(), id).coverage).toContain("UNPOSTED_EDIT");
    expect(await runOne(id, true)).toMatchObject({ kind: "POSTED" });
    expect(about(await census(), id)).toEqual(NOTHING);
    expect(await runOne(id, true)).toMatchObject({ kind: "NOTHING_TO_POST" });
  }, 120_000);

  /** An edit the live poster refused: its rows and price written, its fee charged, no line. */
  async function refusedEdit(bookingId: string, id: string, change: { guestId?: string; stayDate?: Date; priceCents?: number; priceDiffCents: number; changeFeeCents?: number }) {
    vi.setSystemTime(new Date(Date.now() + 60_000));
    if (change.guestId && change.stayDate && change.priceCents !== undefined) {
      await prisma.bookingGuestNight.updateMany({ where: { bookingGuestId: change.guestId, stayDate: change.stayDate }, data: { priceCents: change.priceCents } });
    }
    await prisma.booking.update({ where: { id: bookingId }, data: { totalPriceCents: { increment: change.priceDiffCents }, finalPriceCents: { increment: change.priceDiffCents } } });
    if (change.changeFeeCents) await prisma.payment.update({ where: { bookingId }, data: { changeFeeCents: { increment: change.changeFeeCents } } });
    await prisma.bookingModification.create({
      data: { id, bookingId, memberId: NAMES.officerId, modificationType: "GUEST_UPDATE", previousData: {}, newData: {}, priceDiffCents: change.priceDiffCents, changeFeeCents: change.changeFeeCents ?? 0 },
    });
  }

  const N1 = new Date("2027-08-01T00:00:00.000Z");
  const N2 = new Date("2027-08-02T00:00:00.000Z");

  it("a refused edit, a posted one, and another refused: coverage before, posted with the carried one on the retry, and done after (delta M-1)", async () => {
    const id = `${PREFIX}refused-posted-refused`;
    await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${id}` } });
    await settleHistoryByCard(id, 20_000);
    await refusedEdit(id, `${id}-a`, { guestId: `${id}-g1`, stayDate: N1, priceCents: 6_000, priceDiffCents: 1_000 });
    await postHistoryEdit(prisma, NAMES, id, `${id}-b`, { reprice: { guestId: `${id}-g2`, stayDate: N2, priceCents: 5_200 }, changeFeeCents: 0 });
    expect((await lines(id)).some((line) => line.anchorId === `${id}-b`)).toBe(true);
    await refusedEdit(id, `${id}-c`, { guestId: `${id}-g2`, stayDate: N1, priceCents: 5_500, priceDiffCents: 500 });

    // Coverage, which the owner cannot sign off — never a signable disagreement.
    const before = about(await census(), id);
    expect(before.disagreements).toEqual([]);
    expect(before.coverage).toContain("UNPOSTED_EDIT");

    expect(await runOne(id, true)).toMatchObject({ kind: "POSTED" });
    expect((await lines(id)).filter((line) => line.anchorId === `${id}-c`).length).toBeGreaterThan(0);
    expect(about(await census(), id)).toEqual(NOTHING);
    expect(await runOne(id, true)).toMatchObject({ kind: "NOTHING_TO_POST" });
  }, 120_000);

  it("a refused edit's change fee posts even when a later posted edit left the nights in step (delta M-2)", async () => {
    const id = `${PREFIX}carried-fee`;
    await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${id}` } });
    await settleHistoryByCard(id, 20_000);
    await refusedEdit(id, `${id}-a`, { priceDiffCents: 0, changeFeeCents: 700 });
    await postHistoryEdit(prisma, NAMES, id, `${id}-b`, { reprice: { guestId: `${id}-g2`, stayDate: N2, priceCents: 5_200 }, changeFeeCents: 0 });

    expect(await runOne(id, true)).toMatchObject({ kind: "POSTED" });
    expect((await lines(id)).filter((line) => line.kind === "CHANGE_FEE").map((line) => [line.postingKey, line.amountCents])).toEqual([
      [`modification:${id}-a:change-fee`, 700],
    ]);
    expect(about(await census(), id)).toEqual(NOTHING);
    expect(await runOne(id, true)).toMatchObject({ kind: "NOTHING_TO_POST" });
  }, 120_000);

  it("a cancellation from before #3611 replays its kept figure from the frozen retained figure and the credit rows", async () => {
    const id = `${PREFIX}pre-3611-cancel`;
    await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${id}` } });
    await settleHistoryByCard(id, 20_000);
    const { cancelBooking } = await import("@/lib/booking-cancel");
    const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
    // Card refund by credit: the policy's half goes back as account credit, no provider call.
    expect((await cancelBooking(id, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "credit")).status).toBe(200);
    const event = await prisma.bookingEvent.findFirstOrThrow({ where: { bookingId: id, type: "CANCELLED" }, select: { id: true, snapshot: true } });
    const before3611 = { ...(event.snapshot as Record<string, unknown>) };
    delete before3611.ledger;
    await prisma.bookingEvent.update({ where: { id: event.id }, data: { snapshot: before3611 as never } });
    await stripAllLines(prisma, id);

    const outcome = await runOne(id, true);
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "POSTED" });
    // The half credited to account raised the refunded column: named, as live.
    expect(about(await census(), id)).toEqual({ ...NOTHING, classes: ["REFUND_MIRROR_CREDIT_ALLOCATION:REFUNDED"] });
    expect((await lines(id)).filter((line) => line.kind === "CANCELLATION_FEE").map((line) => line.amountCents)).toEqual([10_000]);
  }, 120_000);

  /**
   * A cancellation from before #3611 of a booking paid part by credit: 20,000
   * of stay, 15,000 by card and 5,000 of credit, cancelled to account credit
   * under the 50% policy. The club keeps 7,500 of the card money and 2,500 of
   * the credit, so 2,500 of the credit is restored and the fee is 10,000
   * (7,500 + 5,000 - 2,500). The real cancel writes the restore; `restoreRow`
   * then says what the row holds: its marker, no marker as before 8 Jul 2026,
   * or neither marker nor a restore's description.
   */
  async function partCreditCancelFromBefore3611(id: string, restoreRow: "marked" | "unmarked" | "not-a-restore"): Promise<void> {
    const { cancelBooking } = await import("@/lib/booking-cancel");
    const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
    const { applyCreditToBooking } = await import("@/lib/member-credit");
    await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 15_000, source: "STRIPE", intent: `pi_${id}` } });
    await prisma.payment.update({ where: { bookingId: id }, data: { creditAppliedCents: 5_000 } });
    await prisma.memberCredit.create({ data: { memberId: NAMES.memberId, amountCents: 5_000, type: "ADMIN_ADJUSTMENT", description: `Opening credit for ${id}` } });
    await prisma.$transaction((tx) => applyCreditToBooking(NAMES.memberId, 5_000, id, tx, CLUB_FORMAT_TEST));
    await settleHistoryByCard(id, 15_000);
    expect((await cancelBooking(id, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "credit")).status).toBe(200);
    const event = await prisma.bookingEvent.findFirstOrThrow({ where: { bookingId: id, type: "CANCELLED" }, select: { id: true, snapshot: true } });
    const before3611 = { ...(event.snapshot as Record<string, unknown>) };
    delete before3611.ledger;
    await prisma.bookingEvent.update({ where: { id: event.id }, data: { snapshot: before3611 as never } });
    const restore = await prisma.memberCredit.findUniqueOrThrow({ where: { restoredFromBookingId: id } });
    expect([restore.amountCents, restore.type, restore.sourceBookingId]).toEqual([2_500, "CANCELLATION_REFUND", id]);
    expect(restore.description).toMatch(new RegExp(`^${RESTORED_CREDIT_PREFIX}`));
    await prisma.memberCredit.update({
      where: { id: restore.id },
      data: {
        // The suite's frozen today (1 Jul 2026), which is before the marker; the column's default is the real clock.
        createdAt: new Date(),
        restoredFromBookingId: restoreRow === "marked" ? id : null,
        ...(restoreRow === "not-a-restore" ? { description: "Cancellation refund to account" } : {}),
      },
    });
    await stripAllLines(prisma, id);
  }

  it("a restore written before 8 Jul 2026 (no marker) posts the kept fee and lines its marked twin posts, and moves no other money", async () => {
    const posted: Record<string, string[]> = {};
    for (const restoreRow of ["marked", "unmarked"] as const) {
      const id = `${PREFIX}part-credit-${restoreRow}`;
      await partCreditCancelFromBefore3611(id, restoreRow);
      const before = await moneyOutsideLedgerSnapshot(prisma, NAMES.memberId, id);
      expect(before.credits.find((credit) => credit.sourceBookingId === id && credit.amountCents === 2_500)?.restoredFromBookingId).toBe(restoreRow === "marked" ? id : null);

      const outcome = await runOne(id, true);
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "POSTED" });
      const stored = await lines(id);
      expect(stored.filter((line) => line.kind === "CANCELLATION_FEE").map((line) => line.amountCents), restoreRow).toEqual([10_000]);
      // The restore's own line, beside the 7,500 of card money credited to account.
      expect(stored.filter((line) => line.kind === "CREDIT_ISSUED").map((line) => line.amountCents).sort((a, b) => a - b), restoreRow).toEqual([-7_500, -2_500]);
      expect(about(await census(), id), restoreRow).toEqual({ ...NOTHING, classes: ["REFUND_MIRROR_CREDIT_ALLOCATION:REFUNDED"] });
      posted[restoreRow] = stored.map((line) => `${line.kind}:${line.anchorKind}:${line.quantity}:${line.amountCents}`).sort();

      // A second run posts nothing and leaves every stored line as it was.
      expect(await runOne(id, true), restoreRow).toMatchObject({ kind: "NOTHING_TO_POST" });
      expect(await lines(id), restoreRow).toEqual(stored);
      // Ledger lines only: no credit row, balance, payment, refund, hand-back or Xero row moved.
      expect(await moneyOutsideLedgerSnapshot(prisma, NAMES.memberId, id), restoreRow).toEqual(before);
    }
    expect(posted.unmarked).toEqual(posted.marked);
    // Charged: the stay posted and reversed, leaving the fee. Held: 15,000 of
    // card and 5,000 of credit in, 7,500 and 2,500 back out as credit.
    const total = (kinds: string[]) => posted.unmarked!.filter((line) => kinds.includes(line.split(":")[0]!)).reduce((sum, line) => sum + Number(line.split(":")[3]), 0);
    expect(total(["GUEST_NIGHT", "CANCELLATION_FEE"])).toBe(10_000);
    expect(total(["CARD_CAPTURE", "CREDIT_APPLIED", "CREDIT_ISSUED"])).toBe(10_000);
    expect(posted.unmarked).toHaveLength(13);
  }, 120_000);

  it("credit minted from the booking that is not a restore is not read as one: the back-post refuses and posts nothing", async () => {
    const id = `${PREFIX}part-credit-not-a-restore`;
    await partCreditCancelFromBefore3611(id, "not-a-restore");
    const before = await moneyOutsideLedgerSnapshot(prisma, NAMES.memberId, id);
    for (const apply of [false, true]) {
      // Nothing restored, so 12,500 kept against 10,000 the money shows: refused, never posted.
      expect(await runOne(id, apply), `apply ${apply}`).toMatchObject({ kind: "CANNOT_POST", reason: "CENSUS_WOULD_NOT_PASS" });
    }
    expect(await lines(id)).toEqual([]);
    expect(await moneyOutsideLedgerSnapshot(prisma, NAMES.memberId, id)).toEqual(before);
  }, 120_000);

  it("a booking it cannot post is listed with its reason, and nothing is posted for it — not even its settlement", async () => {
    const id = `${PREFIX}unpriced`;
    await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${id}` } });
    await settleHistoryByCard(id, 20_000);
    await stripAllLines(prisma, id);
    // A parked edit's review still open: a strand's nights carry no price.
    await parkHistoryStrand(prisma, NAMES, id, `${id}-g2`);

    for (const apply of [false, true]) {
      const outcome = await runOne(id, apply);
      expect(outcome).toMatchObject({ kind: "CANNOT_POST", reason: "UNPRICED_NIGHT" });
    }
    expect(await lines(id)).toEqual([]);
    // The census still names it, so the gate stays shut on it.
    expect(about(await census(), id).coverage).toContain("NO_LINES");

    // And the report says why, in words.
    const run = await backPost.runBookingLedgerBackPost({ client: prisma, apply: false, bookingIds: [id] });
    const { formatBookingLedgerBackPostReport } = await import("@/lib/booking-ledger-back-post-report");
    const text = formatBookingLedgerBackPostReport(run, (cents) => `${cents}`);
    expect(text).toContain(`CANNOT POST  ${id}  UNPRICED_NIGHT`);
  }, 120_000);

  it("a booking whose census would disagree is rolled back and listed with both figures", async () => {
    const id = `${PREFIX}disagrees`;
    await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${id}` } });
    await settleHistoryByCard(id, 20_000);
    await stripAllLines(prisma, id);
    // The mirror says more was captured than any transaction row holds.
    await prisma.payment.update({ where: { id: `${id}-payment` }, data: { amountCents: 25_000 } });

    const outcome = await runOne(id, true);
    expect(outcome).toMatchObject({
      kind: "CANNOT_POST",
      reason: "CENSUS_WOULD_NOT_PASS",
      disagreements: expect.arrayContaining([{ identity: "CAPTURED", columnCents: 25_000, ledgerCents: 20_000, deltaCents: 5_000 }]),
    });
    expect(await lines(id)).toEqual([]);
  }, 120_000);

  describe("rows a pre-ledger payment never had, and the owner's acknowledgements (#4521)", () => {
    const paymentOf = (id: string) =>
      prisma.payment.findUniqueOrThrow({ where: { bookingId: id }, include: { transactions: true, refunds: { orderBy: { stripeRefundId: "asc" } } } });

    /** A confirmed card booking from before payments had rows of their own. */
    async function legacyPaid(name: string): Promise<string> {
      const id = `${PREFIX}${name}`;
      await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${id}` } });
      await settleHistoryByCard(id, 20_000);
      await stripAllLines(prisma, id);
      await prisma.paymentTransaction.deleteMany({ where: { payment: { bookingId: id } } });
      return id;
    }

    it("a cancelled booking's two refunds are recorded under their Stripe ids, the total untouched, and a late webhook adds nothing", async () => {
      const id = built["legacy-card-refunds"];
      const payment = await paymentOf(id);
      expect(payment).toMatchObject({ amountCents: 20_000, refundedAmountCents: 10_000, transactions: [expect.objectContaining({ reason: "legacy_primary_backfill", refundedAmountCents: 10_000 })] });
      expect(payment.refunds.map((refund) => [refund.stripeRefundId, refund.amountCents, refund.paymentTransactionId])).toEqual([
        [`re_${id}-1`, 6_000, payment.transactions[0]!.id],
        [`re_${id}-2`, 4_000, payment.transactions[0]!.id],
      ]);
      expect((await lines(id)).filter((line) => line.kind === "CARD_REFUND").map((line) => line.amountCents).sort()).toEqual([-4_000, -6_000]);

      const { recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions");
      const late = await recordStripeRefundsAgainstTransaction({
        paymentId: payment.id,
        paymentTransactionId: payment.transactions[0]!.id,
        refunds: payment.refunds.map((refund) => ({ id: refund.stripeRefundId, amount: refund.amountCents, currency: "nzd", status: "succeeded", created: null })),
        store: prisma,
      });
      expect(late).toMatchObject({ appliedCents: 0, createdRefundsCount: 0 });
      expect((await paymentOf(id)).refundedAmountCents).toBe(10_000);
      expect(about(await census(), id)).toEqual(NOTHING);
    }, 120_000);

    it("a dry run reports the rows and refunds --apply commits, and commits none", async () => {
      const id = `${PREFIX}legacy-dry`;
      await createLegacyRefundedCancellation(prisma, NAMES, id);
      await storeRefundEvidence(prisma, id, [6_000, 4_000]);
      const dry = await runOne(id, false);
      expect(await lines(id)).toEqual([]);
      expect(await paymentOf(id)).toMatchObject({ transactions: [], refunds: [] });
      const applied = await runOne(id, true);
      expect(applied).toMatchObject({
        kind: "POSTED",
        seededRows: [{ kind: "PRIMARY", amountCents: 20_000, refundedAmountCents: 10_000 }],
        recordedRefunds: [{ stripeRefundId: `re_${id}-1`, amountCents: 6_000 }, { stripeRefundId: `re_${id}-2`, amountCents: 4_000 }],
      });
      expect({ ...applied, lineIds: [] }).toEqual(dry);
      expect(await runOne(id, true)).toMatchObject({ kind: "NOTHING_TO_POST", seededRows: [], recordedRefunds: [] });
    }, 120_000);

    it.each([["no stored record", []], ["one cent short", [6_000, 3_999]]])("refunds that cannot be proved (%s) refuse the booking whole, with both figures", async (name, cents) => {
      const id = `${PREFIX}legacy-unproven-${name.replaceAll(" ", "-")}`;
      await createLegacyRefundedCancellation(prisma, NAMES, id);
      await storeRefundEvidence(prisma, id, cents);
      const provenCents = cents.reduce((sum, refund) => sum + refund, 0);
      expect(await runOne(id, true)).toMatchObject({
        kind: "CANNOT_POST",
        reason: "LEGACY_REFUND_UNPROVEN",
        detail: expect.stringContaining("member-money:stripe-evidence --since"),
        disagreements: [expect.objectContaining({ columnCents: 10_000, ledgerCents: provenCents, deltaCents: 10_000 - provenCents })],
      });
      expect(await lines(id)).toEqual([]);
      expect(await paymentOf(id)).toMatchObject({ transactions: [], refunds: [] });
    }, 120_000);

    // MUTATION (ALP-1426): leave the V3 hand-back out of `legacySeedCents` and the back-post asks Stripe for a card refund nobody made.
    it("a late payment handed back by bank on a deleted booking is never asked of Stripe as a card refund", async () => {
      const id = `${PREFIX}legacy-deleted-hand-back`;
      const paymentIntentId = `pi_${id}`;
      await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE" } });
      const { cancelBooking } = await import("@/lib/booking-cancel");
      expect((await cancelBooking(id, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
      const { deleteBooking } = await import("@/lib/booking-delete");
      expect((await deleteBooking({ bookingId: id, actor: { memberId: NAMES.officerId, role: "ADMIN" }, reason: "Entered twice" })).status).toBe(200);
      // Only now does the card payment land.
      await prisma.payment.update({ where: { bookingId: id }, data: { status: "SUCCEEDED", stripePaymentIntentId: paymentIntentId } });
      // The late capture's webhook looks its charge up, which fills in the row the old payment never had.
      const { findPaymentTransactionByIntentId } = await import("@/lib/payment-transactions");
      await findPaymentTransactionByIntentId({ paymentIntentId });
      const { deletedBookingModificationRefundReason } = await import("@/lib/late-capture-reason-sentences");
      const task = await prisma.manualRefundTask.create({
        data: { bookingId: id, paymentId: `${id}-payment`, kind: "DELETED_BOOKING_LATE_CAPTURE", amountCents: 20_000, reason: deletedBookingModificationRefundReason(paymentIntentId) },
      });
      const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
      await resolveManualRefundTask(
        { taskId: task.id, resolution: "completed", note: null, actingMemberId: NAMES.officerId, confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null },
        CLUB_FORMAT_TEST,
      );
      expect(await paymentOf(id)).toMatchObject({ refundedAmountCents: 20_000, refunds: [], transactions: [expect.objectContaining({ reason: "legacy_primary_backfill", refundedAmountCents: 20_000 })] });
      await stripAllLines(prisma, id);
      // No line records the hand-back, so the booking still reads as holding the $200.00: a difference the owner can sign off.
      for (const apply of [false, true]) {
        expect(await runOne(id, apply), `apply ${apply}`).toMatchObject({
          kind: "CANNOT_POST", reason: "CENSUS_WOULD_NOT_PASS", coverage: [], disagreements: [{ identity: "PRICE", columnCents: 0, ledgerCents: -20_000, deltaCents: 20_000 }],
        });
      }
      expect(await lines(id)).toEqual([]);
      const signedOff = { bookingId: id, identity: "PRICE" as const, cents: 20_000, reference: "handed back by bank" };
      const run = await backPost.runBookingLedgerBackPost({ client: prisma, apply: true, bookingIds: [id], acknowledgements: [signedOff] });
      expect(run.outcomes[0]).toMatchObject({ kind: "POSTED", recordedRefunds: [], acknowledged: [signedOff], classes: ["V3_LEGACY_HAND_BACK"] });
      expect((await lines(id)).map((line) => [line.kind, line.amountCents])).toEqual([["CARD_CAPTURE", 20_000]]);
      // The refunded total is named once, for the hand-back alone.
      expect(about(await census(), id)).toEqual({
        ...NOTHING, disagreements: [expect.objectContaining({ identity: "PRICE", deltaCents: 20_000 })], classes: ["V3_LEGACY_HAND_BACK:REFUNDED"],
      });
    }, 120_000);

    /** Applied credit restored before 8 Jul 2026, so with no marker: the legacy rule takes it off the refunded cash (#3879). */
    const restoreWithoutMarker = (id: string, cents: number) =>
      prisma.memberCredit.createMany({
        data: [
          { memberId: NAMES.memberId, amountCents: -cents, type: "BOOKING_APPLIED", appliedToBookingId: id, description: "Applied" },
          { memberId: NAMES.memberId, amountCents: cents, type: "CANCELLATION_REFUND", sourceBookingId: id, description: `${RESTORED_CREDIT_PREFIX} ${id}` },
        ],
      });

    it("a proven refund whose record would have the nightly job ask Xero for a note is listed, and commits nothing", async () => {
      const id = `${PREFIX}legacy-note`;
      await createLegacyRefundedCancellation(prisma, NAMES, id);
      await storeRefundEvidence(prisma, id, [6_000, 4_000]);
      await restoreWithoutMarker(id, 3_000);
      const { readRefundCreditNoteGap } = await import("@/lib/xero-refund-credit-note-gap");
      // As the nightly job lists it: a Stripe payment with a Xero invoice.
      await prisma.payment.update({ where: { bookingId: id }, data: { xeroInvoiceId: `${id}-invoice` } });
      const asked = async () => (await readRefundCreditNoteGap({ id: `${id}-payment`, bookingId: id, refundedAmountCents: 10_000 })).cardNoteRaisableCents;
      expect(await asked()).toBe(7_000);
      for (const apply of [false, true]) {
        expect(await runOne(id, apply), `apply ${apply}`).toMatchObject({
          kind: "CANNOT_POST", reason: "LEGACY_REFUND_STARTS_WORK", detail: expect.stringContaining("refund note"),
          disagreements: [expect.objectContaining({ columnCents: 10_000, ledgerCents: 7_000 }), expect.objectContaining({ columnCents: 3_000, ledgerCents: 0 })],
        });
      }
      expect(await asked()).toBe(7_000);
      expect(await lines(id)).toEqual([]);
      expect(await paymentOf(id)).toMatchObject({ transactions: [], refunds: [] });
    }, 120_000);

    it("nor is one recorded where a voided note would then wait on an officer, though the nightly job would ask for nothing", async () => {
      const id = `${PREFIX}legacy-voided-note`;
      await createLegacyRefundedCancellation(prisma, NAMES, id);
      await storeRefundEvidence(prisma, id, [10_000]);
      await restoreWithoutMarker(id, 10_000);
      const link = await prisma.xeroObjectLink.create({
        data: {
          localModel: "Payment", localId: `${id}-payment`, xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${id}-note`, xeroObjectNumber: `CN-${id}`,
          role: "REFUND_CREDIT_NOTE", active: false, metadata: { amountCents: 10_000, status: "VOIDED" },
        },
      });
      try {
        expect(await runOne(id, true)).toMatchObject({
          kind: "CANNOT_POST", reason: "LEGACY_REFUND_STARTS_WORK", disagreements: [expect.objectContaining({ columnCents: 10_000, ledgerCents: 0 }), expect.objectContaining({ columnCents: 10_000, ledgerCents: 0 })],
        });
        expect(await paymentOf(id)).toMatchObject({ transactions: [], refunds: [] });
      } finally {
        await prisma.xeroObjectLink.delete({ where: { id: link.id } });
      }
    }, 120_000);

    it("nor where its note is already in Xero but the refunded total would then read as short", async () => {
      const id = `${PREFIX}legacy-short`;
      await createLegacyRefundedCancellation(prisma, NAMES, id);
      await storeRefundEvidence(prisma, id, [6_000, 4_000]);
      await restoreWithoutMarker(id, 3_000);
      const { auditRefundedTotalShortfalls } = await import("@/lib/refunded-total-shortfall-audit");
      const short = async () => (await auditRefundedTotalShortfalls({ db: prisma })).findings.filter((finding) => finding.bookingId === id).map((finding) => finding.shortfallCents);
      const link = await prisma.xeroObjectLink.create({
        data: {
          localModel: "Payment", localId: `${id}-payment`, xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${id}-note`, xeroObjectNumber: `CN-${id}`,
          role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 10_000, status: "AUTHORISED" },
        },
      });
      try {
        expect(await short()).toEqual([]);
        for (const apply of [false, true]) {
          expect(await runOne(id, apply), `apply ${apply}`).toMatchObject({
            kind: "CANNOT_POST", reason: "LEGACY_REFUND_STARTS_WORK", detail: expect.stringContaining("refunded total would then read as short"),
            disagreements: [expect.objectContaining({ columnCents: 3_000, ledgerCents: 0 })],
          });
        }
        expect(await short()).toEqual([]);
        expect(await paymentOf(id)).toMatchObject({ transactions: [], refunds: [] });
      } finally {
        await prisma.xeroObjectLink.delete({ where: { id: link.id } });
      }
    }, 120_000);

    it("a proven refund of a charge captured after the cancellation is listed, and commits nothing", async () => {
      const id = `${PREFIX}legacy-late-capture`;
      await createLegacyRefundedCancellation(prisma, NAMES, id);
      await storeRefundEvidence(prisma, id, [10_000]);
      await prisma.paymentRecoveryOperation.create({
        data: { type: "CANCEL_PAYMENT_INTENT", status: "SUCCEEDED", bookingId: id, paymentId: `${id}-payment`, paymentIntentId: `pi_${id}`, amountCents: 20_000, idempotencyKey: `cancel_${id}` },
      });
      expect(await runOne(id, true)).toMatchObject({ kind: "CANNOT_POST", reason: "LEGACY_REFUND_STARTS_WORK", detail: expect.stringContaining(`pi_${id} was captured after`), disagreements: [] });
      expect(await paymentOf(id)).toMatchObject({ transactions: [], refunds: [] });
    }, 120_000);

    /** `legacyPaid`, with $50.00 of extras the payment calls collected; `cents` is what Stripe's records say each charge took. */
    async function legacyPaidWithExtra(name: string, cents: { primary: number; extra: number }): Promise<string> {
      const id = await legacyPaid(name);
      await prisma.payment.update({ where: { bookingId: id }, data: { additionalPaymentIntentId: `pi_${id}-extra`, additionalAmountCents: 5_000, additionalPaymentStatus: "SUCCEEDED" } });
      await prisma.stripeBalanceTransactionEvidence.createMany({
        data: [["", cents.primary], ["-extra", cents.extra]].map(([suffix, taken]) => ({
          id: `txn_${id}${suffix}-charge`, type: "charge", reportingCategory: "charge", amountCents: Number(taken), feeCents: 0, netCents: Number(taken), currency: "nzd",
          feeDetails: [], sourceId: `ch_${id}${suffix}`, paymentIntentId: `pi_${id}${suffix}`, stripeCreatedAt: new Date("2026-05-01T00:00:00.000Z"),
        })),
      });
      return id;
    }
    /** The Net Collected warning: a collected extra with no captured row behind it. */
    async function ledgerGapCents(id: string): Promise<number> {
      const { summarizeAdditionalLedgerGap } = await import("@/lib/additional-ledger-gap");
      return summarizeAdditionalLedgerGap([{ id, payment: await paymentOf(id) }]).additionalLedgerGapCents;
    }

    it("a collected extra that never reached the payment's total is listed, and its warning stays", async () => {
      const id = await legacyPaidWithExtra("extra-outside-total", { primary: 20_000, extra: 5_000 });
      expect(await ledgerGapCents(id)).toBe(5_000);
      for (const apply of [false, true]) {
        expect(await runOne(id, apply), `apply ${apply}`).toMatchObject({
          kind: "CANNOT_POST", reason: "LEGACY_CAPTURE_UNPROVEN", disagreements: [expect.objectContaining({ columnCents: 15_000, ledgerCents: 20_000 })],
        });
      }
      expect(await ledgerGapCents(id)).toBe(5_000);
      expect(await lines(id)).toEqual([]);
      expect(await paymentOf(id)).toMatchObject({ transactions: [] });
    }, 120_000);

    it("one inside the total, as Stripe's records show, is seeded and posted, each row dated with its payment", async () => {
      const id = await legacyPaidWithExtra("extra-inside-total", { primary: 15_000, extra: 5_000 });
      const { createdAt } = await paymentOf(id);
      expect(await runOne(id, true)).toMatchObject({ kind: "POSTED", seededRows: [{ kind: "PRIMARY", amountCents: 15_000 }, { kind: "ADDITIONAL", amountCents: 5_000 }] });
      expect((await paymentOf(id)).transactions.map((row) => row.createdAt)).toEqual([createdAt, createdAt]);
      expect(about(await census(), id)).toEqual(NOTHING);
    }, 120_000);

    it("an unpaid payment's missing row is seeded and said, with no line to post, and once", async () => {
      const id = `${PREFIX}legacy-unpaid`;
      await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${id}` } });
      expect(await runOne(id, true)).toMatchObject({ kind: "PAYMENT_ROWS_ONLY", seededRows: [{ kind: "PRIMARY", amountCents: 20_000, refundedAmountCents: 0 }] });
      expect(await runOne(id, true)).toMatchObject({ kind: "NOTHING_TO_POST", seededRows: [] });
    }, 120_000);

    /** The back-post's client with one step of its seeding insert held for the test. */
    function heldAtSeed(step: { before?: () => Promise<unknown>; after?: () => Promise<unknown> }): Pick<PrismaClient, "$transaction" | "booking"> {
      const holding = <T extends object>(target: T, key: string, value: unknown) =>
        new Proxy(target, { get: (inner, name) => (name === key ? value : Reflect.get(inner, name)) });
      return {
        booking: prisma.booking,
        $transaction: ((run: (tx: unknown) => Promise<unknown>, options: object) =>
          prisma.$transaction(async (tx) => {
            const createMany = async (args: Parameters<typeof tx.paymentTransaction.createMany>[0]) => {
              await step.before?.();
              const inserted = await tx.paymentTransaction.createMany(args);
              await step.after?.();
              return inserted;
            };
            return run(holding(tx, "paymentTransaction", holding(tx.paymentTransaction, "createMany", createMany)));
          }, options)) as never,
      };
    }
    const heldRun = async (id: string, apply: boolean, step: Parameters<typeof heldAtSeed>[0]) =>
      (await backPost.runBookingLedgerBackPost({ client: heldAtSeed(step), apply, bookingIds: [id] })).outcomes[0]!;
    /** The webhook's own lookup, which seeds a pre-ledger payment and takes no Payment row lock. */
    const liveDoor = async (id: string) => (await import("@/lib/payment-transactions")).findPaymentTransactionByIntentId({ paymentIntentId: `pi_${id}` });

    it("a live door that seeds just before the back-post's insert: one row, no error in either", async () => {
      const id = await legacyPaid("seed-race-before");
      let live: Awaited<ReturnType<typeof liveDoor>> = null;
      const outcome = await heldRun(id, true, { before: async () => (live = await liveDoor(id)) });
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "POSTED" });
      expect((await paymentOf(id)).transactions.map((row) => row.id)).toEqual([live!.id]);
      expect(about(await census(), id)).toEqual(NOTHING);
    }, 120_000);

    it.each([true, false])("a live door that seeds just after it (apply %s) waits, then holds the one row", async (apply) => {
      const id = await legacyPaid(`seed-race-after-${apply}`);
      let live: ReturnType<typeof liveDoor> | undefined;
      let finished = false;
      const outcome = await heldRun(id, apply, {
        after: async () => {
          live = liveDoor(id).then((row) => ((finished = true), row));
          await vi.waitFor(async () => {
            const [{ waiting }] = await prisma.$queryRaw<[{ waiting: bigint }]>`SELECT count(*) AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'INSERT INTO "public"."PaymentTransaction"%'`;
            expect(Number(waiting)).toBe(1);
          }, 10_000);
          expect(finished).toBe(false);
        },
      });
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "POSTED", seededRows: [expect.objectContaining({ kind: "PRIMARY" })] });
      const row = await live!;
      expect((await paymentOf(id)).transactions.map((transaction) => transaction.id)).toEqual([row!.id]);
      expect(await lines(id)).toHaveLength(apply ? 5 : 0);
    }, 120_000);

    it("acknowledged to the cent it posts; moved, it is refused; gone, or for no such booking, the run says so", async () => {
      const id = `${PREFIX}acknowledged`;
      await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${id}` } });
      await settleHistoryByCard(id, 20_000);
      await stripAllLines(prisma, id);
      await prisma.payment.update({ where: { id: `${id}-payment` }, data: { amountCents: 25_000 } });
      const signed = (identity: "CAPTURED" | "OWED" | "REFUNDED", cents: number) => ({ bookingId: id, identity, cents, reference: "signed off" });
      const run = (acknowledgements: ReturnType<typeof signed>[]) => backPost.runBookingLedgerBackPost({ client: prisma, apply: true, bookingIds: [id], acknowledgements });

      const stale = await run([signed("CAPTURED", 4_999), signed("OWED", -5_000)]);
      expect(stale.outcomes[0]).toMatchObject({ kind: "CANNOT_POST", reason: "ACKNOWLEDGEMENT_STALE", staleAcknowledgements: [expect.objectContaining({ cents: 4_999, foundCents: [5_000] })] });
      expect((await run([signed("CAPTURED", 5_000)])).outcomes[0]).toMatchObject({ kind: "CANNOT_POST", reason: "CENSUS_WOULD_NOT_PASS" });
      expect(await lines(id)).toEqual([]);

      const exact = [signed("CAPTURED", 5_000), signed("OWED", -5_000)];
      // A booking outside the run is not judged: only a whole-history run can say it is missing.
      const posted = await run([...exact, { ...signed("CAPTURED", 1), bookingId: "no-such-booking" }]);
      expect(posted.outcomes[0]).toMatchObject({ kind: "POSTED", acknowledged: exact, acknowledgementsGone: [] });
      expect(posted.acknowledgementsNotFound).toEqual([]);
      const { backPostNeedsAttention } = await import("@/lib/booking-ledger-back-post-report");
      expect(backPostNeedsAttention(posted)).toBe(false);

      const gone = await run([...exact, signed("REFUNDED", 100)]);
      expect(gone.outcomes[0]).toMatchObject({ kind: "NOTHING_TO_POST", acknowledged: exact, acknowledgementsGone: [signed("REFUNDED", 100)] });
      expect(backPostNeedsAttention(gone)).toBe(true);
    }, 120_000);

    it("a completed review that never re-priced is named in the refusal, and nothing is posted or re-priced", async () => {
      const id = `${PREFIX}review-not-repriced`;
      await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${id}` } });
      await settleHistoryByCard(id, 20_000);
      const taskId = await parkHistoryStrand(prisma, NAMES, id, `${id}-g2`);
      await stripAllLines(prisma, id);
      await prisma.manualRefundTask.update({ where: { id: taskId }, data: { status: "COMPLETED", completedAt: new Date(), completedByMemberId: NAMES.officerId, amountCents: 0, settlementDirection: "REFUND_TO_MEMBER" } });
      // The later night-price backfill's figures, which the closure never re-priced from.
      await prisma.bookingGuestNight.updateMany({ where: { bookingGuestId: `${id}-g2` }, data: { priceCents: 4_000, priceSource: "RATE_DERIVED" } });
      const before = await prisma.booking.findUniqueOrThrow({ where: { id }, select: { finalPriceCents: true } });
      expect(await runOne(id, true)).toMatchObject({
        kind: "CANNOT_POST", reason: "CONFIRMATION_DOES_NOT_RECONCILE", detail: expect.stringContaining(`completed review(s) ${taskId} have no re-price on record`),
      });
      expect(await lines(id)).toEqual([]);
      expect(await prisma.booking.findUniqueOrThrow({ where: { id }, select: { finalPriceCents: true } })).toEqual(before);
    }, 120_000);
  });

  it("one booking's unexpected error is listed against it, and the run goes on to the next (review M2)", async () => {
    const bad = `${PREFIX}negative-night`;
    const good = `${PREFIX}after-negative`;
    for (const id of [bad, good]) {
      await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${id}` } });
      await settleHistoryByCard(id, 20_000);
      await stripAllLines(prisma, id);
    }
    // A legacy negative night price, which the NOT VALID check never examined
    // on old rows: the write door refuses to post it.
    await prisma.$executeRawUnsafe(`ALTER TABLE "BookingGuestNight" DROP CONSTRAINT "BookingGuestNight_price_nonnegative"`);
    try {
      await prisma.bookingGuestNight.updateMany({ where: { bookingGuestId: `${bad}-g1`, stayDate: new Date("2027-08-01T00:00:00.000Z") }, data: { priceCents: -100 } });
      await prisma.bookingGuestNight.updateMany({ where: { bookingGuestId: `${bad}-g1`, stayDate: new Date("2027-08-02T00:00:00.000Z") }, data: { priceCents: 10_100 } });
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE "BookingGuestNight" ADD CONSTRAINT "BookingGuestNight_price_nonnegative" CHECK ("priceCents" >= 0) NOT VALID`);
    }
    const seen: string[] = [];
    const run = await backPost.runBookingLedgerBackPost({ client: prisma, apply: true, bookingIds: [bad, good], onOutcome: (outcome) => seen.push(outcome.bookingId) });
    expect(run.outcomes[0]).toMatchObject({ bookingId: bad, kind: "CANNOT_POST", reason: "UNEXPECTED_ERROR", detail: expect.stringContaining("unitCents") });
    expect(run.outcomes[1]).toMatchObject({ bookingId: good, kind: "POSTED" });
    expect(seen).toEqual([bad, good]);
    expect(await lines(bad)).toEqual([]);
  }, 120_000);

  it("a booking whose rows another writer holds past the lock timeout is listed for a re-run, then posts (review M2)", async () => {
    const id = `${PREFIX}held-rows`;
    await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${id}` } });
    await settleHistoryByCard(id, 20_000);
    await stripAllLines(prisma, id);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let holding: () => void = () => undefined;
    const locked = new Promise<void>((resolve) => (holding = resolve));
    // A writer that takes the payment row and never lock(1) — the card-refund writer's shape.
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "Payment" WHERE "bookingId" = ${id} FOR NO KEY UPDATE`;
        holding();
        await held;
      },
      { timeout: 60_000 },
    );
    await locked;
    const outcome = await runOne(id, true);
    release();
    await holder;
    expect(outcome).toMatchObject({ kind: "CANNOT_POST", reason: "LOCK_TIMEOUT" });
    expect(await lines(id)).toEqual([]);
    expect(await runOne(id, true)).toMatchObject({ kind: "POSTED" });
  }, 120_000);

  describe("racing a live writer on the same booking", () => {
    async function paidHistory(name: string): Promise<string> {
      const id = `${PREFIX}${name}`;
      await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 20_000, source: "STRIPE", intent: `pi_${id}` } });
      await settleHistoryByCard(id, 20_000);
      await stripAllLines(prisma, id);
      return id;
    }

    function liveNightKeys(rows: Awaited<ReturnType<typeof lines>>): string[] {
      const reversed = new Set(rows.flatMap((line) => (line.reversesLineId ? [line.reversesLineId] : [])));
      return rows.filter((line) => line.kind === "GUEST_NIGHT" && line.reversesLineId === null && !reversed.has(line.id)).map((line) => line.postingKey ?? "");
    }

    it.each([1, 2, 3])("a back-post and a live admin date shift (run %i): one set of lines, census agrees", async (run) => {
      const id = await paidHistory(`race-shift-${run}`);
      const { adminShiftBookingDates } = await import("@/lib/booking-date-modification-service");
      const [posted] = await Promise.all([
        runOne(id, true),
        adminShiftBookingDates({
          bookingId: id,
          actor: { id: NAMES.officerId, role: "ADMIN" },
          input: { checkIn: "2027-09-08", checkOut: "2027-09-10", confirmOverCapacity: true, notifyMember: false },
          ipAddress: "127.0.0.1",
        }),
      ]);
      expect(posted).toMatchObject({ kind: "POSTED" });
      const rows = await lines(id);
      expect(rows.filter((line) => line.anchorKind === "CONFIRMATION" && line.kind === "GUEST_NIGHT")).toHaveLength(4);
      // Four guest-nights stand, one per guest per night, whichever won.
      expect(liveNightKeys(rows)).toHaveLength(4);
      expect(about(await census(), id)).toEqual(NOTHING);
      expect(await runOne(id, true)).toMatchObject({ kind: "NOTHING_TO_POST" });
    }, 120_000);

    it.each([1, 2, 3])("a back-post and a live card refund (run %i): the refund posts once, census agrees", async (run) => {
      const id = await paidHistory(`race-refund-${run}`);
      const capture = await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: `${id}-payment`, kind: "PRIMARY" }, select: { id: true } });
      const { recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions");
      await Promise.all([
        runOne(id, true),
        recordStripeRefundsAgainstTransaction({
          paymentId: `${id}-payment`,
          paymentTransactionId: capture.id,
          refunds: [{ id: `re_${id}`, amount: 4_000, currency: "nzd", status: "succeeded", created: null }],
          store: prisma,
        }),
      ]);
      const rows = await lines(id);
      expect(rows.filter((line) => line.kind === "CARD_REFUND").map((line) => line.amountCents)).toEqual([-4_000]);
      expect(rows.filter((line) => line.kind === "CARD_CAPTURE")).toHaveLength(1);
      expect(about(await census(), id)).toEqual(NOTHING);
    }, 120_000);

    it("waits for the global lock(1) a live poster holds, and reads the booking again once it has it", async () => {
      const id = await paidHistory("race-lock");
      let releaseHolder: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (releaseHolder = resolve));
      let holderHasLock: () => void = () => undefined;
      const locked = new Promise<void>((resolve) => (holderHasLock = resolve));
      // A live writer inside lock(1): it prices the second guest's nights up by
      // $10 each, as a re-price would, and has not committed yet.
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          holderHasLock();
          await held;
          await tx.bookingGuestNight.updateMany({ where: { bookingGuestId: `${id}-g2` }, data: { priceCents: 6_000 } });
          await tx.booking.update({ where: { id }, data: { totalPriceCents: 22_000, finalPriceCents: 22_000 } });
        },
        { timeout: 60_000 },
      );
      await locked;
      let finished = false;
      const posting = runOne(id, true).then((outcome) => {
        finished = true;
        return outcome;
      });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(finished).toBe(false);
      releaseHolder();
      await holder;
      await posting;
      // It confirmed the nights as the writer left them, not as it first saw them.
      const confirmed = (await lines(id)).filter((line) => line.anchorKind === "CONFIRMATION" && line.kind === "GUEST_NIGHT");
      expect(confirmed.reduce((sum, line) => sum + line.amountCents, 0)).toBe(22_000);
    }, 120_000);
  });
  describe("group-settled children (#3854)", () => {
    let groups: Record<GroupHistoryName, GroupHistory>;
    const children = () => Object.values(groups).flatMap((g) => g.children);
    const kinds = async (bookingId: string) =>
      (await lines(bookingId)).filter((line) => line.reversesLineId === null).map((line) => [line.kind, line.amountCents, line.postingKey?.split(":").slice(0, 3).join(":")]);

    beforeAll(async () => {
      groups = await buildGroupLedgerHistories(prisma, NAMES, PREFIX);
    }, 300_000);

    it("before the back-post, a settled child with no money of its own is GROUP_SETTLEMENT_OFF_LEDGER, and every other one is a gap", async () => {
      const report = await census();
      for (const name of ["group-card", "group-bank"] as const) {
        for (const id of groups[name].children) expect(about(report, id), `${name} ${id}`).toEqual({ ...NOTHING, classes: ["GROUP_SETTLEMENT_OFF_LEDGER:null"] });
      }
      // A refund mirror or a refund row is money of the child's own: coverage, which no acknowledgement signs.
      for (const name of ["group-legacy-cancel", "group-bank-cancel", "group-refund", "group-bank-promo-cancel"] as const) {
        for (const id of groups[name].children) expect(about(report, id), `${name} ${id}`).toEqual({ ...NOTHING, coverage: ["NO_LINES"] });
      }
      const [pre] = groups["group-pre3854-refund"].children;
      expect((await lines(pre!)).map((line) => [line.kind, line.amountCents, line.anchorKind])).toEqual([["CARD_REFUND", -1_500, "PAYMENT_REFUND"]]);
      expect(about(report, pre!).coverage).toContain("NOT_CONFIRMED_ON_LEDGER");
    });

    it("the dry run would post every group child and commits nothing", async () => {
      const before = await prisma.bookingLedgerLine.count({ where: { bookingId: { in: children() } } });
      for (const id of children()) expect(await runOne(id, false), id).toMatchObject({ kind: "POSTED", lineIds: [] });
      expect(await prisma.bookingLedgerLine.count({ where: { bookingId: { in: children() } } })).toBe(before);
    }, 120_000);

    it("--apply posts each child's confirmation, share, plan refund and kept figure under the live keys, and the census agrees", async () => {
      for (const g of Object.values(groups)) {
        expect(await runOne(g.organiser, true), g.organiser).toMatchObject({ kind: "NOTHING_TO_POST" });
        for (const id of g.children) expect(await runOne(id, true), id).toMatchObject({ kind: "POSTED" });
      }
      const report = await census();
      for (const id of children()) expect(about(report, id), id).toEqual(NOTHING);

      const night = ["GUEST_NIGHT", GROUP_NIGHT_CENTS, "confirmation:"];
      const share = (g: GroupHistory, kind: string) => [kind, GROUP_CHILD_CENTS, `group-settlement:${g.settlement}:child`];
      const sorted = (rows: unknown[][]) => rows.map((row) => JSON.stringify(row)).sort();
      const confirmation = (id: string) => night.map((value) => (value === "confirmation:" ? `confirmation:${id}:night` : value));
      for (const name of ["group-card", "group-bank"] as const) {
        const g = groups[name];
        for (const id of g.children) {
          expect(sorted(await kinds(id)), id).toEqual(sorted([confirmation(id), confirmation(id), share(g, g.pi ? "CARD_CAPTURE" : "BANK_RECEIPT")]));
        }
      }
      // Cancelled at half: the plan's half back on the settlement's own rail, half kept.
      for (const name of ["group-legacy-cancel", "group-bank-cancel"] as const) {
        const g = groups[name];
        for (const id of g.children) {
          const card = g.pi !== null;
          expect(sorted(await kinds(id)), id).toEqual(
            sorted([
              confirmation(id),
              confirmation(id),
              share(g, card ? "CARD_CAPTURE" : "BANK_RECEIPT"),
              [card ? "CARD_REFUND" : "BANK_REFUND", -GROUP_CHILD_CENTS / 2, `group-settlement:${g.settlement}:refund`],
              ["CANCELLATION_FEE", GROUP_CHILD_CENTS / 2, `cancellation:${id}:fee`],
            ]),
          );
          // The stay is taken back night by night.
          expect((await lines(id)).filter((line) => line.reversesLineId !== null).map((line) => line.amountCents)).toEqual([-GROUP_NIGHT_CENTS, -GROUP_NIGHT_CENTS]);
        }
      }
      // Epic #3813: the two-code child's share is its promo price, one promotion
      // line for both codes, and the plan hands back half of it.
      const promo = groups["group-bank-promo-cancel"];
      const [promoChild, plainChild] = promo.children;
      const promoFinal = GROUP_CHILD_CENTS - GROUP_NIGHT_CENTS - 500;
      expect(sorted((await kinds(promoChild!)).filter((row) => row[0] !== "GUEST_NIGHT")), promoChild).toEqual(
        sorted([
          ["PROMOTION", -(GROUP_NIGHT_CENTS + 500), `confirmation:${promoChild}:promotion`],
          ["BANK_RECEIPT", promoFinal, `group-settlement:${promo.settlement}:child`],
          ["BANK_REFUND", -promoFinal / 2, `group-settlement:${promo.settlement}:refund`],
          ["CANCELLATION_FEE", promoFinal / 2, `cancellation:${promoChild}:fee`],
        ]),
      );
      expect(sorted((await kinds(plainChild!)).filter((row) => row[0] !== "GUEST_NIGHT")), plainChild).toEqual(
        sorted([share(promo, "BANK_RECEIPT"), ["BANK_REFUND", -GROUP_CHILD_CENTS / 2, `group-settlement:${promo.settlement}:refund`], ["CANCELLATION_FEE", GROUP_CHILD_CENTS / 2, `cancellation:${plainChild}:fee`]]),
      );
      // #3653: the reduced night, the whole share, and the refund from its own row.
      for (const name of ["group-refund", "group-pre3854-refund"] as const) {
        const g = groups[name];
        const [id] = g.children;
        const rows = await kinds(id!);
        expect(rows.filter((row) => row[0] === "GUEST_NIGHT").map((row) => row[1] as number).sort((a, b) => a - b)).toEqual([GROUP_NIGHT_CENTS - 1_500, GROUP_NIGHT_CENTS]);
        expect(rows.filter((row) => row[0] !== "GUEST_NIGHT")).toEqual(
          expect.arrayContaining([share(g, "CARD_CAPTURE"), ["CARD_REFUND", -1_500, expect.stringMatching(/^refund:/)]]),
        );
      }
    }, 300_000);

    it("a second and third --apply post nothing, and the live replays after it post nothing twice", async () => {
      const count = () => prisma.bookingLedgerLine.count({ where: { bookingId: { in: children() } } });
      const before = await count();
      for (const run of [2, 3]) for (const id of children()) expect(await runOne(id, true), `run ${run} ${id}`).toMatchObject({ kind: "NOTHING_TO_POST" });
      // The webhook replayed, the pre-#3653 plan's recovery replayed, the organiser cancel re-driven.
      const { applyGroupSettlementSucceeded } = await import("@/lib/group-settlement");
      const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
      const card = groups["group-card"];
      expect(await applyGroupSettlementSucceeded({ id: card.pi!, amount: 2 * GROUP_CHILD_CENTS }, CLUB_FORMAT_TEST)).toMatchObject({ outcome: "already_settled" });
      const { executeGroupSettlementRefundPlan } = await import("@/lib/group-cancel");
      expect(await executeGroupSettlementRefundPlan(groups["group-legacy-cancel"].settlement, CLUB_FORMAT_TEST)).toMatchObject({ outcome: "already_refunded" });
      await cancelGroupHistory(NAMES, groups["group-bank-cancel"]);
      expect(await count()).toBe(before);
      const report = await census();
      for (const id of children()) expect(about(report, id), id).toEqual(NOTHING);
    }, 300_000);

    it("epic #3813 live: a two-code child and one whose edit refund is owed back by hand; the organiser cancel keeps each net of what goes back, and the back-post plans the same", async () => {
      const g = groupHistory(PREFIX, "promo-handback-live", "INTERNET_BANKING", 2);
      const { promoChildFinalCents } = await buildPromoHandBackGroup(prisma, NAMES, g, { handBack: true });
      const [promoChild, edited] = g.children;
      // Two codes, priced together: the free night, then $5 off what is left.
      const priced = await prisma.booking.findUniqueOrThrow({ where: { id: promoChild! }, select: { totalPriceCents: true, promoAdjustmentCents: true } });
      // The organiser cancel hands both codes back in the child's own claim
      // (#4909, INV-MONEY-005): no redemption is left and neither code counts a use.
      expect(await prisma.promoRedemption.count({ where: { bookingId: promoChild! } })).toBe(0);
      expect(
        await prisma.promoCode.findMany({ where: { code: { startsWith: historyPromoCodePrefix(g.group) } }, orderBy: { code: "asc" }, select: { code: true, currentRedemptions: true } }),
      ).toEqual([
        { code: `${historyPromoCodePrefix(g.group)}FIVE`, currentRedemptions: 0 },
        { code: `${historyPromoCodePrefix(g.group)}FREE`, currentRedemptions: 0 },
      ]);
      expect(priced).toEqual({ totalPriceCents: GROUP_CHILD_CENTS, promoAdjustmentCents: -(GROUP_NIGHT_CENTS + 500) });
      expect(promoChildFinalCents).toBe(GROUP_CHILD_CENTS - GROUP_NIGHT_CENTS - 500);
      // The plan: half of each child's refundable base, the edited child's net of the $15 promised back.
      const plan = (await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: g.settlement } })).refundPlan;
      expect(plan).toEqual({ [promoChild!]: promoChildFinalCents / 2, [edited!]: (GROUP_CHILD_CENTS - 1_500) / 2 });
      const posted = async (id: string) => (await lines(id)).filter((line) => line.reversesLineId === null).map((line) => [line.kind, line.amountCents]);
      // The share is the child's payment — its promo price — and the club keeps it less the plan's refund.
      expect(await posted(promoChild!)).toEqual(
        expect.arrayContaining([
          ["PROMOTION", -(GROUP_NIGHT_CENTS + 500)],
          ["BANK_RECEIPT", promoChildFinalCents],
          ["BANK_REFUND", -promoChildFinalCents / 2],
          ["CANCELLATION_FEE", promoChildFinalCents / 2],
        ]),
      );
      // The edited child keeps its share less the plan's refund and the open hand-back (#3827, INV-PAY-117).
      expect(await posted(edited!)).toEqual(
        expect.arrayContaining([
          ["BANK_RECEIPT", GROUP_CHILD_CENTS],
          ["BANK_REFUND", -(GROUP_CHILD_CENTS - 1_500) / 2],
          ["CANCELLATION_FEE", GROUP_CHILD_CENTS - (GROUP_CHILD_CENTS - 1_500) / 2 - 1_500],
        ]),
      );
      // The $15 still going back is in flight, to the cent (an acknowledgeable class, never a gap).
      const live = await census();
      expect(about(live, promoChild!)).toEqual(NOTHING);
      expect(about(live, edited!)).toEqual({ ...NOTHING, classes: ["IN_FLIGHT_HAND_BACK:PRICE"] });
      expect(live.classes.IN_FLIGHT_HAND_BACK?.instances.filter((instance) => instance.bookingId === edited)).toEqual([
        expect.objectContaining({ cents: 1_500 }),
      ]);
      for (const id of g.children) expect(await runOne(id, true), id).toMatchObject({ kind: "NOTHING_TO_POST" });

      // History: the same group with its lines gone. The back-post's planner
      // (the census's own) posts the share, the plan refund and the kept figure
      // the live cancel posted. (Its charges are the stay as it stands, not the
      // edit's own lines: that is the back-post's rule for every booking.)
      const money = async (id: string) =>
        (await posted(id)).filter(([kind]) => ["BANK_RECEIPT", "BANK_REFUND", "CANCELLATION_FEE", "PROMOTION"].includes(kind as string)).map((row) => JSON.stringify(row)).sort();
      const liveMoney = new Map(await Promise.all(g.children.map(async (id) => [id!, await money(id!)] as const)));
      await stripGroupLines(prisma, g);
      for (const id of g.children) expect(await runOne(id!, true), id).toMatchObject({ kind: "POSTED" });
      for (const id of g.children) expect(await money(id!), id).toEqual(liveMoney.get(id!));
      const after = await census();
      expect(about(after, promoChild!)).toEqual(NOTHING);
      expect(about(after, edited!)).toEqual({ ...NOTHING, classes: ["IN_FLIGHT_HAND_BACK:PRICE"] });
    }, 300_000);

    async function strippedGroup(key: string, source: "STRIPE" | "INTERNET_BANKING", size: number): Promise<GroupHistory> {
      const g = groupHistory(PREFIX, key, source, size);
      await createGroupHistory(prisma, NAMES, g);
      await settleGroupHistory(g);
      await stripGroupLines(prisma, g);
      return g;
    }

    it.each(["the back-post first", "the cancel first", "concurrently"] as const)(
      "a back-post and a live organiser cancel (%s): share, refund and kept post once each, census agrees",
      async (order) => {
        const g = await strippedGroup(`race-group-cancel-${order.replace(/ /g, "-")}`, "INTERNET_BANKING", 2);
        let outcomes: Awaited<ReturnType<typeof runOne>>[];
        if (order === "the back-post first") {
          outcomes = [await runOne(g.children[0]!, true), await runOne(g.children[1]!, true)];
          await cancelGroupHistory(NAMES, g);
        } else if (order === "the cancel first") {
          await cancelGroupHistory(NAMES, g);
          // The live cancel posts nothing on a child settled before #3854: no share for its refund to stand beside.
          for (const id of g.children) expect(await lines(id), id).toEqual([]);
          outcomes = [await runOne(g.children[0]!, true), await runOne(g.children[1]!, true)];
          for (const outcome of outcomes) {
            expect(outcome.kind === "POSTED" && outcome.steps).toEqual(expect.arrayContaining(["group share (4500)", "group plan refund (2250)", "cancellation (kept 2250)"]));
          }
        } else {
          // Each back-post waits for, or is waited on by, the cancel's per-child claim (lock(1)).
          const [first, , second] = await Promise.all([runOne(g.children[0]!, true), cancelGroupHistory(NAMES, g), runOne(g.children[1]!, true)]);
          outcomes = [first, second];
        }
        expect(outcomes).toMatchObject([{ kind: "POSTED" }, { kind: "POSTED" }]);
        for (const id of g.children) {
          const rows = await lines(id);
          const once = (kind: string) => rows.filter((line) => line.kind === kind && line.reversesLineId === null).length;
          expect([once("BANK_RECEIPT"), once("BANK_REFUND"), once("CANCELLATION_FEE")], id).toEqual([1, 1, 1]);
          expect(rows.filter((line) => line.kind === "GUEST_NIGHT" && line.anchorKind === "CONFIRMATION")).toHaveLength(2);
          expect(await runOne(id, true)).toMatchObject({ kind: "NOTHING_TO_POST" });
        }
        const report = await census();
        for (const id of g.children) expect(about(report, id), id).toEqual(NOTHING);
      },
      300_000,
    );

    it.each(["the back-post first", "the refund first", "concurrently"] as const)(
      "a back-post and a live #3653 refund (%s): the refund posts once, census agrees",
      async (order) => {
        const g = await strippedGroup(`race-group-refund-${order.replace(/ /g, "-")}`, "STRIPE", 1);
        const [id] = g.children;
        const debt = await reserveGroupChildReduction(prisma, NAMES, g, id!, 1_500);
        const refund = () => runGroupChildRefund(prisma, debt.id, groupHistoryStripe());
        let outcome: Awaited<ReturnType<typeof runOne>>;
        if (order === "the back-post first") {
          outcome = await runOne(id!, true);
          await refund();
        } else if (order === "the refund first") {
          await refund();
          outcome = await runOne(id!, true);
        } else {
          [outcome] = await Promise.all([runOne(id!, true), refund()]);
        }
        expect(outcome).toMatchObject({ kind: "POSTED" });
        const rows = await lines(id!);
        expect(rows.filter((line) => line.kind === "CARD_REFUND").map((line) => line.amountCents)).toEqual([-1_500]);
        expect(rows.filter((line) => line.kind === "CARD_CAPTURE").map((line) => line.amountCents)).toEqual([GROUP_CHILD_CENTS]);
        expect(about(await census(), id!)).toEqual(NOTHING);
        expect(await runOne(id!, true)).toMatchObject({ kind: "NOTHING_TO_POST" });
      },
      300_000,
    );

    it("a pre-#3653 plan whose refund is still in flight: the back-post leaves its refund to the replay, which posts it under the same key", async () => {
      const g = await strippedGroup("in-flight-plan", "STRIPE", 1);
      const [id] = g.children;
      await prisma.groupBookingSettlement.update({ where: { id: g.settlement }, data: { refundPlan: { [id!]: GROUP_CHILD_CENTS / 2 } } });
      // The inline refund fails (no Stripe key) and the durable retry is queued: no mirror yet.
      await cancelGroupHistory(NAMES, g);
      expect((await prisma.payment.findUniqueOrThrow({ where: { bookingId: id! } })).refundedAmountCents).toBe(0);
      expect(await lines(id!)).toEqual([]);

      const outcome = await runOne(id!, true);
      expect(outcome).toMatchObject({ kind: "POSTED", steps: ["confirmation (2)", "group share (4500)", "cancellation (kept 2250)"], classes: ["IN_FLIGHT_REFUND"] });
      expect(about(await census(), id!)).toEqual({ ...NOTHING, classes: ["IN_FLIGHT_REFUND:PRICE"] });

      // The provider's refund goes through on the retry; the real replay writes the mirror and its line.
      await prisma.groupBookingSettlement.update({ where: { id: g.settlement }, data: { status: "PARTIALLY_REFUNDED" } });
      const { executeGroupSettlementRefundPlan } = await import("@/lib/group-cancel");
      const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
      expect(await executeGroupSettlementRefundPlan(g.settlement, CLUB_FORMAT_TEST)).toMatchObject({ mirroredChildren: 1 });
      const { markGroupSettlementRefundRecoverySucceeded } = await import("@/lib/payment-recovery");
      await markGroupSettlementRefundRecoverySucceeded({ settlementId: g.settlement });
      expect((await lines(id!)).filter((line) => line.kind === "CARD_REFUND").map((line) => [line.amountCents, line.postingKey])).toEqual([
        [-GROUP_CHILD_CENTS / 2, `group-settlement:${g.settlement}:refund:${id}`],
      ]);
      expect(about(await census(), id!)).toEqual(NOTHING);
      expect(await runOne(id!, true)).toMatchObject({ kind: "NOTHING_TO_POST" });
    }, 300_000);

    it("#3854 sync lens F1: a refund appeal approved after the organiser cancel leaves the back-posted kept figure the cancel's, open or dismissed", async () => {
      const g = await strippedGroup("appeal-after-cancel", "INTERNET_BANKING", 1);
      const [id] = g.children;
      // The live cancel mirrors the plan's half on a child settled before #3854 and posts nothing.
      await cancelGroupHistory(NAMES, g);
      const payment = await prisma.payment.findUniqueOrThrow({ where: { bookingId: id! }, select: { id: true, refundedAmountCents: true } });
      expect(payment.refundedAmountCents).toBe(GROUP_CHILD_CENTS / 2);
      expect(await lines(id!)).toEqual([]);
      // The member appeals and the admin approves $10, owed back by bank transfer (the real raise).
      const { raiseRefundRequestHandBack } = await import("@/lib/edit-refund-hand-back");
      expect(
        await prisma.$transaction((tx) =>
          raiseRefundRequestHandBack(tx, { bookingId: id!, paymentId: payment.id, refundRequestId: `${PREFIX}appeal`, amountCents: 1_000, booking: { organiserSettled: false, parentBookingId: null, payment: null } }),
        ),
      ).toBe(1);

      // Back-posted while the appeal is open: the cancel kept half, not half less the appeal.
      expect(await runOne(id!, true)).toMatchObject({ kind: "POSTED", steps: expect.arrayContaining([`cancellation (kept ${GROUP_CHILD_CENTS / 2})`]) });
      const kept = async () => (await lines(id!)).filter((line) => line.kind === "CANCELLATION_FEE" && line.reversesLineId === null).map((line) => line.amountCents);
      expect(await kept()).toEqual([GROUP_CHILD_CENTS / 2]);
      expect(about(await census(), id!)).toEqual(NOTHING);

      // Dismissed later: nothing moved, and the line still records what the cancel kept.
      await prisma.manualRefundTask.updateMany({ where: { bookingId: id! }, data: { status: "DISMISSED", note: "appeal reconsidered" } });
      expect(await kept()).toEqual([GROUP_CHILD_CENTS / 2]);
      expect(about(await census(), id!)).toEqual(NOTHING);
      expect(await runOne(id!, true)).toMatchObject({ kind: "NOTHING_TO_POST" });
    }, 300_000);

    /**
     * The admin approval's money, step for step as `PUT /api/admin/refund-requests/[id]`
     * moves it on a booking the organiser paid for by card since #3956 (the route
     * itself needs an admin session no suite in this harness can lend it): under
     * `lock(1)` the request's status re-read, the organiser-card cap, the claim
     * and the appeal's debt keyed by the request; then the recovery runner's
     * claim and the real #3653 executor, as the route's inline run does. Nothing
     * plans a card slice of the child's own, and no bank-transfer task is raised.
     */
    async function approveCardAppeal(bookingId: string, amountCents: number) {
      const booking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { payment: true } });
      const payment = booking.payment!;
      const request = await prisma.refundRequest.create({ data: { bookingId, memberId: NAMES.memberId, reason: "appeal after the organiser cancelled" } });
      const { refundAppealHandedBackParts } = await import("@/lib/edit-refund-hand-back");
      const { organiserCardAppealCap, reserveOrganiserChildAppealRefund } = await import("@/lib/organiser-child-refund");
      const journal = await (await import("@/lib/member-money/doors")).resolveBookingMoneyPostingContext();
      const debt = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        expect((await tx.refundRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe("PENDING");
        const handedBack = await refundAppealHandedBackParts(tx, { id: payment.id, bookingId });
        const locked = await tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
        const cap = await organiserCardAppealCap(tx, booking, locked, handedBack);
        expect(cap?.settlement).toBeTruthy();
        expect(amountCents).toBeLessThanOrEqual(cap!.maxRefundableCents);
        expect((await tx.refundRequest.updateMany({ where: { id: request.id, status: "PENDING" }, data: { status: "APPROVED", approvedAmountCents: amountCents } })).count).toBe(1);
        return reserveOrganiserChildAppealRefund(tx, {
          settlement: cap!.settlement!,
          refundRequestId: request.id,
          childBookingId: bookingId,
          childPayment: locked,
          amountCents,
          journal,
          actorMemberId: null,
        });
      });
      expect(debt).toMatchObject({ amountCents, status: "PENDING", paymentId: payment.id });
      // While the appeal's refund is owed, the census reads it as no part of the cancel's.
      expect(about(await census(), bookingId)).toEqual(NOTHING);
      await runGroupChildRefund(prisma, debt.id, groupHistoryStripe());
      return debt;
    }

    it.each(["#3653 per-child", "pre-#3653 mirror"] as const)(
      "#3956 card appeal round: a refund appeal approved on a card-settled child after the organiser cancel (%s) is refunded to the organiser's card, and the census and back-post keep what the cancel kept",
      async (planKind) => {
        const g = groupHistory(PREFIX, `card-appeal-${planKind.startsWith("#") ? "per-child" : "mirror"}`, "STRIPE", 1);
        await createGroupHistory(prisma, NAMES, g);
        await settleGroupHistory(g);
        const [id] = g.children;
        const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
        if (planKind === "pre-#3653 mirror") {
          await prisma.groupBookingSettlement.update({ where: { id: g.settlement }, data: { refundPlan: { [id!]: GROUP_CHILD_CENTS / 2 } } });
          await cancelGroupHistory(NAMES, g);
          await prisma.groupBookingSettlement.update({ where: { id: g.settlement }, data: { status: "PARTIALLY_REFUNDED" } });
          const { executeGroupSettlementRefundPlan } = await import("@/lib/group-cancel");
          expect(await executeGroupSettlementRefundPlan(g.settlement, CLUB_FORMAT_TEST)).toMatchObject({ mirroredChildren: 1 });
          const { markGroupSettlementRefundRecoverySucceeded } = await import("@/lib/payment-recovery");
          await markGroupSettlementRefundRecoverySucceeded({ settlementId: g.settlement });
        } else {
          await cancelGroupHistory(NAMES, g);
          const debt = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: id!, status: { not: "SUCCEEDED" } } });
          await runGroupChildRefund(prisma, debt.id, groupHistoryStripe());
        }
        const before = await prisma.payment.findUniqueOrThrow({ where: { bookingId: id! }, select: { id: true, refundedAmountCents: true, stripePaymentIntentId: true } });
        expect(before.refundedAmountCents).toBe(GROUP_CHILD_CENTS / 2);
        const refundsBefore = await prisma.paymentRefund.count({ where: { paymentId: before.id } });
        const posted = async () =>
          (await lines(id!)).filter((line) => line.reversesLineId === null && ["CARD_CAPTURE", "CARD_REFUND", "CANCELLATION_FEE"].includes(line.kind)).map((line) => `${line.kind} ${line.amountCents}`).sort();
        const live = await posted();
        expect(live).toEqual(expect.arrayContaining([`CANCELLATION_FEE ${GROUP_CHILD_CENTS / 2}`, `CARD_CAPTURE ${GROUP_CHILD_CENTS}`, `CARD_REFUND ${-GROUP_CHILD_CENTS / 2}`]));
        expect(about(await census(), id!)).toEqual(NOTHING);

        // The appeal, MADE: refunded out of the organiser's combined payment (#3956), recorded
        // against the child by Stripe's own refund id, with its own card-refund line. The child
        // still has no PaymentTransaction of its own, and no bank-transfer task is raised.
        expect(before.stripePaymentIntentId).toBeNull();
        const debt = await approveCardAppeal(id!, 1_000);
        expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt.id }, select: { status: true } })).toEqual({ status: "SUCCEEDED" });
        const after = await prisma.payment.findUniqueOrThrow({ where: { id: before.id }, select: { refundedAmountCents: true } });
        expect(after.refundedAmountCents).toBe(before.refundedAmountCents + 1_000);
        expect(await prisma.paymentRefund.count({ where: { paymentId: before.id } })).toBe(refundsBefore + 1);
        expect(await prisma.paymentTransaction.count({ where: { paymentId: before.id } })).toBe(0);
        expect(await prisma.manualRefundTask.count({ where: { bookingId: id! } })).toBe(0);
        const withAppeal = [...live, "CARD_REFUND -1000"].sort();
        expect(await posted()).toEqual(withAppeal);
        // The cancellation line still records what the cancel kept, not that less the appeal. The
        // census names the appeal's refund itself (#4120, the gap #4075 reported): a cancelled
        // booking's PRICE reads owed(b) == 0, and `REFUND_APPEAL_PAID` names the money the approved
        // appeal has given back since, as its outcome reads it - a class listed only (#4075), no
        // longer a disagreement.
        const appealPaid = { ...NOTHING, classes: ["REFUND_APPEAL_PAID:PRICE"] };
        expect(about(await census(), id!)).toEqual(appealPaid);

        // History: the same child with its lines gone. The back-post plans what the live cancel kept
        // (were the appeal counted as the cancel's, PRICE would be off by more than the appeal), and
        // now posts it, the census naming the appeal's class as it does on the live child.
        await stripGroupLines(prisma, g);
        expect(await runOne(id!, false)).toMatchObject({ kind: "POSTED", lineIds: [], classes: ["REFUND_APPEAL_PAID"] });
        expect(await lines(id!)).toEqual([]);
        expect(await runOne(id!, true)).toMatchObject({ kind: "POSTED", classes: ["REFUND_APPEAL_PAID"] });
        expect(await posted()).toEqual(withAppeal);
        expect(about(await census(), id!)).toEqual(appealPaid);
      },
      300_000,
    );

    it("a card organiser cancel since #3653 (per-child refunds): the back-post keeps each share less its child's refund", async () => {
      const g = await strippedGroup("per-child-cancel", "STRIPE", 2);
      // The cancel reserves each child's refund out of the combined payment; with no Stripe key
      // inline they stay owed, and the recovery runner makes them through the executor.
      await cancelGroupHistory(NAMES, g);
      const owed = await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: { in: g.children }, status: { not: "SUCCEEDED" } }, orderBy: { id: "asc" } });
      expect(owed.map((debt) => debt.amountCents)).toEqual([GROUP_CHILD_CENTS / 2, GROUP_CHILD_CENTS / 2]);
      // The first child is back-posted while the recovery runner holds its refund (claimed, not yet
      // made): the kept figure counts the debt still owed, as the live cancel's did.
      const [early] = g.children;
      const earlyDebt = owed.find((debt) => debt.bookingId === early)!;
      const claimed = await prisma.paymentRecoveryOperation.update({ where: { id: earlyDebt.id }, data: { status: "PROCESSING", attempts: { increment: 1 }, nextRetryAt: new Date() } });
      expect(await runOne(early!, true)).toMatchObject({ kind: "POSTED", steps: expect.arrayContaining([`cancellation (kept ${GROUP_CHILD_CENTS / 2})`]), classes: ["IN_FLIGHT_REFUND"] });
      const stripe = groupHistoryStripe();
      const { processOrganiserChildRefundOperation } = await import("@/lib/organiser-child-refund-executor");
      const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
      await processOrganiserChildRefundOperation(claimed, CLUB_FORMAT_TEST, stripe);
      for (const debt of owed.filter((row) => row.id !== earlyDebt.id)) await runGroupChildRefund(prisma, debt.id, stripe);
      expect(await runOne(early!, true)).toMatchObject({ kind: "NOTHING_TO_POST" });
      for (const id of g.children.slice(1)) {
        expect(await runOne(id, true), id).toMatchObject({ kind: "POSTED", steps: expect.arrayContaining([`cancellation (kept ${GROUP_CHILD_CENTS / 2})`]) });
        expect((await lines(id)).filter((line) => line.kind === "CARD_REFUND").map((line) => [line.amountCents, line.anchorKind])).toEqual([[-GROUP_CHILD_CENTS / 2, "PAYMENT_REFUND"]]);
      }
      expect((await lines(early!)).filter((line) => line.kind === "CARD_REFUND").map((line) => line.amountCents)).toEqual([-GROUP_CHILD_CENTS / 2]);
      const report = await census();
      for (const id of g.children) expect(about(report, id), id).toEqual(NOTHING);
    }, 300_000);

    it("shares that do not add up to the settlement are refused, listed CANNOT POST with why, and hold the gate (F1)", async () => {
      const g = await strippedGroup("corrupt-share", "STRIPE", 2);
      const [first, second] = g.children;
      await prisma.payment.update({ where: { bookingId: second! }, data: { amountCents: GROUP_CHILD_CENTS - 1 } });
      // Live, before any back-post: the census plans the same shares and will not exempt the child.
      expect(about(await census(), first!)).toEqual({ ...NOTHING, coverage: ["GROUP_SETTLEMENT_UNPOSTABLE"] });
      for (const apply of [false, true]) {
        expect(await runOne(first!, apply)).toMatchObject({ kind: "CANNOT_POST", reason: "GROUP_SHARES_DO_NOT_RECONCILE" });
      }
      expect(await lines(first!)).toEqual([]);
      expect(about(await census(), first!)).toEqual({ ...NOTHING, coverage: ["GROUP_SETTLEMENT_UNPOSTABLE"] });
      const run = await backPost.runBookingLedgerBackPost({ client: prisma, apply: false, bookingIds: [first!] });
      expect(run.totals).toMatchObject({ cannotPost: 1, posted: 0 });
      const { formatBookingLedgerBackPostReport } = await import("@/lib/booking-ledger-back-post-report");
      expect(formatBookingLedgerBackPostReport(run, (cents) => `${cents}`)).toContain(`CANNOT POST  ${first}  GROUP_SHARES_DO_NOT_RECONCILE`);
    }, 300_000);

    /** The #3653 debt the organiser cancel wrote for one child, set to a recovery state. */
    async function setChildDebt(childId: string, state: { status: "PENDING" | "FAILED"; attempts: number; nextRetryAt: Date | null }) {
      const debt = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: childId, status: { not: "SUCCEEDED" } } });
      await prisma.paymentRecoveryOperation.update({ where: { id: debt.id }, data: state });
      return debt;
    }
    const RETRYING = { status: "FAILED", attempts: 2, nextRetryAt: new Date("2030-01-01T00:00:00.000Z") } as const;
    const EXHAUSTED = { status: "FAILED", attempts: 5, nextRetryAt: null } as const;

    it("F1: a #3653 refund whose retry is exhausted, never paid, holds the gate live and after the back-post", async () => {
      const g = await strippedGroup("f1-exhausted", "STRIPE", 1);
      const [id] = g.children;
      await cancelGroupHistory(NAMES, g);
      const debt = await setChildDebt(id!, EXHAUSTED);
      expect(debt.amountCents).toBeGreaterThan(0);
      // No refund row, no mirror, no line: the shape the class has — and money owed back no poster will record.
      expect(await prisma.paymentRefund.count({ where: { paymentId: debt.paymentId } })).toBe(0);
      expect((await prisma.payment.findUniqueOrThrow({ where: { bookingId: id! } })).refundedAmountCents).toBe(0);
      expect(await lines(id!)).toEqual([]);
      expect(about(await census(), id!)).toEqual({ ...NOTHING, coverage: ["GROUP_SETTLEMENT_UNPOSTABLE"] });

      const outcome = await runOne(id!, true);
      expect(outcome).toMatchObject({
        kind: "CANNOT_POST",
        reason: "CENSUS_WOULD_NOT_PASS",
        disagreements: [expect.objectContaining({ identity: "PRICE", deltaCents: debt.amountCents })],
      });
      expect(await lines(id!)).toEqual([]);
      expect(about(await census(), id!)).toEqual({ ...NOTHING, coverage: ["GROUP_SETTLEMENT_UNPOSTABLE"] });
    }, 300_000);

    it("K1: a #3653 refund FAILED but rescheduled is in flight, live and once posted; exhausted, it holds", async () => {
      const g = await strippedGroup("k1-child-debt", "STRIPE", 1);
      const [id] = g.children;
      await cancelGroupHistory(NAMES, g);
      const debt = await setChildDebt(id!, RETRYING);
      // Before the back-post an in-flight refund is a class once posted, so the child is not exempt (F1).
      expect(about(await census(), id!)).toEqual({ ...NOTHING, coverage: ["GROUP_SETTLEMENT_UNPOSTABLE"] });
      expect(await runOne(id!, true)).toMatchObject({ kind: "POSTED", classes: ["IN_FLIGHT_REFUND"] });
      expect(about(await census(), id!)).toEqual({ ...NOTHING, classes: ["IN_FLIGHT_REFUND:PRICE"] });
      // The runner gives up: nothing is in flight, and the money owed back is a disagreement.
      await setChildDebt(id!, EXHAUSTED);
      expect(about(await census(), id!)).toMatchObject({
        disagreements: [expect.objectContaining({ identity: "PRICE", deltaCents: debt.amountCents })],
        classes: [],
      });
    }, 300_000);

    it("K1: the group's pre-#3653 retry FAILED but rescheduled is in flight; exhausted, the child's money holds", async () => {
      const g = await strippedGroup("k1-group-retry", "STRIPE", 1);
      const [id] = g.children;
      await prisma.groupBookingSettlement.update({ where: { id: g.settlement }, data: { refundPlan: { [id!]: GROUP_CHILD_CENTS / 2 } } });
      await cancelGroupHistory(NAMES, g);
      const key = (await import("@/lib/payment-recovery-keys")).buildGroupSettlementRefundRecoveryIdempotencyKey(g.settlement);
      await prisma.paymentRecoveryOperation.update({ where: { idempotencyKey: key }, data: RETRYING });
      expect(await runOne(id!, true)).toMatchObject({ kind: "POSTED", classes: ["IN_FLIGHT_REFUND"] });
      expect(about(await census(), id!)).toEqual({ ...NOTHING, classes: ["IN_FLIGHT_REFUND:PRICE"] });
      await prisma.paymentRecoveryOperation.update({ where: { idempotencyKey: key }, data: EXHAUSTED });
      expect(about(await census(), id!)).toMatchObject({
        disagreements: [expect.objectContaining({ identity: "PRICE", deltaCents: GROUP_CHILD_CENTS / 2 })],
        classes: [],
      });
    }, 300_000);

    it.each(["live", "back-posted"] as const)("K2: a child of a settlement an organiser cancel REFUNDED in full agrees (%s)", async (how) => {
      const g = groupHistory(PREFIX, `k2-refunded-${how}`, "STRIPE", 1);
      await createGroupHistory(prisma, NAMES, g);
      await settleGroupHistory(g);
      if (how === "back-posted") await stripGroupLines(prisma, g);
      const [id] = g.children;
      // A pre-#3653 plan handing the whole share back; the inline refund fails (no Stripe key) and is retried.
      await prisma.groupBookingSettlement.update({ where: { id: g.settlement }, data: { refundPlan: { [id!]: GROUP_CHILD_CENTS } } });
      await cancelGroupHistory(NAMES, g);
      // The provider refunds it all on the retry; the real replay writes the mirror (and, live, its line).
      await prisma.groupBookingSettlement.update({ where: { id: g.settlement }, data: { status: "REFUNDED" } });
      const { executeGroupSettlementRefundPlan } = await import("@/lib/group-cancel");
      const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
      expect(await executeGroupSettlementRefundPlan(g.settlement, CLUB_FORMAT_TEST)).toMatchObject({ mirroredChildren: 1 });
      const { markGroupSettlementRefundRecoverySucceeded } = await import("@/lib/payment-recovery");
      await markGroupSettlementRefundRecoverySucceeded({ settlementId: g.settlement });
      expect((await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: g.settlement } })).status).toBe("REFUNDED");
      if (how === "back-posted") {
        expect(await runOne(id!, true)).toMatchObject({
          kind: "POSTED",
          steps: expect.arrayContaining([`group share (${GROUP_CHILD_CENTS})`, `group plan refund (${GROUP_CHILD_CENTS})`, "cancellation (kept 0)"]),
        });
      }
      expect((await lines(id!)).filter((line) => line.anchorKind === "GROUP_SETTLEMENT").map((line) => line.amountCents).sort()).toEqual(
        [-GROUP_CHILD_CENTS, GROUP_CHILD_CENTS].sort(),
      );
      expect(about(await census(), id!)).toEqual(NOTHING);
    }, 300_000);

    it("a plan the mirror does not match is refused with both figures, never posted, and stays a gap", async () => {
      const g = await strippedGroup("corrupt-plan", "INTERNET_BANKING", 1);
      await cancelGroupHistory(NAMES, g);
      await stripGroupLines(prisma, g);
      const [id] = g.children;
      await prisma.groupBookingSettlement.update({ where: { id: g.settlement }, data: { refundPlan: { [id!]: GROUP_CHILD_CENTS / 2 - 1 } } });
      expect(await runOne(id!, true)).toMatchObject({
        kind: "CANNOT_POST",
        reason: "CENSUS_WOULD_NOT_PASS",
        disagreements: expect.arrayContaining([{ identity: "REFUNDED", columnCents: GROUP_CHILD_CENTS / 2, ledgerCents: GROUP_CHILD_CENTS / 2 - 1, deltaCents: 1 }]),
      });
      expect(await lines(id!)).toEqual([]);
      expect(about(await census(), id!).coverage).toEqual(["NO_LINES"]);
    }, 300_000);
  });
});

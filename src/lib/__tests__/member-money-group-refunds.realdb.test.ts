import type { PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SUPERSEDED_REFUND_REASON } from "@/lib/group-settlement-refund-alert";
import {
  memberMoneyEventKeys,
  MemberMoneyReservationRefused,
  postMemberMoneyEvent,
  readBookingRefundCensus,
  readGroupSettlementCensus,
} from "@/lib/member-money";
import { postRefundObligation } from "@/lib/member-money/doors";
import { readMemberMoneyApplicationState } from "@/lib/member-money/internal/application-read";
import { memberMoneyApplicationTotals, memberMoneyConservationProblems } from "@/lib/member-money/internal/application-state";
import { buildOrganiserChildCancellationRefundKey, buildOrganiserChildModificationRefundKey } from "@/lib/payment-recovery-keys";
import {
  cancelGroupHistory,
  createGroupHistory,
  GROUP_CHILD_CENTS,
  GROUP_NIGHT_CENTS,
  groupHistory,
  groupHistoryStripe,
  runGroupChildRefund,
  settleGroupHistory,
  type GroupHistory,
} from "./support/booking-ledger-group-history";
import { cleanHistories, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/**
 * M6b (#4518, `INV-MONEY-058`): refunds out of a group organiser's one payment on PostgreSQL, through the real settle,
 * the real organiser cancel and the real executor, against the journal's deferred checks. What only a database shows:
 * two joiners refunded at once from one payment, two refunds racing for one joiner's share, and the locks of a
 * payment that settled nothing. The postings in exact cents are `member-money-group-refunds.test.ts` and
 * `member-money-superseded-group-refund.test.ts`.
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

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const PREFIX = "race-m6b-";
const names = historyNames(PREFIX);
const context = memberMoneyTestContext();
/** Half of each joiner's share goes back: the fixture's one cancellation tier. */
const BACK = GROUP_CHILD_CENTS / 2;
let db: PrismaClient;

const totals = (id: string) => db.$transaction(async (tx) => {
  const state = await readMemberMoneyApplicationState(tx, id);
  expect(memberMoneyConservationProblems(state)).toEqual([]);
  return memberMoneyApplicationTotals(state);
});
const family = async (key: string, id: string) => (await totals(id)).families.get(key) ?? { funded: 0, paid: 0, reserved: 0 };
const owedKey = (scope: "cancellation" | "modification" | "capture-return", id: string) => memberMoneyEventKeys.refundObligation(scope, id);
const groupCensus = async (g: GroupHistory) =>
  (await db.$transaction((tx) => readGroupSettlementCensus(tx, g.settlement))).map(({ kind, bookingId, cents }) => ({ kind, bookingId, cents }));
const refundCensus = async (bookingId: string) => {
  const { id } = await db.payment.findUniqueOrThrow({ where: { bookingId } });
  return db.$transaction((tx) => readBookingRefundCensus(tx, id));
};
const debts = (g: GroupHistory) => db.paymentRecoveryOperation.findMany({ where: { bookingId: { in: g.children } }, orderBy: { bookingId: "asc" } });
/** Stripe's balance as the journal has it, signed: the group's receipt, which is on no booking, and any other cash on these bookings. */
const stripeCash = async (g: GroupHistory, bookingIds = g.children) => (await db.memberMoneyLine.findMany({ where: { account: "STRIPE_CLEARING",
  OR: [{ bookingId: { in: bookingIds } }, ...(bookingIds === g.children ? [{ journal: { event: { eventKey: memberMoneyEventKeys.groupReceipt(g.settlement) } } }] : [])] } }))
  .reduce((sum, line) => sum + (line.side === "DEBIT" ? line.amountCents : -line.amountCents), 0);
const events = (prefix: string) => db.memberMoneyEvent.count({ where: { eventKey: { startsWith: prefix } } });

async function settledGroup(key: string, source: "STRIPE" | "INTERNET_BANKING" = "STRIPE", children = 2) {
  const g = groupHistory(PREFIX, key, source, children);
  await createGroupHistory(db, names, g);
  await settleGroupHistory(g);
  return g;
}

/** The organiser's own booking, charged and with a payment, so a payment that settles nothing has somewhere to be held. */
async function chargeOrganiser(g: GroupHistory, cents = 3_000) {
  await db.booking.update({ where: { id: g.organiser }, data: { totalPriceCents: cents, finalPriceCents: cents } });
  await db.payment.create({ data: { id: `${g.organiser}-payment`, bookingId: g.organiser, amountCents: 0, source: "STRIPE", status: "PENDING" } });
  const where = { bookingId: g.organiser, lodgeId: names.lodgeId };
  const debtor = { kind: "MEMBER" as const, memberId: names.memberId };
  const key = memberMoneyEventKeys.bookingCharge(g.organiser);
  await db.$transaction((tx) => postMemberMoneyEvent(tx, context, {
    kind: "CHARGE", eventKey: key, origin: "APP", source: { kind: "BOOKING", id: g.organiser, version: "1" }, reason: "Synthetic R01",
    obligations: [{ key, kind: "CHARGE", debtor, faceCents: cents, evidence: {} }],
    legs: [
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: cents, booking: where, debtor, obligationKey: key, evidence: {} },
      { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: cents, booking: where, chargeIdentity: `booking:${g.organiser}:test`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
    ] }));
}

const intentOf = (g: GroupHistory) => ({ id: g.pi!, amount: GROUP_CHILD_CENTS * g.children.length, metadata: { groupBookingId: g.group } }) as unknown as Stripe.PaymentIntent;
/** The app's own full refund, carrying the group and reason the webhook stamps on every one it sends. */
const supersededRefund = (g: GroupHistory, id: string, status = "succeeded") =>
  ({ id, amount: intentOf(g).amount, status, created: 1_782_864_000, metadata: { groupBookingId: g.group, reason: SUPERSEDED_REFUND_REASON } }) as unknown as Stripe.Refund;

(RUN ? describe : describe.skip)("M6b group refunds on PostgreSQL", { timeout: 90_000 }, () => {
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "M6b group refunds");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
    await cleanHistories(db, PREFIX);
    await seedHistoryFixtures(db, PREFIX);
  }, 60_000);
  afterAll(async () => {
    vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
    resetStripeRaceHooks();
    if (db) await cleanHistories(db, PREFIX);
  }, 60_000);

  it("a cancelled group's joiners, refunded at once out of its one payment, each take their own share once; a retry adds nothing", async () => {
    const g = await settledGroup("both");
    stripeRaceHooks.listRefunds = async () => [];
    await cancelGroupHistory(names, g);
    const owed = await debts(g);
    expect(owed.map((row) => [row.bookingId, row.amountCents])).toEqual(g.children.map((id) => [id, BACK]));
    // The cancel's own refund call fails here (no Stripe key), after its reservation: each debt is funded and reserved, and no cash has moved.
    for (const id of g.children) expect(await family(owedKey("cancellation", id), id)).toMatchObject({ funded: BACK, paid: 0, reserved: BACK });
    expect(await groupCensus(g)).toEqual([]);

    const stripe = groupHistoryStripe();
    await Promise.all(owed.map((row) => runGroupChildRefund(db, row.id, stripe)));
    for (const id of g.children) {
      expect(await family(owedKey("cancellation", id), id)).toMatchObject({ funded: BACK, paid: BACK, reserved: 0 });
      expect(await refundCensus(id)).toEqual([]);
    }
    expect(await stripeCash(g)).toBe(GROUP_CHILD_CENTS);
    expect(await groupCensus(g)).toEqual([]);

    const before = await db.memberMoneyEvent.count();
    await Promise.all(owed.map((row) => runGroupChildRefund(db, row.id, stripe)));
    expect(await db.memberMoneyEvent.count()).toBe(before);
    expect(await stripeCash(g)).toBe(GROUP_CHILD_CENTS);
  });

  // The share is held three times over: the journal's conservation rule on the funding and on the reservation, and the
  // database's own `application_source_cap`. With the journal's rule removed this still passes, on the database's
  // check alone; the rule's own mutation is `member-money-group-refunds.test.ts`, "refused at the cap".
  it("two refunds racing for one joiner's whole share: one is reserved, the other refused before Stripe is asked", async () => {
    const g = await settledGroup("race");
    const id = g.children[0]!;
    const payment = await db.payment.findUniqueOrThrow({ where: { bookingId: id } });
    const { reserveGroupCardRefundAttempt } = await import("@/lib/organiser-child-refund-send");
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      for (const [scope, scopeId] of [["cancellation", id], ["modification", `${id}-edit`]] as const) {
        await postRefundObligation(tx, context, { bookingId: id, scope, id: scopeId, amountCents: GROUP_CHILD_CENTS, origin: "APP", debtorRead: "booking-row", concession: true });
      }
    });
    const attempt = (idempotencyKey: string) => reserveGroupCardRefundAttempt(context, { type: "REFUND_BOOKING_MODIFICATION", idempotencyKey,
      bookingId: id, paymentId: payment.id, paymentIntentId: g.pi!, amountCents: GROUP_CHILD_CENTS });
    const results = await Promise.allSettled([
      attempt(buildOrganiserChildCancellationRefundKey(g.settlement, id)), attempt(buildOrganiserChildModificationRefundKey(`${id}-edit`)),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(MemberMoneyReservationRefused);
    const open = await db.memberMoneyRefundReservation.findMany({ where: { stripePaymentIntentId: g.pi!, release: null } });
    expect(open.map((row) => row.amountCents)).toEqual([GROUP_CHILD_CENTS]);
    await totals(id);
    // The other joiner's share is their own: nothing of it was reached.
    expect((await totals(g.children[1]!)).collected).toBe(GROUP_CHILD_CENTS);
  });

  it("a joiner's refund Stripe fails later is owed again, and the same key sent again pays it once", async () => {
    const g = await settledGroup("late", "STRIPE", 1);
    const id = g.children[0]!;
    await cancelGroupHistory(names, g);
    const [debt] = await debts(g);
    await runGroupChildRefund(db, debt!.id, groupHistoryStripe());
    const refund = await db.paymentRefund.findFirstOrThrow({ where: { payment: { bookingId: id } } });
    const { recordOrganiserChildRefundStatus } = await import("@/lib/organiser-child-refund-executor");
    const failed = { id: refund.stripeRefundId, amount: BACK, currency: "nzd", status: "failed", created: 1_782_864_000, payment_intent: g.pi,
      metadata: { organiserChildRefundKey: debt!.idempotencyKey } } as unknown as Stripe.Refund;
    const row = { paymentId: refund.paymentId, stripePaymentIntentId: g.pi };
    // The webhook and the read-back at once: one takes it back out.
    expect((await Promise.all([recordOrganiserChildRefundStatus(row, failed), recordOrganiserChildRefundStatus(row, failed)])).sort()).toEqual([0, BACK]);
    expect(await family(owedKey("cancellation", id), id)).toMatchObject({ funded: 0, paid: 0, reserved: 0 });
    expect(await stripeCash(g)).toBe(GROUP_CHILD_CENTS);

    const again = groupHistoryStripe();
    await runGroupChildRefund(db, debt!.id, { ...again, processRefund: async (input) => ({ ...(await again.processRefund(input)), id: `${refund.stripeRefundId}_again` }) });
    expect(await family(owedKey("cancellation", id), id)).toMatchObject({ funded: BACK, paid: BACK, reserved: 0 });
    expect(await stripeCash(g)).toBe(GROUP_CHILD_CENTS - BACK);
    expect(await refundCensus(id)).toEqual([]);
    expect(await groupCensus(g)).toEqual([]);
  });

  /**
   * ALP-1367: the app's own steps to a second card payment on one settlement. Both joiners cancel at 100%, so the first
   * payment goes back whole; the group stays open, so a third member joins and the organiser pays for them by card.
   */
  describe("two card payments on one open group", () => {
    const g = groupHistory(PREFIX, "twice", "STRIPE", 2);
    const JOINER = `${PREFIX}joiner`;
    const JOIN_CODE = "M6BTWICE";
    const SEASON = `${PREFIX}season`;
    const SECOND = `${g.pi}_second`;
    const FULL_TIER = `${PREFIX}full-tier`;
    const COMPLETE_PROFILE = {
      phoneCountryCode: "64", phoneAreaCode: "21", phoneNumber: "5550100", dateOfBirth: new Date("1980-01-01T00:00:00.000Z"),
      streetAddressLine1: "1 Test Street", streetCity: "Wellington", streetRegion: "Wellington", streetPostalCode: "6011", streetCountry: "New Zealand",
      postalAddressLine1: "1 Test Street", postalCity: "Wellington", postalRegion: "Wellington", postalPostalCode: "6011", postalCountry: "New Zealand",
      onboardingConfirmedAt: new Date("2026-06-01T00:00:00.000Z"), profileCompletedAt: new Date("2026-06-01T00:00:00.000Z"), detailsConfirmedAt: new Date("2026-06-01T00:00:00.000Z"),
    };

    async function removeJoining() {
      await db.season.deleteMany({ where: { id: SEASON } });
      await db.lodgeSettings.deleteMany({ where: { lodgeId: names.lodgeId } });
      await db.cancellationPolicy.deleteMany({ where: { id: FULL_TIER } });
      await db.seasonalMembershipAssignment.deleteMany({ where: { memberId: JOINER } });
      await db.memberSubscription.deleteMany({ where: { memberId: JOINER } });
    }

    beforeAll(async () => {
      await removeJoining();
      const full = await db.membershipType.findUniqueOrThrow({ where: { key: "FULL" } });
      await db.member.deleteMany({ where: { id: JOINER } });
      await db.member.create({ data: { id: JOINER, email: `${JOINER}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Late", lastName: "Joiner", ageTier: "ADULT",
        emailVerified: true, canLogin: true, ...COMPLETE_PROFILE, detailsConfirmedByMemberId: JOINER } });
      await db.seasonalMembershipAssignment.create({ data: { memberId: JOINER, seasonYear: 2027, membershipTypeId: full.id } });
      await db.memberSubscription.create({ data: { memberId: JOINER, seasonYear: 2027, status: "PAID", paidAt: new Date("2026-06-01T00:00:00.000Z") } });
      await db.lodgeSettings.create({ data: { id: names.lodgeId, lodgeId: names.lodgeId, capacity: 8 } });
      await db.season.create({ data: { id: SEASON, name: "M6b season", lodgeId: names.lodgeId, type: "WINTER", active: true,
        startDate: new Date("2027-09-01T00:00:00.000Z"), endDate: new Date("2027-10-31T00:00:00.000Z"),
        membershipTypeRates: { create: (["ADULT", null] as const).map((ageTier) => ({ membershipTypeId: full.id, ageTier, pricePerNightCents: GROUP_NIGHT_CENTS })) } } });
      // 457 days before the stay on 1 July 2026, 446 on 12 July.
      await db.cancellationPolicy.create({ data: { id: FULL_TIER, lodgeId: names.lodgeId, daysBeforeStay: 450, refundPercentage: 100, fixedFeeCents: 0 } });
    }, 60_000);
    afterAll(async () => {
      resetStripeRaceHooks();
      await removeJoining();
      await cleanHistories(db, PREFIX);
      await db.member.deleteMany({ where: { id: JOINER } });
      await seedHistoryFixtures(db, PREFIX);
    }, 60_000);

    it("records each payment once, and reserves the second joiner's refund against the second before Stripe is asked", async () => {
      vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
      const { cancelBooking } = await import("@/lib/booking-cancel");
      const { joinGroupBookingAsMember } = await import("@/lib/group-booking");
      const { applyGroupSettlementSucceeded, createGroupSettlementIntent } = await import("@/lib/group-settlement");
      const stripe = groupHistoryStripe();
      /** What the journal held open against each payment at the moment Stripe was asked for money out of it. */
      const asked: { intent: string; cents: number; reserved: number[] }[] = [];
      stripeRaceHooks.refund = async (input) => {
        const open = await db.memberMoneyRefundReservation.findMany({ where: { stripePaymentIntentId: input.paymentIntentId, release: null } });
        asked.push({ intent: input.paymentIntentId, cents: input.amountCents, reserved: open.map((row) => row.amountCents) });
        return stripe.processRefund(input);
      };
      stripeRaceHooks.customer = async () => ({ id: "cus_m6b" });
      stripeRaceHooks.create = async (input) => ({ id: SECOND, client_secret: `${SECOND}_secret`, amount: input.amountCents, status: "requires_payment_method" });
      const cancel = (id: string) => cancelBooking(id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST);
      const settlement = () => db.groupBookingSettlement.findUniqueOrThrow({ where: { id: g.settlement } });

      await createGroupHistory(db, names, g, JOIN_CODE);
      await settleGroupHistory(g);
      await cancel(g.children[0]!);
      expect(await settlement()).toMatchObject({ status: "PARTIALLY_REFUNDED" });
      await cancel(g.children[1]!);
      expect(await settlement()).toMatchObject({ status: "REFUNDED", stripePaymentIntentId: g.pi });
      expect(await db.groupBooking.findUniqueOrThrow({ where: { id: g.group } })).toMatchObject({ status: "OPEN" });

      const joined = await joinGroupBookingAsMember({ code: JOIN_CODE, guests: [{ firstName: "Late", lastName: "Joiner", ageTier: "ADULT", isMember: true, memberId: JOINER }] }, JOINER, "USER");
      expect(joined).toMatchObject({ organiserSettled: true, finalPriceCents: GROUP_CHILD_CENTS });
      expect(await createGroupSettlementIntent(JOIN_CODE, names.memberId)).toMatchObject({ outcome: "ready", amountCents: GROUP_CHILD_CENTS });
      // The same settlement row, moved to the new payment by the app; unpaid, it is no gap in the journal.
      expect(await settlement()).toMatchObject({ status: "PENDING", stripePaymentIntentId: SECOND, amountCents: GROUP_CHILD_CENTS });
      expect(await groupCensus(g)).toEqual([]);

      const capture = { id: SECOND, amount: GROUP_CHILD_CENTS, latest_charge: { refunded: false } as Stripe.Charge };
      // Two deliveries at once: the lock lets one of them settle the joiner.
      const deliveries = await Promise.all([applyGroupSettlementSucceeded(capture, CLUB_FORMAT_TEST), applyGroupSettlementSucceeded(capture, CLUB_FORMAT_TEST)]);
      expect(deliveries.flatMap((delivery) => delivery.settledBookingIds)).toEqual([joined.bookingId]);
      expect(await applyGroupSettlementSucceeded(capture, CLUB_FORMAT_TEST)).toMatchObject({ outcome: "already_settled" });

      const receipts = await db.memberMoneyEvent.findMany({ where: { eventKey: { startsWith: `group-receipt:${g.settlement}` } }, orderBy: { eventKey: "asc" },
        select: { eventKey: true, journal: { select: { lines: { where: { account: "MEMBER_RECEIVABLE" }, select: { bookingId: true, amountCents: true }, orderBy: { bookingId: "asc" } } } } } });
      expect(receipts.map((row) => [row.eventKey, row.journal!.lines.map((line) => [line.bookingId, line.amountCents])])).toEqual([
        [`group-receipt:${g.settlement}`, g.children.map((id) => [id, GROUP_CHILD_CENTS])],
        [`group-receipt:${g.settlement}:stripe:${SECOND}`, [[joined.bookingId, GROUP_CHILD_CENTS]]],
      ]);
      const bridge = await db.memberMoneySourceLink.findFirstOrThrow({ where: { bookingLedgerLine: { bookingId: joined.bookingId, side: "SETTLEMENT", anchorId: g.settlement } },
        select: { journal: { select: { event: { select: { eventKey: true } } } } } });
      expect(bridge.journal.event.eventKey).toBe(`group-receipt:${g.settlement}:stripe:${SECOND}`);
      expect((await totals(joined.bookingId)).collected).toBe(GROUP_CHILD_CENTS);
      expect(await groupCensus(g)).toEqual([]);

      vi.setSystemTime(new Date("2026-07-12T00:00:00.000Z"));
      await cancel(joined.bookingId);
      expect(asked).toEqual([...g.children.map(() => ({ intent: g.pi, cents: GROUP_CHILD_CENTS, reserved: [GROUP_CHILD_CENTS] })), { intent: SECOND, cents: BACK, reserved: [BACK] }]);
      expect(await family(owedKey("cancellation", joined.bookingId), joined.bookingId)).toMatchObject({ funded: BACK, paid: BACK, reserved: 0 });
      const answered = await db.memberMoneyRefundReservation.findMany({ where: { stripePaymentIntentId: SECOND }, include: { release: true } });
      expect(answered.map((row) => [row.amountCents, row.release?.reason])).toEqual([[BACK, "ANSWERED"]]);
      for (const id of [...g.children, joined.bookingId]) expect(await refundCensus(id)).toEqual([]);
      expect(await groupCensus(g)).toEqual([]);
    });
  });

  it("a succeeded refund refreshed by one cent is listed by the booking refund census, which writes nothing", async () => {
    vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
    const g = await settledGroup("cent", "STRIPE", 1);
    const id = g.children[0]!;
    resetStripeRaceHooks();
    await cancelGroupHistory(names, g);
    const [debt] = await debts(g);
    await runGroupChildRefund(db, debt!.id, groupHistoryStripe());
    expect(await refundCensus(id)).toEqual([]);
    const refund = await db.paymentRefund.findFirstOrThrow({ where: { payment: { bookingId: id } } });
    // Stripe's own later copy of the same succeeded refund, a cent more, through the webhook's recorder.
    const { recordOrganiserChildRefundStatus } = await import("@/lib/organiser-child-refund-executor");
    await recordOrganiserChildRefundStatus({ paymentId: refund.paymentId, stripePaymentIntentId: g.pi }, { id: refund.stripeRefundId, amount: BACK + 1, currency: "nzd", status: "succeeded",
      created: 1_782_864_000, payment_intent: g.pi, metadata: { organiserChildRefundKey: debt!.idempotencyKey } } as unknown as Stripe.Refund);
    expect(await db.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: refund.stripeRefundId } })).toMatchObject({ amountCents: BACK + 1, status: "succeeded" });
    const readOnly = () => db.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return readBookingRefundCensus(tx, refund.paymentId);
    });
    const drift = [{ bookingId: id, identity: refund.stripeRefundId, kind: "CARD_REFUND_AMOUNT_DRIFT", cents: 1, rowCents: BACK + 1, journalCents: BACK }];
    expect(await readOnly()).toEqual(drift);
    expect(await readOnly()).toEqual(drift);
  });

  it("an Internet Banking group's one hand-back is owed and paid once per joiner", async () => {
    const g = await settledGroup("bank", "INTERNET_BANKING");
    await cancelGroupHistory(names, g);
    const task = await db.manualRefundTask.findFirstOrThrow({ where: { bookingId: g.organiser } });
    expect(task.amountCents).toBe(2 * BACK);
    const share = (id: string) => memberMoneyEventKeys.refundObligation("hand-back", `${task.id}:${id}`);
    for (const id of g.children) expect(await db.memberMoneyObligation.count({ where: { obligationKey: share(id), faceCents: BACK, lines: { some: { bookingId: id } } } })).toBe(1);
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    await resolveManualRefundTask({ taskId: task.id, resolution: "completed", note: "Paid the organiser", actingMemberId: names.officerId,
      confirmedAmountCents: 2 * BACK, direction: null, recordedNightPrices: null }, CLUB_FORMAT_TEST);
    for (const id of g.children) expect(await family(share(id), id)).toMatchObject({ funded: BACK, paid: BACK, reserved: 0 });
    expect(await events(`hand-back-paid:${task.id}:`)).toBe(2);
    expect(await groupCensus(g)).toEqual([]);
  });

  // The database's own deferred check (`member_money_reservation_errors`), reached by direct SQL: the app's rules refuse each
  // of these first, so only a row written past them shows that the database holds the same line. The reservations the
  // app wrote in each test, on the same rows but for these two columns, are the ones it accepted.
  describe("what the database refuses at commit, whatever wrote the row", () => {
    const copyOf = (tx: Pick<PrismaClient, "$executeRaw">, row: { obligationId: string; amountCents: number; fundingJournalId: string }, id: string, intent: string, receipt: string) =>
      tx.$executeRaw`INSERT INTO "MemberMoneyRefundReservation" (id, "attemptKey", "obligationId", "stripePaymentIntentId", "paymentTransactionId", "amountCents", "fundingJournalId")
        VALUES (${id}, ${id}, ${row.obligationId}, ${intent}, ${receipt}, ${row.amountCents}, ${row.fundingJournalId})`;

    it("MUTATION: a reservation on a group receipt that names another payment, or another receipt", async () => {
      const g = await settledGroup("sql");
      stripeRaceHooks.listRefunds = async () => [];
      await cancelGroupHistory(names, g);
      const open = await db.memberMoneyRefundReservation.findFirstOrThrow({ where: { stripePaymentIntentId: g.pi!, release: null } });
      expect(open.paymentTransactionId).toBe(g.settlement);
      const refused = /reservation_capture_mismatch, reservation_funding_mismatch/;
      await expect(db.$transaction((tx) => copyOf(tx, open, `${PREFIX}sql-intent`, "pi_another", open.paymentTransactionId))).rejects.toThrow(refused);
      await expect(db.$transaction((tx) => copyOf(tx, open, `${PREFIX}sql-receipt`, g.pi!, `${g.settlement}-another`))).rejects.toThrow(refused);
      expect(await db.memberMoneyRefundReservation.count({ where: { attemptKey: { startsWith: `${PREFIX}sql-` } } })).toBe(0);
    });

    it("MUTATION: an answer whose refund, on no refund row, went back to another payment than the reservation's", async () => {
      const g = groupHistory(PREFIX, "sqlanswer", "STRIPE", 1);
      stripeRaceHooks.listRefunds = async () => [];
      await createGroupHistory(db, names, g);
      await chargeOrganiser(g);
      const { recordSupersededGroupRefund, reserveSupersededGroupRefund, supersededGroupRefundKey } = await import("@/lib/superseded-group-refund-journal");
      const key = supersededGroupRefundKey(g.pi!);
      await reserveSupersededGroupRefund(intentOf(g), key, []);
      await recordSupersededGroupRefund(intentOf(g), supersededRefund(g, "re_m6b_sqlanswer"), key);
      const answered = await db.memberMoneyRefundReservation.findFirstOrThrow({ where: { stripePaymentIntentId: g.pi! }, include: { release: true } });
      expect(answered.release).toMatchObject({ reason: "ANSWERED", stripeRefundId: "re_m6b_sqlanswer" });
      const id = `${PREFIX}sql-answer`;
      await expect(db.$transaction(async (tx) => {
        await copyOf(tx, answered, id, "pi_another", answered.paymentTransactionId);
        await tx.$executeRaw`INSERT INTO "MemberMoneyRefundReservationRelease" (id, "reservationId", reason, "stripeRefundId", "applicationId")
          VALUES (${id}, ${id}, 'ANSWERED'::"MemberMoneyRefundReservationReleaseReason", ${answered.release!.stripeRefundId}, ${answered.release!.applicationId})`;
      })).rejects.toThrow(/reservation_answer_mismatch/);
      expect(await db.memberMoneyRefundReservation.count({ where: { attemptKey: id } })).toBe(0);
    });
  });

  describe("a payment that settled nothing", () => {
    it("is recorded, owed back and reserved before Stripe is asked; two deliveries at once, and a third, post each once", async () => {
      const g = groupHistory(PREFIX, "nothing", "STRIPE", 2);
      stripeRaceHooks.listRefunds = async () => [];
      await createGroupHistory(db, names, g);
      await chargeOrganiser(g);
      const { recordSupersededGroupRefund, reserveSupersededGroupRefund, supersededGroupRefundKey } = await import("@/lib/superseded-group-refund-journal");
      const intent = intentOf(g);
      const key = supersededGroupRefundKey(g.pi!);
      expect(await Promise.all([reserveSupersededGroupRefund(intent, key, []), reserveSupersededGroupRefund(intent, key, [])])).toEqual(["send", "send"]);
      expect(await family(owedKey("capture-return", g.pi!), g.organiser)).toMatchObject({ funded: intent.amount, paid: 0, reserved: intent.amount });
      const refund = supersededRefund(g, "re_m6b_nothing");
      await Promise.all([recordSupersededGroupRefund(intent, refund, key), recordSupersededGroupRefund(intent, refund, key)]);
      expect(await reserveSupersededGroupRefund(intent, key, [refund])).toBe("send");
      await recordSupersededGroupRefund(intent, refund, key);
      expect(await family(owedKey("capture-return", g.pi!), g.organiser)).toMatchObject({ funded: intent.amount, paid: intent.amount, reserved: 0 });
      expect([await events(`capture:${g.pi}`), await events("refund:re_m6b_nothing")]).toEqual([1, 1]);
      expect(await stripeCash(g, [g.organiser])).toBe(0);
    });

    it("leaves nothing behind when it settles its group after all: the group's receipt is the only record of its cash", async () => {
      const g = groupHistory(PREFIX, "settles", "STRIPE", 2);
      await createGroupHistory(db, names, g);
      await chargeOrganiser(g);
      const { reserveSupersededGroupRefund, supersededGroupRefundKey } = await import("@/lib/superseded-group-refund-journal");
      expect(await reserveSupersededGroupRefund(intentOf(g), supersededGroupRefundKey(g.pi!), [])).toBe("send");
      await settleGroupHistory(g);
      expect(await stripeCash(g, [g.organiser])).toBe(0);
      expect(await db.memberMoneyRefundReservation.count({ where: { stripePaymentIntentId: g.pi!, release: null } })).toBe(0);
      expect(await stripeCash(g)).toBe(2 * GROUP_CHILD_CENTS);
      expect(await groupCensus(g)).toEqual([]);
      await totals(g.organiser);
      // The next delivery finds the group paid by it, and sends nothing.
      expect(await reserveSupersededGroupRefund(intentOf(g), supersededGroupRefundKey(g.pi!), [])).toBe("group-paid");
      // Nor does one that comes after that payment was refunded in full and another took its place on the settlement.
      await db.groupBookingSettlement.update({ where: { id: g.settlement }, data: { status: "PENDING", stripePaymentIntentId: `${g.pi}_second` } });
      expect(await reserveSupersededGroupRefund(intentOf(g), supersededGroupRefundKey(g.pi!), [])).toBe("group-paid");
      expect(await stripeCash(g, [g.organiser])).toBe(0);
    });

    it("catches up a refund an earlier delivery made and never recorded, from Stripe's own list", async () => {
      const g = groupHistory(PREFIX, "lost", "STRIPE", 1);
      await createGroupHistory(db, names, g);
      await chargeOrganiser(g);
      const { catchUpSupersededGroupRefund, reserveSupersededGroupRefund, supersededGroupRefundKey } = await import("@/lib/superseded-group-refund-journal");
      const listRefunds = vi.fn(async () => [supersededRefund(g, "re_m6b_lost")]);
      stripeRaceHooks.listRefunds = listRefunds;
      await reserveSupersededGroupRefund(intentOf(g), supersededGroupRefundKey(g.pi!), []);
      await catchUpSupersededGroupRefund(intentOf(g));
      await catchUpSupersededGroupRefund(intentOf(g));
      expect(listRefunds).toHaveBeenCalledTimes(2); // twice by the first delivery (the refund, then any late failure of it); answered by the second, so Stripe is not asked
      expect(await family(owedKey("capture-return", g.pi!), g.organiser)).toMatchObject({ paid: GROUP_CHILD_CENTS, reserved: 0 });
      expect(await events("refund:re_m6b_lost")).toBe(1);
    });
  });
});

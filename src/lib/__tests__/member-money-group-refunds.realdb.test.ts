import type { PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { GROUP_CARD_REFUND_NOT_THIS_INTENT_REFUSAL } from "@/lib/card-refund-repair-copy";
import { SUPERSEDED_REFUND_REASON } from "@/lib/group-settlement-refund-alert";
import { groupSettlementInvoiceVoidKey } from "@/lib/xero-group-settlement-invoice-outbox";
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
  stripGroupLines,
  type GroupHistory,
} from "./support/booking-ledger-group-history";
import { cleanHistories, historyNames, postHistoryEdit, seedHistoryFixtures } from "./support/booking-ledger-history";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./support/member-money-fixtures";
import { groupProjection, lookAtGroup } from "./support/member-money-group-trial";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";
import { fakeXero, runOutboxRow } from "./support/xero-queued-request-fixtures";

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
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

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

/** The organiser's bank transfer: an invoice asked for and raised, and what Xero later reports of it. */
interface BankSteps {
  invoice(group: GroupHistory, code: string, cents: number): Promise<string>;
  reported(invoiceId: string, cents: number, status?: string, paidOn?: string): Promise<{ settledGroupSettlements: number; settledChildBookings: number }>;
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
   * ALP-1367, ALP-1418: the app's own steps to a second payment on one settlement. Both joiners cancel at 100%, so the
   * first card payment goes back whole; the group stays open, so another member joins and the organiser pays for them,
   * by card or by bank transfer.
   */
  describe("one open group paid again", () => {
    const g = groupHistory(PREFIX, "twice", "STRIPE", 2);
    const JOINER = `${PREFIX}joiner`;
    const SECOND_JOINER = `${PREFIX}joiner-2`;
    const JOINERS = [JOINER, SECOND_JOINER];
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
      await db.seasonalMembershipAssignment.deleteMany({ where: { memberId: { in: JOINERS } } });
      await db.memberSubscription.deleteMany({ where: { memberId: { in: JOINERS } } });
    }

    beforeAll(async () => {
      await removeJoining();
      const full = await db.membershipType.findUniqueOrThrow({ where: { key: "FULL" } });
      await db.member.deleteMany({ where: { id: { in: JOINERS } } });
      for (const id of JOINERS) {
        await db.member.create({ data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Late", lastName: id === JOINER ? "Joiner" : "Second", ageTier: "ADULT",
          emailVerified: true, canLogin: true, ...COMPLETE_PROFILE, detailsConfirmedByMemberId: id } });
        await db.seasonalMembershipAssignment.create({ data: { memberId: id, seasonYear: 2027, membershipTypeId: full.id } });
        await db.memberSubscription.create({ data: { memberId: id, seasonYear: 2027, status: "PAID", paidAt: new Date("2026-06-01T00:00:00.000Z") } });
      }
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
      await db.member.deleteMany({ where: { id: { in: JOINERS } } });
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

    /** Xero, the invoice email and the club's switches stand in; everything the organiser and the worker do is the app's. */
    async function withBankTransfer(run: (bank: BankSteps) => Promise<void>) {
      const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
      const switches = { xeroIntegration: true, internetBankingPayments: true } as const;
      const saved = await db.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true, internetBankingPayments: true } });
      const role = declareEnvironmentRoleForSuite("non-production");
      const restoreXero = await fakeXero(PREFIX, [], new Map());
      const allow = { kind: "allow", clearance: {} } as never;
      const invoiceEmail = await import("@/lib/xero-invoice-email");
      const emails = [vi.spyOn(invoiceEmail, "resolveXeroInvoiceEmailPolicy").mockResolvedValue(allow), vi.spyOn(invoiceEmail, "reassertXeroInvoiceEmailPolicy").mockResolvedValue(allow),
        vi.spyOn(invoiceEmail, "sendXeroInvoiceEmail").mockResolvedValue({ body: { emailed: true } } as never)];
      try {
        await db.clubModuleSettings.upsert({ where: { id: "default" }, create: { id: "default", ...switches }, update: switches, select: { id: true } });
        const { createGroupSettlementIntent } = await import("@/lib/group-settlement");
        const { syncGroupSettlementForPaidInvoice } = await import("@/lib/xero-inbound/invoice-paid-effects");
        await run({
          async invoice(group, code, cents) {
            expect(await createGroupSettlementIntent(code, names.memberId, "internet_banking")).toMatchObject({ outcome: "invoice_sent", amountCents: cents });
            const row = await db.xeroSyncOperation.findFirstOrThrow({ where: { localId: group.settlement, operationType: "CREATE", status: "PENDING" } });
            const payments = await db.payment.findMany({ where: { booking: { lodgeId: names.lodgeId } }, select: { id: true } });
            expect(await runOutboxRow(db, row.id, PREFIX, payments.map(({ id }) => id))).toMatchObject({ succeeded: 1, failed: 0 });
            const { xeroInvoiceId } = await db.groupBookingSettlement.findUniqueOrThrow({ where: { id: group.settlement } });
            return xeroInvoiceId!;
          },
          reported: (invoiceID, cents, status = "PAID", paidOn = "2026-07-02") => syncGroupSettlementForPaidInvoice({ invoiceID, status, amountPaid: cents / 100,
            ...(status === "PAID" && paidOn ? { fullyPaidOnDate: paidOn } : {}) } as never, CLUB_FORMAT_TEST),
        });
      } finally {
        if (saved) await db.clubModuleSettings.update({ where: { id: "default" }, data: saved, select: { id: true } });
        else await db.clubModuleSettings.deleteMany({ where: { id: "default" } });
        emails.forEach((spy) => spy.mockRestore());
        restoreXero();
        role.restore();
      }
    }

    /**
     * A group of two paid by card, both cancelled at 100%: the card payment has gone back whole and the group is open.
     * With `beforeLedger`, paid on that day and left as a group paid before the ledger is: no share line and no receipt.
     * With `cutFirst`, the first joiner's whole share goes back by an edit instead, and they stay booked at $0.00.
     */
    async function refundedCardGroup(key: string, code: string, beforeLedger?: string, cutFirst = false) {
      vi.setSystemTime(new Date(beforeLedger ?? "2026-07-01T00:00:00.000Z"));
      const group = groupHistory(PREFIX, key, "STRIPE", 2);
      const stripe = groupHistoryStripe();
      stripeRaceHooks.refund = async (input) => stripe.processRefund(input);
      await createGroupHistory(db, names, group, code);
      await settleGroupHistory(group);
      if (beforeLedger) {
        await stripGroupLines(db, group);
        vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
      }
      for (const [index, id] of group.children.entries()) await (cutFirst && index === 0 ? cutToNothing(id) : cancelJoiner(id));
      expect(await db.groupBookingSettlement.findUniqueOrThrow({ where: { id: group.settlement } })).toMatchObject({ status: "REFUNDED", stripePaymentIntentId: group.pi });
      expect(await db.groupBooking.findUniqueOrThrow({ where: { id: group.group } })).toMatchObject({ status: "OPEN" });
      return group;
    }
    /** The edit door's own two steps for a reduction, as it takes them: which payment it comes out of, then its debt. Then the send. */
    async function refundByEdit(bookingId: string, bookingModificationId: string, cents: number) {
      const { planOrganiserChildModificationRefund, reserveOrganiserChildModificationRefund } = await import("@/lib/organiser-child-refund");
      const { runOrganiserChildRefundDebtNow } = await import("@/lib/organiser-child-refund-executor");
      const journal = await (await import("@/lib/member-money/doors")).resolveBookingMoneyPostingContext();
      const debt = await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { payment: true } });
        const plan = await planOrganiserChildModificationRefund(tx, booking, cents);
        return reserveOrganiserChildModificationRefund(tx, { plan, bookingId, payment: booking.payment, bookingModificationId, journal, actorMemberId: null });
      });
      await runOrganiserChildRefundDebtNow(debt!.id, CLUB_FORMAT_TEST);
      return db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } });
    }
    async function cutToNothing(id: string) {
      for (const night of [1, 2]) {
        await postHistoryEdit(db, names, id, `${id}-cut-${night}`, { reprice: { guestId: `${id}-g1`, stayDate: new Date(`2027-10-0${night}T00:00:00.000Z`), priceCents: 0 }, changeFeeCents: 0 });
      }
      expect(await refundByEdit(id, `${id}-cut-2`, GROUP_CHILD_CENTS)).toMatchObject({ status: "SUCCEEDED", amountCents: GROUP_CHILD_CENTS });
    }
    const cancelJoiner = async (id: string) => (await import("@/lib/booking-cancel")).cancelBooking(id, names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST);
    const join = async (code: string, memberId: string) => {
      const { joinGroupBookingAsMember } = await import("@/lib/group-booking");
      const joined = await joinGroupBookingAsMember({ code, guests: [{ firstName: "Late", lastName: memberId === JOINER ? "Joiner" : "Second", ageTier: "ADULT", isMember: true, memberId }] }, memberId, "USER");
      expect(joined).toMatchObject({ organiserSettled: true, finalPriceCents: GROUP_CHILD_CENTS });
      return joined.bookingId;
    };
    /** Every receipt of one settlement: its key, its day, its cash account and what it credits each joiner. */
    const receiptsOf = async (group: GroupHistory) => (await db.memberMoneyEvent.findMany({ where: { eventKey: { startsWith: `group-receipt:${group.settlement}` } }, orderBy: { eventKey: "asc" },
      select: { eventKey: true, effectiveDate: true, journal: { select: { lines: { select: { account: true, side: true, bookingId: true, amountCents: true }, orderBy: { bookingId: "asc" } } } } } }))
      .map(({ eventKey, effectiveDate, journal }) => ({ eventKey, day: effectiveDate.toISOString().slice(0, 10), cash: journal!.lines.filter((line) => line.side === "DEBIT").map((line) => [line.account, line.amountCents]),
        credits: journal!.lines.filter((line) => line.side === "CREDIT").map((line) => [line.bookingId, line.amountCents]) }));
    /** The joiner cancels at 50%, and the treasurer pays the organiser back by bank transfer. */
    async function handBack(bookingId: string) {
      vi.setSystemTime(new Date("2026-07-12T00:00:00.000Z"));
      await cancelJoiner(bookingId);
      const task = await db.manualRefundTask.findFirstOrThrow({ where: { bookingId } });
      expect(task.amountCents).toBe(BACK);
      const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
      await resolveManualRefundTask({ taskId: task.id, resolution: "completed", note: "Paid the organiser", actingMemberId: names.officerId,
        confirmedAmountCents: BACK, direction: null, recordedNightPrices: null }, CLUB_FORMAT_TEST);
      return family(memberMoneyEventKeys.refundObligation("hand-back", task.id), bookingId);
    }

    it("ALP-1418: a bank transfer after a refunded card payment has its own receipt, once, and funds its joiner's hand-back", async () => {
      await withBankTransfer(async (bank) => {
        const group = await refundedCardGroup("cardbank", "M6BBANK");
        const joiner = await join("M6BBANK", JOINER);
        const invoice = await bank.invoice(group, "M6BBANK", GROUP_CHILD_CENTS);
        // The same settlement row, moved to the invoice by the app; unpaid, it is no gap in the journal.
        expect(await db.groupBookingSettlement.findUniqueOrThrow({ where: { id: group.settlement } })).toMatchObject({ source: "INTERNET_BANKING", status: "PENDING", stripePaymentIntentId: null, amountCents: GROUP_CHILD_CENTS });
        expect(await groupCensus(group)).toEqual([]);
        // Part paid, or marked paid for less than the bill: nothing settles, so nothing posts.
        expect(await bank.reported(invoice, BACK, "AUTHORISED")).toMatchObject({ settledGroupSettlements: 0 });
        expect(await bank.reported(invoice, BACK)).toMatchObject({ settledGroupSettlements: 0 });
        expect(await receiptsOf(group)).toHaveLength(1);
        // Xero reports the whole payment twice at once, and again.
        const deliveries = await Promise.all([bank.reported(invoice, GROUP_CHILD_CENTS), bank.reported(invoice, GROUP_CHILD_CENTS)]);
        expect(deliveries.reduce((sum, result) => sum + result.settledChildBookings, 0)).toBe(1);
        expect(await bank.reported(invoice, GROUP_CHILD_CENTS)).toMatchObject({ settledGroupSettlements: 0 });
        expect(await receiptsOf(group)).toEqual([
          { eventKey: `group-receipt:${group.settlement}`, day: "2026-07-01", cash: [["STRIPE_CLEARING", 2 * GROUP_CHILD_CENTS]], credits: group.children.map((id) => [id, GROUP_CHILD_CENTS]) },
          { eventKey: `group-receipt:${group.settlement}:xero:${invoice}`, day: "2026-07-02", cash: [["BANK", GROUP_CHILD_CENTS]], credits: [[joiner, GROUP_CHILD_CENTS]] },
        ]);
        expect((await totals(joiner)).collected).toBe(GROUP_CHILD_CENTS);
        expect(await groupCensus(group)).toEqual([]);

        expect(await handBack(joiner)).toMatchObject({ funded: BACK, paid: BACK, reserved: 0 });
        expect(await groupCensus(group)).toEqual([]);
      });
    });

    it("ALP-1418: an invoice replaced before it is paid has no receipt, and a paid bank transfer is the group's last payment", async () => {
      await withBankTransfer(async (bank) => {
        const group = await refundedCardGroup("reraised", "M6BAGAIN");
        const first = await join("M6BAGAIN", JOINER);
        const replaced = await bank.invoice(group, "M6BAGAIN", GROUP_CHILD_CENTS);
        const second = await join("M6BAGAIN", SECOND_JOINER);
        const invoice = await bank.invoice(group, "M6BAGAIN", 2 * GROUP_CHILD_CENTS);
        expect(invoice).not.toBe(replaced);
        expect(await db.xeroSyncOperation.count({ where: { localId: group.settlement, correlationKey: groupSettlementInvoiceVoidKey(group.settlement, replaced, "abandon") } })).toBe(1);
        expect(await bank.reported(replaced, GROUP_CHILD_CENTS)).toMatchObject({ settledGroupSettlements: 0 });
        expect(await receiptsOf(group)).toHaveLength(1);
        // Xero says it is paid and not when: dated the day it was reported, never the day the card payment was.
        vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
        expect(await bank.reported(invoice, 2 * GROUP_CHILD_CENTS, "PAID", "")).toMatchObject({ settledChildBookings: 2 });
        expect((await receiptsOf(group))[1]).toEqual({ eventKey: `group-receipt:${group.settlement}:xero:${invoice}`, day: "2026-07-05", cash: [["BANK", 2 * GROUP_CHILD_CENTS]],
          credits: [first, second].sort().map((id) => [id, GROUP_CHILD_CENTS]) });

        for (const id of [first, second]) expect(await handBack(id)).toMatchObject({ funded: BACK, paid: BACK, reserved: 0 });
        expect(await groupCensus(group)).toEqual([]);
        // Bank then card, and bank then bank, are not reachable: a hand-back leaves the settlement paid, whatever has gone back.
        expect(await db.groupBookingSettlement.findUniqueOrThrow({ where: { id: group.settlement } })).toMatchObject({ status: "SUCCEEDED", source: "INTERNET_BANKING" });
        const { createGroupSettlementIntent } = await import("@/lib/group-settlement");
        for (const method of ["stripe", "internet_banking"] as const) expect(await createGroupSettlementIntent("M6BAGAIN", names.memberId, method)).toMatchObject({ outcome: "already_settled" });
      });
    });

    it("MUTATION: ALP-1418: after a card payment the ledger never recorded, a bank transfer with no date takes the settlement's own key and its own day", async () => {
      await withBankTransfer(async (bank) => {
        const group = await refundedCardGroup("unrecorded", "M6BBEFORE", "2026-05-20T00:00:00.000Z");
        expect(await receiptsOf(group)).toEqual([]);
        const joiner = await join("M6BBEFORE", JOINER);
        const invoice = await bank.invoice(group, "M6BBEFORE", GROUP_CHILD_CENTS);
        // The card payment's paid date is still the settlement's when the bank transfer settles it.
        expect((await db.groupBookingSettlement.findUniqueOrThrow({ where: { id: group.settlement } })).paidAt?.toISOString().slice(0, 10)).toBe("2026-05-20");
        vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
        expect(await bank.reported(invoice, GROUP_CHILD_CENTS, "PAID", "")).toMatchObject({ settledChildBookings: 1 });
        expect(await receiptsOf(group)).toEqual([
          { eventKey: `group-receipt:${group.settlement}`, day: "2026-07-05", cash: [["BANK", GROUP_CHILD_CENTS]], credits: [[joiner, GROUP_CHILD_CENTS]] }]);
        expect(await handBack(joiner)).toMatchObject({ funded: BACK, paid: BACK, reserved: 0 });
      });
    });

    /**
     * #4521 (Ledger M9): what reads the group once it is paid again. Its settlement names only the second payment, so the
     * nightly census, the back-post, the paid-place reader and the trial run must each tell the first payment's joiners by
     * the one rule (`paidByEarlierGroupPayment`).
     */
    describe("the group read after it is paid again", () => {
      interface Twice { group: GroupHistory; joiner: string; second: string }
      /** The group paid again for one new joiner, looked at while the second payment is asked for and not made, then once it is. */
      async function paidTwice(by: "card" | "bank", key: string, looks: { asked?: (at: Twice) => Promise<void>; paid?: (at: Twice) => Promise<void> }, beforeLedger?: string) {
        const code = `M6B${key.toUpperCase()}`;
        const group = await refundedCardGroup(key, code, beforeLedger);
        const joiner = await join(code, JOINER);
        try {
          if (by === "card") {
            const second = `${group.pi}_second`;
            stripeRaceHooks.customer = async () => ({ id: "cus_m6b" });
            stripeRaceHooks.create = async (input) => ({ id: second, client_secret: `${second}_secret`, amount: input.amountCents, status: "requires_payment_method" });
            const { applyGroupSettlementSucceeded, createGroupSettlementIntent } = await import("@/lib/group-settlement");
            expect(await createGroupSettlementIntent(code, names.memberId)).toMatchObject({ outcome: "ready", amountCents: GROUP_CHILD_CENTS });
            await looks.asked?.({ group, joiner, second });
            if (!looks.paid) return;
            vi.setSystemTime(new Date("2026-07-03T00:00:00.000Z"));
            expect(await applyGroupSettlementSucceeded({ id: second, amount: GROUP_CHILD_CENTS, latest_charge: { refunded: false } as Stripe.Charge }, CLUB_FORMAT_TEST)).toMatchObject({ outcome: "settled" });
            await looks.paid({ group, joiner, second });
          } else {
            await withBankTransfer(async (bank) => {
              const second = await bank.invoice(group, code, GROUP_CHILD_CENTS);
              await looks.asked?.({ group, joiner, second });
              if (!looks.paid) return;
              vi.setSystemTime(new Date("2026-07-03T00:00:00.000Z"));
              expect(await bank.reported(second, GROUP_CHILD_CENTS)).toMatchObject({ settledGroupSettlements: 1 });
              await looks.paid({ group, joiner, second });
            });
          }
        } finally {
          await cancelJoiner(joiner);
        }
      }
      /** What the live readers say of these bookings: the nightly census, the back-post's dry run and, for a new joiner, the paid place. */
      async function readers(ids: readonly string[]) {
        const { evaluateWithJournal, readBookingLedgerCensusRow } = await import("@/lib/booking-ledger-projection-census-store");
        const { runBookingLedgerBackPost } = await import("@/lib/booking-ledger-back-post");
        const census: string[] = [];
        for (const id of ids) {
          const { identities, integrity } = evaluateWithJournal((await db.$transaction((tx) => readBookingLedgerCensusRow(tx, id, { handBacks: true })))!);
          census.push(...integrity.map(({ kind, detail }) => `${kind}: ${detail}`), ...identities.filter((identity) => identity.status === "DISAGREE").map(({ identity, deltaCents }) => `${identity} ${deltaCents}`));
        }
        const backPost = (await runBookingLedgerBackPost({ client: db, apply: false, bookingIds: ids })).outcomes.map((outcome) => (outcome.kind === "CANNOT_POST" ? `${outcome.reason}: ${outcome.detail}` : outcome.kind));
        return { census, backPost: [...new Set(backPost)] };
      }
      const paidPlace = async (id: string) => (await import("@/lib/booking-cash-evidence")).readBookingCashCover(db, id);
      const strip = (g: GroupHistory, children = g.children) => stripGroupLines(db, { ...g, children });
      const first = { cents: 2 * GROUP_CHILD_CENTS, by: "card", which: "earlier" };

      it.each(["card", "bank"] as const)("MUTATION: by card, then by %s: every reader is right while it is asked for and once it is paid, and the trial rebuilds the second payment only", async (by) => {
        await paidTwice(by, `read${by}`, {
          asked: async ({ group, joiner }) => {
            expect(await readers(group.children)).toEqual({ census: [], backPost: ["NOTHING_TO_POST"] });
            expect(await paidPlace(joiner)).toEqual({ kind: "organiser_pays" });
            // The new joiner is nobody's yet, so the group is the first payment's two.
            const live = await groupProjection(db, group.settlement);
            const { outcome, journal } = await lookAtGroup(db, group.settlement);
            expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "GROUP_ALREADY_POSTED", payments: [first, { cents: GROUP_CHILD_CENTS, which: "not paid yet" }], joiners: group.children.map((bookingId) => ({ bookingId })) });
            expect(journal).toEqual(live);
          },
          paid: async ({ group, joiner, second }) => {
            const ids = [...group.children, joiner];
            expect(await readers(ids)).toEqual({ census: [], backPost: ["NOTHING_TO_POST"] });
            expect(await paidPlace(joiner)).toEqual({ kind: "covered" });
            const live = await groupProjection(db, group.settlement);
            const payments = [first, { cents: GROUP_CHILD_CENTS, by: by === "card" ? "card" : "bank transfer", which: "current" }];
            expect((await lookAtGroup(db, group.settlement)).outcome).toMatchObject({ kind: "GROUP_ALREADY_POSTED", payments });

            // Only the second payment's receipt is missing: its own key, its own day, and the first left alone.
            await strip(group, [joiner]);
            const rebuilt = await lookAtGroup(db, group.settlement);
            expect(rebuilt.outcome, JSON.stringify(rebuilt.outcome)).toMatchObject({ kind: "GROUP_READY", payments });
            expect(rebuilt.journal.balances).toEqual(live.balances);
            expect(rebuilt.journal.debts).toEqual(live.debts);
            expect(rebuilt.journal.days).toMatchObject({ [`group-receipt:${group.settlement}`]: "2026-07-01", [`group-receipt:${group.settlement}:${by === "card" ? "stripe" : "xero"}:${second}`]: "2026-07-03" });

            // Neither is there: no door can post the first now, so nothing of the group is posted.
            await strip(group);
            expect((await lookAtGroup(db, group.settlement)).outcome).toMatchObject({ kind: "GROUP_LEFT_OUT", reason: "GROUP_PAID_AGAIN",
              detail: `paid $90.00 by card, refunded, then $45.00 by ${by === "card" ? "card" : "bank transfer"}. The $90.00 payment is not in the journal` });
          },
        });
      });

      it.each(["card", "bank"] as const)("MUTATION: only the second payment, by %s, was journalled and holds the plain key: it is matched to the second, and the first is listed", async (by) => {
        await paidTwice(by, `only${by}`, {
          paid: async ({ group, joiner, second }) => {
            const held = await receiptsOf(group);
            expect(held.map(({ eventKey, credits }) => [eventKey, credits])).toEqual([[`group-receipt:${group.settlement}`, [[joiner, GROUP_CHILD_CENTS]]]]);
            const { readSettlementGroupReceipts } = await import("@/lib/member-money/internal/stripe-clearing-read");
            expect((await readSettlementGroupReceipts(db, group.settlement)).map(({ payment }) => payment)).toEqual([by === "card" ? { kind: "CARD", intent: second } : { kind: "BANK", invoice: second }]);
            expect((await lookAtGroup(db, group.settlement)).outcome).toMatchObject({ kind: "GROUP_LEFT_OUT", reason: "GROUP_PAID_AGAIN", payments: [first, { cents: GROUP_CHILD_CENTS, which: "current" }], joiner: null });
          },
        }, "2026-05-20T00:00:00.000Z");
      });

      it("MUTATION: the second card payment came too late for anyone and went back: the first is still proved, and no reader is wrong", async () => {
        await paidTwice("card", "madelate", {
          asked: async ({ group, second }) => {
            const { markGroupSettlementIntentRefunded } = await import("@/lib/group-settlement");
            expect(await markGroupSettlementIntentRefunded(second)).toEqual({ outcome: "recorded" });
            expect(await readers(group.children)).toEqual({ census: [], backPost: ["NOTHING_TO_POST"] });
            const { outcome } = await lookAtGroup(db, group.settlement);
            expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "GROUP_ALREADY_POSTED", payments: [first, { cents: GROUP_CHILD_CENTS, by: "card", which: "paid for nobody" }] });
          },
        });
      });

      it("a refund out of the first payment that Stripe fails after the second: owed once, on its own joiner, in the census and in the trial", async () => {
        await paidTwice("card", "failread", {
          paid: async ({ group, joiner }) => {
            const [child] = group.children as [string];
            const debt = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: child } });
            const row = await db.paymentRefund.findFirstOrThrow({ where: { payment: { bookingId: child } } });
            const { recordRefusedCardRefund } = await import("@/lib/card-refund-status-sync");
            expect(await recordRefusedCardRefund({ id: row.stripeRefundId, amount: row.amountCents, currency: "nzd", status: "failed", created: Math.floor(Date.now() / 1000), payment_intent: group.pi, metadata: { organiserChildRefundKey: debt.idempotencyKey } } as unknown as Stripe.Refund)).toBe("recorded");
            expect(await readers([...group.children, joiner])).toEqual({ census: [], backPost: ["NOTHING_TO_POST"] });
            const { outcome } = await lookAtGroup(db, group.settlement);
            expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "GROUP_ALREADY_POSTED" });
            const notes = outcome.kind === "GROUP_LEFT_OUT" || outcome.kind === "GROUP_NOTHING_PAID_FOR" ? [] : outcome.joiners.flatMap((each) => each.notes.map((note) => [each.bookingId, note]));
            expect(notes).toEqual([[child, { kind: "REFUND_STILL_OWED", cents: GROUP_CHILD_CENTS }]]);
            // The recovery runner in the cases below sends every refund still owed, so this one is not left for them.
            await db.paymentRecoveryOperation.update({ where: { id: debt.id }, data: { status: "SUCCEEDED" } });
          },
        });
      });
    });

    /**
     * ALP-1424: Stripe fails a refund out of the group's first card payment after the group has been paid again. Each
     * step is the app's: the second payment, the webhook's recorder, the recovery runner and the officer's close.
     */
    describe("refunds out of the first card payment before and after paying again", () => {
      const FIRST_CENTS = 2 * GROUP_CHILD_CENTS;
      const BEFORE_LEDGER = "2026-05-20T00:00:00.000Z";
      interface PaidAgain { group: GroupHistory; joiner: string; asked: [string, number][]; decline(declined: boolean): void; fail(joiner: string): Promise<string>; unchanged(): Promise<void> }

      async function failRefund(group: GroupHistory, child: string, made: Stripe.Refund[] = []) {
        const debt = await db.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: child } });
        expect(debt).toMatchObject({ status: "SUCCEEDED", paymentIntentId: group.pi, amountCents: GROUP_CHILD_CENTS });
        const row = await db.paymentRefund.findFirstOrThrow({ where: { payment: { bookingId: child }, status: "succeeded" } });
        const failed = { id: row.stripeRefundId, amount: row.amountCents, currency: "nzd", status: "failed", created: Math.floor(Date.now() / 1000), payment_intent: group.pi, metadata: { organiserChildRefundKey: debt.idempotencyKey } } as unknown as Stripe.Refund;
        made.push(failed);
        const { recordRefusedCardRefund } = await import("@/lib/card-refund-status-sync");
        expect(await recordRefusedCardRefund(failed)).toBe("recorded");
        expect(await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt.id } })).toMatchObject({ status: "PENDING", paymentIntentId: group.pi });
        return debt.id;
      }

      /** The group paid again for one new joiner, and Stripe as it then stands. The joiner is cancelled when the case ends. */
      async function paidAgain(by: "card" | "bank", key: string, run: (steps: PaidAgain) => Promise<void>, beforeLedger?: string, cutFirst = false) {
        const code = `M6B${key.toUpperCase()}`;
        const group = await refundedCardGroup(key, code, beforeLedger, cutFirst);
        const joiner = await join(code, JOINER);
        const settlement = () => db.groupBookingSettlement.findUniqueOrThrow({ where: { id: group.settlement }, select: { source: true, status: true, amountCents: true, stripePaymentIntentId: true, xeroInvoiceId: true, updatedAt: true } });
        const joinerPaid = () => db.payment.findUniqueOrThrow({ where: { bookingId: joiner }, select: { status: true, amountCents: true, refundedAmountCents: true } });
        const made: Stripe.Refund[] = [];
        const asked: [string, number][] = [];
        let declined = false;
        const rest = async () => {
          const before = await settlement();
          expect(before).toMatchObject({ status: "SUCCEEDED", amountCents: GROUP_CHILD_CENTS });
          const paid = await joinerPaid();
          stripeRaceHooks.listRefunds = async (intent) => made.filter((refund) => refund.payment_intent === intent);
          stripeRaceHooks.refund = async (input) => {
            asked.push([input.paymentIntentId, input.amountCents]);
            if (declined) throw new Error("card_declined");
            const refund = { id: `re_${key}_again_${made.length}`, amount: input.amountCents, currency: "nzd", status: "succeeded", created: Math.floor(Date.now() / 1000), payment_intent: input.paymentIntentId, metadata: input.metadata } as unknown as Stripe.Refund;
            made.push(refund);
            return refund;
          };
          await run({
            group, joiner, asked,
            decline: (value) => { declined = value; },
            fail: (child) => failRefund(group, child, made),
            // The second payment: its status, its cents and its joiner, as they were before the first one's refund failed.
            async unchanged() {
              expect(await settlement()).toEqual(before);
              expect(await joinerPaid()).toEqual(paid);
              expect(asked.filter(([intent]) => intent !== group.pi)).toEqual([]);
            },
          });
        };
        try {
          if (by === "card") {
            const second = `${group.pi}_second`;
            stripeRaceHooks.customer = async () => ({ id: "cus_m6b" });
            stripeRaceHooks.create = async (input) => ({ id: second, client_secret: `${second}_secret`, amount: input.amountCents, status: "requires_payment_method" });
            const { applyGroupSettlementSucceeded, createGroupSettlementIntent } = await import("@/lib/group-settlement");
            expect(await createGroupSettlementIntent(code, names.memberId)).toMatchObject({ outcome: "ready", amountCents: GROUP_CHILD_CENTS });
            expect(await applyGroupSettlementSucceeded({ id: second, amount: GROUP_CHILD_CENTS, latest_charge: { refunded: false } as Stripe.Charge }, CLUB_FORMAT_TEST)).toMatchObject({ outcome: "settled" });
            await rest();
          } else {
            await withBankTransfer(async (bank) => {
              const invoice = await bank.invoice(group, code, GROUP_CHILD_CENTS);
              expect(await bank.reported(invoice, GROUP_CHILD_CENTS)).toMatchObject({ settledGroupSettlements: 1 });
              await rest();
            });
          }
        } finally {
          declined = false;
          stripeRaceHooks.get = null;
          await cancelJoiner(joiner);
          stripeRaceHooks.listRefunds = null;
        }
      }

      /** The recovery runner, every two days, until it has sent the debt's refund or given up on it. */
      async function runRecovery(debtId: string) {
        const { processPaymentRecoveryOperations } = await import("@/lib/payment-recovery");
        for (let run = 0; run < 7; run += 1) {
          vi.setSystemTime(new Date(Date.now() + 2 * 24 * 60 * 60 * 1000));
          await processPaymentRecoveryOperations({ limit: 50 });
          const row = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debtId } });
          if (row.status === "SUCCEEDED" || row.attempts >= 5) return row;
        }
        throw new Error(`The recovery of ${debtId} never ended`);
      }
      const closeByBank = async (operationId: string) => (await import("@/lib/card-refund-group-paid-another-way")).closeGroupCardRefundPaidAnotherWay({ operationId,
        amountCents: GROUP_CHILD_CENTS, expectedOwedCents: GROUP_CHILD_CENTS, paidBack: "full", note: "Paid the organiser by bank transfer", actingMemberId: names.officerId });
      const refundsOf = (bookingId: string) => db.paymentRefund.findMany({ where: { payment: { bookingId } }, select: { stripePaymentIntentId: true, amountCents: true, status: true }, orderBy: { createdAt: "asc" } });
      const refundedOn = async (bookingId: string) => (await db.payment.findUniqueOrThrow({ where: { bookingId } })).refundedAmountCents;
      const bankPaidOn = async (bookingId: string) => (await db.manualRefundTask.findMany({ where: { bookingId, status: "COMPLETED" } })).map((task) => task.amountCents);
      /** Stripe's own copy of the first payment, as the app stamped it when it was made. */
      const stripeSays = (group: GroupHistory, groupBookingId = group.group) => async (id: string) => {
        expect(id).toBe(group.pi);
        return { id, status: "succeeded", amount_received: FIRST_CENTS, metadata: { type: "group_settlement", groupBookingId } };
      };

      it.each(["card", "bank"] as const)("is sent again out of the first payment, when the second is by %s", async (by) => {
        await paidAgain(by, `again${by}`, async ({ group, asked, fail, unchanged }) => {
          const [child] = group.children as [string];
          vi.setSystemTime(new Date(Date.now() + 60_000));
          const debt = await fail(child);
          expect(await refundedOn(child)).toBe(0);
          await unchanged();
          expect(await runRecovery(debt)).toMatchObject({ status: "SUCCEEDED", attempts: 1 });
          expect(asked).toEqual([[group.pi, GROUP_CHILD_CENTS]]);
          expect(await refundsOf(child)).toEqual(["failed", "succeeded"].map((status) => ({ stripePaymentIntentId: group.pi, amountCents: GROUP_CHILD_CENTS, status })));
          expect(await refundedOn(child)).toBe(GROUP_CHILD_CENTS);
          expect(await family(owedKey("cancellation", child), child)).toMatchObject({ funded: GROUP_CHILD_CENTS, paid: GROUP_CHILD_CENTS, reserved: 0 });
          expect([await refundCensus(child), await groupCensus(group)]).toEqual([[], []]);
          await unchanged();
        });
      });

      it.each(["card", "bank"] as const)("is closed as paid by bank transfer once the card keeps refusing it, when the second is by %s", async (by) => {
        await paidAgain(by, `close${by}`, async ({ group, asked, decline, fail, unchanged }) => {
          const [child] = group.children as [string];
          const debt = await fail(child);
          decline(true);
          expect(await runRecovery(debt)).toMatchObject({ status: "FAILED", lastError: expect.stringContaining("card_declined") });
          expect(asked).toEqual(Array.from({ length: 5 }, () => [group.pi, GROUP_CHILD_CENTS]));
          expect(await closeByBank(debt)).toMatchObject({ outcome: "bank", amountCents: GROUP_CHILD_CENTS });
          expect(asked).toHaveLength(5);
          expect(await bankPaidOn(child)).toEqual([GROUP_CHILD_CENTS]);
          expect((await refundsOf(child)).map(({ status }) => status)).toEqual(["failed"]);
          expect(await refundedOn(child)).toBe(GROUP_CHILD_CENTS);
          expect(await family(owedKey("cancellation", child), child)).toMatchObject({ funded: GROUP_CHILD_CENTS, paid: GROUP_CHILD_CENTS, reserved: 0 });
          expect([await refundCensus(child), await groupCensus(group)]).toEqual([[], []]);
          await unchanged();
        });
      });

      it("made before the ledger recorded payments, is sent again and closed on Stripe's own copy of the payment", async () => {
        await paidAgain("card", "oldpay", async ({ group, asked, decline, fail, unchanged }) => {
          const [sent, closed] = group.children as [string, string];
          // The second payment's receipt took the settlement's own key, so no receipt names the first.
          expect((await receiptsOf(group)).map(({ eventKey, cash }) => [eventKey, cash])).toEqual([[`group-receipt:${group.settlement}`, [["STRIPE_CLEARING", GROUP_CHILD_CENTS]]]]);
          stripeRaceHooks.get = stripeSays(group);
          expect(await runRecovery(await fail(sent))).toMatchObject({ status: "SUCCEEDED" });
          expect(asked).toEqual([[group.pi, GROUP_CHILD_CENTS]]);
          const debt = await fail(closed);
          decline(true);
          expect(await runRecovery(debt)).toMatchObject({ status: "FAILED", lastError: expect.stringContaining("card_declined") });
          const stalled = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt } });
          expect(await closeByBank(debt)).toMatchObject({ outcome: "bank" });
          // A sender that stalled before the close wakes after it. The card would now take it, and the sums leave room.
          decline(false);
          const asks = asked.length;
          const { processOrganiserChildRefundOperation } = await import("@/lib/organiser-child-refund-executor");
          await expect(processOrganiserChildRefundOperation(stalled, CLUB_FORMAT_TEST)).rejects.toThrow("it has been closed since this attempt began");
          expect(asked).toHaveLength(asks);
          expect([await refundedOn(sent), await refundedOn(closed), await bankPaidOn(sent), await bankPaidOn(closed)]).toEqual([GROUP_CHILD_CENTS, GROUP_CHILD_CENTS, [], [GROUP_CHILD_CENTS]]);
          await unchanged();
        }, BEFORE_LEDGER);
      });

      it("is neither sent nor closed when Stripe says its payment was another group's", async () => {
        await paidAgain("card", "notours", async ({ group, asked, fail, unchanged }) => {
          const [child] = group.children as [string];
          stripeRaceHooks.get = stripeSays(group, `${group.group}-another`);
          const debt = await fail(child);
          expect(await runRecovery(debt)).toMatchObject({ status: "FAILED", lastError: expect.stringContaining("does not match its group's combined card payment") });
          await expect(closeByBank(debt)).rejects.toMatchObject({ status: 409, message: GROUP_CARD_REFUND_NOT_THIS_INTENT_REFUSAL });
          expect(asked).toEqual([]);
          expect([await refundedOn(child), await bankPaidOn(child)]).toEqual([0, []]);
          expect(await db.memberMoneyRefundReservation.count({ where: { stripePaymentIntentId: group.pi!, release: null } })).toBe(0);
          await unchanged();
        }, BEFORE_LEDGER);
      });

      it("both joiners' refunds failing in turn are both sent again, the whole first payment and nothing of the second", async () => {
        await paidAgain("card", "bothagain", async ({ group, asked, fail, unchanged }) => {
          for (const child of group.children) expect(await runRecovery(await fail(child))).toMatchObject({ status: "SUCCEEDED" });
          expect(asked).toEqual([[group.pi, GROUP_CHILD_CENTS], [group.pi, GROUP_CHILD_CENTS]]);
          for (const child of group.children) expect(await refundedOn(child)).toBe(GROUP_CHILD_CENTS);
          expect(await groupCensus(group)).toEqual([]);
          await unchanged();
        });
      });

      it("one joiner paid back by bank leaves the other's share of the first payment to be sent, to the cent", async () => {
        await paidAgain("card", "bankthen", async ({ group, asked, decline, fail, unchanged }) => {
          const [byBank, byCard] = group.children as [string, string];
          const first = await fail(byBank);
          decline(true);
          await runRecovery(first);
          await closeByBank(first);
          decline(false);
          const declinedAsks = asked.splice(0).length;
          expect(declinedAsks).toBe(5);
          expect(await runRecovery(await fail(byCard))).toMatchObject({ status: "SUCCEEDED" });
          expect(asked).toEqual([[group.pi, GROUP_CHILD_CENTS]]);
          expect([await bankPaidOn(byBank), await bankPaidOn(byCard), await refundedOn(byBank), await refundedOn(byCard)]).toEqual([[GROUP_CHILD_CENTS], [], GROUP_CHILD_CENTS, GROUP_CHILD_CENTS]);
          expect(await groupCensus(group)).toEqual([]);
          await unchanged();
        });
      });

      /** ALP-1433: an edit's reduction asks the same question, so a joiner of the first payment is never refunded out of the second. */
      it("MUTATION: an edit takes nothing from the second payment for a joiner still owed it all from the first", async () => {
        await paidAgain("card", "editcut", async ({ group, asked, fail, unchanged }) => {
          const [child] = group.children as [string];
          const debt = await fail(child);
          // Their price put back to $22.50 by hand: by reading, only an officer closing a parked edit's review can do it.
          await db.booking.update({ where: { id: child }, data: { totalPriceCents: BACK, finalPriceCents: BACK } });
          await expect(refundByEdit(child, `${child}-again`, BACK)).rejects.toThrow("no longer holds enough to refund this reduction");
          expect(await db.paymentRecoveryOperation.count({ where: { bookingId: child } })).toBe(1);
          expect(await runRecovery(debt)).toMatchObject({ status: "SUCCEEDED", attempts: 1 });
          expect(asked).toEqual([[group.pi, GROUP_CHILD_CENTS]]);
          expect(await refundedOn(child)).toBe(GROUP_CHILD_CENTS);
          await unchanged();
        }, undefined, true);
      });

      it("an edit still takes the second payment's own joiner's reduction out of the second", async () => {
        await paidAgain("card", "editown", async ({ group, joiner, asked, fail }) => {
          const debt = await fail(group.children[0]!);
          const second = `${group.pi}_second`;
          expect(await refundByEdit(joiner, `${joiner}-cut`, BACK)).toMatchObject({ status: "SUCCEEDED", paymentIntentId: second, amountCents: BACK });
          expect(await runRecovery(debt)).toMatchObject({ status: "SUCCEEDED" });
          expect(asked).toEqual([[second, BACK], [group.pi, GROUP_CHILD_CENTS]]);
          expect([await refundedOn(joiner), await refundedOn(group.children[0]!)]).toEqual([BACK, GROUP_CHILD_CENTS]);
        });
      });

      /** ALP-1433: the earlier payment also sizes that joiner's refund appeal, by every door that reads the figure. */
      const settlementOf = (group: GroupHistory) => db.groupBookingSettlement.findUniqueOrThrow({ where: { id: group.settlement },
        select: { status: true, amountCents: true, stripePaymentIntentId: true, source: true } });
      const press = async (code: string) => (await import("@/lib/group-settlement")).createGroupSettlementIntent(code, names.memberId);
      const capture = async (id: string) => (await import("@/lib/group-settlement")).applyGroupSettlementSucceeded({
        id, amount: GROUP_CHILD_CENTS, latest_charge: { refunded: false } as Stripe.Charge,
      }, CLUB_FORMAT_TEST);

      async function awaitingBank(key: string, joinBefore: boolean, bankFirst = false) {
        resetStripeRaceHooks();
        const code = `MIX${key.toUpperCase()}`;
        const group = groupHistory(PREFIX, key, "STRIPE", 2);
        const [child, other] = group.children as [string, string];
        if (bankFirst) {
          vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
          await createGroupHistory(db, names, group, code);
          await settleGroupHistory(group);
        } else {
          await refundedCardGroup(key, code);
        }
        const joiner = joinBefore ? await join(code, JOINER) : null;
        stripeRaceHooks.listRefunds = async () => [];
        stripeRaceHooks.refund = async () => { throw new Error("card_declined"); };
        if (bankFirst) await cancelJoiner(child);
        const id = bankFirst ? (await debts(group))[0]!.id : await failRefund(group, child);
        const debt = await runRecovery(id);
        expect(debt).toMatchObject({ status: "FAILED", amountCents: GROUP_CHILD_CENTS, attempts: 5 });
        expect(await settlementOf(group)).toMatchObject({ status: bankFirst ? "SUCCEEDED" : "PARTIALLY_REFUNDED", amountCents: FIRST_CENTS });
        const second = `${group.pi}_second`;
        const stripe = groupHistoryStripe();
        stripeRaceHooks.refund = async (input) => stripe.processRefund({ ...input, idempotencyKey: `retry_${input.idempotencyKey}` });
        stripeRaceHooks.customer = async () => ({ id: "cus_m6b" });
        stripeRaceHooks.create = async (input) => ({ id: second, client_secret: `${second}_secret`, amount: input.amountCents, status: "requires_payment_method" });
        return { code, group, child, other, joiner, debt, second };
      }

      async function cannotUndo(child: string) {
        const { reopenManualRefundTask, REOPEN_ONLY_DISMISSED_MESSAGE } = await import("@/lib/manual-refund-task-reopen");
        const task = await db.manualRefundTask.findFirstOrThrow({ where: { bookingId: child, status: "COMPLETED" } });
        await expect(reopenManualRefundTask({ taskId: task.id, actingMemberId: names.officerId, note: "Undo the transfer" })).rejects.toThrow(REOPEN_ONLY_DISMISSED_MESSAGE);
        expect(await bankPaidOn(child)).toEqual([GROUP_CHILD_CENTS]);
      }

      it("a bank return alone leaves the other joiner paid until their card refund, then Internet Banking takes just $45", async () => {
        const { code, group, debt, other } = await awaitingBank("bankfirst", false, true);
        await closeByBank(debt.id);
        expect(await settlementOf(group)).toMatchObject({ status: "PARTIALLY_REFUNDED", amountCents: FIRST_CENTS });
        expect(await press(code)).toMatchObject({ outcome: "already_settled" });
        vi.setSystemTime(new Date("2026-07-02T00:00:00.000Z"));
        await cancelJoiner(other);
        expect(await settlementOf(group)).toMatchObject({ status: "REFUNDED" });
        const joiner = await join(code, JOINER);
        await withBankTransfer(async (bank) => {
          const invoice = await bank.invoice(group, code, GROUP_CHILD_CENTS);
          expect(await bank.reported(invoice, GROUP_CHILD_CENTS)).toMatchObject({ settledGroupSettlements: 1 });
          expect(await settlementOf(group)).toMatchObject({ source: "INTERNET_BANKING", status: "SUCCEEDED", amountCents: GROUP_CHILD_CENTS });
          await handBack(joiner);
        });
      });

      it.each([true, false])("a late card success after the bank close stays visible, other joiner refunded: %s", async (returned) => {
        const { code, group, debt, child } = await awaitingBank(`late${returned}`, false, !returned);
        const { processOrganiserChildRefundOperation } = await import("@/lib/organiser-child-refund-executor");
        const stripe = groupHistoryStripe();
        const refundId = await processOrganiserChildRefundOperation(debt, CLUB_FORMAT_TEST, {
          ...stripe,
          async processRefund(input) {
            await closeByBank(debt.id);
            return stripe.processRefund({ ...input, idempotencyKey: `late_${input.idempotencyKey}` });
          },
        });
        expect(await bankPaidOn(child)).toEqual([GROUP_CHILD_CENTS]);
        expect(await stripeCash(group)).toBe(returned ? 0 : GROUP_CHILD_CENTS);
        const history = await db.bookingEvent.findMany({
          where: { bookingId: child, type: "REFUNDED" }, select: { amountCents: true, reason: true },
        });
        expect(history).toEqual(expect.arrayContaining([
          { amountCents: GROUP_CHILD_CENTS, reason: expect.stringContaining("by bank transfer") },
          { amountCents: GROUP_CHILD_CENTS, reason: expect.stringContaining("organiser's card") },
        ]));
        expect(await refundCensus(child)).toEqual([{ bookingId: child, identity: refundId, kind: "UNAPPLIED_CARD_REFUND", cents: GROUP_CHILD_CENTS }]);
        expect(await settlementOf(group)).toMatchObject({ status: returned ? "REFUNDED" : "PARTIALLY_REFUNDED", amountCents: FIRST_CENTS });
        if (!returned) expect(await press(code)).toMatchObject({ outcome: "already_settled" });
      });

      it.each(["before", "during", "after"])("the other card refund fails %s attaching the replacement", async (when) => {
        const { code, group, debt, other, second } = await awaitingBank(`fail${when}`, false);
        await closeByBank(debt.id);
        expect(await settlementOf(group)).toMatchObject({ status: "REFUNDED" });
        const joiner = await join(code, JOINER);
        if (when === "after") {
          expect(await press(code)).toMatchObject({ outcome: "ready", amountCents: GROUP_CHILD_CENTS });
          const retry = await failRefund(group, other);
          expect(await settlementOf(group)).toMatchObject({ stripePaymentIntentId: second, status: "PENDING", amountCents: GROUP_CHILD_CENTS });
          expect(await runRecovery(retry)).toMatchObject({ status: "SUCCEEDED", paymentIntentId: group.pi });
          expect(await settlementOf(group)).toMatchObject({ stripePaymentIntentId: second, status: "PENDING", amountCents: GROUP_CHILD_CENTS });
        } else {
          let retry: string | undefined;
          const create = stripeRaceHooks.create!;
          const cancelled = vi.spyOn(await import("@/lib/stripe"), "cancelPaymentIntentIfCancellable").mockResolvedValue(null);
          if (when === "before") retry = await failRefund(group, other);
          else stripeRaceHooks.create = async (input) => {
            const intent = await create(input);
            retry = await failRefund(group, other);
            return intent;
          };
          try {
            expect(await press(code)).toMatchObject({ outcome: "already_settled" });
            expect(cancelled.mock.calls).toEqual(when === "during" ? [[second]] : []);
          } finally {
            cancelled.mockRestore();
          }
          expect(await settlementOf(group)).toMatchObject({ stripePaymentIntentId: group.pi, status: "PARTIALLY_REFUNDED" });
          stripeRaceHooks.create = create;
          expect(await runRecovery(retry!)).toMatchObject({ status: "SUCCEEDED" });
          expect(await settlementOf(group)).toMatchObject({ status: "REFUNDED" });
          expect(await press(code)).toMatchObject({ outcome: "ready", amountCents: GROUP_CHILD_CENTS });
        }
        expect(await capture(second)).toMatchObject({ outcome: "settled", settledBookingIds: [joiner] });
        await cancelJoiner(joiner);
      });

      it.each(["before", "after"])("two presses %s the bank close commits can start only one payment", async (order) => {
        const { group, code, debt, joiner, second } = await awaitingBank(`race${order}`, true);
        const keys = new Set<string>();
        const create = stripeRaceHooks.create!;
        stripeRaceHooks.create = async (input) => {
          keys.add(input.idempotencyKey!);
          return create(input);
        };
        stripeRaceHooks.get = async (id) => ({ id, amount: GROUP_CHILD_CENTS, client_secret: `${id}_secret`, status: "requires_payment_method" });
        const twice = () => Promise.all([press(code), press(code)]);
        const recount = await import("@/lib/xero-inbound/shared-note-recount");
        const original = recount.recountAfterCardReturn;
        const followUp = vi.spyOn(recount, "recountAfterCardReturn");
        let results: Awaited<ReturnType<typeof twice>> | undefined;
        if (order === "before") stripeRaceHooks.listRefunds = async () => { results = await twice(); return []; };
        else followUp.mockImplementationOnce(async (...args) => { results = await twice(); return original(...args); });
        try {
          expect(await closeByBank(debt.id)).toMatchObject({ outcome: "bank" });
        } finally {
          followUp.mockRestore();
          stripeRaceHooks.listRefunds = null;
        }
        if (order === "before") {
          expect(results?.map((result) => result.outcome)).toEqual(["already_settled", "already_settled"]);
          expect(keys.size).toBe(0);
          results = await twice();
        }
        expect(results).toMatchObject([0, 1].map(() => ({ outcome: "ready", amountCents: GROUP_CHILD_CENTS, paymentIntentId: second })));
        expect(keys.size).toBe(1);
        expect(await capture(second)).toMatchObject({ outcome: "settled", settledBookingIds: [joiner] });
        expect(await settlementOf(group)).toMatchObject({ status: "SUCCEEDED", amountCents: GROUP_CHILD_CENTS, stripePaymentIntentId: second });
        expect(await receiptsOf(group)).toHaveLength(2);
        await cancelJoiner(joiner!);
      });

      describe("group card disputes", () => {
        const cover = async (id: string) => {
          const { readBookingCashCover } = await import("@/lib/booking-cash-evidence");
          return db.$transaction((tx) => readBookingCashCover(tx, id));
        };
        const notices = async (id: string) => {
          const { readDisputesShownOnBooking } = await import("@/lib/group-payment-disputes");
          const booking = await db.booking.findUniqueOrThrow({ where: { id }, include: { payment: true } });
          return readDisputesShownOnBooking(db, booking);
        };
        const disputed = { kind: "unknown", reason: "disputed" };
        const covered = { kind: "covered" };
        const prefix = "dp_m6b_group_";
        const clearDisputes = async () => {
          await db.stripeDispute.deleteMany({ where: { stripeDisputeId: { startsWith: prefix } } });
          await db.alertCooldown.deleteMany({ where: { key: { contains: prefix } } });
        };
        beforeAll(clearDisputes);
        afterAll(clearDisputes);
        // Ann stays booked at $0.00 in these cases, so each frees its beds for the next: the test lodge is small.
        afterEach(async () => {
          await clearDisputes();
          await db.booking.updateMany({ where: { OR: ["once", "dp"].map((key) => ({ id: { startsWith: `${PREFIX}${key}` } })) }, data: { status: "CANCELLED" } });
        });

        async function deliver(intent: string, cents: number, status: "needs_response" | "lost" | "won") {
          const { recordStripeDispute } = await import("@/lib/stripe-dispute");
          const email = vi.spyOn(await import("@/lib/email"), "sendAdminStripeDisputeAlert").mockResolvedValue("sent");
          const id = prefix + intent;
          const created = 1_782_900_000;
          const opening = status === "needs_response";
          try {
            await recordStripeDispute({
              id, charge: `ch_${id}`, payment_intent: intent, amount: cents, currency: "nzd", reason: "fraudulent", status, created,
              balance_transactions: [{ net: -cents - 2_500 }, ...(status === "won" ? [{ net: cents }] : [])],
            } as Stripe.Dispute, {
              id: `evt_${id}_${status}`, type: opening ? "charge.dispute.created" : "charge.dispute.closed",
              created: opening ? created : created + 60, livemode: false,
            } as Stripe.Event, CLUB_FORMAT_TEST);
            const row = await db.stripeDispute.findUniqueOrThrow({ where: { stripeDisputeId: id } });
            expect(row).toMatchObject({ amountCents: cents, stripePaymentIntentId: intent, paymentId: null,
              status: opening ? "OPEN" : status.toUpperCase() });
            expect(email).toHaveBeenCalledTimes(1);
            return { row, mail: email.mock.calls[0]![0] };
          } finally {
            email.mockRestore();
          }
        }

        it.each(["lost", "won"] as const)("a group paid once reaches both joiners: open then %s", async (end) => {
          const group = groupHistory(PREFIX, `once${end}`, "STRIPE", 2);
          await createGroupHistory(db, names, group, `M6BONCE${end.toUpperCase()}`);
          await settleGroupHistory(group);
          for (const status of ["needs_response", end] as const) {
            const { row, mail } = await deliver(group.pi!, 9_000, status);
            expect(row.bookingId).toBe(group.organiser);
            expect(mail).toMatchObject({ bookingId: group.organiser, amount: "$90.00" });
            for (const child of group.children) expect(await cover(child)).toEqual(status === "won" ? covered : disputed);
          }
        });

        it.each([
          ["card", "first", "lost"], ["card", "first", "won"], ["bank", "first", "lost"], ["bank", "first", "won"],
          ["card", "second", "lost"], ["card", "second", "won"],
        ] as const)("after paying again by %s, only the %s payment's joiners see its dispute: open then %s", async (by, which, end) => {
          await paidAgain(by, `dp${by}${which}${end}`, async ({ group, joiner, unchanged }) => {
            const first = which === "first";
            const intent = first ? group.pi! : `${group.pi}_second`;
            for (const status of ["needs_response", end] as const) {
              const { row, mail } = await deliver(intent, first ? 9_000 : 4_500, status);
              expect(row.bookingId).toBe(group.organiser);
              expect(mail).toMatchObject({ amount: first ? "$90.00" : "$45.00", bookingId: first
                ? expect.stringContaining(`${group.organiser} - the group organiser's booking. This dispute is on an earlier card payment`)
                : group.organiser });
              const marker = { stripeDisputeId: row.stripeDisputeId, status: row.status };
              expect(await notices(group.organiser)).toEqual([{ ...marker, on: first ? "earlier-group-payment" : "this-booking" }]);
              const childNotice = [{ ...marker, on: "organiser-payment" }];
              for (const child of group.children) expect(await notices(child)).toEqual(first ? childNotice : []);
              expect(await notices(joiner)).toEqual(first ? [] : childNotice);
              expect(await cover(group.children[0]!)).toEqual(first && status !== "won" ? disputed : { kind: "unknown", reason: "organiser-share-unproven" });
              expect(await cover(joiner)).toEqual(!first && status !== "won" ? disputed : covered);
              await unchanged();
            }
          }, undefined, true);
        });

        it("an open $90 dispute does not reach a new joiner still waiting for the organiser to pay", async () => {
          const group = await refundedCardGroup("dpmid", "M6BDPMID", undefined, true);
          const { row } = await deliver(group.pi!, 9_000, "needs_response");
          expect(row.bookingId).toBe(group.organiser);
          const joiner = await join("M6BDPMID", JOINER);
          try {
            expect(await cover(group.children[0]!)).toEqual(disputed);
            expect(await cover(joiner)).toEqual({ kind: "organiser_pays" });
            expect(await notices(joiner)).toEqual([]);
          } finally {
            await cancelJoiner(joiner);
          }
        });

        it("before the ledger, a failed read writes nothing and a later event can prove an unplaced dispute", async () => {
          await paidAgain("card", "dpold", async ({ group, joiner }) => {
            stripeRaceHooks.get = async () => { throw new Error("Stripe unavailable"); };
            await expect(deliver(group.pi!, 9_000, "needs_response")).rejects.toThrow("Stripe unavailable");
            expect(await db.stripeDispute.count({ where: { stripePaymentIntentId: group.pi! } })).toBe(0);
            stripeRaceHooks.get = stripeSays(group, "another-group");
            const opened = await deliver(group.pi!, 9_000, "needs_response");
            expect(opened.row.bookingId).toBeNull();
            expect(opened.mail.bookingId).toMatch(/^None/);
            stripeRaceHooks.get = stripeSays(group);
            const closed = await deliver(group.pi!, 9_000, "lost");
            expect(closed.row).toMatchObject({ id: opened.row.id, bookingId: group.organiser });
            expect(closed.mail.bookingId).toContain("earlier card payment");
            expect(await cover(group.children[0]!)).toEqual(disputed);
            expect(await cover(joiner)).toEqual(covered);
          }, BEFORE_LEDGER, true);
        });
      });

      it.each([undefined, BEFORE_LEDGER])("a keyless failure delivered twice alerts finance once without reopening a debt: %s", async (before) => {
        await paidAgain("card", before ? "keyold" : "keynew", async ({ group }) => {
          const bookingId = group.children[0]!;
          const row = await db.paymentRefund.findFirstOrThrow({ where: { payment: { bookingId }, status: "succeeded" } });
          await db.alertCooldown.deleteMany({ where: { key: { contains: row.stripeRefundId } } });
          const email = vi.spyOn(await import("@/lib/email"), "sendAdminPaymentFailureAlert").mockResolvedValue({
            deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0,
          });
          try {
            const { recordRefusedCardRefund } = await import("@/lib/card-refund-status-sync");
            const failed = { id: row.stripeRefundId, amount: 4_500, currency: "nzd", status: "failed", created: 1_782_900_000,
              payment_intent: group.pi, metadata: {} } as Stripe.Refund;
            await recordRefusedCardRefund(failed);
            await recordRefusedCardRefund(failed);
            expect(email).toHaveBeenCalledTimes(1);
            expect(email.mock.calls[0]![0]).toMatchObject({ paymentIntentId: group.pi, amountCents: 4_500,
              errorMessage: expect.stringContaining(`$45.00 for booking ${bookingId}`) });
            expect(await db.paymentRecoveryOperation.findMany({ where: { bookingId }, select: { status: true } })).toEqual([{ status: "SUCCEEDED" }]);
            const booking = await db.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { payment: true } });
            expect(booking.payment?.refundedAmountCents).toBe(0);
            const { loadOrganiserCardAppealCeiling } = await import("@/app/(authenticated)/bookings/[id]/_lib/booking-detail-organiser-card-appeal");
            expect(await loadOrganiserCardAppealCeiling(booking)).toEqual({ ceilingCents: before ? 0 : 4_500, combinedRefundPending: false });
          } finally {
            email.mockRestore();
          }
        }, before);
      });

      describe("a refund appeal once the group has been paid again", () => {
        beforeAll(async () => {
          await db.member.update({ where: { id: names.memberId }, data: { canLogin: true } });
          await db.member.update({ where: { id: names.officerId }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
        });
        afterAll(async () => {
          await db.memberAccessRole.deleteMany({ where: { memberId: names.officerId } });
          await db.member.updateMany({ where: { id: { in: [names.memberId, names.officerId] } }, data: { canLogin: false } });
        });
        const params = (id: string) => ({ params: Promise.resolve({ id }) });
        const json = (method: string, body: unknown) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        async function signedIn<T>(id: string, role: "USER" | "ADMIN", run: () => Promise<T>): Promise<T> {
          const email = vi.spyOn(await import("@/lib/email"), "sendEmail").mockResolvedValue(undefined as never);
          raceSession.current = { user: { id, role } };
          try {
            return await run();
          } finally {
            raceSession.current = null;
            email.mockRestore();
          }
        }
        /** The member's own form: an appeal for `cents`. */
        async function askByForm(bookingId: string, cents: number) {
          const { memberId } = await db.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { memberId: true } });
          return signedIn(memberId!, "USER", async () => {
            const { POST } = await import("@/app/api/bookings/[id]/refund-request/route");
            const response = await POST(new NextRequest(`http://localhost/api/bookings/${bookingId}/refund-request`, json("POST", { reason: "Synthetic appeal", requestedAmountCents: cents })), params(bookingId));
            return { status: response.status, body: (await response.json()) as { id?: string; error?: string } };
          });
        }
        const onOfficersList = (requestId: string) => signedIn(names.officerId, "ADMIN", async () => {
          const { GET } = await import("@/app/api/admin/refund-requests/route");
          const response = await GET(new NextRequest("http://localhost/api/admin/refund-requests?status=PENDING&pageSize=100"));
          const { data } = (await response.json()) as { data: { id: string; booking: { organiserCardMaxRefundableCents?: number } }[] };
          return data.find(({ id }) => id === requestId)?.booking.organiserCardMaxRefundableCents;
        });
        async function onBookingPage(bookingId: string) {
          const { loadOrganiserCardAppealCeiling } = await import("@/app/(authenticated)/bookings/[id]/_lib/booking-detail-organiser-card-appeal");
          return loadOrganiserCardAppealCeiling(await db.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { payment: true } }));
        }
        const approve = (requestId: string, approvedAmountCents: number) => signedIn(names.officerId, "ADMIN", async () => {
          const { PUT } = await import("@/app/api/admin/refund-requests/[id]/route");
          const response = await PUT(new NextRequest(`http://localhost/api/admin/refund-requests/${requestId}`, json("PUT", { status: "APPROVED", approvedAmountCents, notifyMember: false })), params(requestId));
          return { status: response.status, body: (await response.json()) as { error?: string } };
        });
        const debtsOf = (bookingId: string) => db.paymentRecoveryOperation.count({ where: { bookingId } });

        /** All four say nothing is left for a joiner whose whole share is owed out of the first payment, and nothing is written. */
        async function expectNothingLeft(child: string, reason = "has nothing left to refund for it") {
          expect(await askByForm(child, 1)).toMatchObject({ status: 400, body: { error: expect.stringContaining(reason) } });
          // One the form took while it read the second payment's room, before ALP-1433.
          const { memberId } = await db.booking.findUniqueOrThrow({ where: { id: child }, select: { memberId: true } });
          const request = await db.refundRequest.create({ data: { bookingId: child, memberId: memberId!, reason: "Synthetic appeal", requestedAmountCents: GROUP_CHILD_CENTS } });
          expect([await onOfficersList(request.id), await onBookingPage(child)]).toEqual([0, { ceilingCents: 0, combinedRefundPending: false }]);
          const written = await debtsOf(child);
          expect(await approve(request.id, 1)).toMatchObject({ status: 409 });
          expect(await db.refundRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({ status: "PENDING" });
          expect(await debtsOf(child)).toBe(written);
        }

        it("$45 by card and $45 by bank free the group, not another cent for the earlier joiner", async () => {
          const { code, group, child, other, debt, second } = await awaitingBank("mixed", false);
          expect(await press(code)).toMatchObject({ outcome: "already_settled" });
          expect(await closeByBank(debt.id)).toMatchObject({ outcome: "bank", amountCents: GROUP_CHILD_CENTS });
          await cannotUndo(child);
          expect(await refundsOf(other)).toEqual([{ stripePaymentIntentId: group.pi, amountCents: GROUP_CHILD_CENTS, status: "succeeded" }]);
          expect(await settlementOf(group)).toMatchObject({ status: "REFUNDED", amountCents: FIRST_CENTS });
          const joiner = await join(code, JOINER);
          expect(await press(code)).toMatchObject({ outcome: "ready", amountCents: GROUP_CHILD_CENTS });
          expect(await capture(second)).toMatchObject({ outcome: "settled", settledBookingIds: [joiner] });
          await cannotUndo(child);
          const { findEarlierCardPaymentOfChild } = await import("@/lib/organiser-child-refund-source");
          const booking = await db.booking.findUniqueOrThrow({ where: { id: child }, include: { payment: true } });
          expect(await findEarlierCardPaymentOfChild(db, booking, booking.payment!.id)).toMatchObject({ payment: { capturedCents: FIRST_CENTS, paymentIntentId: group.pi } });
          const before = await debts(group);
          await expectNothingLeft(child, "already received a full refund");
          await expect(refundByEdit(child, `${child}-again`, 1)).rejects.toThrow("no longer holds enough to refund this reduction");
          expect(await debts(group)).toEqual(before);
          expect(await refundsOf(child)).toEqual([{ stripePaymentIntentId: group.pi, amountCents: GROUP_CHILD_CENTS, status: "failed" }]);
          expect(await refundsOf(joiner)).toEqual([]);
          expect(await settlementOf(group)).toMatchObject({ stripePaymentIntentId: second, amountCents: GROUP_CHILD_CENTS, status: "SUCCEEDED" });
          await cancelJoiner(joiner);
        });

        it.each([["card", undefined], ["bank", undefined], ["card", BEFORE_LEDGER]] as const)("MUTATION: is $0.00 by every door for a joiner still owed it all from the first payment, when the second is by %s (the first paid %s)", async (by, beforeLedger) => {
          await paidAgain(by, `appeal${by}${beforeLedger ? "old" : ""}`, async ({ group, asked, fail, unchanged }) => {
            const [child] = group.children as [string];
            const debt = await fail(child);
            await expectNothingLeft(child);
            if (beforeLedger) stripeRaceHooks.get = stripeSays(group);
            expect(await runRecovery(debt)).toMatchObject({ status: "SUCCEEDED", attempts: 1 });
            expect(asked).toEqual([[group.pi, GROUP_CHILD_CENTS]]);
            expect(await refundedOn(child)).toBe(GROUP_CHILD_CENTS);
            await unchanged();
          }, beforeLedger);
        });

        it("is the second payment's own half for the joiner it paid for, by every door, and is refunded out of it", async () => {
          await paidAgain("card", "appealown", async ({ group, joiner, asked, fail }) => {
            const debt = await fail(group.children[0]!);
            vi.setSystemTime(new Date("2026-07-12T00:00:00.000Z"));
            await cancelJoiner(joiner);
            const second = `${group.pi}_second`;
            expect(asked).toEqual([[second, BACK]]);
            expect(await askByForm(joiner, BACK + 1)).toMatchObject({ status: 400, body: { error: expect.stringContaining("exceeds maximum refundable amount") } });
            const filed = await askByForm(joiner, BACK);
            expect(filed.status).toBe(201);
            const request = await db.refundRequest.findFirstOrThrow({ where: { bookingId: joiner, status: "PENDING" } });
            expect([await onOfficersList(request.id), await onBookingPage(joiner)]).toEqual([BACK, { ceilingCents: BACK, combinedRefundPending: false }]);
            expect(await approve(request.id, BACK + 1)).toMatchObject({ status: 409 });
            expect(await approve(request.id, BACK)).toMatchObject({ status: 200 });
            expect(asked).toEqual([[second, BACK], [second, BACK]]);
            expect([await refundedOn(joiner), await refundedOn(group.children[0]!)]).toEqual([GROUP_CHILD_CENTS, 0]);
            // The first payment still pays its own joiner back, and only them.
            expect(await runRecovery(debt)).toMatchObject({ status: "SUCCEEDED" });
            expect(asked.slice(2)).toEqual([[group.pi, GROUP_CHILD_CENTS]]);
            expect(await groupCensus(group)).toEqual([]);
          });
        });

        it("is the first payment's own half while a joiner has had half back, because the group cannot then be paid again", async () => {
          vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
          const group = groupHistory(PREFIX, "halfback", "STRIPE", 2);
          const stripe = groupHistoryStripe();
          stripeRaceHooks.refund = async (input) => stripe.processRefund(input);
          await createGroupHistory(db, names, group, "M6BHALF");
          await settleGroupHistory(group);
          const [half, whole] = group.children as [string, string];
          await cancelJoiner(whole);
          vi.setSystemTime(new Date("2026-07-12T00:00:00.000Z"));
          await cancelJoiner(half);
          expect([await refundedOn(half), await refundedOn(whole)]).toEqual([BACK, GROUP_CHILD_CENTS]);
          const settlement = () => db.groupBookingSettlement.findUniqueOrThrow({ where: { id: group.settlement } });
          expect(await settlement()).toMatchObject({ status: "PARTIALLY_REFUNDED" });
          // A new joiner pays for themselves, and the organiser is told the group is settled.
          const { joinGroupBookingAsMember } = await import("@/lib/group-booking");
          const late = await joinGroupBookingAsMember({ code: "M6BHALF", guests: [{ firstName: "Late", lastName: "Joiner", ageTier: "ADULT", isMember: true, memberId: JOINER }] }, JOINER, "USER");
          try {
            expect(late).toMatchObject({ organiserSettled: false });
            const { createGroupSettlementIntent } = await import("@/lib/group-settlement");
            for (const method of ["stripe", "internet_banking"] as const) expect(await createGroupSettlementIntent("M6BHALF", names.memberId, method)).toMatchObject({ outcome: "already_settled" });
            expect(await settlement()).toMatchObject({ status: "PARTIALLY_REFUNDED", stripePaymentIntentId: group.pi });
            expect(await onBookingPage(half)).toEqual({ ceilingCents: BACK, combinedRefundPending: false });
          } finally {
            await cancelJoiner(late.bookingId);
          }
        });

        it.each(["card", "bank"] as const)("the officers' email about a stray payment says the joiner's refund was sent, when the second is by %s", async (by) => {
          await paidAgain(by, `email${by}`, async ({ group }) => {
            const [child] = group.children as [string];
            const intent = `${PREFIX}stray-${by}`;
            const { id: paymentId } = await db.payment.findUniqueOrThrow({ where: { bookingId: child } });
            // The stray payment and its owed email are written by hand; the refund they are read beside is the app's.
            const guard = await import("@/lib/duplicate-capture-guard");
            const key = `${guard.NEW_CAPTURE_ALERT_OWED_PREFIX}${child}:${intent}`;
            await db.paymentTransaction.create({ data: { paymentId, kind: "PRIMARY", source: "STRIPE", stripePaymentIntentId: intent, amountCents: 1_000, status: "SUCCEEDED" } });
            await db.alertCooldown.create({ data: { key, lastAlertedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } });
            const alert = vi.spyOn(guard, "alertCaptureKeptWithoutRecordedSettler").mockResolvedValue("sent" as never);
            try {
              const { drainOwedNewCaptureAlerts } = await import("@/lib/duplicate-capture-kept-alert-drain");
              await drainOwedNewCaptureAlerts(new Date());
              expect(alert.mock.calls.map(([input]) => input).filter((input) => input.paymentIntentId === intent)).toEqual([
                expect.objectContaining({ cancellationRefund: { method: "card", card: { amount: "$45.00", standing: "sent", organiserCard: true }, byBank: null, toCheck: null } }),
              ]);
            } finally {
              alert.mockRestore();
              await db.alertCooldown.deleteMany({ where: { key } });
              await db.paymentTransaction.deleteMany({ where: { stripePaymentIntentId: intent } });
            }
          });
        });
      });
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

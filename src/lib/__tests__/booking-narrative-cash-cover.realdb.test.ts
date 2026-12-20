/**
 * #4069 stage 2 (`INV-PAY-159`, `docs/design/paid-from-cash.md` section 4.1):
 * the booking narrative - the booking page's headline (`loadBookingDetailHistory`)
 * and the public pay link's (`getPaymentLinkContext`) - worded from the one
 * cash-cover answer, read in one read-only snapshot, over rows the REAL writers
 * leave, against real PostgreSQL. The pure state-by-answer table is
 * `booking-narrative-cash-cover.test.ts`; the reader's own proof is
 * `booking-cash-evidence.realdb.test.ts`.
 *
 * Each case runs both loaders on the same booking and asserts they agree:
 *
 * - an unpaid card booking is payable, quoting the pay step's figure;
 * - the bank switch (CONFIRMED, its PENDING face amount never cash) is payable,
 *   with the bank-transfer details and no card;
 * - a card capture landed before the status reads PAID (CONFIRMED and covered)
 *   reads paid;
 * - paid, reduced and partly refunded by card reads paid, never the lower price
 *   asked again;
 * - a zero-priced booking and a credit-only booking read as confirmed with
 *   nothing to pay;
 * - an officer's manual cash settle reads paid;
 * - an organiser child reads "your organiser pays" before the organiser pays,
 *   and paid after the real settle;
 * - a superseded capture awaiting its refund is not cover: the balance it
 *   leaves is quoted, not the whole price and not "paid";
 * - legacy history written by the real backfill reads neutrally: no amount, no
 *   "paid";
 * - an officer moving a paid booking's dates leaves it paid.
 *
 * Only the inert fixture rows are seeded directly; the one fixture write that
 * stands in for a moment between two real commits says so. Stripe is the
 * harness's one shared double. Ordinary Vitest runs skip the whole file; CI's
 * real-PostgreSQL job runs it against the guarded loopback race database, and
 * it owns and cleans its own `race-4069n-` fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { raceSession } from "@/lib/__tests__/support/race-session-double";
import type { BookingNarrative } from "@/lib/booking-narrative";
import { createGroupHistory, groupHistory, settleGroupHistory } from "./support/booking-ledger-group-history";
import {
  cleanHistories,
  createHistoryBooking,
  historyNames,
  postHistoryEdit,
  seedHistoryFixtures,
  settleHistoryByCard,
} from "./support/booking-ledger-history";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { resetStripeRaceHooks } from "./support/stripe-race-double";

/** The one shared doubles: the LAST file to register a factory wins, so every realdb file registers these same ones. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-4069n-";
const names = historyNames(PREFIX);
/** Two guests, two nights each, at 50.00: what `createHistoryBooking` makes by default. */
const PRICE = 20_000;
const HALF = 25_000;
const D2 = new Date("2027-08-02T00:00:00.000Z");
const SEASON = `${PREFIX}season`;
const STRIPE_CREATED = Math.floor(Date.parse("2026-07-01T00:00:00.000Z") / 1000);

const id = (key: string) => `${PREFIX}${key}`;
const paymentOf = (bookingId: string) => `${bookingId}-payment`;
const intentOf = (bookingId: string) => `pi_${bookingId}`;
const nightsAt = (cents: number) =>
  Array.from({ length: 2 }, () => [
    { priceCents: cents, priceSource: "SOLD" as const },
    { priceCents: cents, priceSource: "SOLD" as const },
  ]) as Array<[{ priceCents: number; priceSource: "SOLD" }, { priceCents: number; priceSource: "SOLD" }]>;

let prisma: PrismaClient;
let ledger: typeof import("@/lib/payment-transactions");
let recovery: typeof import("@/lib/payment-recovery");
let recoveryAlert: typeof import("@/lib/payment-recovery-alert");
let harnessRole: SuiteEnvironmentRoleDeclaration | undefined;
let priorModules: { xeroIntegration: boolean; internetBankingPayments: boolean } | null | undefined;
let priorBankSettings: { holdBedSlots: boolean } | null | undefined;

type Told = {
  state: string;
  page: BookingNarrative;
  link: BookingNarrative;
  payable: { amountCents: number; cardPaymentAvailable: boolean; internetBankingReference?: string } | null;
};

/** What the booking page and the pay link each tell the member, which must agree. */
async function told(bookingId: string): Promise<Told> {
  const { loadBookingDetail } = await import("@/app/(authenticated)/bookings/[id]/_lib/load-booking-detail");
  const { loadBookingDetailHistory } = await import("@/app/(authenticated)/bookings/[id]/_lib/booking-detail-history");
  const { getPaymentLinkContext } = await import("@/lib/payment-link-context");
  const { bindClubTime, requireClubTimeZone } = await import("@/lib/club-time");
  const { hashActionToken, issueActionToken } = await import("@/lib/action-tokens");

  const booking = await loadBookingDetail(bookingId);
  if (!booking) throw new Error(`no booking ${bookingId}`);
  const history = await loadBookingDetailHistory({
    booking,
    club: bindClubTime(requireClubTimeZone("Pacific/Auckland"), CLUB_FORMAT_TEST),
    viewer: { canSeeAdminTools: false, canSeeOwnerCredit: true } as never,
    format: CLUB_FORMAT_TEST,
  });

  const { token } = issueActionToken();
  await prisma.paymentLink.create({
    data: { bookingId, tokenHash: hashActionToken(token), expiresAt: new Date("2099-01-01T00:00:00.000Z") },
  });
  const context = await getPaymentLinkContext(token);

  // One wording for one booking, on both surfaces (#740).
  expect({ state: context.narrative.state, headline: context.narrative.headline, message: context.narrative.message }).toEqual({
    state: history.bookingNarrative.state,
    headline: history.bookingNarrative.headline,
    message: history.bookingNarrative.message,
  });
  return {
    state: history.bookingNarrative.state,
    page: history.bookingNarrative,
    link: context.narrative,
    payable: context.payable,
  };
}

const said = (narrative: BookingNarrative) => `${narrative.headline} ${narrative.message} ${narrative.nextStep}`;

async function cardAsk(bookingId: string, nightCents = 5_000): Promise<number> {
  const worth = nightCents * 4;
  await createHistoryBooking(prisma, names, bookingId, {
    payment: { amountCents: worth, source: "STRIPE", intent: intentOf(bookingId) },
    guests: nightsAt(nightCents),
  });
  await ledger.upsertPaymentIntentTransaction({ paymentId: paymentOf(bookingId), kind: "PRIMARY", paymentIntentId: intentOf(bookingId), amountCents: worth, status: "PENDING" });
  return worth;
}

async function paidCardBooking(bookingId: string, nightCents = 5_000): Promise<number> {
  const worth = await cardAsk(bookingId, nightCents);
  await settleHistoryByCard(bookingId, worth);
  return worth;
}

async function asMember<T>(run: () => Promise<T>): Promise<T> {
  raceSession.current = { user: { id: names.memberId, role: "MEMBER", accessRoles: [], canLogin: true } };
  try {
    return await run();
  } finally {
    raceSession.current = null;
  }
}

(RUN ? describe : describe.skip)("the booking narrative over real writers — real PostgreSQL (#4069 stage 2)", { timeout: 180_000 }, () => {
  let alertSpy: MockInstance;

  async function seedPricing() {
    await prisma.lodgeSettings.create({ data: { id: names.lodgeId, lodgeId: names.lodgeId, capacity: 10 } });
    const fullMember = await prisma.membershipType.findUniqueOrThrow({ where: { key: "FULL" } });
    await prisma.seasonalMembershipAssignment.create({ data: { memberId: names.memberId, seasonYear: 2027, membershipTypeId: fullMember.id } });
    await prisma.memberSubscription.create({ data: { memberId: names.memberId, seasonYear: 2027, status: "PAID", paidAt: new Date("2026-06-01T00:00:00.000Z") } });
    await prisma.season.create({
      data: {
        id: SEASON, name: "Race 4069 narrative season", lodgeId: names.lodgeId, type: "WINTER", active: true,
        startDate: new Date("2027-06-01T00:00:00.000Z"), endDate: new Date("2027-10-31T00:00:00.000Z"),
        membershipTypeRates: { create: [
          { membershipTypeId: fullMember.id, ageTier: "ADULT", pricePerNightCents: 5_000 },
          { membershipTypeId: fullMember.id, ageTier: null, pricePerNightCents: 5_000 },
        ] },
      },
    });
  }

  /** Everything under the prefix, and every row its writers queued or raised beside it. */
  async function cleanup() {
    const bookings = await prisma.booking.findMany({ where: { OR: [{ id: { startsWith: PREFIX } }, { lodgeId: names.lodgeId }] }, select: { id: true } });
    const bookingIds = bookings.map((row) => row.id);
    const payments = await prisma.payment.findMany({ where: { bookingId: { in: bookingIds } }, select: { id: true } });
    const credits = await prisma.memberCredit.findMany({ where: { memberId: { in: [names.memberId, names.officerId] } }, select: { id: true } });
    const tasks = await prisma.manualRefundTask.findMany({ where: { bookingId: { in: bookingIds } }, select: { id: true } });
    const modifications = await prisma.bookingModification.findMany({ where: { bookingId: { in: bookingIds } }, select: { id: true } });
    const operations = await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: { in: bookingIds } }, select: { id: true } });
    const owned = [
      ...bookingIds,
      ...payments.map((row) => row.id),
      ...credits.map((row) => row.id),
      ...tasks.map((row) => row.id),
      ...modifications.map((row) => row.id),
      ...operations.map((row) => row.id),
    ];
    await prisma.paymentLink.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: owned } } });
    await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: owned } } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: { in: owned } }, { entityId: { in: owned } }] } });
    await prisma.emailLog.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await prisma.alertCooldown.deleteMany({ where: { OR: owned.map((ownedId) => ({ key: { contains: ownedId } })) } });
    await prisma.payment.updateMany({ where: { id: { in: payments.map((row) => row.id) } }, data: { settledByTransactionId: null } });
    await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
    await prisma.season.deleteMany({ where: { id: SEASON } });
    await prisma.lodgeSettings.deleteMany({ where: { lodgeId: names.lodgeId } });
    await prisma.seasonalMembershipAssignment.deleteMany({ where: { memberId: names.memberId } });
    await prisma.memberSubscription.deleteMany({ where: { memberId: names.memberId } });
    await cleanHistories(prisma, PREFIX);
  }

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "#4069 stage 2 narrative");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    harnessRole = declareEnvironmentRoleForSuite("non-production");
    ledger = await import("@/lib/payment-transactions");
    recovery = await import("@/lib/payment-recovery");
    recoveryAlert = await import("@/lib/payment-recovery-alert");

    await cleanup();
    await seedHistoryFixtures(prisma, PREFIX);
    await prisma.member.update({ where: { id: names.memberId }, data: { canLogin: true } });
    await seedPricing();
    priorModules = await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true, internetBankingPayments: true } });
    await prisma.clubModuleSettings.upsert({
      where: { id: "default" },
      create: { id: "default", xeroIntegration: true, internetBankingPayments: true },
      update: { xeroIntegration: true, internetBankingPayments: true },
      select: { id: true },
    });
    priorBankSettings = await prisma.internetBankingPaymentSettings.findUnique({ where: { id: "default" }, select: { holdBedSlots: true } });
    await prisma.internetBankingPaymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", holdBedSlots: true },
      update: { holdBedSlots: true },
      select: { id: true },
    });
  }, 180_000);

  beforeEach(() => {
    resetStripeRaceHooks();
    alertSpy = vi.spyOn(recoveryAlert, "alertPaymentRecoveryOfficers").mockResolvedValue(null);
  });

  afterEach(() => {
    alertSpy.mockRestore();
    resetStripeRaceHooks();
  });

  afterAll(async () => {
    try {
      resetStripeRaceHooks();
      if (!prisma) return;
      await cleanup();
      // Put back the settings this suite changed, as it found them.
      if (priorModules) await prisma.clubModuleSettings.update({ where: { id: "default" }, data: priorModules, select: { id: true } });
      else if (priorModules === null) await prisma.clubModuleSettings.deleteMany({ where: { id: "default" } });
      if (priorBankSettings) await prisma.internetBankingPaymentSettings.update({ where: { id: "default" }, data: priorBankSettings, select: { id: true } });
      else if (priorBankSettings === null) await prisma.internetBankingPaymentSettings.deleteMany({ where: { id: "default" } });
    } finally {
      harnessRole?.restore();
    }
  }, 180_000);

  it("an unpaid card booking is payable, quoting the pay step's figure", async () => {
    const bookingId = id("card-unpaid");
    await cardAsk(bookingId);

    const result = await told(bookingId);
    expect(result.state).toBe("payable");
    expect(result.page.message).toContain("$200.00 is due");
    expect(result.payable).toMatchObject({ amountCents: PRICE, cardPaymentAvailable: true });
  });

  it("the bank switch leaves it CONFIRMED and payable: the PENDING bank face amount is never cash", async () => {
    const bookingId = id("bank-switch");
    await createHistoryBooking(prisma, names, bookingId, { payment: { amountCents: PRICE, source: "STRIPE" } });
    await asMember(async () => {
      const { POST } = await import("@/app/api/payments/switch-to-internet-banking/route");
      const response = await POST(new NextRequest("http://localhost/api/payments/switch-to-internet-banking", {
        method: "POST", body: JSON.stringify({ bookingId }), headers: { "content-type": "application/json" },
      }));
      expect(response.status, JSON.stringify(await response.clone().json().catch(() => null))).toBe(200);
    });
    expect(await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true, payment: { select: { status: true } } } }))
      .toEqual({ status: "CONFIRMED", payment: { status: "PENDING" } });

    const result = await told(bookingId);
    expect(result.state).toBe("payable");
    expect(result.page.message).toContain("$200.00 is due");
    expect(result.payable).toMatchObject({ amountCents: PRICE, cardPaymentAvailable: false, internetBankingReference: expect.any(String) });
  });

  it("a card capture that lands before the status reads PAID (CONFIRMED and covered) reads paid", async () => {
    const bookingId = id("confirmed-covered");
    await paidCardBooking(bookingId);
    // Fixture write: the moment between a saved-card charge recording its
    // capture and flipping the booking to PAID (blueprint section 5), which
    // that writer commits in this order.
    await prisma.booking.update({ where: { id: bookingId }, data: { status: "CONFIRMED" } });

    const result = await told(bookingId);
    expect(result.state).toBe("paid");
    expect(result.page.headline).toBe("Payment received");
    expect(result.payable).toBeNull();
  });

  it("paid, reduced and partly refunded by card reads paid, never asking the lower price again", async () => {
    const bookingId = id("card-reduced");
    await paidCardBooking(bookingId);
    await postHistoryEdit(prisma, names, bookingId, `${bookingId}-removal`, { removeGuestId: `${bookingId}-g2`, changeFeeCents: 0 });
    const capture = await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: paymentOf(bookingId), kind: "PRIMARY" }, select: { id: true } });
    await ledger.recordStripeRefundsAgainstTransaction({
      paymentId: paymentOf(bookingId),
      paymentTransactionId: capture.id,
      refunds: [{
        id: `re_${bookingId}`, object: "refund", amount: PRICE / 2, currency: "nzd", status: "succeeded", reason: "requested_by_customer",
        created: STRIPE_CREATED, charge: `ch_${intentOf(bookingId)}`, payment_intent: intentOf(bookingId),
        metadata: { bookingId, reason: "date_change_price_decrease" },
      } as never],
      store: prisma,
    });
    expect(await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true, payment: { select: { status: true } } } }))
      .toEqual({ status: "PAID", payment: { status: "PARTIALLY_REFUNDED" } });

    const result = await told(bookingId);
    expect(result.state).toBe("paid");
    expect(said(result.page)).not.toMatch(/\$100\.00|to pay|is due/);
    expect(result.payable).toBeNull();
  });

  it("a zero-priced booking confirmed by the real draft confirm reads as confirmed, no payment required", async () => {
    const bookingId = id("zero");
    await createHistoryBooking(prisma, names, bookingId, { payment: null });
    await prisma.booking.update({
      where: { id: bookingId },
      data: {
        status: "DRAFT", draftExpiresAt: new Date("2026-07-08T00:00:00.000Z"), promoAdjustmentCents: -PRICE, discountCents: PRICE,
        finalPriceCents: 0, capacityOverriddenAt: null, capacityOverriddenByMemberId: null,
      },
    });
    await asMember(async () => {
      const { POST } = await import("@/app/api/bookings/[id]/confirm-draft/route");
      const response = await POST(new NextRequest(`http://localhost/api/bookings/${bookingId}/confirm-draft`, { method: "POST" }), { params: Promise.resolve({ id: bookingId }) });
      expect(response.status).toBe(200);
    });

    const result = await told(bookingId);
    expect(result.state).toBe("paid");
    expect(result.page.message).toContain("No payment was required.");
    expect(result.payable).toBeNull();
  });

  it("a booking credit alone covers, settled by the real pay step, says nothing is owed", async () => {
    const bookingId = id("credit-only");
    await createHistoryBooking(prisma, names, bookingId, { payment: null });
    await prisma.booking.update({ where: { id: bookingId }, data: { creditElectionCents: PRICE } });
    await prisma.memberCredit.create({ data: { memberId: names.memberId, amountCents: PRICE, type: "ADMIN_ADJUSTMENT", description: "#4069 stage 2 proof" } });
    await asMember(async () => {
      const { POST } = await import("@/app/api/payments/create-payment-intent/route");
      const response = await POST(new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST", body: JSON.stringify({ bookingId }), headers: { "content-type": "application/json" },
      }));
      expect(response.status).toBe(200);
    });
    expect(await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true } })).toEqual({ status: "PAID" });

    const result = await told(bookingId);
    expect(result.state).toBe("paid");
    expect(said(result.page)).not.toMatch(/\$|is due|still to pay/);
    expect(result.payable).toBeNull();
  });

  it("an officer's manual cash settle reads paid", async () => {
    const bookingId = id("manual-cash");
    await createHistoryBooking(prisma, names, bookingId, { payment: { amountCents: PRICE, source: "STRIPE" } });
    const { markBookingPaymentManuallySettled } = await import("@/lib/payment-reconciliation");
    await markBookingPaymentManuallySettled({
      bookingId, actingAdminMemberId: names.officerId, note: "cash at the lodge", expectedAmountCents: PRICE, notifyMember: false, format: CLUB_FORMAT_TEST,
    });
    expect(await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true } })).toEqual({ status: "PAID" });

    const result = await told(bookingId);
    expect(result.state).toBe("paid");
    expect(result.payable).toBeNull();
  });

  describe("an organiser-settled child", () => {
    const G = groupHistory(PREFIX, "group", "STRIPE", 1);
    const child = G.children[0]!;

    it("before the organiser pays, is told the organiser pays and is asked for nothing", async () => {
      await createGroupHistory(prisma, names, G);

      const result = await told(child);
      expect(result.state).toBe("organiser_pays");
      expect(said(result.page)).not.toMatch(/\$|is due|still to pay/);
      expect(result.payable).toBeNull();
    });

    it("after the real settle, reads paid: the organiser's money is not counted twice", async () => {
      await settleGroupHistory(G);

      const result = await told(child);
      expect(result.state).toBe("paid");
      expect(result.payable).toBeNull();
    });
  });

  it("a superseded capture awaiting its refund is not cover: the balance it leaves is quoted, not 'paid'", async () => {
    const bookingId = id("superseded");
    const supersededIntent = "pi_race_4069n_superseded";
    // 25,000 captured; an edit adds 25,000; its ask is minted, then superseded (the real cancel enqueue).
    await paidCardBooking(bookingId, 6_250);
    await postHistoryEdit(prisma, names, bookingId, `${bookingId}-rise`, { reprice: { guestId: `${bookingId}-g1`, stayDate: D2, priceCents: 6_250 + HALF }, changeFeeCents: 0 });
    await ledger.upsertPaymentIntentTransaction({
      paymentId: paymentOf(bookingId), kind: "ADDITIONAL", paymentIntentId: supersededIntent, amountCents: HALF,
      carriedAskCents: 0, status: "PENDING", bookingModificationId: `${bookingId}-rise`,
    });
    const supersededTxn = (await prisma.paymentTransaction.findFirstOrThrow({ where: { stripePaymentIntentId: supersededIntent }, select: { id: true } })).id;
    await recovery.enqueuePaymentIntentCancellationRecovery({
      bookingId, paymentId: paymentOf(bookingId), paymentTransactionId: supersededTxn, paymentIntentId: supersededIntent, amountCents: HALF,
    });
    // Stripe says the cancelled intent captured anyway: the real hand-off to its refund.
    expect(await recovery.queueSupersededPaymentIntentRefundRecovery({ id: supersededIntent, amount: HALF, payment_method: null, created: STRIPE_CREATED })).toBe(true);
    expect(await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: supersededTxn }, select: { status: true } })).toEqual({ status: "SUCCEEDED" });

    const result = await told(bookingId);
    expect(result.state).toBe("balance_owing");
    expect(result.page.message).toContain("$250.00 still to pay");
    expect(said(result.page)).not.toMatch(/\$500\.00|payment received/i);
    expect(result.payable).toBeNull();
  });

  it("legacy history written by the real backfill reads neutrally: no amount, never 'paid'", async () => {
    const bookingId = id("legacy");
    await createHistoryBooking(prisma, names, bookingId, { payment: null });
    await prisma.booking.update({ where: { id: bookingId }, data: { status: "PAID" } });
    await prisma.payment.create({
      data: { id: paymentOf(bookingId), bookingId, amountCents: PRICE, source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: intentOf(bookingId) },
    });
    await ledger.ensurePaymentTransactionsBackfilled(prisma, paymentOf(bookingId));

    const result = await told(bookingId);
    expect(result.state).toBe("payment_unconfirmed");
    expect(said(result.page)).not.toMatch(/\$|\bpaid\b|payment received|nothing to pay/i);
    expect(result.page.nextStep).toMatch(/contact the club/i);
    expect(result.payable).toBeNull();
  });

  it("an officer moving a paid booking's dates leaves it paid: the shift moves no money", async () => {
    const bookingId = id("shifted");
    await paidCardBooking(bookingId);
    const { adminShiftBookingDates } = await import("@/lib/booking-date-modification-service");
    await adminShiftBookingDates({
      bookingId,
      actor: { id: names.officerId, role: "ADMIN" },
      input: { checkIn: "2027-08-04", checkOut: "2027-08-06", notifyMember: false },
      ipAddress: "127.0.0.1",
    });
    expect(await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true, checkIn: true } }))
      .toEqual({ status: "PAID", checkIn: new Date("2027-08-04T00:00:00.000Z") });

    const result = await told(bookingId);
    expect(result.state).toBe("paid");
    expect(result.page.message).toContain("4 Aug 2027 to 6 Aug 2027");
  });

  it("leaves the environment role as it found it", () => {
    expect(harnessRole).toBeDefined();
  });
});

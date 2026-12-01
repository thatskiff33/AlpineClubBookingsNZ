/**
 * Real-PostgreSQL proof of #5470: an officer who confirms a booking's pending
 * guests and charges its saved card chooses whether the member is emailed, and
 * that choice holds whichever of the officer's route and Stripe's
 * `payment_intent.succeeded` webhook settles the charge. With "notify" on the
 * member gets exactly one confirmation; with it off, none; a webhook redelivered
 * after the route has finished sends nothing more; no money row differs between
 * the two choices.
 *
 * Before #5470 a webhook that settled first sent its own confirmation, ignoring
 * "do not notify", and with "notify" on the route then sent a second one on its
 * "already paid" outcome.
 *
 * EVERY STEP IS THE REAL CODE: the officer's route, its claim and attempt row,
 * the webhook processor (which adopts the attempt row from the intent's
 * metadata), the shared settle, the owed confirmation and the email core. Only
 * Stripe is a double (the harness's one `@/lib/stripe` double) and the session
 * is the harness's one `@/lib/auth` double. "The webhook settles first" is the
 * webhook run inside the double's charge, after Stripe captured and before the
 * route hears back: the window the race needs.
 *
 * Ordinary Vitest runs skip the whole file. It runs in CI's `realdb-all` job,
 * and in Sekreton's `kept-change-realdb` check, on the guarded, disposable
 * loopback PostgreSQL (#1881), and owns and cleans its own `race-5470-` rows:
 * each case has its own booking, owner and payment. No provider is called: the
 * installation is declared non-production, so the email core records each
 * confirmation and withholds it.
 */
import { Role, type PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/** The one shared doubles: the LAST file to register a factory wins, so every realdb file registers these same ones. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-5470-";
const OFFICER_ID = `${PREFIX}officer`;
const LODGE_ID = `${PREFIX}lodge`;
const PRICE_CENTS = 12_000;
const DAY = 24 * 60 * 60 * 1000;

type Order = "route-first" | "webhook-first";

/** One case's own owner, booking, payment and nights. */
function caseIds(tag: string, checkIn: Date) {
  return {
    tag,
    ownerId: `${PREFIX}owner-${tag}`,
    bookingId: `${PREFIX}${tag}`,
    paymentId: `${PREFIX}payment-${tag}`,
    intentId: `pi_race_5470_${tag}`,
    checkIn,
    night2: new Date(checkIn.getTime() + DAY),
    checkOut: new Date(checkIn.getTime() + 2 * DAY),
  };
}
type CaseIds = ReturnType<typeof caseIds>;

const CASES = {
  notifyRouteFirst: caseIds("nrf", new Date("2034-05-01T00:00:00.000Z")),
  notifyWebhookFirst: caseIds("nwf", new Date("2034-05-05T00:00:00.000Z")),
  silentRouteFirst: caseIds("srf", new Date("2034-05-09T00:00:00.000Z")),
  silentWebhookFirst: caseIds("swf", new Date("2034-05-13T00:00:00.000Z")),
  silentReleased: caseIds("srl", new Date("2034-05-17T00:00:00.000Z")),
};

let prisma: PrismaClient;
let confirmGuestsRoute: typeof import("@/app/api/admin/bookings/[id]/confirm-pending-guests/route");
let webhook: typeof import("@/lib/stripe-webhook-service");
let harnessRole: { restore: () => void } | undefined;
let webhookEventSequence = 0;

async function deleteCaseRows(ids: CaseIds) {
  await prisma.processedWebhookEvent.deleteMany({ where: { eventId: { startsWith: `evt_race_5470_${ids.tag}_` } } });
  await prisma.webhookLog.deleteMany({ where: { eventId: { startsWith: `evt_race_5470_${ids.tag}_` } } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: ids.bookingId } });
  await prisma.alertCooldown.deleteMany({ where: { OR: [{ key: { contains: ids.bookingId } }, { key: { contains: ids.intentId } }] } });
  await prisma.emailLog.deleteMany({ where: { bookingId: ids.bookingId } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: { in: [ids.bookingId, ids.paymentId] } }, { subjectMemberId: ids.ownerId }] } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: ids.bookingId } });
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [ids.bookingId, ids.paymentId] } } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: ids.ownerId } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId: ids.bookingId } });
  // The settle posts ledger lines and journal batches whose keys restrict the booking's delete.
  await releaseBookingFinancialHistoryForTeardown(prisma, [ids.bookingId]);
  await prisma.bedAllocation.deleteMany({ where: { bookingId: ids.bookingId } });
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: ids.bookingId } });
  await prisma.paymentRefund.deleteMany({ where: { paymentId: ids.paymentId } });
  await prisma.payment.updateMany({ where: { id: ids.paymentId }, data: { settledByTransactionId: null } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: ids.paymentId } });
  await prisma.payment.deleteMany({ where: { id: ids.paymentId } });
  await prisma.bookingGuestNight.deleteMany({ where: { bookingGuest: { bookingId: ids.bookingId } } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: ids.bookingId } });
  await prisma.booking.deleteMany({ where: { id: ids.bookingId } });
}

async function deleteFixtures() {
  // Bookings first: `Booking.memberId` and `Booking.lodgeId` restrict a delete of either.
  for (const ids of Object.values(CASES)) await deleteCaseRows(ids);
  await prisma.auditLog.deleteMany({ where: { memberId: OFFICER_ID } });
  await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
  await prisma.member.deleteMany({ where: { id: { in: [OFFICER_ID, ...Object.values(CASES).map((ids) => ids.ownerId)] } } });
  await prisma.lodgeSettings.deleteMany({ where: { id: LODGE_ID } });
  await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
}

/** A PENDING booking held for a non-member guest, its card saved through a SetupIntent. */
async function seedBooking(ids: CaseIds) {
  await deleteCaseRows(ids);
  await prisma.booking.create({
    data: {
      id: ids.bookingId,
      memberId: ids.ownerId,
      lodgeId: LODGE_ID,
      checkIn: ids.checkIn,
      checkOut: ids.checkOut,
      status: "PENDING",
      hasNonMembers: true,
      nonMemberHoldUntil: new Date("2026-07-08T00:00:00.000Z"),
      totalPriceCents: PRICE_CENTS,
      finalPriceCents: PRICE_CENTS,
      guests: {
        create: [
          {
            firstName: "Visiting",
            lastName: ids.bookingId,
            ageTier: "ADULT",
            isMember: false,
            stayStart: ids.checkIn,
            stayEnd: ids.checkOut,
            priceCents: PRICE_CENTS,
            nights: {
              create: [
                { stayDate: ids.checkIn, priceCents: PRICE_CENTS / 2, priceSource: "SOLD" },
                { stayDate: ids.night2, priceCents: PRICE_CENTS / 2, priceSource: "SOLD" },
              ],
            },
          },
        ],
      },
    },
  });
  await prisma.payment.create({
    data: {
      id: ids.paymentId,
      bookingId: ids.bookingId,
      amountCents: PRICE_CENTS,
      status: "PENDING",
      stripeCustomerId: `cus_race_5470_${ids.tag}`,
      stripePaymentMethodId: `pm_race_5470_${ids.tag}`,
      stripeSetupIntentId: `seti_race_5470_${ids.tag}`,
    },
  });
}

/** The intent Stripe answers the charge with: captured, carrying the metadata the route sent (the attempt row's id). */
function capturedIntent(ids: CaseIds, metadata: Record<string, string>, status: "succeeded" | "processing" = "succeeded") {
  return {
    id: ids.intentId,
    object: "payment_intent",
    amount: PRICE_CENTS,
    currency: "nzd",
    status,
    created: Math.floor(Date.now() / 1000),
    payment_method: `pm_race_5470_${ids.tag}`,
    latest_charge: `ch_race_5470_${ids.tag}`,
    metadata,
    cancellation_reason: null,
    last_payment_error: null,
  };
}

/**
 * Stripe's `payment_intent.succeeded` for the intent, through the real webhook
 * processor, with no `request` (as on a redelivery, and on an asynchronous
 * capture), so the attempt row is found by the metadata's attempt id.
 */
async function deliverWebhook(ids: CaseIds, intent: ReturnType<typeof capturedIntent>) {
  webhookEventSequence += 1;
  const answered = await webhook.processStripeWebhookEvent({
    id: `evt_race_5470_${ids.tag}_${webhookEventSequence}`,
    object: "event",
    type: "payment_intent.succeeded",
    request: null,
    data: { object: intent },
  } as unknown as Stripe.Event);
  expect(answered.init?.status ?? 200, JSON.stringify(answered.body)).toBe(200);
}

/**
 * The officer's click, with Stripe capturing the charge. `webhook-first` runs
 * the webhook for the captured intent before the route hears Stripe's answer.
 * Returns the intent Stripe answered with, for a later redelivery.
 */
async function confirmPendingGuests(ids: CaseIds, { notifyMember, order }: { notifyMember: boolean; order: Order }) {
  let answered: ReturnType<typeof capturedIntent> | null = null;
  stripeRaceHooks.charge = async (args) => {
    answered = capturedIntent(ids, { ...(args.metadata ?? {}) });
    if (order === "webhook-first") await deliverWebhook(ids, answered);
    return answered;
  };
  const response = await confirmGuestsRoute.POST(
    new Request(`http://localhost/api/admin/bookings/${ids.bookingId}/confirm-pending-guests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ notifyMember }),
    }) as never,
    { params: Promise.resolve({ id: ids.bookingId }) },
  );
  const body = (await response.json()) as Record<string, unknown>;
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ status: "PAID", charged: true });
  expect(answered, "the route charged the saved card").not.toBeNull();
  return answered!;
}

/** The case's confirmations and owed markers. */
async function notices(ids: CaseIds) {
  return {
    confirmations: await prisma.emailLog.findMany({ where: { bookingId: ids.bookingId, templateName: "booking-confirmed" }, select: { id: true, status: true } }),
    markers: await prisma.owedNotice.count({ where: { subjectId: ids.bookingId } }),
  };
}

/** What the money tables hold for the case, ids aside: the same whichever settled and whatever the choice. */
async function money(ids: CaseIds) {
  const booking = await prisma.booking.findUniqueOrThrow({ where: { id: ids.bookingId }, select: { status: true } });
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: ids.paymentId }, select: { status: true, amountCents: true, creditAppliedCents: true, refundedAmountCents: true } });
  const transactions = await prisma.paymentTransaction.findMany({ where: { paymentId: ids.paymentId }, select: { kind: true, status: true, amountCents: true } });
  return {
    booking,
    payment,
    transactions,
    ledgerLines: await prisma.bookingLedgerLine.count({ where: { bookingId: ids.bookingId } }),
    xeroOperations: await prisma.xeroSyncOperation.count({ where: { localId: { in: [ids.bookingId, ids.paymentId] } } }),
  };
}

(RUN ? describe : describe.skip)(
  "an officer's notify choice on a confirm-pending-guests charge holds whichever settle wins - real PostgreSQL (#5470)",
  { timeout: 120_000 },
  () => {
    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "confirm-pending-guests notify choice proof");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
      const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
      harnessRole = declareEnvironmentRoleForSuite("non-production");
      confirmGuestsRoute = await import("@/app/api/admin/bookings/[id]/confirm-pending-guests/route");
      webhook = await import("@/lib/stripe-webhook-service");

      await deleteFixtures();
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 5470 Lodge", slug: LODGE_ID, active: true } });
      await prisma.lodgeSettings.create({ data: { id: LODGE_ID, lodgeId: LODGE_ID, capacity: 10 } });
      await prisma.member.create({
        data: { id: OFFICER_ID, email: `${OFFICER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Officer", lastName: "Proof", ageTier: "ADULT", canLogin: true, role: Role.ADMIN },
      });
      await prisma.memberAccessRole.create({ data: { memberId: OFFICER_ID, role: "ADMIN" } });
      for (const ids of Object.values(CASES)) {
        await prisma.member.create({
          data: { id: ids.ownerId, email: `${ids.ownerId}@example.test`, passwordHash: "not-a-real-password", firstName: "Owner", lastName: ids.tag, ageTier: "ADULT", canLogin: true },
        });
      }
    }, 120_000); // cold imports of the route's and the webhook's module graphs

    afterEach(() => {
      resetStripeRaceHooks();
      raceSession.current = null;
    });

    afterAll(async () => {
      try {
        resetStripeRaceHooks();
        raceSession.current = null;
        if (typeof prisma !== "undefined") {
          try {
            await deleteFixtures();
          } finally {
            await prisma.$disconnect().catch(() => {});
          }
        }
      } finally {
        harnessRole?.restore();
      }
    });

    const settledMoney: Partial<Record<keyof typeof CASES, Awaited<ReturnType<typeof money>>>> = {};

    it.each([
      ["notifyRouteFirst", true, "route-first"],
      ["notifyWebhookFirst", true, "webhook-first"],
      ["silentRouteFirst", false, "route-first"],
      ["silentWebhookFirst", false, "webhook-first"],
    ] as const)("%s: notify %s, %s - the member is sent exactly what the officer chose, and a later redelivery sends nothing more", async (name, notifyMember, order) => {
      const ids = CASES[name];
      await seedBooking(ids);
      raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };

      const intent = await confirmPendingGuests(ids, { notifyMember, order });

      // The choice is on the attempt row the settle read, whichever caller ran it.
      const attempt = await prisma.paymentTransaction.findUniqueOrThrow({ where: { stripePaymentIntentId: ids.intentId }, select: { paidConfirmationWithheld: true, status: true } });
      expect(attempt).toEqual({ paidConfirmationWithheld: !notifyMember, status: "SUCCEEDED" });

      const after = await notices(ids);
      expect(after.markers).toBe(0);
      if (notifyMember) {
        // One row at the payment's keyed id; withheld on this copy, which counts as told.
        expect(after.confirmations).toHaveLength(1);
        expect(after.confirmations[0]!.id).toMatch(new RegExp(`^email:booking-confirmed:${ids.bookingId}:\\d+$`));
        expect(after.confirmations[0]!.status).toBe("SKIPPED_NON_PRODUCTION");
      } else {
        expect(after.confirmations).toEqual([]);
      }

      // Stripe redelivers after the route has finished: already paid, nothing more.
      const settled = await money(ids);
      await deliverWebhook(ids, intent);
      expect(await notices(ids)).toEqual(after);
      expect(await money(ids)).toEqual(settled);
      settledMoney[name] = settled;
    });

    // Review F1: the choice holds only while the officer's claim does. A charge
    // Stripe leaves processing releases the claim; when it captures later, the
    // confirm the officer chose silence for never happened, so the member is told.
    it("a released claim withdraws the officer's \"do not notify\": the charge that captures later is confirmed to the member once", async () => {
      const ids = CASES.silentReleased;
      await seedBooking(ids);
      raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
      let metadata: Record<string, string> = {};
      stripeRaceHooks.charge = async (args) => {
        metadata = { ...(args.metadata ?? {}) };
        return capturedIntent(ids, metadata, "processing");
      };

      const response = await confirmGuestsRoute.POST(
        new Request(`http://localhost/api/admin/bookings/${ids.bookingId}/confirm-pending-guests`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ notifyMember: false }),
        }) as never,
        { params: Promise.resolve({ id: ids.bookingId }) },
      );
      expect(response.status).toBe(409);
      expect((await prisma.booking.findUniqueOrThrow({ where: { id: ids.bookingId } })).status).toBe("PENDING");
      expect(await prisma.paymentTransaction.count({ where: { paymentId: ids.paymentId, paidConfirmationWithheld: true } })).toBe(0);

      await deliverWebhook(ids, capturedIntent(ids, metadata));
      expect((await prisma.booking.findUniqueOrThrow({ where: { id: ids.bookingId } })).status).toBe("PAID");
      const after = await notices(ids);
      expect(after.markers).toBe(0);
      expect(after.confirmations).toHaveLength(1);
      expect(after.confirmations[0]!.id).toMatch(new RegExp(`^email:booking-confirmed:${ids.bookingId}:\\d+$`));
    });

    it("no money row differs between the two choices or the two orders", () => {
      const all = Object.values(settledMoney);
      expect(all).toHaveLength(4);
      for (const settled of all) expect(settled).toEqual(all[0]);
      expect(all[0]).toMatchObject({ booking: { status: "PAID" }, payment: { status: "SUCCEEDED", amountCents: PRICE_CENTS } });
    });
  },
);

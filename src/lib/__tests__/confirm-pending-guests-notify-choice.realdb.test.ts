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
 * The choice holds for the charge the officer started when it does not settle
 * inside the officer's request, none of which needs the member: Stripe answers
 * "processing", the call times out although Stripe charged the card, or the
 * request stops after the charge and the stale-claim recovery hands the booking
 * back. Whether the webhook or the officer's route (replaying the same attempt)
 * then settles, nothing is sent. It is cleared, and the member told once, only
 * when the payment passes to the member: the card needs their authentication
 * (case (a)), or their own pay door hands them the intent (case (b)) (lane
 * decision on #5470, 2 Dec 2026).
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

import { mintedSavedCardChargeKey } from "@/lib/saved-card-charge-key";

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
  // #5470 review round: the three ways the officer's charge settles outside their request.
  processingWebhook: caseIds("pwh", new Date("2034-05-17T00:00:00.000Z")),
  processingRoute: caseIds("prt", new Date("2034-05-21T00:00:00.000Z")),
  timeoutWebhook: caseIds("twh", new Date("2034-05-25T00:00:00.000Z")),
  timeoutRoute: caseIds("trt", new Date("2034-05-29T00:00:00.000Z")),
  stoppedWebhook: caseIds("stw", new Date("2034-06-02T00:00:00.000Z")),
  stoppedRoute: caseIds("str", new Date("2034-06-06T00:00:00.000Z")),
  // ...and the two ways the payment passes to the member.
  memberAuthenticates: caseIds("ama", new Date("2034-06-10T00:00:00.000Z")),
  memberPayDoor: caseIds("bmd", new Date("2034-06-14T00:00:00.000Z")),
  // PR #5649 review: a click that replays a charge it did not start never sets "do not notify"...
  memberOwnWebhook: caseIds("mow", new Date("2034-06-18T00:00:00.000Z")),
  memberOwnRoute: caseIds("mor", new Date("2034-06-22T00:00:00.000Z")),
  payDoorReclick: caseIds("pdr", new Date("2034-06-26T00:00:00.000Z")),
  // ...and a later officer's "notify" on the same charge clears an earlier "do not notify".
  laterNotifyClears: caseIds("lnc", new Date("2034-06-30T00:00:00.000Z")),
  // Second review round: a fresh click that adopts an earlier attempt's captured intent (item A), both orders...
  adoptedRouteFirst: caseIds("arf", new Date("2034-07-04T00:00:00.000Z")),
  adoptedWebhookFirst: caseIds("awf", new Date("2034-07-08T00:00:00.000Z")),
  // ...and a later officer's "notify" that adopts an earlier "do not notify" attempt (item D).
  laterNotifyAdopts: caseIds("lna", new Date("2034-07-12T00:00:00.000Z")),
};
const AN_HOUR = 60 * 60 * 1000;

let prisma: PrismaClient;
let confirmGuestsRoute: typeof import("@/app/api/admin/bookings/[id]/confirm-pending-guests/route");
let linkIntent: typeof import("@/lib/payment-link-intent");
let actionTokens: typeof import("@/lib/action-tokens");
let recoverStaleSavedCardClaims: (typeof import("@/lib/saved-card-charge-claim"))["recoverStaleSavedCardClaims"];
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
  await prisma.paymentLink.deleteMany({ where: { bookingId: ids.bookingId } });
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
function capturedIntent(ids: CaseIds, metadata: Record<string, string>, status: "succeeded" | "processing" | "requires_action" | "requires_payment_method" = "succeeded") {
  return {
    id: ids.intentId,
    client_secret: `${ids.intentId}_secret`,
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
async function deliverWebhook(ids: CaseIds, intent: ReturnType<typeof capturedIntent>, type: "payment_intent.succeeded" | "payment_intent.payment_failed" = "payment_intent.succeeded") {
  webhookEventSequence += 1;
  const answered = await webhook.processStripeWebhookEvent({
    id: `evt_race_5470_${ids.tag}_${webhookEventSequence}`,
    object: "event",
    type,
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
  const { status, body } = await postConfirm(ids, notifyMember);
  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ status: "PAID", charged: true });
  expect(answered, "the route charged the saved card").not.toBeNull();
  return answered!;
}

/** The officer's click on the real route, as the case's officer. */
async function postConfirm(ids: CaseIds, notifyMember: boolean) {
  raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
  const response = await confirmGuestsRoute.POST(
    new Request(`http://localhost/api/admin/bookings/${ids.bookingId}/confirm-pending-guests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ notifyMember }),
    }) as never,
    { params: Promise.resolve({ id: ids.bookingId }) },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

type Unsettled = "processing" | "timeout" | "stopped";

/**
 * The officer confirms with "do not notify" and the charge does not settle in
 * their request: Stripe answers `processing`; or the call times out although
 * Stripe took it (the attempt row keeps no intent); or, after such a timeout,
 * the request is modelled as having stopped before its release, and the
 * stale-claim recovery hands the booking back (as `saved-card-claim-recovery.realdb.test.ts`
 * models it). Returns the metadata Stripe holds for the charge.
 */
async function officerChargeUnsettled(ids: CaseIds, how: Unsettled): Promise<Record<string, string>> {
  let metadata: Record<string, string> = {};
  stripeRaceHooks.charge = async (args) => {
    metadata = { ...(args.metadata ?? {}) };
    if (how === "processing") return capturedIntent(ids, metadata, "processing");
    throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  };
  const { status } = await postConfirm(ids, false);
  stripeRaceHooks.charge = null;
  expect(status).toBe(how === "processing" ? 409 : 502);
  expect((await prisma.booking.findUniqueOrThrow({ where: { id: ids.bookingId } })).status).toBe("PENDING");
  if (how === "stopped") {
    await prisma.booking.update({ where: { id: ids.bookingId }, data: { status: "CONFIRMED", savedCardClaimAt: new Date(Date.now() - AN_HOUR), nonMemberHoldUntil: null } });
    expect((await recoverStaleSavedCardClaims(new Date())).recoveredBookingIds).toContain(ids.bookingId);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: ids.bookingId } })).status).toBe("PENDING");
  }
  return metadata;
}

/** The officer's "do not notify" as the one charge attempt row carries it. */
async function attemptChoice(ids: CaseIds) {
  const rows = await prisma.paymentTransaction.findMany({ where: { paymentId: ids.paymentId }, select: { paidConfirmationWithheld: true } });
  expect(rows).toHaveLength(1);
  return rows[0]!.paidConfirmationWithheld;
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
      linkIntent = await import("@/lib/payment-link-intent");
      actionTokens = await import("@/lib/action-tokens");
      ({ recoverStaleSavedCardClaims } = await import("@/lib/saved-card-charge-claim"));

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

    // #5470 review round (lane decision, 2 Dec 2026): none of these needed the
    // member, so the officer's choice still holds when the charge settles,
    // whether the webhook or the officer's route replaying the same attempt
    // settles it. Before the fix, the release withdrew it and the member was
    // emailed.
    it.each([
      ["processingWebhook", "processing", "webhook"],
      ["processingRoute", "processing", "route"],
      ["timeoutWebhook", "timeout", "webhook"],
      ["timeoutRoute", "timeout", "route"],
      ["stoppedWebhook", "stopped", "webhook"],
      ["stoppedRoute", "stopped", "route"],
    ] as const)("%s: a charge left %s outside the officer's request keeps \"do not notify\" when the %s settles it", async (name, how, settler) => {
      const ids = CASES[name];
      await seedBooking(ids);

      const metadata = await officerChargeUnsettled(ids, how);
      expect(await attemptChoice(ids), "the release (and recovery) left the choice on the charge").toBe(true);

      if (settler === "webhook") {
        await deliverWebhook(ids, capturedIntent(ids, metadata));
      } else {
        // The officer clicks again: the route replays the same attempt (by its
        // intent, or by re-sending its key), never a second charge.
        stripeRaceHooks.get = async () => capturedIntent(ids, metadata);
        stripeRaceHooks.charge = async (args) => capturedIntent(ids, { ...(args.metadata ?? {}) });
        const { status, body } = await postConfirm(ids, false);
        expect(status, JSON.stringify(body)).toBe(200);
        expect(body).toMatchObject({ status: "PAID", charged: true });
      }

      expect((await prisma.booking.findUniqueOrThrow({ where: { id: ids.bookingId } })).status).toBe("PAID");
      expect(await attemptChoice(ids)).toBe(true);
      const after = await notices(ids);
      expect(after).toEqual({ confirmations: [], markers: 0 });

      // A redelivery after the settle sends nothing more.
      await deliverWebhook(ids, capturedIntent(ids, metadata));
      expect(await notices(ids)).toEqual(after);
    });

    // Case (a): the card needs the member's own authentication. The route's
    // record of that answer clears the choice; the member completes it and is
    // told once.
    it("memberAuthenticates: a charge that needs the member's authentication clears \"do not notify\"; the member is confirmed once", async () => {
      const ids = CASES.memberAuthenticates;
      await seedBooking(ids);
      let metadata: Record<string, string> = {};
      stripeRaceHooks.charge = async (args) => {
        metadata = { ...(args.metadata ?? {}) };
        return capturedIntent(ids, metadata, "requires_action");
      };
      expect((await postConfirm(ids, false)).status).toBe(409);
      expect(await attemptChoice(ids)).toBe(false);

      await deliverWebhook(ids, capturedIntent(ids, metadata));
      expect((await prisma.booking.findUniqueOrThrow({ where: { id: ids.bookingId } })).status).toBe("PAID");
      const after = await notices(ids);
      expect(after.markers).toBe(0);
      expect(after.confirmations).toHaveLength(1);
      expect(after.confirmations[0]!.id).toMatch(new RegExp(`^email:booking-confirmed:${ids.bookingId}:\\d+$`));
      await deliverWebhook(ids, capturedIntent(ids, metadata));
      expect(await notices(ids)).toEqual(after);
    });

    // Case (b): the officer's charge failed after it left their request; the
    // member's own payment link hands them the same intent, which clears the
    // choice; the member pays it and is told once.
    it("memberPayDoor: the member's payment link taking the failed charge over clears \"do not notify\"; the member is confirmed once", async () => {
      const ids = CASES.memberPayDoor;
      await seedBooking(ids);
      const metadata = await officerChargeUnsettled(ids, "processing");
      await deliverWebhook(ids, capturedIntent(ids, metadata, "requires_payment_method"), "payment_intent.payment_failed");
      expect(await attemptChoice(ids), "a failure alone does not hand the payment over").toBe(true);

      // A booking still held for non-member guests is paid by link, not by the
      // member's /pay intent door (`canCreateImmediatePaymentIntent`), so the
      // member's door here is their payment link.
      const { token, tokenHash } = actionTokens.issueActionToken();
      await prisma.paymentLink.create({ data: { bookingId: ids.bookingId, tokenHash, expiresAt: ids.checkOut } });
      stripeRaceHooks.get = async () => capturedIntent(ids, metadata, "requires_payment_method");
      expect(await linkIntent.createPaymentIntentForPaymentLink(token)).toMatchObject({ type: "clientSecret", paymentIntentId: ids.intentId });
      expect(await attemptChoice(ids)).toBe(false);

      await deliverWebhook(ids, capturedIntent(ids, metadata));
      expect((await prisma.booking.findUniqueOrThrow({ where: { id: ids.bookingId } })).status).toBe("PAID");
      const after = await notices(ids);
      expect(after.markers).toBe(0);
      expect(after.confirmations).toHaveLength(1);
      await deliverWebhook(ids, capturedIntent(ids, metadata));
      expect(await notices(ids)).toEqual(after);
    });

    // PR #5649 review, finding 2: the member is paying through their own link
    // with the saved card, and that intent is still processing, when an officer
    // clicks confirm with "do not notify". The click replays the member's
    // payment (never a second charge beside it) and must not stamp its row: the
    // member paid themselves, so they are confirmed whichever settles it.
    // MUTATION: make `recordPaidConfirmationChoice` stamp `!notifyMember` on a
    // replay as well as a fresh attempt and both cases fail (the row reads true
    // after the click and no confirmation is sent); make
    // `officerWithholdsConfirmation` return `!notifyMember` alone and the
    // route case fails (its own settle owes none).
    it.each([
      ["memberOwnWebhook", "webhook"],
      ["memberOwnRoute", "route"],
    ] as const)("%s: an officer's \"do not notify\" click that replays the member's own processing payment leaves it unstamped; the member is confirmed once when the %s settles it", async (name, settler) => {
      const ids = CASES[name];
      await seedBooking(ids);
      const memberMetadata = { bookingId: ids.bookingId, paymentLinkId: `link_race_5470_${ids.tag}` };
      // The member's payment-link intent, on the booking's saved card, as the link door records it.
      await prisma.paymentTransaction.create({
        data: { paymentId: ids.paymentId, kind: "PRIMARY", source: "STRIPE", amountCents: PRICE_CENTS, status: "PROCESSING", paymentMethodId: `pm_race_5470_${ids.tag}`, stripePaymentIntentId: ids.intentId },
      });
      await prisma.payment.update({ where: { id: ids.paymentId }, data: { stripePaymentIntentId: ids.intentId } });

      stripeRaceHooks.get = async () => capturedIntent(ids, memberMetadata, "processing");
      stripeRaceHooks.charge = async () => {
        throw new Error("the officer's click must replay the member's payment, never charge beside it");
      };
      expect((await postConfirm(ids, false)).status).toBe(409);
      expect((await prisma.booking.findUniqueOrThrow({ where: { id: ids.bookingId } })).status).toBe("PENDING");
      expect(await attemptChoice(ids), "a replayed row is never stamped \"do not notify\"").toBe(false);

      if (settler === "webhook") {
        await deliverWebhook(ids, capturedIntent(ids, memberMetadata));
      } else {
        // The officer clicks again after the member's payment captured and before its webhook arrived.
        stripeRaceHooks.get = async () => capturedIntent(ids, memberMetadata);
        const { status, body } = await postConfirm(ids, false);
        expect(status, JSON.stringify(body)).toBe(200);
        expect(body).toMatchObject({ status: "PAID" });
      }

      expect((await prisma.booking.findUniqueOrThrow({ where: { id: ids.bookingId } })).status).toBe("PAID");
      expect(await attemptChoice(ids)).toBe(false);
      const after = await notices(ids);
      expect(after.markers).toBe(0);
      expect(after.confirmations).toHaveLength(1);
      expect(after.confirmations[0]!.id).toMatch(new RegExp(`^email:booking-confirmed:${ids.bookingId}:\\d+$`));
      await deliverWebhook(ids, capturedIntent(ids, memberMetadata));
      expect(await notices(ids)).toEqual(after);
    });

    // PR #5649 review, finding 2, second scenario: the officer's charge was
    // left processing with "do not notify", and the card network then declined
    // it (`requires_payment_method`; its failure notice has not arrived, so the
    // attempt row is still unresolved). The member opens their payment link,
    // which hands them that intent and clears the choice (case (b)), and pays it
    // with another card. The officer then clicks again with "do not notify" and
    // finds it captured: the re-click must not re-stamp the row, so the member
    // is told.
    // MUTATION: make `recordPaidConfirmationChoice` stamp `!notifyMember` on a
    // replay and this fails (the row reads true after the re-click and the
    // member's confirmation is withheld); so does making
    // `officerWithholdsConfirmation` return `!notifyMember` alone (the
    // route's own settle owes none).
    it("payDoorReclick: an officer's re-click after the pay door handed the charge to the member does not re-stamp \"do not notify\"; the member is confirmed once", async () => {
      const ids = CASES.payDoorReclick;
      await seedBooking(ids);
      const metadata = await officerChargeUnsettled(ids, "processing");
      expect(await attemptChoice(ids)).toBe(true);

      const { token, tokenHash } = actionTokens.issueActionToken();
      await prisma.paymentLink.create({ data: { bookingId: ids.bookingId, tokenHash, expiresAt: ids.checkOut } });
      stripeRaceHooks.get = async () => capturedIntent(ids, metadata, "requires_payment_method");
      expect(await linkIntent.createPaymentIntentForPaymentLink(token)).toMatchObject({ type: "clientSecret", paymentIntentId: ids.intentId });
      expect(await attemptChoice(ids), "the pay door handed the charge to the member").toBe(false);

      stripeRaceHooks.get = async () => capturedIntent(ids, metadata);
      stripeRaceHooks.charge = async () => {
        throw new Error("the re-click must replay the officer's attempt, never charge again");
      };
      const { status, body } = await postConfirm(ids, false);
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body).toMatchObject({ status: "PAID" });

      expect(await attemptChoice(ids), "the re-click did not re-stamp the handed-over charge").toBe(false);
      const after = await notices(ids);
      expect(after.markers).toBe(0);
      expect(after.confirmations).toHaveLength(1);
      await deliverWebhook(ids, capturedIntent(ids, metadata));
      expect(await notices(ids)).toEqual(after);
    });

    // PR #5649 review, finding 4: the one remaining overwrite of the choice by
    // an officer. The first officer's charge is left processing with "do not
    // notify"; a later click on the same charge with "notify" clears it, and
    // the member is confirmed once when the webhook settles.
    // MUTATION: skip the clear on a replay in `recordPaidConfirmationChoice`
    // (clear only when `attempt.kind === "fresh"`) and this fails (the row
    // still reads true after the second click and nothing is sent).
    it("laterNotifyClears: a later officer's \"notify\" click on the same charge clears an earlier \"do not notify\"; the member is confirmed once", async () => {
      const ids = CASES.laterNotifyClears;
      await seedBooking(ids);
      const metadata = await officerChargeUnsettled(ids, "processing");
      expect(await attemptChoice(ids)).toBe(true);

      stripeRaceHooks.get = async () => capturedIntent(ids, metadata, "processing");
      expect((await postConfirm(ids, true)).status).toBe(409);
      expect(await attemptChoice(ids), "the later \"notify\" cleared the choice").toBe(false);

      await deliverWebhook(ids, capturedIntent(ids, metadata));
      expect((await prisma.booking.findUniqueOrThrow({ where: { id: ids.bookingId } })).status).toBe("PAID");
      const after = await notices(ids);
      expect(after.markers).toBe(0);
      expect(after.confirmations).toHaveLength(1);
      await deliverWebhook(ids, capturedIntent(ids, metadata));
      expect(await notices(ids)).toEqual(after);
    });

    // Second review round, item A: the card was replaced, so the officer's
    // fresh click ends the job's earlier attempt on the old card, and the charge
    // step finds that attempt's intent already captured and settles with it
    // instead of charging the new card. That earlier attempt is not a charge
    // this click started, so its own choice stands (the job's: notify), and the
    // member is confirmed once whether its (redelivered) webhook lands during
    // the click or after the route has settled. Before the fix the route asked
    // for no confirmation on a fresh click, so route-first sent nothing while
    // webhook-first sent one.
    // MUTATION: drop the `staleIntentIdsToCancel` line from
    // `officerWithholdsConfirmation` and route-first fails (the route asks for
    // none, reports the choice as held, and no confirmation is sent);
    // webhook-first still passes, which is the order dependence it removes.
    it.each([
      ["adoptedRouteFirst", "route-first"],
      ["adoptedWebhookFirst", "webhook-first"],
    ] as const)("%s: a \"do not notify\" click that adopts an earlier attempt's captured intent leaves that attempt's own choice standing (%s)", async (name, order) => {
      const ids = CASES[name];
      await seedBooking(ids);
      const earlierRowId = `${PREFIX}earlier-${ids.tag}`;
      const earlierIntentId = `${ids.intentId}_earlier`;
      await prisma.paymentTransaction.create({
        data: { id: earlierRowId, paymentId: ids.paymentId, kind: "PRIMARY", source: "STRIPE", amountCents: PRICE_CENTS, status: "PROCESSING", paymentMethodId: `pm_race_5470_${ids.tag}_old`, stripePaymentIntentId: earlierIntentId, reference: mintedSavedCardChargeKey(ids.bookingId, earlierRowId), reason: "pending_hold_auto_charge" },
      });
      const earlierIntent = { ...capturedIntent(ids, { bookingId: ids.bookingId }), id: earlierIntentId, payment_method: `pm_race_5470_${ids.tag}_old` };
      stripeRaceHooks.cancel = async (id) => {
        expect(id).toBe(earlierIntentId);
        if (order === "webhook-first") await deliverWebhook(ids, earlierIntent);
        return { canceled: false, paymentIntent: earlierIntent };
      };
      stripeRaceHooks.charge = async () => {
        throw new Error("the click must settle with the captured earlier intent, never charge the new card");
      };

      const { status, body } = await postConfirm(ids, false);
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body).toMatchObject({ status: "PAID", notifyChoiceHeld: false });
      expect((await prisma.booking.findUniqueOrThrow({ where: { id: ids.bookingId } })).status).toBe("PAID");
      // The officer's fresh row is removed and the earlier row kept, its own choice unchanged.
      expect(await prisma.paymentTransaction.findMany({ where: { paymentId: ids.paymentId }, select: { id: true, paidConfirmationWithheld: true, status: true } })).toEqual([{ id: earlierRowId, paidConfirmationWithheld: false, status: "SUCCEEDED" }]);
      const after = await notices(ids);
      expect(after.markers).toBe(0);
      expect(after.confirmations).toHaveLength(1);
      await deliverWebhook(ids, earlierIntent);
      expect(await notices(ids)).toEqual(after);
    });

    // Second review round, item D: officer 1 charges with "do not notify" and
    // the charge is left processing; the member then replaces the card. Officer
    // 2 clicks with "notify": the claim ends officer 1's attempt and the charge
    // step waits on its live intent instead of charging the new card. Officer
    // 2's "notify" clears officer 1's row in the claim transaction, before
    // Stripe is called, so the member is confirmed once when it captures.
    // MUTATION: drop the clear of the ended rows from
    // `recordPaidConfirmationChoice` and this fails (officer 1's row still
    // reads true and nothing is sent).
    it("laterNotifyAdopts: a later officer's \"notify\" click that adopts an earlier \"do not notify\" attempt clears it; the member is confirmed once", async () => {
      const ids = CASES.laterNotifyAdopts;
      await seedBooking(ids);
      const metadata = await officerChargeUnsettled(ids, "processing");
      expect(await attemptChoice(ids)).toBe(true);
      await prisma.payment.update({ where: { id: ids.paymentId }, data: { stripePaymentMethodId: `pm_race_5470_${ids.tag}_new`, stripeSetupIntentId: `seti_race_5470_${ids.tag}_new` } });

      stripeRaceHooks.cancel = async (id) => {
        expect(id).toBe(ids.intentId);
        return { canceled: false, paymentIntent: capturedIntent(ids, metadata, "processing") };
      };
      stripeRaceHooks.charge = async () => {
        throw new Error("the click must wait on the live earlier intent, never charge the new card");
      };
      expect((await postConfirm(ids, true)).status).toBe(409);
      expect(await attemptChoice(ids), "officer 2's \"notify\" cleared officer 1's row").toBe(false);

      await deliverWebhook(ids, capturedIntent(ids, metadata));
      expect((await prisma.booking.findUniqueOrThrow({ where: { id: ids.bookingId } })).status).toBe("PAID");
      const after = await notices(ids);
      expect(after.markers).toBe(0);
      expect(after.confirmations).toHaveLength(1);
      await deliverWebhook(ids, capturedIntent(ids, metadata));
      expect(await notices(ids)).toEqual(after);
    });

    it("no money row differs between the two choices or the two orders", () => {
      const all = Object.values(settledMoney);
      expect(all).toHaveLength(4);
      for (const settled of all) expect(settled).toEqual(all[0]);
      expect(all[0]).toMatchObject({ booking: { status: "PAID" }, payment: { status: "SUCCEEDED", amountCents: PRICE_CENTS } });
    });
  },
);

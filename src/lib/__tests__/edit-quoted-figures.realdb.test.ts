/**
 * Real-PostgreSQL proof for #4924 and #5238 (`INV-MOD-062`): an edit settles
 * only the figures the member was shown.
 *
 * THE SAVE IS THE REAL DOOR: `modifyBookingBatch`, under its real `lock(1)`,
 * lodge key and post-lock re-read. The stale state comes from the club day,
 * as it does in the field: the member previews the move while the stay is
 * still in the full-refund tier, the club day advances into the 50% tier, and
 * Save then sends the figures it was shown.
 *
 *  1. The figures are the save's own: on the preview's club day, a save
 *     carrying them goes through and records no change fee.
 *  2. A day later in the fee band, the same figures are refused with
 *     `EditPriceChangedError` carrying the fresh figures, and the booking, its
 *     guests and nights, payment rows, credit ledger, booking ledger, history,
 *     Xero outbox and email log are exactly as they were.
 *  3. Saving the fresh figures goes through and charges the fee it showed.
 *  4. A save with no figures is refused 409 at both HTTP doors, `/modify` and
 *     `/modify-dates`, with nothing written; the services themselves still
 *     price afresh for officer callers that have no preview to honour.
 *  5. An unchanged world means equal figures: the figures the REAL
 *     `modify-quote` route returns, sent back unchanged on the same club day,
 *     are accepted. Cases 1 to 4 use fixed figures, so only this one would
 *     catch the preview and the save drifting apart for an ordinary move.
 *  6. The date-only writer (`modifyBookingDates`, the `/modify-dates` door)
 *     binds the same way, through the real route as well as the service.
 *  7. #5516: how a reduction settles is bound too. Shortening the stay moves
 *     no check-in, so it charges no fee and its price figures do not move
 *     from one club day to the next; but its refund and credit fall from the
 *     full-refund tier to the 50% (card) and 80% (credit) tier. Before #5516
 *     that save went through and credited less than the preview showed; now
 *     both writers refuse it with the fresh split and write nothing, and the
 *     real preview's split on the save's own day is exactly what is credited.
 *     A booking paid with account credit is refused the same way when the
 *     applied credit it gets back falls with the tier.
 *  8. #5516 review: the give-back is settled on its own re-read under the
 *     member's credit-ledger key, which a Xero applied-credit repair writes
 *     under alone. Applied credit that moves after the door's figures read is
 *     refused there, by both writers, and nothing is written.
 *  9. #5516 review: an unpaid card ask paid between the preview and the save
 *     moves the reduction from netting the ask off to refunding or crediting
 *     it; both writers refuse the preview's figures and write nothing, and the
 *     real preview, read while the ask is still unpaid, is accepted.
 * 10. PR #5634 review: a card payment's dispute opened between the preview and
 *     the save moves no amount, but hands the money to the treasurer and mints
 *     no account credit; both writers refuse the preview's figures on its
 *     bound `quotedRefundRoute` and write nothing. A dispute that commits after the
 *     door's options read, seen only by the settlement's own hold read, is
 *     refused there too (`settledAsQuoted`).
 *
 * Every refusal also shows that no Stripe client was ever asked for.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions
 * (#1881), which imports this file so CI reaches it; it cleans its own
 * uniquely-namespaced `race-4924-` fixtures.
 */
import { Role, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { raceSession } from "@/lib/__tests__/support/race-session-double";
import type { EditQuotedFigures } from "@/lib/edit-quoted-figures";
import type { NextRequest as RouteRequest } from "next/server";

// The quote route reads the session through `@/lib/auth`: the harness's one
// shared double, set per call on `raceSession` and put back to signed out.
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const OWNER_ID = "race-4924-owner";
const OFFICER_ID = "race-4924-officer";
const LODGE_ID = "race-4924-lodge";
const SEASON_ID = "race-4924-season";
const BOOKING_ID = "race-4924-booking";
const GUEST_ID = "race-4924-guest";
const PAYMENT_ID = "race-4924-payment";
const PRIMARY_ID = "race-4924-primary";
const CHECK_IN = new Date("2026-07-10T00:00:00.000Z");
const NIGHT_2 = new Date("2026-07-11T00:00:00.000Z");
const CHECK_OUT = new Date("2026-07-12T00:00:00.000Z");
const MOVED = { checkIn: "2026-07-20", checkOut: "2026-07-22" };
// The preview's club day: check-in twenty days out, the full-refund tier.
const PREVIEW_DAY = "2026-06-20";
// The save's club day: nine days out, the 50% tier.
const SAVE_DAY = "2026-07-01";
const NIGHT_CENTS = 5_000;
const PRICE_CENTS = 2 * NIGHT_CENTS;
const FEE_CENTS = PRICE_CENTS / 2;

/** What the preview showed on `PREVIEW_DAY`: same rates, no fee. */
const PREVIEWED: EditQuotedFigures = {
  newFinalPriceCents: PRICE_CENTS,
  priceDiffCents: 0,
  changeFeeCents: 0,
  netChargeCents: 0,
  unpaidAskOffsetCents: 0,
  refundOfferCents: 0,
  creditOfferCents: 0,
  appliedCreditGiveBackCents: 0,
  quotedRefundRoute: "NONE",
};
/** What the save computes on `SAVE_DAY`: the move now costs the 50% tier's fee. */
const FRESH: EditQuotedFigures = { ...PREVIEWED, changeFeeCents: FEE_CENTS, netChargeCents: FEE_CENTS };

/** #5516: one night off the end. The check-in stays, so no change fee on either day. */
const SHORTENED = { checkIn: "2026-07-10", checkOut: "2026-07-11" };
/** What the preview showed on `PREVIEW_DAY`: the night back in full, by either route. */
const PREVIEWED_REDUCTION: EditQuotedFigures = {
  newFinalPriceCents: NIGHT_CENTS,
  priceDiffCents: -NIGHT_CENTS,
  changeFeeCents: 0,
  netChargeCents: -NIGHT_CENTS,
  unpaidAskOffsetCents: 0,
  refundOfferCents: NIGHT_CENTS,
  creditOfferCents: NIGHT_CENTS,
  appliedCreditGiveBackCents: 0,
  // Paid by Internet Banking: the refund is the treasurer's bank transfer.
  quotedRefundRoute: "BANK_TRANSFER",
};
/** What the save computes on `SAVE_DAY`: the same price, settled at the 50% / 80% tier. */
const FRESH_REDUCTION: EditQuotedFigures = {
  ...PREVIEWED_REDUCTION,
  refundOfferCents: NIGHT_CENTS / 2,
  creditOfferCents: (NIGHT_CENTS * 4) / 5,
};

let prisma: PrismaClient;
let batchService: typeof import("@/lib/booking-batch-modification-service");
let quotedFigures: typeof import("@/lib/edit-quoted-figures");
let quoteRoute: typeof import("@/app/api/bookings/[id]/modify-quote/route");
let modifyRoute: typeof import("@/app/api/bookings/[id]/modify/route");
let modifyDatesRoute: typeof import("@/app/api/bookings/[id]/modify-dates/route");
let stripeClient: MockInstance<typeof import("@/lib/stripe").getStripe>;
// The save queues its Xero settlement fire-and-forget; drained before each
// clean so a previous test's late write never lands in the next one's snapshot.
const pendingXeroWork: Promise<unknown>[] = [];
let restoreXeroQueue: (() => void) | undefined;

async function drainXeroWork(): Promise<void> {
  while (pendingXeroWork.length > 0) await Promise.allSettled(pendingXeroWork.splice(0));
}

async function modificationIds(): Promise<string[]> {
  const rows = await prisma.bookingModification.findMany({ where: { bookingId: BOOKING_ID }, select: { id: true } });
  return rows.map((row) => row.id);
}

async function clean(): Promise<void> {
  await drainXeroWork();
  const localIds = [BOOKING_ID, PAYMENT_ID, ...(await modificationIds())];
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: localIds } } });
  await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: localIds } } });
  await prisma.emailLog.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.auditLog.deleteMany({
    where: {
      OR: [
        { targetId: BOOKING_ID },
        { entityId: { in: [BOOKING_ID, PAYMENT_ID] } },
        { memberId: { in: [OWNER_ID, OFFICER_ID] } },
        { actorMemberId: { in: [OWNER_ID, OFFICER_ID] } },
        { subjectMemberId: OWNER_ID },
      ],
    },
  });
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING_ID } });
  await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
  await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.memberCredit.deleteMany({ where: { memberId: OWNER_ID } });
  await prisma.bookingModification.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: OWNER_ID } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.paymentTransaction.deleteMany({ where: { payment: { bookingId: BOOKING_ID } } });
  await prisma.payment.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bookingGuestNight.deleteMany({ where: { bookingGuest: { bookingId: BOOKING_ID } } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
}

/**
 * A paid Internet Banking booking: one guest for two nights, paid at the price.
 * Paid, because only a paid booking is charged the late-notice change fee the
 * proof moves across (owner decision, 10 Nov 2026, `late-notice-change-fee.ts`).
 */
async function seed(): Promise<void> {
  await prisma.booking.create({
    data: {
      id: BOOKING_ID,
      memberId: OWNER_ID,
      lodgeId: LODGE_ID,
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      status: "PAID",
      totalPriceCents: PRICE_CENTS,
      finalPriceCents: PRICE_CENTS,
    },
  });
  await prisma.bookingGuest.create({
    data: {
      id: GUEST_ID,
      bookingId: BOOKING_ID,
      firstName: "Quoted",
      lastName: "Guest",
      ageTier: "ADULT",
      isMember: false,
      stayStart: CHECK_IN,
      stayEnd: CHECK_OUT,
      priceCents: PRICE_CENTS,
      nights: {
        create: [
          { stayDate: CHECK_IN, priceCents: NIGHT_CENTS, priceSource: "SOLD" },
          { stayDate: NIGHT_2, priceCents: NIGHT_CENTS, priceSource: "SOLD" },
        ],
      },
    },
  });
  await prisma.payment.create({
    data: {
      id: PAYMENT_ID,
      bookingId: BOOKING_ID,
      amountCents: PRICE_CENTS,
      source: "INTERNET_BANKING",
      status: "SUCCEEDED",
      reference: "BOOKING-RACE4924",
      internetBankingHoldSlots: true,
      transactions: {
        create: {
          id: PRIMARY_ID,
          kind: "PRIMARY",
          source: "INTERNET_BANKING",
          amountCents: PRICE_CENTS,
          status: "SUCCEEDED",
          reference: "BOOKING-RACE4924",
          reason: "internet_banking_booking_payment",
        },
      },
    },
  });
}

/** The officer's date move (or another edit) through the real batch door, on a given club day. */
async function save(todayAtClub: string, figures?: EditQuotedFigures, edit: object = MOVED) {
  return batchService.modifyBookingBatch({
    bookingId: BOOKING_ID,
    actor: { id: OFFICER_ID, role: Role.ADMIN },
    input: { ...edit, ...(figures ? { quotedFigures: figures } : {}) } as never,
    ipAddress: "127.0.0.1",
    todayAtClub: todayAtClub as never,
    format: CLUB_FORMAT_TEST,
  });
}

/** The officer's preview of the move (or another edit) through the real `modify-quote` route, on the frozen club day. */
async function previewThroughRoute(edit: object = MOVED): Promise<EditQuotedFigures> {
  const { NextRequest } = await import("next/server");
  raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: ["ADMIN"], canLogin: true } };
  try {
    const response = await quoteRoute.POST(
      new NextRequest(`http://localhost/api/bookings/${BOOKING_ID}/modify-quote`, {
        method: "POST",
        body: JSON.stringify(edit),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: BOOKING_ID }) },
    );
    const json = await response.json();
    expect(response.status, JSON.stringify(json)).toBe(200);
    expect(json.quotedFigures).toBeDefined();
    return json.quotedFigures as EditQuotedFigures;
  } finally {
    raceSession.current = null;
  }
}

type SaveRoute = (request: RouteRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;

/** The officer's save through a real HTTP door, on the frozen club day. */
async function putAsOfficer(handler: SaveRoute, door: "modify" | "modify-dates", body: object): Promise<Response> {
  const { NextRequest } = await import("next/server");
  raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: ["ADMIN"], canLogin: true } };
  try {
    return await handler(
      new NextRequest(`http://localhost/api/bookings/${BOOKING_ID}/${door}`, {
        method: "PUT",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: BOOKING_ID }) },
    );
  } finally {
    raceSession.current = null;
  }
}

/** Every row a save could write, so a refusal can be shown to have written none. */
async function everythingASaveTouches() {
  const localIds = [BOOKING_ID, PAYMENT_ID, ...(await modificationIds())];
  return {
    booking: await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID } }),
    guests: await prisma.bookingGuest.findMany({ where: { bookingId: BOOKING_ID }, orderBy: { id: "asc" } }),
    nights: await prisma.bookingGuestNight.findMany({
      where: { bookingGuest: { bookingId: BOOKING_ID } },
      orderBy: [{ bookingGuestId: "asc" }, { stayDate: "asc" }],
    }),
    payments: await prisma.payment.findMany({ where: { bookingId: BOOKING_ID }, orderBy: { id: "asc" } }),
    transactions: await prisma.paymentTransaction.findMany({
      where: { payment: { bookingId: BOOKING_ID } },
      orderBy: { id: "asc" },
    }),
    credits: await prisma.memberCredit.findMany({ where: { memberId: OWNER_ID }, orderBy: { id: "asc" } }),
    modifications: await prisma.bookingModification.findMany({ where: { bookingId: BOOKING_ID } }),
    ledgerLines: await prisma.bookingLedgerLine.findMany({ where: { bookingId: BOOKING_ID }, orderBy: { id: "asc" } }),
    events: await prisma.bookingEvent.findMany({ where: { bookingId: BOOKING_ID }, orderBy: { id: "asc" } }),
    xeroOutbox: await prisma.xeroSyncOperation.findMany({ where: { localId: { in: localIds } }, orderBy: { id: "asc" } }),
    emails: await prisma.emailLog.findMany({ where: { bookingId: BOOKING_ID }, orderBy: { id: "asc" } }),
    allocations: await prisma.bedAllocation.findMany({ where: { bookingId: BOOKING_ID }, orderBy: { id: "asc" } }),
    // What a reduction held for a dispute writes: the treasurer's task (`INV-PAY-154`).
    manualRefundTasks: await prisma.manualRefundTask.findMany({ where: { bookingId: BOOKING_ID }, orderBy: { id: "asc" } }),
    auditRows: await prisma.auditLog.findMany({
      where: { OR: [{ targetId: BOOKING_ID }, { entityId: { in: localIds } }, { subjectMemberId: OWNER_ID }] },
      orderBy: { id: "asc" },
    }),
  };
}

async function theEdit() {
  const rows = await prisma.bookingModification.findMany({
    where: { bookingId: BOOKING_ID },
    select: { changeFeeCents: true },
  });
  expect(rows).toHaveLength(1);
  return rows[0];
}

(RUN ? describe : describe.skip)("an edit saves only the figures its preview showed, on PostgreSQL (#4924)", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Edit quoted figures");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
    batchService = await import("@/lib/booking-batch-modification-service");
    quotedFigures = await import("@/lib/edit-quoted-figures");
    quoteRoute = await import("@/app/api/bookings/[id]/modify-quote/route");
    modifyRoute = await import("@/app/api/bookings/[id]/modify/route");
    modifyDatesRoute = await import("@/app/api/bookings/[id]/modify-dates/route");
    // Pass-through: every Stripe call starts by asking for the client.
    stripeClient = vi.spyOn(await import("@/lib/stripe"), "getStripe");
    const editSettlement = await import("@/lib/xero-booking-edit-settlement");
    const queue = editSettlement.queueXeroBookingEditSettlement;
    // Pass-through: the harness imports every suite into one process.
    const spy = vi.spyOn(editSettlement, "queueXeroBookingEditSettlement").mockImplementation((input) => {
      const pending = queue(input);
      if (input.bookingId === BOOKING_ID) pendingXeroWork.push(pending);
      return pending;
    });
    restoreXeroQueue = () => spy.mockRestore();

    await clean();
    await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON_ID } });
    await prisma.season.deleteMany({ where: { id: SEASON_ID } });
    await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
    await prisma.lodgeSettings.deleteMany({ where: { id: LODGE_ID } });
    await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
    await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
    await prisma.member.deleteMany({ where: { id: { in: [OWNER_ID, OFFICER_ID] } } });

    for (const [id, firstName, role] of [
      [OWNER_ID, "Owner", Role.USER],
      [OFFICER_ID, "Officer", Role.ADMIN],
    ] as const) {
      await prisma.member.create({
        data: {
          id,
          email: `${id}@example.invalid`,
          passwordHash: "not-a-real-password",
          firstName,
          lastName: "Proof",
          ageTier: "ADULT",
          canLogin: true,
          role,
        },
      });
    }
    await prisma.memberAccessRole.create({ data: { memberId: OFFICER_ID, role: "ADMIN" } });
    await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 4924 Lodge", slug: "race-4924" } });
    await prisma.lodgeSettings.create({ data: { id: LODGE_ID, lodgeId: LODGE_ID, capacity: 10 } });
    await prisma.cancellationPolicy.createMany({
      data: [
        { lodgeId: LODGE_ID, daysBeforeStay: 14, refundPercentage: 100, creditRefundPercentage: 100 },
        { lodgeId: LODGE_ID, daysBeforeStay: 0, refundPercentage: 50, creditRefundPercentage: 80 },
      ],
    });
    const nonMember = await prisma.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
    await prisma.season.create({
      data: {
        id: SEASON_ID,
        name: "Race 4924 winter",
        type: "WINTER",
        startDate: new Date("2026-06-01T00:00:00.000Z"),
        endDate: new Date("2026-08-31T00:00:00.000Z"),
        active: true,
        lodgeId: LODGE_ID,
        membershipTypeRates: {
          create: [
            { membershipTypeId: nonMember.id, ageTier: "ADULT", pricePerNightCents: NIGHT_CENTS },
            { membershipTypeId: nonMember.id, ageTier: null, pricePerNightCents: NIGHT_CENTS },
          ],
        },
      },
    });
  }, 120_000);

  beforeEach(async () => {
    await clean();
    await seed();
    stripeClient.mockClear();
  });

  afterAll(async () => {
    try {
      if (!prisma) return;
      await clean();
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON_ID } });
      await prisma.season.deleteMany({ where: { id: SEASON_ID } });
      await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
      await prisma.member.deleteMany({ where: { id: { in: [OWNER_ID, OFFICER_ID] } } });
    } finally {
      restoreXeroQueue?.();
      stripeClient?.mockRestore();
    }
  });

  it("on the preview's club day, the previewed figures are the save's own", async () => {
    await save(PREVIEW_DAY, PREVIEWED);

    expect((await theEdit()).changeFeeCents).toBe(0);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING_ID } })).checkIn).toEqual(
      new Date(`${MOVED.checkIn}T00:00:00.000Z`),
    );
  });

  it("a day in the fee band later, the same figures are refused with the fresh ones and nothing is written", async () => {
    const before = await everythingASaveTouches();

    const refusal = await save(SAVE_DAY, PREVIEWED).then(
      () => null,
      (error: unknown) => error,
    );

    expect(refusal).toBeInstanceOf(quotedFigures.EditPriceChangedError);
    expect((refusal as InstanceType<typeof quotedFigures.EditPriceChangedError>).figures).toEqual(FRESH);
    expect(await everythingASaveTouches()).toEqual(before);
    expect(stripeClient).not.toHaveBeenCalled();
  });

  it("saving the fresh figures goes through and charges the fee they showed", async () => {
    await save(SAVE_DAY, FRESH);

    expect((await theEdit()).changeFeeCents).toBe(FEE_CENTS);
  });

  it("the real preview's figures, sent back unchanged on the same club day, are accepted", async () => {
    // The suite clock is frozen on SAVE_DAY, so the route prices the move in
    // the 50% tier: it must quote exactly what the save then settles.
    const previewed = await previewThroughRoute();
    expect(previewed).toEqual(FRESH);

    await save(SAVE_DAY, previewed);

    expect((await theEdit()).changeFeeCents).toBe(FEE_CENTS);
  });

  it("the date-only writer accepts the real preview's figures on the same club day", async () => {
    const previewed = await previewThroughRoute();
    const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");
    await modifyBookingDates({
      bookingId: BOOKING_ID,
      actor: { id: OFFICER_ID, role: Role.ADMIN },
      input: { ...MOVED, quotedFigures: previewed },
      ipAddress: "127.0.0.1",
    });
    expect((await theEdit()).changeFeeCents).toBe(FEE_CENTS);
  });

  it("the date-only writer refuses an earlier fee band without writing anything", async () => {
    const before = await everythingASaveTouches();
    const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");
    await expect(modifyBookingDates({
      bookingId: BOOKING_ID,
      actor: { id: OFFICER_ID, role: Role.ADMIN },
      input: { ...MOVED, quotedFigures: PREVIEWED },
      ipAddress: "127.0.0.1",
    })).rejects.toMatchObject({ code: "EDIT_PRICE_CHANGED", figures: FRESH });
    expect(await everythingASaveTouches()).toEqual(before);
    expect(stripeClient).not.toHaveBeenCalled();
  });

  it("PUT /modify-dates refuses an earlier fee band with the fresh figures and writes nothing (#5238)", async () => {
    const before = await everythingASaveTouches();

    const response = await putAsOfficer(modifyDatesRoute.PUT, "modify-dates", { ...MOVED, quotedFigures: PREVIEWED });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "EDIT_PRICE_CHANGED", figures: FRESH });
    expect(await everythingASaveTouches()).toEqual(before);
    expect(stripeClient).not.toHaveBeenCalled();
  });

  it("PUT /modify-dates saves the real preview's figures on the same club day (#5238)", async () => {
    const previewed = await previewThroughRoute();

    const response = await putAsOfficer(modifyDatesRoute.PUT, "modify-dates", { ...MOVED, quotedFigures: previewed });

    expect(response.status, await response.clone().text()).toBe(200);
    expect((await theEdit()).changeFeeCents).toBe(FEE_CENTS);
  });

  it.each([
    ["/modify", "modify"],
    ["/modify-dates", "modify-dates"],
  ] as const)("PUT %s refuses a save without figures and writes nothing (#5238)", async (_label, door) => {
    const before = await everythingASaveTouches();

    const response = await putAsOfficer(
      door === "modify" ? modifyRoute.PUT : modifyDatesRoute.PUT,
      door,
      MOVED,
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "EDIT_FIGURES_REQUIRED" });
    expect(await everythingASaveTouches()).toEqual(before);
    expect(stripeClient).not.toHaveBeenCalled();
  });

  describe("#5516: the split of a reduction is bound too", () => {
    const SHORTENED_FOR_CREDIT = { ...SHORTENED, settlementMethod: "credit" };

    async function creditedCents(): Promise<number> {
      const rows = await prisma.memberCredit.findMany({ where: { memberId: OWNER_ID }, select: { amountCents: true } });
      return rows.reduce((sum, row) => sum + row.amountCents, 0);
    }

    it("on the preview's club day, the previewed split is the save's own and is what it credits", async () => {
      await save(PREVIEW_DAY, PREVIEWED_REDUCTION, SHORTENED_FOR_CREDIT);

      expect(await creditedCents()).toBe(PREVIEWED_REDUCTION.creditOfferCents);
    });

    it("a day into a lower refund tier, the same price is refused for its smaller split and nothing is written", async () => {
      // The price figures alone did not move: this is the save #5516 found going through.
      const priceOnly = ({ newFinalPriceCents, priceDiffCents, changeFeeCents, netChargeCents }: EditQuotedFigures) => ({
        newFinalPriceCents,
        priceDiffCents,
        changeFeeCents,
        netChargeCents,
      });
      expect(priceOnly(FRESH_REDUCTION)).toEqual(priceOnly(PREVIEWED_REDUCTION));
      const before = await everythingASaveTouches();

      const refusal = await save(SAVE_DAY, PREVIEWED_REDUCTION, SHORTENED_FOR_CREDIT).then(
        () => null,
        (error: unknown) => error,
      );

      expect(refusal).toBeInstanceOf(quotedFigures.EditPriceChangedError);
      expect((refusal as InstanceType<typeof quotedFigures.EditPriceChangedError>).figures).toEqual(FRESH_REDUCTION);
      expect(await everythingASaveTouches()).toEqual(before);
      expect(stripeClient).not.toHaveBeenCalled();
    });

    it("the real preview's split, sent back on the same club day, is exactly what the save credits", async () => {
      const previewed = await previewThroughRoute(SHORTENED);
      expect(previewed).toEqual(FRESH_REDUCTION);

      await save(SAVE_DAY, previewed, SHORTENED_FOR_CREDIT);

      expect(await creditedCents()).toBe(FRESH_REDUCTION.creditOfferCents);
    });

    it("the date-only writer refuses the earlier tier's split without writing anything", async () => {
      const before = await everythingASaveTouches();
      const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");
      await expect(modifyBookingDates({
        bookingId: BOOKING_ID,
        actor: { id: OFFICER_ID, role: Role.ADMIN },
        input: { ...SHORTENED, settlementMethod: "credit", quotedFigures: PREVIEWED_REDUCTION },
        ipAddress: "127.0.0.1",
      })).rejects.toMatchObject({ code: "EDIT_PRICE_CHANGED", figures: FRESH_REDUCTION });
      const afterX = await everythingASaveTouches();
      for (const k of Object.keys(afterX) as (keyof typeof afterX)[]) {
        const a = JSON.stringify(afterX[k]); const b = JSON.stringify(before[k]);
        if (a !== b) console.error("DIFFKEY", k, "\nBEFORE", b.slice(0, 3000), "\nAFTER", a.slice(0, 3000));
      }
      expect(afterX).toEqual(before);
      expect(stripeClient).not.toHaveBeenCalled();
    });

    it("PUT /modify-dates saves the real preview's split on the same club day", async () => {
      const previewed = await previewThroughRoute(SHORTENED);

      const response = await putAsOfficer(modifyDatesRoute.PUT, "modify-dates", {
        ...SHORTENED,
        settlementMethod: "credit",
        quotedFigures: previewed,
      });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await creditedCents()).toBe(FRESH_REDUCTION.creditOfferCents);
    });
  });

  describe("#5516: and so is the applied credit a credit-paid booking gets back", () => {
    /** Paid wholly with account credit: no cash to return, so the give-back is the whole split. */
    const PREVIEWED_GIVE_BACK: EditQuotedFigures = {
      ...PREVIEWED_REDUCTION,
      refundOfferCents: 0,
      creditOfferCents: 0,
      appliedCreditGiveBackCents: NIGHT_CENTS,
      quotedRefundRoute: "NONE",
    };

    beforeEach(async () => {
      await prisma.paymentTransaction.deleteMany({ where: { payment: { bookingId: BOOKING_ID } } });
      await prisma.payment.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.payment.create({
        data: {
          id: PAYMENT_ID,
          bookingId: BOOKING_ID,
          amountCents: 0,
          creditAppliedCents: PRICE_CENTS,
          source: "STRIPE",
          status: "SUCCEEDED",
        },
      });
      await prisma.memberCredit.create({
        data: {
          memberId: OWNER_ID,
          amountCents: -PRICE_CENTS,
          type: "BOOKING_APPLIED",
          appliedToBookingId: BOOKING_ID,
          description: "Applied at booking",
        },
      });
    });

    it("on the preview's club day, the previewed give-back is the save's own", async () => {
      await save(PREVIEW_DAY, PREVIEWED_GIVE_BACK, SHORTENED);

      expect((await theEdit()).changeFeeCents).toBe(0);
    });

    it("a day into a lower refund tier, a smaller give-back at the same price is refused and nothing is written", async () => {
      const before = await everythingASaveTouches();

      const refusal = await save(SAVE_DAY, PREVIEWED_GIVE_BACK, SHORTENED).then(
        () => null,
        (error: unknown) => error,
      );

      expect(refusal).toBeInstanceOf(quotedFigures.EditPriceChangedError);
      const fresh = (refusal as InstanceType<typeof quotedFigures.EditPriceChangedError>).figures;
      // Only the give-back moved, and it is what the real preview now quotes.
      expect(fresh).toEqual({ ...PREVIEWED_GIVE_BACK, appliedCreditGiveBackCents: fresh.appliedCreditGiveBackCents });
      expect(fresh.appliedCreditGiveBackCents).toBeLessThan(NIGHT_CENTS);
      expect(await previewThroughRoute(SHORTENED)).toEqual(fresh);
      expect(await everythingASaveTouches()).toEqual(before);
      expect(stripeClient).not.toHaveBeenCalled();
    });

    /** What is still applied once the repair lands: less than the night the preview gave back. */
    const APPLIED_AFTER_REPAIR = 2_000;

    /**
     * A Xero applied-credit repair landing after the door's figures read and
     * before the give-back's own read under the member's key. Written on the
     * edit's own transaction, at the give-back's door, so it lands in exactly
     * that window; the refusal rolls it back with everything else.
     */
    async function repairLandsBeforeTheGiveBack() {
      const memberCredit = await import("@/lib/member-credit");
      const giveBack = memberCredit.giveBackAppliedCredit;
      return vi.spyOn(memberCredit, "giveBackAppliedCredit").mockImplementationOnce(async (input, tx) => {
        await tx.memberCredit.create({
          data: {
            memberId: OWNER_ID,
            amountCents: PRICE_CENTS - APPLIED_AFTER_REPAIR,
            type: "BOOKING_APPLIED",
            appliedToBookingId: BOOKING_ID,
            description: "Xero applied-credit repair",
          },
        });
        return giveBack(input, tx);
      });
    }

    it("applied credit a repair moves after the figures are read is refused at the give-back's own read, and nothing is written", async () => {
      const before = await everythingASaveTouches();
      const repair = await repairLandsBeforeTheGiveBack();
      try {
        const refusal = await save(PREVIEW_DAY, PREVIEWED_GIVE_BACK, SHORTENED).then(
          () => null,
          (error: unknown) => error,
        );

        expect(repair).toHaveBeenCalledTimes(1);
        expect(refusal).toBeInstanceOf(quotedFigures.EditPriceChangedError);
        expect((refusal as InstanceType<typeof quotedFigures.EditPriceChangedError>).figures).toEqual({
          ...PREVIEWED_GIVE_BACK,
          appliedCreditGiveBackCents: APPLIED_AFTER_REPAIR,
        });
      } finally {
        repair.mockRestore();
      }
      expect(await everythingASaveTouches()).toEqual(before);
      expect(stripeClient).not.toHaveBeenCalled();
    });

    it("the date-only writer refuses the same way at the give-back's own read", async () => {
      const previewed = await previewThroughRoute(SHORTENED);
      const before = await everythingASaveTouches();
      const repair = await repairLandsBeforeTheGiveBack();
      const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");
      try {
        await expect(modifyBookingDates({
          bookingId: BOOKING_ID,
          actor: { id: OFFICER_ID, role: Role.ADMIN },
          input: { ...SHORTENED, quotedFigures: previewed },
          ipAddress: "127.0.0.1",
        })).rejects.toMatchObject({ code: "EDIT_PRICE_CHANGED" });
        expect(repair).toHaveBeenCalledTimes(1);
      } finally {
        repair.mockRestore();
      }
      expect(await everythingASaveTouches()).toEqual(before);
      expect(stripeClient).not.toHaveBeenCalled();
    });
  });

  describe("#5516: and so is an unpaid ask paid between the preview and the save", () => {
    const SHORTENED_FOR_CREDIT_AFTER_ASK = { ...SHORTENED, settlementMethod: "credit" as const };
    const ASK_TXN_ID = "race-4924-ask";
    const ASK_INTENT = "pi_race_4924_ask";
    const INCREASE_MOD_ID = "race-4924-increase";
    /** Shortening by a night while the night's own increase is still unpaid: the reduction only nets the ask off. */
    const PREVIEWED_AGAINST_ASK: EditQuotedFigures = {
      ...PREVIEWED_REDUCTION,
      unpaidAskOffsetCents: NIGHT_CENTS,
      refundOfferCents: 0,
      creditOfferCents: 0,
      quotedRefundRoute: "NONE",
    };
    /** Once the ask is paid, the same reduction is returned at the save day's 50% / 80% tier instead. */
    const FRESH_AFTER_PAYMENT: EditQuotedFigures = { ...FRESH_REDUCTION, unpaidAskOffsetCents: 0, quotedRefundRoute: "CARD" };

    /**
     * Card-paid for the first night; the second night's increase is an unpaid
     * card ask, as the minter wrote it, and the mirror derived from those rows.
     */
    beforeEach(async () => {
      await prisma.paymentTransaction.deleteMany({ where: { payment: { bookingId: BOOKING_ID } } });
      await prisma.payment.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.payment.create({
        data: {
          id: PAYMENT_ID,
          bookingId: BOOKING_ID,
          amountCents: NIGHT_CENTS,
          source: "STRIPE",
          status: "SUCCEEDED",
          stripeCustomerId: "cus_race_4924",
          stripePaymentIntentId: "pi_race_4924_primary",
          transactions: {
            create: {
              id: PRIMARY_ID,
              kind: "PRIMARY",
              source: "STRIPE",
              status: "SUCCEEDED",
              amountCents: NIGHT_CENTS,
              stripePaymentIntentId: "pi_race_4924_primary",
            },
          },
        },
      });
      await prisma.bookingModification.create({
        data: {
          id: INCREASE_MOD_ID,
          bookingId: BOOKING_ID,
          memberId: OWNER_ID,
          modificationType: "GUEST_ADD",
          previousData: {},
          newData: {},
          priceDiffCents: NIGHT_CENTS,
        },
      });
      await prisma.paymentTransaction.create({
        data: {
          id: ASK_TXN_ID,
          paymentId: PAYMENT_ID,
          kind: "ADDITIONAL",
          source: "STRIPE",
          status: "PENDING",
          amountCents: NIGHT_CENTS,
          stripePaymentIntentId: ASK_INTENT,
          reason: "guest_add_price_increase",
          hadIssuedXeroInvoice: false,
        },
      });
      const { reconcilePaymentAggregates } = await import("@/lib/payment-transactions");
      await reconcilePaymentAggregates({ paymentId: PAYMENT_ID });
    });

    /** The member pays the ask: its row captured and the mirror re-derived, as the capture writes them. */
    async function askIsPaid() {
      await prisma.paymentTransaction.update({ where: { id: ASK_TXN_ID }, data: { status: "SUCCEEDED" } });
      const { reconcilePaymentAggregates } = await import("@/lib/payment-transactions");
      await reconcilePaymentAggregates({ paymentId: PAYMENT_ID });
    }

    it("the real preview, read while the ask is unpaid, nets the reduction against it", async () => {
      expect(await previewThroughRoute(SHORTENED)).toEqual(PREVIEWED_AGAINST_ASK);
    });

    it("the ask paid before the save: the preview's figures are refused with the fresh split, and nothing is written", async () => {
      const previewed = await previewThroughRoute(SHORTENED);
      await askIsPaid();
      const before = await everythingASaveTouches();

      const refusal = await save(SAVE_DAY, previewed, SHORTENED_FOR_CREDIT_AFTER_ASK).then(
        () => null,
        (error: unknown) => error,
      );

      expect(refusal).toBeInstanceOf(quotedFigures.EditPriceChangedError);
      expect((refusal as InstanceType<typeof quotedFigures.EditPriceChangedError>).figures).toEqual(FRESH_AFTER_PAYMENT);
      expect(await everythingASaveTouches()).toEqual(before);
      expect(stripeClient).not.toHaveBeenCalled();
    });

    it("the date-only writer refuses the same way, and nothing is written", async () => {
      const previewed = await previewThroughRoute(SHORTENED);
      await askIsPaid();
      const before = await everythingASaveTouches();
      const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");

      await expect(modifyBookingDates({
        bookingId: BOOKING_ID,
        actor: { id: OFFICER_ID, role: Role.ADMIN },
        input: { ...SHORTENED_FOR_CREDIT_AFTER_ASK, quotedFigures: previewed },
        ipAddress: "127.0.0.1",
      })).rejects.toMatchObject({ code: "EDIT_PRICE_CHANGED", figures: FRESH_AFTER_PAYMENT });
      expect(await everythingASaveTouches()).toEqual(before);
      expect(stripeClient).not.toHaveBeenCalled();
    });
  });

  describe("PR #5634 review: and so is a dispute opened between the preview and the save", () => {
    const SHORTENED_FOR_CREDIT = { ...SHORTENED, settlementMethod: "credit" as const };
    const INTENT = "pi_race_4924_disputed";
    const DISPUTE_ID = "dp_race_4924";
    /** Card-paid, no dispute: the night back at the save day's 50% / 80% tier, to the card or as credit. */
    const PREVIEWED_ON_CARD: EditQuotedFigures = { ...FRESH_REDUCTION, quotedRefundRoute: "CARD" };
    /** The same amounts, now held for the treasurer: no account credit, whatever the member chose. */
    const FRESH_HELD: EditQuotedFigures = { ...PREVIEWED_ON_CARD, quotedRefundRoute: "HELD_FOR_DISPUTE" };

    beforeEach(async () => {
      await prisma.paymentTransaction.deleteMany({ where: { payment: { bookingId: BOOKING_ID } } });
      await prisma.payment.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.payment.create({
        data: {
          id: PAYMENT_ID,
          bookingId: BOOKING_ID,
          amountCents: PRICE_CENTS,
          source: "STRIPE",
          status: "SUCCEEDED",
          stripeCustomerId: "cus_race_4924",
          stripePaymentIntentId: INTENT,
          transactions: {
            create: {
              id: PRIMARY_ID,
              kind: "PRIMARY",
              source: "STRIPE",
              status: "SUCCEEDED",
              amountCents: PRICE_CENTS,
              stripePaymentIntentId: INTENT,
            },
          },
        },
      });
    });

    afterEach(async () => {
      await prisma.stripeDispute.deleteMany({ where: { stripeDisputeId: DISPUTE_ID } });
    });

    /** The chargeback webhook records an OPEN dispute on the card payment, as `INV-PAY-154` reads it. */
    async function disputeOpens(db: Pick<PrismaClient, "stripeDispute"> = prisma) {
      const opened = new Date("2026-06-30T22:00:00.000Z");
      await db.stripeDispute.create({
        data: {
          stripeDisputeId: DISPUTE_ID,
          stripeChargeId: "ch_race_4924",
          stripePaymentIntentId: INTENT,
          paymentTransactionId: PRIMARY_ID,
          paymentId: PAYMENT_ID,
          bookingId: BOOKING_ID,
          amountCents: PRICE_CENTS,
          currency: "nzd",
          reason: "fraudulent",
          status: "OPEN",
          stripeStatus: "needs_response",
          stripeCreatedAt: opened,
          lastEventCreatedAt: opened,
          stripeEventId: "evt_race_4924",
        },
      });
    }

    it("the real preview, read with no dispute, offers the card or account credit", async () => {
      expect(await previewThroughRoute(SHORTENED)).toEqual(PREVIEWED_ON_CARD);
    });

    it("the batch writer refuses the preview's figures once the dispute holds the money, and nothing is written", async () => {
      const previewed = await previewThroughRoute(SHORTENED);
      await disputeOpens();
      const before = await everythingASaveTouches();

      const refusal = await save(SAVE_DAY, previewed, SHORTENED_FOR_CREDIT).then(
        () => null,
        (error: unknown) => error,
      );

      expect(refusal).toBeInstanceOf(quotedFigures.EditPriceChangedError);
      expect((refusal as InstanceType<typeof quotedFigures.EditPriceChangedError>).figures).toEqual(FRESH_HELD);
      expect(await everythingASaveTouches()).toEqual(before);
      expect(stripeClient).not.toHaveBeenCalled();
    });

    it("the date-only writer refuses the same way, and nothing is written", async () => {
      const previewed = await previewThroughRoute(SHORTENED);
      await disputeOpens();
      const before = await everythingASaveTouches();
      const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");

      await expect(modifyBookingDates({
        bookingId: BOOKING_ID,
        actor: { id: OFFICER_ID, role: Role.ADMIN },
        input: { ...SHORTENED_FOR_CREDIT, quotedFigures: previewed },
        ipAddress: "127.0.0.1",
      })).rejects.toMatchObject({ code: "EDIT_PRICE_CHANGED", figures: FRESH_HELD });
      expect(await everythingASaveTouches()).toEqual(before);
      expect(stripeClient).not.toHaveBeenCalled();
    });

    /**
     * PR #5634 review, second round: the dispute webhook's insert takes no lock
     * the edit holds, so one that commits after the door's options read is seen
     * only by the settlement's own hold read (`editReductionDisputeHold`). Written
     * on the edit's own transaction, at that read, so it lands in exactly that
     * window; the refusal rolls it back with everything else.
     */
    async function disputeLandsBeforeTheSettlementsHoldRead() {
      const options = await import("@/lib/booking-modify-settlement-options");
      const read = options.editReductionDisputeHold;
      return vi.spyOn(options, "editReductionDisputeHold").mockImplementationOnce(async (db, booking) => {
        await disputeOpens(db as unknown as Pick<PrismaClient, "stripeDispute">);
        return read(db, booking);
      });
    }

    it("the batch writer refuses a dispute that lands after its options read, at the settlement's own read, and nothing is written", async () => {
      const previewed = await previewThroughRoute(SHORTENED);
      const before = await everythingASaveTouches();
      const lands = await disputeLandsBeforeTheSettlementsHoldRead();
      try {
        const refusal = await save(SAVE_DAY, previewed, SHORTENED_FOR_CREDIT).then(
          () => null,
          (error: unknown) => error,
        );

        expect(lands).toHaveBeenCalledTimes(1);
        expect(refusal).toBeInstanceOf(quotedFigures.EditPriceChangedError);
        expect((refusal as InstanceType<typeof quotedFigures.EditPriceChangedError>).figures).toEqual(FRESH_HELD);
      } finally {
        lands.mockRestore();
      }
      expect(await prisma.stripeDispute.count({ where: { stripeDisputeId: DISPUTE_ID } })).toBe(0);
      expect(await everythingASaveTouches()).toEqual(before);
      expect(stripeClient).not.toHaveBeenCalled();
    });

    it("the date-only writer refuses the same late dispute at the settlement's own read, and nothing is written", async () => {
      const previewed = await previewThroughRoute(SHORTENED);
      const before = await everythingASaveTouches();
      const lands = await disputeLandsBeforeTheSettlementsHoldRead();
      const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");
      try {
        await expect(modifyBookingDates({
          bookingId: BOOKING_ID,
          actor: { id: OFFICER_ID, role: Role.ADMIN },
          input: { ...SHORTENED_FOR_CREDIT, quotedFigures: previewed },
          ipAddress: "127.0.0.1",
        })).rejects.toMatchObject({ code: "EDIT_PRICE_CHANGED", figures: FRESH_HELD });
        expect(lands).toHaveBeenCalledTimes(1);
      } finally {
        lands.mockRestore();
      }
      expect(await prisma.stripeDispute.count({ where: { stripeDisputeId: DISPUTE_ID } })).toBe(0);
      expect(await everythingASaveTouches()).toEqual(before);
      expect(stripeClient).not.toHaveBeenCalled();
    });
  });

  it("the service, called with no preview as an officer's approval does, still prices afresh", async () => {
    await save(SAVE_DAY);

    expect((await theEdit()).changeFeeCents).toBe(FEE_CENTS);
  });
});

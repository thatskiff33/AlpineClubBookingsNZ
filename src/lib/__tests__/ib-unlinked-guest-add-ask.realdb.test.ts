/**
 * Real-PostgreSQL proof for #5529, the guest-add door of #5288 (`INV-PAY-163`):
 * a guest added to a PAID Internet Banking booking that account credit paid in
 * full, before its primary Xero invoice is linked, is asked for and billed by
 * raising the primary invoice now, with the applied credit allocated against
 * it. Before #5529 the door asked nobody: no card, no invoice, an email with no
 * payment request, and the census (`INV-PAY-047`) said `unasked`.
 *
 * THE EDIT IS THE REAL DOOR: `POST /api/bookings/[id]/guests`, under its real
 * locks and post-lock re-read. The invoice's provider leg is stood in for as
 * `ib-unlinked-fee-ask.realdb.test.ts` does: the create's own snapshot read and
 * line builder, then the real link save and gap check.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions
 * (#1881), which imports this file so CI reaches it; it cleans its own
 * uniquely-namespaced `race-5529-` fixtures and restores the module settings
 * it changes.
 */
import { Role, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { captureMail } from "@/lib/__tests__/support/captured-mail";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";

import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { raceSession } from "@/lib/__tests__/support/race-session-double";
import { realElapsedMs } from "@/lib/__tests__/helpers/clock";
import { BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME } from "@/lib/email/booking-change-payment-request-template";
import { memberMoneyTestContext } from "@/lib/__tests__/support/member-money-fixtures";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-5529";
const OWNER_ID = `${P}-owner`;
const OFFICER_ID = `${P}-officer`;
const LODGE_ID = `${P}-lodge`;
const SEASON_ID = `${P}-season`;
const BOOKING_ID = `${P}-booking`;
const GUEST_ID = `${P}-guest`;
const PAYMENT_ID = `${P}-payment`;
const PRIMARY_ID = `${P}-primary`;
const INVOICE_ID = `${P}-xero-invoice`;
const REFERENCE = "BOOKING-RACE5529";
const CHECK_IN = new Date("2026-07-10T00:00:00.000Z");
const NIGHT_2 = new Date("2026-07-11T00:00:00.000Z");
const CHECK_OUT = new Date("2026-07-12T00:00:00.000Z");
const NIGHT_CENTS = 5_000;
const PRICE_CENTS = 2 * NIGHT_CENTS;
/** The added guest's two nights, at the same rate. */
const GUEST_CENTS = 2 * NIGHT_CENTS;
/**
 * A change fee an earlier edit recorded and nobody asked for. It makes what the
 * new primary invoice shows as due differ from the added guest's price, so an
 * ask of `priceDiffCents` alone fails here, not only in the census source check.
 */
const EARLIER_FEE_CENTS = 1_500;
/** What the raised primary invoice shows as due: both guests and the fee, less the credit allocated. */
const DUE_CENTS = GUEST_CENTS + EARLIER_FEE_CENTS;
const IB_ASK = /An additional Internet Banking payment of \$100\.00 is required\./;
const BALANCE_ASK = /The amount now due on this booking is \$(\d+)\.(\d\d) by Internet Banking\. This replaces any earlier amount we asked for\./;

let prisma: PrismaClient;
let guestsRoute: typeof import("@/app/api/bookings/[id]/guests/route");
let confirmationSync: typeof import("@/lib/booking-ledger-confirmation-sync");
let ledgerAsk: typeof import("@/lib/additional-payment-ask");
let snapshot: typeof import("@/lib/xero-primary-invoice-read");
let primaryLines: typeof import("@/lib/xero-primary-invoice-lines");
let gap: typeof import("@/lib/xero-primary-invoice-fee-gap");
let paymentState: typeof import("@/lib/booking-payment-state");
let lineItems: typeof import("@/lib/xero-modification-line-items");
let mappings: typeof import("@/lib/xero-mappings");
let taxRendering: typeof import("@/lib/xero-tax-rendering");
let appliedCreditState: typeof import("@/lib/xero-applied-credit-ledger-state");
const pendingXeroWork: Promise<unknown>[] = [];
let restoreXeroQueue: (() => void) | undefined;
let priorModules: { xeroIntegration: boolean } | null | undefined;

async function modificationIds(): Promise<string[]> {
  const rows = await prisma.bookingModification.findMany({ where: { bookingId: BOOKING_ID }, select: { id: true } });
  return rows.map((row) => row.id);
}

async function drainXeroWork(): Promise<void> {
  while (pendingXeroWork.length > 0) await Promise.allSettled(pendingXeroWork.splice(0));
}

async function clean(): Promise<void> {
  await drainXeroWork();
  const localIds = [BOOKING_ID, PAYMENT_ID, ...(await modificationIds())];
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: localIds } } });
  await prisma.xeroObjectLink.deleteMany({ where: { OR: [{ localId: { in: localIds } }, { xeroObjectId: INVOICE_ID }] } });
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

async function setXeroModule(on: boolean): Promise<void> {
  await prisma.clubModuleSettings.upsert({
    where: { id: "default" },
    create: { id: "default", xeroIntegration: on },
    update: { xeroIntegration: on },
    select: { id: true },
  });
}

/**
 * The #5529 shape: a PAID Internet Banking booking whose whole price account
 * credit settled, nothing captured, no primary invoice linked yet - one guest,
 * two nights, the credit on the ledger as the settle posted it - plus an
 * earlier edit's recorded fee, owed but not yet asked for.
 */
async function seed(bankCashCents = 0, changeFeeCents = EARLIER_FEE_CENTS): Promise<void> {
  const creditCents = PRICE_CENTS - bankCashCents;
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
      firstName: "Credit",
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
      amountCents: bankCashCents,
      creditAppliedCents: creditCents,
      source: "INTERNET_BANKING",
      status: "SUCCEEDED",
      reference: REFERENCE,
      changeFeeCents,
      internetBankingHoldSlots: false,
      transactions: {
        create: {
          id: PRIMARY_ID,
          kind: "PRIMARY",
          source: "INTERNET_BANKING",
          amountCents: bankCashCents,
          status: "SUCCEEDED",
          reference: REFERENCE,
          reason: "internet_banking_booking_payment",
        },
      },
    },
  });
  await prisma.memberCredit.create({
    data: { memberId: OWNER_ID, amountCents: -creditCents, type: "BOOKING_APPLIED", appliedToBookingId: BOOKING_ID, description: "Applied at booking" },
  });
  await prisma.$transaction((tx) =>
    confirmationSync.postStoredBookingConfirmationLedgerLines(tx, BOOKING_ID, memberMoneyTestContext()),
  );
}

/** The invoice job's link, as the create saves it: on the payment, its PRIMARY row, and the active link. */
async function linkInvoice(): Promise<void> {
  await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { xeroInvoiceId: INVOICE_ID, xeroInvoiceNumber: "INV-5529" } });
  await prisma.paymentTransaction.update({ where: { id: PRIMARY_ID }, data: { xeroInvoiceId: INVOICE_ID, xeroInvoiceNumber: "INV-5529" } });
  await prisma.xeroObjectLink.create({
    data: { localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "INVOICE", xeroObjectId: INVOICE_ID, role: "PRIMARY_INVOICE", active: true },
  });
}

/** An officer adds one paying non-member guest for the whole stay, through the real route; the member is emailed unless `silent`. */
async function addPayingGuest({ silent = false } = {}): Promise<{ additionalAmountCents: number; priceDiffCents: number }> {
  const { NextRequest } = await import("next/server");
  raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: ["ADMIN"], canLogin: true } };
  try {
    const response = await guestsRoute.POST(
      new NextRequest(`http://localhost/api/bookings/${BOOKING_ID}/guests`, {
        method: "POST",
        body: JSON.stringify({ guests: [{ firstName: "Late", lastName: "Friend", ageTier: "ADULT", isMember: false }], ...(silent ? { notifyMember: false } : {}) }),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: BOOKING_ID }) },
    );
    const json = await response.json();
    expect(response.status, JSON.stringify(json)).toBe(200);
    expect(json.priceDiffCents).toBe(GUEST_CENTS);
    await drainXeroWork();
    return json;
  } finally {
    raceSession.current = null;
  }
}

async function primaryInvoiceOps() {
  return prisma.xeroSyncOperation.findMany({
    where: { localModel: "Payment", localId: PAYMENT_ID, entityType: "INVOICE", operationType: "CREATE" },
    select: { id: true, status: true, invoiceEmailDelivery: true },
  });
}

async function allocationOps() {
  return prisma.xeroSyncOperation.findMany({
    where: { localModel: "Payment", localId: PAYMENT_ID, entityType: "ALLOCATION" },
    select: { status: true },
  });
}

async function supplementaryInvoiceOps() {
  return prisma.xeroSyncOperation.findMany({
    where: { localModel: "BookingModification", localId: { in: await modificationIds() }, queueType: "SUPPLEMENTARY_INVOICE" },
    select: { localId: true, status: true, requestPayload: true },
  });
}

/**
 * The booking's newest email of one template, once the door's unawaited send has
 * written it. Polled by hand, not with `vi.waitFor`, for the reason
 * `ib-unlinked-fee-ask.realdb.test.ts` gives: the faked `Date` would advance
 * the frozen clock later suites in this process read.
 */
async function emailHtml(templateName: string): Promise<string> {
  const started = process.hrtime.bigint();
  for (;;) {
    const row = await prisma.emailLog.findFirst({
      where: { bookingId: BOOKING_ID, templateName },
      orderBy: { createdAt: "desc" },
      select: { htmlBody: true, bookingRetryHtmlBody: true },
    });
    if (row) return row.bookingRetryHtmlBody ?? row.htmlBody ?? "";
    if (realElapsedMs(started) > 10_000) throw new Error(`no ${templateName} email yet`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const modifiedEmailHtml = () => emailHtml("booking-modified");

/** What the booking-changed email asks the member to pay as the amount now due, in cents; null when it asks none. */
async function emailAskedCents(): Promise<number | null> {
  const asked = BALANCE_ASK.exec(await modifiedEmailHtml());
  return asked ? Number(asked[1]) * 100 + Number(asked[2]) : null;
}

/** `INV-PAY-047`'s typed census and its SQL twin, for this booking. */
async function censusVerdicts() {
  const census = await import("@/lib/booking-ledger-census");
  const typed = (await census.loadBookingLedgerCensus()).find((row) => row.bookingId === BOOKING_ID);
  const raw = (await prisma.$queryRawUnsafe<Array<{ bookingId: string; residualCents: number; billedInXero: boolean }>>(
    ledgerAsk.bookingLedgerCensusSql(),
  )).find((row) => row.bookingId === BOOKING_ID);
  return { typed, raw };
}

/** The primary invoice as the create builds it now: its own snapshot read and line builder. */
async function buildPrimaryInvoiceAsTheCreateDoes() {
  const { booking: read, markedModificationIdsAtBuild } = await snapshot.readBookingForPrimaryInvoice(BOOKING_ID);
  const booking = read!;
  const built = primaryLines.buildPrimaryInvoiceLines({
    guests: booking.guests.map((guest) => ({
      firstName: guest.firstName,
      lastName: guest.lastName,
      ageTier: guest.ageTier,
      isMember: guest.isMember,
      priceCents: guest.priceCents,
      nights: guest.nights.map((night) => ({ stayDate: night.stayDate, priceCents: night.priceCents })),
    })),
    checkIn: booking.checkIn,
    checkOut: booking.checkOut,
    nights: Math.round((booking.checkOut.getTime() - booking.checkIn.getTime()) / 86_400_000),
    hutFeeMapping: { code: "200", itemCode: null, codeExplicitlyConfigured: false },
    hutFeeItemCodeMap: await mappings.getHutFeeItemCodeMap(),
    seasonType: "WINTER",
    promo: { aggregateCents: 0, redemptions: [], adjustmentRows: [], firstGuest: null },
    changeFeeCents: paymentState.recordedChangeFeeCents(booking.payment),
    taxRendering: taxRendering.BASELINE_XERO_TAX_RENDERING,
  });
  return { booking, built, markedModificationIdsAtBuild, lineTotalCents: lineItems.invoiceLineItemsTotalCents(built.lines) };
}

(RUN ? describe : describe.skip)("#5529: a guest added to an unlinked credit-paid Internet Banking booking is asked for, on PostgreSQL", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "IB unlinked guest-add ask");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
    guestsRoute = await import("@/app/api/bookings/[id]/guests/route");
    confirmationSync = await import("@/lib/booking-ledger-confirmation-sync");
    ledgerAsk = await import("@/lib/additional-payment-ask");
    snapshot = await import("@/lib/xero-primary-invoice-read");
    primaryLines = await import("@/lib/xero-primary-invoice-lines");
    gap = await import("@/lib/xero-primary-invoice-fee-gap");
    paymentState = await import("@/lib/booking-payment-state");
    lineItems = await import("@/lib/xero-modification-line-items");
    mappings = await import("@/lib/xero-mappings");
    taxRendering = await import("@/lib/xero-tax-rendering");
    appliedCreditState = await import("@/lib/xero-applied-credit-ledger-state");
    const editSettlement = await import("@/lib/xero-booking-edit-settlement");
    const queue = editSettlement.queueXeroBookingEditSettlement;
    // Pass-through: the harness imports every suite into one process.
    const spy = vi.spyOn(editSettlement, "queueXeroBookingEditSettlement").mockImplementation((input) => {
      const pending = queue(input);
      if (input.bookingId === BOOKING_ID) pendingXeroWork.push(pending);
      return pending;
    });
    restoreXeroQueue = () => spy.mockRestore();

    priorModules = await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true } });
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
        data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName, lastName: "Proof", ageTier: "ADULT", canLogin: true, role },
      });
    }
    await prisma.memberAccessRole.create({ data: { memberId: OFFICER_ID, role: "ADMIN" } });
    await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 5529 Lodge", slug: P } });
    await prisma.lodgeSettings.create({ data: { id: LODGE_ID, lodgeId: LODGE_ID, capacity: 10 } });
    await prisma.cancellationPolicy.create({ data: { lodgeId: LODGE_ID, daysBeforeStay: 0, refundPercentage: 50, creditRefundPercentage: 80 } });
    const nonMember = await prisma.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
    await prisma.season.create({
      data: {
        id: SEASON_ID,
        name: "Race 5529 winter",
        type: "WINTER",
        startDate: new Date("2026-07-01T00:00:00.000Z"),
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
    await setXeroModule(true);
    await seed();
  });

  afterAll(async () => {
    try {
      if (!prisma) return;
      await clean();
      if (priorModules) await prisma.clubModuleSettings.update({ where: { id: "default" }, data: priorModules, select: { id: true } });
      else if (priorModules === null) await prisma.clubModuleSettings.deleteMany({ where: { id: "default" } });
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON_ID } });
      await prisma.season.deleteMany({ where: { id: SEASON_ID } });
      await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
      await prisma.member.deleteMany({ where: { id: { in: [OWNER_ID, OFFICER_ID] } } });
    } finally {
      restoreXeroQueue?.();
    }
  });

  it("asks for what the new primary invoice shows as due, raises it unemailed with the credit allocated, and the census says billed in Xero", async () => {
    const json = await addPayingGuest();

    // $200 of nights and the $15 fee on the invoice, the $100 of credit allocated
    // against it: $115 is due - not the added guest's $100.
    const { lineTotalCents } = await buildPrimaryInvoiceAsTheCreateDoes();
    expect(lineTotalCents).toBe(PRICE_CENTS + GUEST_CENTS + EARLIER_FEE_CENTS);
    // The queued allocation carries no amount: its job allocates this figure, the
    // credit applied and not yet allocated, when it runs against the invoice.
    const allocatedCreditCents = await appliedCreditState.unallocatedAppliedCents(BOOKING_ID);
    expect(allocatedCreditCents).toBe(PRICE_CENTS);
    expect(lineTotalCents - allocatedCreditCents).toBe(DUE_CENTS);
    expect(DUE_CENTS).not.toBe(json.priceDiffCents);
    expect(json.additionalAmountCents).toBe(DUE_CENTS);
    const html = await modifiedEmailHtml();
    expect(html).not.toContain("An additional Internet Banking payment");
    expect(await emailAskedCents()).toBe(DUE_CENTS);
    expect(html).toContain(`Payment reference: ${REFERENCE}.`);

    expect(await primaryInvoiceOps()).toEqual([expect.objectContaining({ status: "PENDING", invoiceEmailDelivery: "ASKED_BY_EDIT" })]);
    expect(await allocationOps()).toEqual([{ status: "PENDING" }]);
    expect(await supplementaryInvoiceOps()).toEqual([]);
    const { typed, raw } = await censusVerdicts();
    expect(typed).toMatchObject({ residualCents: DUE_CENTS, verdict: "billedInXero" });
    expect(raw).toMatchObject({ residualCents: DUE_CENTS, billedInXero: true });
  }, 60_000);

  it("ALP-1069: an add saved without emailing sends one payment request for the same $115, no Booking Modified, and leaves the invoice unemailed (INV-LOCKOUT-073)", async () => {
    const mail = await captureMail();
    try {
      await addPayingGuest({ silent: true });
      await emailHtml(BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME);
    } finally {
      await mail.restore();
    }

    expect(mail.sent).toHaveLength(1);
    const [{ html }] = mail.sent;
    const asked = BALANCE_ASK.exec(html);
    expect(asked && Number(asked[1]) * 100 + Number(asked[2])).toBe(DUE_CENTS);
    expect(html).toContain(`Payment reference: ${REFERENCE}.`);
    expect(await prisma.emailLog.findMany({ where: { bookingId: BOOKING_ID }, select: { templateName: true, status: true } }))
      .toEqual([{ templateName: BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME, status: "SENT" }]);
    expect(await primaryInvoiceOps()).toEqual([expect.objectContaining({ status: "PENDING", invoiceEmailDelivery: "ASKED_BY_EDIT" })]);
    expect(await supplementaryInvoiceOps()).toEqual([]);
  }, 60_000);

  it("the primary invoice raised later bills the added guest once, and its gap check queues nothing", async () => {
    await addPayingGuest();
    const [operation] = await primaryInvoiceOps();

    const { booking, built, markedModificationIdsAtBuild, lineTotalCents } = await buildPrimaryInvoiceAsTheCreateDoes();
    expect(lineTotalCents).toBe(PRICE_CENTS + GUEST_CENTS + EARLIER_FEE_CENTS);
    const atLink = await gap.persistPrimaryInvoiceLink({
      operationId: operation.id,
      paymentId: PAYMENT_ID,
      xeroInvoiceNumber: "INV-5529",
      billed: gap.primaryInvoiceBilledFee(INVOICE_ID, built.lines),
      built: {
        worthCents: paymentState.bookingWorthCents({ finalPriceCents: booking.finalPriceCents, changeFeeCents: booking.payment!.changeFeeCents }),
        lineTotalCents,
        markedModificationIdsAtBuild,
      },
      primaryInvoiceCashCents: 0,
      primaryInvoiceAttemptedCashCents: 0,
    });
    if (!atLink) throw new Error("expected the first save of this link");
    expect(await gap.queuePrimaryInvoiceWorthGap({ bookingId: BOOKING_ID, atLink })).toMatchObject({ gapCents: 0, queueOperationId: null });
    expect(await supplementaryInvoiceOps()).toEqual([]);
    expect((await censusVerdicts()).typed).toMatchObject({ verdict: "billedInXero" });
  }, 60_000);

  it("a booking whose primary invoice is linked is billed on a supplementary invoice, as before", async () => {
    // No earlier fee here: the supplementary invoice bills only this add either way.
    await clean();
    await seed(0, 0);
    await linkInvoice();

    const json = await addPayingGuest();

    expect(json.additionalAmountCents).toBe(GUEST_CENTS);
    const html = await modifiedEmailHtml();
    expect(html).toMatch(IB_ASK);
    expect(html).not.toContain("This replaces any earlier amount");
    expect(await primaryInvoiceOps()).toEqual([]);
    const supplementary = await supplementaryInvoiceOps();
    expect(supplementary).toHaveLength(1);
    expect(supplementary[0].requestPayload).toMatchObject({ priceDiffCents: GUEST_CENTS, changeFeeCents: 0 });
  }, 60_000);

  it("with the Xero module off the member is still asked, and nothing is queued for Xero", async () => {
    await setXeroModule(false);

    await addPayingGuest();

    expect(await emailAskedCents()).toBe(DUE_CENTS);
    expect(await modifiedEmailHtml()).toContain(`Payment reference: ${REFERENCE}.`);
    expect(await primaryInvoiceOps()).toEqual([]);
    expect(await allocationOps()).toEqual([]);
    expect(await supplementaryInvoiceOps()).toEqual([]);
  }, 60_000);

  it("MUTATION: a booking with bank cash recorded is left to the treasurer: no ask, no invoice, and the census still says unasked", async () => {
    await clean();
    await seed(4_000);

    const json = await addPayingGuest();

    expect(json.additionalAmountCents).toBe(0);
    expect(await emailAskedCents()).toBeNull();
    expect(await primaryInvoiceOps()).toEqual([]);
    expect(await allocationOps()).toEqual([]);
    expect(await supplementaryInvoiceOps()).toEqual([]);
    expect((await censusVerdicts()).typed).toMatchObject({ residualCents: DUE_CENTS, verdict: "unasked" });
  }, 60_000);
});

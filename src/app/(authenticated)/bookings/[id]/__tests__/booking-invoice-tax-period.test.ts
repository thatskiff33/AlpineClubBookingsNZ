import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #5291: with Xero off, a booking whose tax anchor falls in a GST-registered
 * period the club recorded gets the "Tax invoice"; every other booking gets the
 * plain "Invoice". This runs the offer's real reads — `resolveAnchoredClubTax`
 * over `loadClubTaxSchedule` and `readBookingTaxAnchorInstant`, the GST number
 * and the journal's charge legs — against a prisma double, so the anchor (when the booking was made; a group place's
 * organiser's booking) and the recorded/baseline distinction are main's own.
 */
const mocks = vi.hoisted(() => ({ booking: vi.fn(), periods: vi.fn(), gstNumber: vi.fn(), event: vi.fn(), legs: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    booking: { findUnique: mocks.booking },
    clubTaxSettings: { findMany: mocks.periods },
    clubGstNumberSettings: { findUnique: mocks.gstNumber },
    memberMoneyEvent: { findUnique: mocks.event },
    memberMoneyLine: { findMany: mocks.legs },
  },
}));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: vi.fn(async () => "Pacific/Auckland") }));
vi.mock("@/lib/xero-api-client", () => ({ callXeroApi: vi.fn(), getAuthenticatedXeroClient: vi.fn() }));
vi.mock("@/lib/xero-token-store", () => ({ isXeroConnected: vi.fn() }));
vi.mock("@/lib/booking-supplementary-invoice-identities", () => ({
  bookingHasAnySupplementaryInvoiceEvidence: vi.fn(async () => false),
}));
vi.mock("../_lib/load-booking-detail", () => ({ loadBookingDetail: vi.fn() }));
vi.mock("@/lib/module-settings", () => ({ loadEffectiveModuleFlagsStrict: vi.fn() }));
vi.mock("@/lib/audit", () => ({ createAuditLog: vi.fn() }));
vi.mock("@/lib/booking-credit-notes", () => ({ readBookingCreditNotes: vi.fn(async () => []) }));
vi.mock("@/lib/club-identity-settings", () => ({ getClubIdentity: vi.fn() }));

import { BookingInvoiceSettingsUnavailableError, resolveBookingInvoiceOffer } from "../_lib/booking-invoice-download";

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const booking = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "ckbooking1234567",
    memberId: "owner-1",
    member: { id: "owner-1", firstName: "Ada", lastName: "Owner" },
    organisationId: null,
    organisation: null,
    status: "CONFIRMED",
    organiserSettled: false,
    parentBookingId: null,
    checkIn: day("2026-08-03"),
    checkOut: day("2026-08-04"),
    finalPriceCents: 10_000,
    promoAdjustmentCents: 0,
    promoRedemptions: [],
    groupBookingAsOrganiser: null,
    guests: [{ firstName: "Ada", lastName: "Owner", ageTier: "ADULT", isMember: true, priceCents: 10_000, nights: [{ stayDate: day("2026-08-03"), priceCents: 10_000 }] }],
    modifications: [],
    payment: { id: "payment-1", source: "STRIPE", xeroInvoiceId: null, xeroInvoiceNumber: null, transactions: [] },
    ...overrides,
  }) as never;

const OWNER = { canSeeOwnerCredit: true, nonOwnerAdminViewer: false };
const offer = (b = booking()) => resolveBookingInvoiceOffer({ booking: b, viewer: OWNER, modules: { xeroIntegration: false } });
const GENERATED = { kind: "GENERATED", notYetApproved: false, taxInvoice: null };
const TAX_INVOICE = { kind: "GENERATED", notYetApproved: false, taxInvoice: { gstNumber: "12-345-678", gstCents: 1_304 } };
const askClub = (reason: string) => ({ kind: "ASK_CLUB", staffViewer: false, reason });
/** The booking's posted charge: $100.00, of which the journal recorded $13.04 as GST. */
const CHARGE = {
  account: "BOOKING_REVENUE", chargeIdentity: "booking:ckbooking1234567:charge", side: "CREDIT", amountCents: 8_696,
  grossCents: 10_000, netCents: 8_696, taxCents: 1_304, taxCode: "GST_INCLUSIVE_1500BP", bookingId: "ckbooking1234567", lodgeId: "lodge-1",
};

const row = (id: string, effectiveFrom: string, registered: boolean) => ({
  id,
  gstRegistered: registered,
  taxRateBasisPoints: registered ? 1500 : 0,
  xeroTaxType: registered ? "OUTPUT2" : null,
  effectiveFrom: day(effectiveFrom),
  returnFrequency: null,
  accountingBasis: null,
});
/** The club records registration from 1 Sep 2026 (NZST), and records it ends from 1 Oct 2026 (NZDT). */
const REGISTERED_FROM_SEP = row("registered", "2026-09-01", true);
const DEREGISTERED_FROM_OCT = row("deregistered", "2026-10-01", false);
/** Either side of NZ midnight on each change date. */
const BEFORE_SEP = new Date("2026-08-31T11:30:00.000Z");
const AFTER_SEP = new Date("2026-08-31T12:30:00.000Z");
const BEFORE_OCT = new Date("2026-09-30T10:30:00.000Z");
const AFTER_OCT = new Date("2026-09-30T11:30:00.000Z");

const madeAt = (createdAt: Date, organiserCreatedAt?: Date) =>
  mocks.booking.mockResolvedValue({ createdAt, parentBooking: organiserCreatedAt ? { createdAt: organiserCreatedAt } : null });

describe("the generated invoice's offer reads the tax period at the booking's anchor (#5066, 20 Nov 2026)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.periods.mockResolvedValue([]);
    mocks.gstNumber.mockResolvedValue({ gstNumber: "12-345-678" });
    mocks.event.mockResolvedValue({ id: "event-1" });
    mocks.legs.mockResolvedValue([CHARGE]);
  });

  it("offers the Invoice to a club that never recorded a status, though the code baseline is registered", async () => {
    madeAt(AFTER_OCT);
    expect(await offer()).toEqual(GENERATED);
    expect(mocks.booking).toHaveBeenCalledWith({
      where: { id: "ckbooking1234567" },
      select: { createdAt: true, parentBooking: { select: { createdAt: true } } },
    });
  });

  it("offers the Invoice in a period the club recorded as not registered", async () => {
    mocks.periods.mockResolvedValue([row("default", "2010-10-01", false)]);
    madeAt(AFTER_OCT);
    expect(await offer()).toEqual(GENERATED);
  });

  it("offers a Tax invoice in a recorded registered period, a stored baseline included", async () => {
    mocks.periods.mockResolvedValue([REGISTERED_FROM_SEP]);
    madeAt(AFTER_SEP);
    expect(await offer()).toEqual(TAX_INVOICE);
    mocks.periods.mockResolvedValue([row("default", "2010-10-01", true)]);
    expect(await offer()).toEqual(TAX_INVOICE);
  });

  it("a booking made before a recorded registration keeps the baseline it was made under: the Invoice", async () => {
    mocks.periods.mockResolvedValue([REGISTERED_FROM_SEP]);
    madeAt(BEFORE_SEP);
    expect(await offer()).toEqual(GENERATED);
    madeAt(AFTER_SEP);
    expect(await offer()).toEqual(TAX_INVOICE);
  });

  it("a booking made before a recorded deregistration keeps the registered period it was made under: the Tax invoice", async () => {
    mocks.periods.mockResolvedValue([REGISTERED_FROM_SEP, DEREGISTERED_FROM_OCT]);
    madeAt(BEFORE_OCT);
    expect(await offer()).toEqual(TAX_INVOICE);
    madeAt(AFTER_OCT);
    expect(await offer()).toEqual(GENERATED);
  });

  it("a group place takes its organiser's booking's anchor, in both directions", async () => {
    mocks.periods.mockResolvedValue([REGISTERED_FROM_SEP, DEREGISTERED_FROM_OCT]);
    const place = booking({ parentBookingId: "organiser-booking" });
    madeAt(AFTER_OCT, BEFORE_OCT);
    expect(await offer(place)).toEqual(TAX_INVOICE);
    madeAt(BEFORE_OCT, AFTER_OCT);
    expect(await offer(place)).toEqual(GENERATED);
  });

  it("asks the club in a registered period with no GST number, no charge posted or another amount charged (#5291)", async () => {
    mocks.periods.mockResolvedValue([REGISTERED_FROM_SEP]);
    madeAt(AFTER_SEP);
    for (const row of [null, { gstNumber: null }]) {
      mocks.gstNumber.mockResolvedValueOnce(row);
      expect(await offer()).toEqual(askClub("GST_NUMBER_MISSING"));
    }
    mocks.event.mockResolvedValueOnce(null);
    expect(await offer()).toEqual(askClub("GST_NOT_RECORDED"));
    expect(mocks.event).toHaveBeenCalledWith({ where: { eventKey: "booking-charge:ckbooking1234567" }, select: { id: true } });
    mocks.legs.mockResolvedValueOnce([{ ...CHARGE, grossCents: 9_999 }]);
    expect(await offer()).toEqual(askClub("GST_DIFFERS"));
    mocks.legs.mockResolvedValueOnce([{ ...CHARGE, taxCode: null }]);
    expect(await offer()).toEqual(askClub("GST_DIFFERS"));
    for (const read of [mocks.gstNumber, mocks.event, mocks.legs]) {
      read.mockRejectedValueOnce(new Error("database is down"));
      await expect(offer()).rejects.toBeInstanceOf(BookingInvoiceSettingsUnavailableError);
    }
  });

  it("refuses, never generating, when the schedule or the anchor cannot be read", async () => {
    madeAt(AFTER_OCT);
    mocks.periods.mockRejectedValueOnce(new Error("database is down"));
    await expect(offer()).rejects.toBeInstanceOf(BookingInvoiceSettingsUnavailableError);
    // A schedule the reader refuses as a defect: a later period on or before the baseline.
    mocks.periods.mockResolvedValueOnce([row("default", "2026-09-01", false), row("early", "2026-08-01", true)]);
    await expect(offer()).rejects.toBeInstanceOf(BookingInvoiceSettingsUnavailableError);
    // A date the schedule does not cover.
    mocks.periods.mockResolvedValueOnce([row("default", "2026-12-01", false)]);
    await expect(offer()).rejects.toBeInstanceOf(BookingInvoiceSettingsUnavailableError);
    mocks.booking.mockRejectedValueOnce(new Error("database is down"));
    await expect(offer()).rejects.toBeInstanceOf(BookingInvoiceSettingsUnavailableError);
  });
});

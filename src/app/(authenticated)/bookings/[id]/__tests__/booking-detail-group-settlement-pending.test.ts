/*
  #3642 (`INV-PAY-105`) — the organiser's page renders a settlement that is
  waiting on its emailed Internet Banking invoice as PENDING, from the server,
  on every load. The card used to hold that state only in memory, so a reload
  offered the Card / Internet Banking picker again over an invoice already sent.
  The decision is the projection's: the reference is handed to the card only
  while the settlement is bound to its invoice.
*/
import { describe, expect, it, vi } from "vitest";

import type { FeatureFlags } from "@/config/schema";
import { storedXeroInvoiceSendOutcome, type XeroInvoiceSendOutcome } from "@/lib/xero-booking-invoice-outcome";
import { sanitizeForJson } from "@/lib/xero-sync";
import { resolveBookingDetailLinkedParty } from "../_lib/booking-detail-linked-party";
import type { BookingDetailRecord } from "../_lib/load-booking-detail";
import type { BookingDetailViewer } from "../_lib/booking-detail-viewer";
import type { BookingDetailEditAccess } from "../_lib/booking-detail-edit-access";

// `xero-sync` is imported for `sanitizeForJson` alone, the real one; nothing here touches the database.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

function organiserGroup(
  settlement: Record<string, unknown> | null,
  groupSettlementInvoiceCreate: { status: string; responsePayload: unknown } | null = null,
  joins: Record<string, unknown>[] = []
) {
  const record = {
    checkIn: new Date("2026-08-10T00:00:00.000Z"),
    checkOut: new Date("2026-08-11T00:00:00.000Z"),
    status: "PAID",
    parentBooking: null,
    parentBookingId: null,
    cancelIfGuestsBumped: false,
    hasNonMembers: false,
    linkedBookings: [],
    groupBookingAsOrganiser: {
      id: "abcd1234-group",
      joinCode: "ABC123",
      status: "OPEN",
      paymentMode: "ORGANISER_PAYS",
      joinDeadline: null,
      maxJoiners: null,
      settlement,
      joins,
    },
    groupSettlementInvoiceCreate,
  } as unknown as BookingDetailRecord;
  return resolveBookingDetailLinkedParty({
    booking: record,
    modules: { groupBookings: true } as unknown as FeatureFlags,
    viewer: {
      canManageBooking: true,
      isBookingOwner: true,
      canSeeAdminTools: false,
    } as unknown as BookingDetailViewer,
    access: { isDeleted: false } as unknown as BookingDetailEditAccess,
  }).organiserGroupState!;
}

const organiserSettlement = (...args: Parameters<typeof organiserGroup>) => organiserGroup(...args).settlement;

// ALP-1276 (`INV-MOD-013`): the card adds up PAYMENT_PENDING joiners as what the
// organiser would pay, and the settlement leaves out one whose review is open.
describe("a joiner whose review is still open", () => {
  const join = (adminReviewStatus: string) => ({
    id: "join-1",
    isMember: true,
    joinerMember: { firstName: "Kiri", lastName: "Tane" },
    booking: {
      status: "PAYMENT_PENDING",
      requiresAdminReview: true,
      adminReviewStatus,
      finalPriceCents: 9000,
      organiserSettled: true,
      guests: [],
      promoRedemption: null,
      nightAdjustments: [],
    },
  });

  it.each([
    ["PENDING", "AWAITING_REVIEW"],
    ["APPROVED", "PAYMENT_PENDING"],
  ])("with the review %s reads %s on the organiser's card", (adminReviewStatus, status) => {
    expect(organiserGroup(null, null, [join(adminReviewStatus)]).joiners).toMatchObject([{ status }]);
  });
});

describe("the organiser's pending Internet Banking settlement (#3642)", () => {
  it("hands the card the bank-transfer reference while the invoice is outstanding", () => {
    expect(
      organiserSettlement({
        status: "PENDING",
        source: "INTERNET_BANKING",
        amountCents: 60000,
        paidAt: null,
      })
    ).toMatchObject({ amountCents: 60000, internetBankingReference: "GROUP-ABCD1234" });
  });

  it.each([
    ["a card settlement", { status: "PENDING", source: "STRIPE" }],
    ["a settlement the reaper released", { status: "FAILED", source: "INTERNET_BANKING" }],
    ["a paid settlement", { status: "SUCCEEDED", source: "INTERNET_BANKING" }],
  ])("hands it no reference for %s", (_label, fields) => {
    expect(
      organiserSettlement({ ...fields, amountCents: 60000, paidAt: null })
    ).toMatchObject({ internetBankingReference: null });
  });
});

// #3642 (review nit): the card says "Invoice emailed" only once it was.
describe("where the organiser's outstanding invoice has got to (#3642)", () => {
  const bound = { status: "PENDING", source: "INTERNET_BANKING", amountCents: 60000, paidAt: null };
  /** The create row's payload as the group settlement writer composes it and the row STORES it (#5420). */
  const storedCreate = (send: Partial<XeroInvoiceSendOutcome>) =>
    sanitizeForJson({
      invoice: { invoices: [{ invoiceID: "inv-1" }] },
      deferredInvoiceSend: null,
      ...storedXeroInvoiceSendOutcome({ accepted: false, response: null, error: null, withheldByNoEmails: false, withheldForEnvironment: false, ...send }),
    });

  it.each([
    ["being prepared: no invoice yet, its create still queued", { xeroInvoiceId: null }, { status: "PENDING", responsePayload: null }, "preparing"],
    ["failed: no invoice, and its create failed", { xeroInvoiceId: null }, { status: "FAILED", responsePayload: null }, "failed"],
    ["emailed: raised and Xero accepted the email", { xeroInvoiceId: "inv-1" }, { status: "SUCCEEDED", responsePayload: storedCreate({ accepted: true, response: { sent: true } }) }, "emailed"],
    ["raised: the organiser's No emails switch withheld it", { xeroInvoiceId: "inv-1" }, { status: "SUCCEEDED", responsePayload: storedCreate({ withheldByNoEmails: true }) }, "raised"],
    ["raised: a copy environment withheld it", { xeroInvoiceId: "inv-1" }, { status: "SUCCEEDED", responsePayload: storedCreate({ withheldForEnvironment: true }) }, "raised"],
    ["raised: the email failed", { xeroInvoiceId: "inv-1" }, { status: "PARTIAL", responsePayload: storedCreate({ error: new Error("boom") }) }, "raised"],
    ["raised: Xero accepted the email but its record is still owed, so the row is not finished", { xeroInvoiceId: "inv-1" }, { status: "PARTIAL", responsePayload: storedCreate({ accepted: true, error: "deferred" }) }, "raised"],
  ])("reads %s", (_label, fields, create, expected) => {
    expect(organiserSettlement({ ...bound, ...fields }, create)).toMatchObject({
      invoiceDisplay: expected,
    });
  });

  /*
    #5420. A row stored before the fix kept its email leg under `invoiceEmail...`
    keys, every value of which is stored as "[REDACTED]". The page read those:
    "an email response is present, nothing withheld it", for every finished
    invoice, so a withheld one displayed as emailed. Such a row is read from the
    acceptance it has stored intact since #4919, and from nothing older.
  */
  it.each([
    ["emailed: Xero accepted the email", { invoiceEmail: { sent: true }, invoiceSendAccepted: true, invoiceEmailError: null, invoiceEmailWithheldByNoEmails: false, invoiceEmailWithheldForEnvironment: false }, "emailed"],
    ["raised, never emailed: the No emails switch withheld it", { invoiceEmail: null, invoiceSendAccepted: false, invoiceEmailError: null, invoiceEmailWithheldByNoEmails: true, invoiceEmailWithheldForEnvironment: false }, "raised"],
    ["raised, never emailed: a copy environment withheld it", { invoiceEmail: null, invoiceSendAccepted: false, invoiceEmailError: null, invoiceEmailWithheldByNoEmails: false, invoiceEmailWithheldForEnvironment: true }, "raised"],
    ["raised: finished before #4919, which recorded no acceptance to go on", { invoiceEmail: { sent: true }, invoiceEmailError: null, invoiceEmailWithheldByNoEmails: false, invoiceEmailWithheldForEnvironment: false }, "raised"],
  ])("MUTATION: a finished invoice stored before #5420 reads %s", (_label, written, expected) => {
    const create = { status: "SUCCEEDED", responsePayload: sanitizeForJson({ invoice: { invoices: [{ invoiceID: "inv-1" }] }, ...written }) };
    expect(organiserSettlement({ ...bound, xeroInvoiceId: "inv-1" }, create)).toMatchObject({ invoiceDisplay: expected });
  });

  it("says nothing about an invoice when none is outstanding", () => {
    expect(
      organiserSettlement({ ...bound, status: "SUCCEEDED", xeroInvoiceId: "inv-1" })
    ).toMatchObject({ invoiceDisplay: null });
  });
});

describe("an invoice that could not be raised (#3642 D2)", () => {
  it("tells the card when the last request failed on the joiners' stored prices", () => {
    expect(
      organiserSettlement(
        { status: "FAILED", source: "INTERNET_BANKING", amountCents: 60000, paidAt: null, xeroInvoiceId: null },
        { status: "FAILED", responsePayload: { invoiceLinesDisagreeWithPrices: true } }
      )
    ).toMatchObject({ invoiceBlocked: true, internetBankingReference: null });
  });

  it("does not for an ordinary failed or lapsed settlement", () => {
    expect(
      organiserSettlement(
        { status: "FAILED", source: "INTERNET_BANKING", amountCents: 60000, paidAt: null, xeroInvoiceId: null },
        { status: "FAILED", responsePayload: { error: "timeout" } }
      )
    ).toMatchObject({ invoiceBlocked: false });
  });
});

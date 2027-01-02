/**
 * ALP-1198 (`INV-INT-058`): the small steps that follow a money document Xero
 * never answered for. The invoice an officer named is linked, not sent again; a
 * remainder note is never made twice; an allocation already in Xero is found; a
 * note already spent backs no credit. End to end, on a real database, they are in
 * `xero-held-documents-both-answers.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { XeroClient } from "xero-node";

const m = vi.hoisted(() => ({
  operation: { findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  link: { findFirst: vi.fn(), count: vi.fn() },
  getInvoice: vi.fn(),
  getCreditNote: vi.fn(),
  upsertLink: vi.fn(),
  reconcile: vi.fn(),
  review: vi.fn(),
  keptCredit: vi.fn(),
  unsettled: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: { xeroSyncOperation: m.operation, xeroObjectLink: m.link } }));
vi.mock("@/lib/club-format-settings", async () => {
  const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
  return { getClubFormat: async () => CLUB_FORMAT_TEST };
});
vi.mock("@/lib/xero-api-client", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-client")),
  getAuthenticatedXeroClient: async () => ({ xero: { accountingApi: { getCreditNote: m.getCreditNote } }, tenantId: "tenant" }),
  callXeroApi: async (call: () => Promise<unknown>) => call(),
}));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/xero-sync")), upsertXeroObjectLink: m.upsertLink }));
vi.mock("@/lib/xero-inbound/invoice", () => ({ reconcileXeroInvoice: m.reconcile }));
vi.mock("@/lib/xero-primary-invoice-review-task", () => ({ raisePrimaryInvoiceReviewTask: m.review }));
vi.mock("@/lib/xero-cancelled-booking-credit", () => ({ keptCreditLeftToAllocateCents: m.keptCredit }));
vi.mock("@/lib/xero-unanswered-write", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/xero-unanswered-write")), firstUnsettledUnansweredCreate: m.unsettled }));

import type { Prisma } from "@prisma/client";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import {
  finishNamedInvoice, foundAfterCancel, foundInvoiceNeedsNoEmail, liveInvoiceFrom, readNamedBookingInvoice, readNamedInvoiceFromXero, readStoredPrimaryInvoiceLines,
  savedWithInvoiceLink, type CashOnLinkedInvoice, type NamedBookingInvoice,
} from "@/lib/xero-named-invoice";
import { nameMadeInvoiceOnRow, requestNamingInvoice, type InvoiceNamedBy } from "@/lib/xero-booking-invoice-mark";
import { xeroSyncErrorFields } from "@/lib/xero-sync-error-text";
import { MARKED_EDITS_AT_BUILD_KEY, PRIMARY_INVOICE_FEE_AT_LINK_KEY } from "@/lib/xero-primary-invoice-fee-at-link";
import { checkRefundNoteAgainstPayment, type CheckableRefundNote } from "@/lib/xero-refund-note-check";
import { assertNoUnansweredRemainderNote, existingRemainderNoteId, isRemainderNoteCreate, releaseRemainderNote, remainderNoteAllocated, remainderNoteCents, remainderNoteKey } from "@/lib/xero-remainder-note";
import { takeUpPaymentsOnAdopted, takeUpPaymentsOnInvoice } from "@/lib/xero-take-up-payments";
import { allocationWasSentBefore, creditNoteAllocationAlreadyInXero, findUnrecordedAllocation } from "@/lib/xero-unrecorded-allocation";

const REQUEST = { invoices: [{ lineItems: [{ quantity: 2, unitAmount: 100 }], lineAmountTypes: "Inclusive" }] };
const requestPayloadNamingInvoice = (request: object, by: InvoiceNamedBy = "officer") => requestNamingInvoice(request, by);
const NAMED: NamedBookingInvoice = { namedBy: "officer", operationId: "op_1", invoiceId: "inv-1", invoiceNumber: "INV-0042", askedCents: 20_000, checkedCents: null, checkedFeeCents: null, markedModificationIdsAtBuild: [] };
const xero = { accountingApi: { getInvoice: m.getInvoice } } as unknown as XeroClient;

beforeEach(() => vi.resetAllMocks());

describe("ALP-1294: the invoice Xero has just made", () => {
  const made = { invoiceID: "inv-1", invoiceNumber: "INV-0042" };
  const updatedAt = new Date("2026-07-01T00:00:00Z");

  it("is written on its row, never over another invoice or a finished outcome, and is then the booking's named one", async () => {
    m.operation.findUnique.mockResolvedValue({ requestPayload: REQUEST, updatedAt });
    m.operation.updateMany.mockResolvedValue({ count: 1 });
    await nameMadeInvoiceOnRow("op_1", made);
    const [{ where, data }] = m.operation.updateMany.mock.calls[0]!;
    expect(where).toEqual({ id: "op_1", updatedAt, status: { notIn: ["SUCCEEDED", "CANCELLED"] }, manuallyResolvedAt: null, OR: [{ xeroObjectId: null }, { xeroObjectId: "inv-1" }] });
    m.operation.findMany.mockResolvedValue([{ id: "op_1", status: "FAILED", ...data }]);
    expect(await readNamedBookingInvoice("booking_1")).toEqual({ ...NAMED, namedBy: "app" });
  });

  it("MUTATION: is tried three times, then stops the run under the code of a create Xero never answered, naming the invoice", async () => {
    m.operation.findUnique.mockResolvedValue({ requestPayload: REQUEST, updatedAt });
    m.operation.updateMany.mockResolvedValueOnce({ count: 0 }).mockRejectedValueOnce(new Error("database gone")).mockResolvedValueOnce({ count: 1 });
    await nameMadeInvoiceOnRow("op_1", made);
    m.operation.updateMany.mockReset().mockResolvedValue({ count: 0 });
    const error = await nameMadeInvoiceOnRow("op_1", made).catch((thrown: unknown) => thrown);
    expect(m.operation.updateMany).toHaveBeenCalledTimes(3);
    expect(xeroSyncErrorFields(error)).toEqual({ lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringContaining("INV-0042") });
    // A long number is one the redactor blanks the whole text over: the link names the invoice alone.
    const long = await nameMadeInvoiceOnRow("op_1", { invoiceID: "inv-1", invoiceNumber: "INV-20260001" }).catch((thrown: unknown) => thrown);
    expect(xeroSyncErrorFields(long).lastErrorMessage).toMatch(/^The invoice at http.*inv-1 is in Xero for this booking/);
  });

  it("MUTATION: a finished row that already records this very invoice is no failure: another run of it got there", async () => {
    m.operation.findUnique.mockResolvedValue({ status: "SUCCEEDED", xeroObjectId: "inv-1", requestPayload: REQUEST, updatedAt });
    await nameMadeInvoiceOnRow("op_1", made);
    expect(m.operation.updateMany).not.toHaveBeenCalled();
    m.operation.findUnique.mockResolvedValue({ status: "SUCCEEDED", xeroObjectId: "inv-2", requestPayload: REQUEST, updatedAt });
    m.operation.updateMany.mockResolvedValue({ count: 0 });
    await expect(nameMadeInvoiceOnRow("op_1", made)).rejects.toThrow("the app could not record it");
  });

  it("voided before it was linked is forgotten, and the message says the app made it", async () => {
    m.getInvoice.mockResolvedValue({ body: { invoices: [{ invoiceID: "inv-1", status: "VOIDED" }] } });
    m.operation.findUnique.mockResolvedValue({ requestPayload: requestPayloadNamingInvoice(REQUEST, "app") });
    await expect(readNamedInvoiceFromXero({ ...NAMED, namedBy: "app" }, "booking_1", { xero, tenantId: "tenant" })).rejects.toThrow(/voided in Xero after the app made it/);
    expect(m.operation.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ xeroObjectId: null, requestPayload: REQUEST }) }));
  });
});

describe("the invoice an officer named for a booking", () => {
  const row = (over: object = {}) => ({ id: "op_1", status: "RUNNING", xeroObjectId: "inv-1", xeroObjectNumber: "INV-0042", requestPayload: requestPayloadNamingInvoice(REQUEST), ...over });

  it("is found on the booking's own row, for the cents its request asked", async () => {
    m.operation.findMany.mockResolvedValue([row({ id: "made", requestPayload: REQUEST }), row({ id: "done", status: "SUCCEEDED" }), row()]);
    expect(await readNamedBookingInvoice("booking_1")).toEqual(NAMED);
    m.operation.findMany.mockResolvedValue([row({ id: "made", requestPayload: REQUEST })]);
    expect(await readNamedBookingInvoice("booking_1")).toBeNull();
  });

  it("carries the edits its own request already billed, so none of them is billed again", async () => {
    // MUTATION: the marked edits no longer read back from the stored request.
    m.operation.findMany.mockResolvedValue([row({ requestPayload: requestPayloadNamingInvoice({ ...REQUEST, [MARKED_EDITS_AT_BUILD_KEY]: ["edit_1"] }) })]);
    expect(await readNamedBookingInvoice("booking_1")).toEqual({ ...NAMED, markedModificationIdsAtBuild: ["edit_1"] });
  });

  it("is read from Xero in the shape a create answers with", async () => {
    const response = { body: { invoices: [{ invoiceID: "inv-1", status: "AUTHORISED" }] } };
    m.getInvoice.mockResolvedValue(response);
    expect(await readNamedInvoiceFromXero(NAMED, "booking_1", { xero, tenantId: "tenant" })).toBe(response);
    expect(m.getInvoice).toHaveBeenCalledWith("tenant", "inv-1");
    expect(m.operation.updateMany).not.toHaveBeenCalled();
  });

  it("is forgotten by its row where it was voided since, so the next Retry makes a new one", async () => {
    m.getInvoice.mockResolvedValue({ body: { invoices: [{ invoiceID: "inv-1", status: "VOIDED" }] } });
    m.operation.findUnique.mockResolvedValue({ requestPayload: requestPayloadNamingInvoice(REQUEST) });
    await expect(readNamedInvoiceFromXero(NAMED, "booking_1", { xero, tenantId: "tenant" })).rejects.toThrow(/^Invoice INV-0042 was voided in Xero after its number was given.*the app then makes a new one/);
    expect(m.operation.updateMany).toHaveBeenCalledWith({
      where: { id: "op_1", xeroObjectId: "inv-1" },
      data: { xeroObjectType: null, xeroObjectId: null, xeroObjectNumber: null, xeroObjectUrl: null, requestPayload: REQUEST },
    });
  });

  it("is linked, and what is paid on it is taken up", async () => {
    await finishNamedInvoice(NAMED, { bookingId: "booking_1", paymentId: "pay_1", foundCancelled: false });
    expect(m.upsertLink).toHaveBeenCalledWith(expect.objectContaining({ localModel: "Payment", localId: "pay_1", xeroObjectId: "inv-1", role: "PRIMARY_INVOICE" }));
    expect(m.reconcile).toHaveBeenCalledWith("inv-1", expect.anything());
    expect(m.review).not.toHaveBeenCalled();
  });

  it("is the treasurer's, for all of its cents, where the booking was cancelled before anybody knew of it", async () => {
    await finishNamedInvoice(NAMED, { bookingId: "booking_1", paymentId: "pay_1", foundCancelled: true, createdByMemberId: "officer" });
    expect(m.review).toHaveBeenCalledWith(expect.objectContaining({ kind: "OVERBILLED", bookingId: "booking_1", xeroInvoiceId: "inv-1", gapCents: -20_000, cancelledBeforeFound: true, createdByMemberId: "officer" }), undefined);
  });

  it("that task is raised before Xero is read, so a read that fails does not lose it", async () => {
    // MUTATION: the task raised after the payments are taken up.
    m.reconcile.mockRejectedValue(new Error("Xero down"));
    await expect(finishNamedInvoice(NAMED, { bookingId: "booking_1", paymentId: "pay_1", foundCancelled: true })).rejects.toThrow("Xero down");
    expect(m.review).toHaveBeenCalledTimes(1);
  });

  it("was found after the cancel only where the booking was cancelled when the link was saved", async () => {
    // MUTATION: the booking's status now answers, whatever the link recorded.
    const linked = (over: object) => m.operation.findFirst.mockResolvedValue({ ...row({ status: "SUCCEEDED" }), responsePayload: null, requestPayload: { ...REQUEST, [PRIMARY_INVOICE_FEE_AT_LINK_KEY]: { xeroInvoiceId: "inv-1", billedChangeFeeCents: 0, billedTotalCents: 20_000, recordedChangeFeeCentsAtLink: 0, primaryInvoiceCashCents: 0, ...over } } });
    linked({});
    expect(await foundAfterCancel(NAMED, { id: "booking_1", status: "CANCELLED" })).toBe(false);
    linked({ bookingCancelledAtLink: true });
    expect(await foundAfterCancel(NAMED, { id: "booking_1", status: "CANCELLED" })).toBe(true);
    // Another writer linked it, so there is no record: the booking answers.
    m.operation.findFirst.mockResolvedValue(null);
    expect(await foundAfterCancel(NAMED, { id: "booking_1", status: "CANCELLED" })).toBe(true);
    expect(await foundAfterCancel(NAMED, { id: "booking_1", status: "CONFIRMED" })).toBe(false);
    expect(await foundAfterCancel(null, { id: "booking_1", status: "CANCELLED" })).toBe(false);
  });

  describe("at its link", () => {
    const BOOKING = { id: "booking_1", status: "CONFIRMED" };
    const tx = { xeroSyncOperation: m.operation } as unknown as Prisma.TransactionClient;
    const AT_LINK = { xeroInvoiceId: "inv-1", billedChangeFeeCents: 0, billedTotalCents: 20_000, recordedChangeFeeCentsAtLink: 0, primaryInvoiceCashCents: 0 };
    const within = { tx, format: CLUB_FORMAT_TEST };
    const stillDueCents = vi.fn(async () => 0);
    /** A card booking's invoice as Xero has it, with `amountPaid` dollars on it. */
    const onInvoice = (amountPaid: number, payments: CashOnLinkedInvoice["invoice"]["payments"] = []): CashOnLinkedInvoice => ({ invoice: { amountPaid, payments }, paidByCard: true, countedAsCardMoney: true, cardPaymentReference: "Stripe pi_1", cardMoneyLeftOffCents: async () => 0, stillDueCents });

    it("raises the cancelled booking's task in the link's own transaction, and that task's failure is the link's", async () => {
      const saved = await savedWithInvoiceLink(NAMED, BOOKING, onInvoice(0), "officer");
      await saved.raiseTasks(tx, AT_LINK);
      expect(saved).toMatchObject({ stored: {}, foundCancelled: false });
      expect(m.review).not.toHaveBeenCalled();
      await saved.raiseTasks(tx, { ...AT_LINK, bookingCancelledAtLink: true });
      expect(saved.foundCancelled).toBe(true);
      expect(m.review.mock.calls).toEqual([[expect.objectContaining({ kind: "OVERBILLED", gapCents: -20_000, cancelledBeforeFound: true, createdByMemberId: "officer" }), within]]);
      m.review.mockRejectedValueOnce(new Error("database gone"));
      await expect(saved.raiseTasks(tx, { ...AT_LINK, bookingCancelledAtLink: true })).rejects.toThrow("database gone");
    });

    it("MUTATION (ALP-1294): one the app raised itself is the treasurer's only for what is still due, asked in the link's transaction", async () => {
      const raised = { ...NAMED, namedBy: null };
      const saved = await savedWithInvoiceLink(raised, BOOKING, onInvoice(0));
      expect(saved.namingOperationId).toBe("op_1");
      stillDueCents.mockResolvedValueOnce(0);
      await saved.raiseTasks(tx, { ...AT_LINK, bookingCancelledAtLink: true });
      expect(saved.foundCancelled).toBe(true);
      expect(m.review).not.toHaveBeenCalled();
      stillDueCents.mockResolvedValueOnce(3_750);
      m.keptCredit.mockResolvedValueOnce(1_250);
      await saved.raiseTasks(tx, { ...AT_LINK, bookingCancelledAtLink: true });
      expect(stillDueCents).toHaveBeenLastCalledWith(tx);
      expect(m.keptCredit).toHaveBeenLastCalledWith("booking_1", tx);
      expect(m.review.mock.calls).toEqual([[expect.objectContaining({ kind: "OVERBILLED", gapCents: -3_750, cancelledWhileRaised: true, keptCreditCents: 1_250 }), within]]);
      expect(m.review.mock.calls[0]![0]).not.toHaveProperty("cancelledBeforeFound");
    });

    it("where another run linked it already, the record of that link answers, else the booking", async () => {
      m.operation.findFirst.mockResolvedValue(null);
      const saved = await savedWithInvoiceLink(NAMED, { ...BOOKING, status: "CANCELLED" }, onInvoice(0));
      await saved.raiseTasks(tx, null);
      expect(saved.foundCancelled).toBe(true);
    });

    it("asks finance to check what is on it beyond the card payment, to the cent, and nothing where the card payment is all of it", async () => {
      const byCard = { paymentID: "p-card", amount: 60, reference: "Stripe pi_1" };
      const some = await savedWithInvoiceLink(NAMED, BOOKING, onInvoice(100.01, [byCard, { paymentID: "p-bank", amount: 40.01 }]), "officer");
      expect(some.stored).toEqual({ unmatchedCashOnNamedInvoiceCents: 4_001 });
      await some.raiseTasks(tx, AT_LINK);
      expect(m.review.mock.calls).toEqual([[expect.objectContaining({ kind: "UNMATCHED_CASH", bookingId: "booking_1", xeroInvoiceId: "inv-1", gapCents: 4_001, notCountedAsCardMoney: false, createdByMemberId: "officer" }), within]]);
      m.review.mockClear();
      const none = await savedWithInvoiceLink(NAMED, BOOKING, onInvoice(60, [byCard]));
      expect(none.stored).toEqual({});
      await none.raiseTasks(tx, AT_LINK);
      expect(m.review).not.toHaveBeenCalled();
    });

    it("MUTATION: keeps which payments were on it, and asks finance of money there is no card payment to count as", async () => {
      const bank = [{ paymentID: "p-bank", amount: 40 }];
      expect((await savedWithInvoiceLink(NAMED, BOOKING, onInvoice(40, bank))).stored).toEqual({ unmatchedCashOnNamedInvoiceCents: 4_000, paymentIdsOnNamedInvoice: ["p-bank"] });
      const refunded = await savedWithInvoiceLink(NAMED, BOOKING, { ...onInvoice(40, bank), countedAsCardMoney: false });
      await refunded.raiseTasks(tx, AT_LINK);
      expect(m.review.mock.calls).toEqual([[expect.objectContaining({ kind: "UNMATCHED_CASH", gapCents: 4_000, notCountedAsCardMoney: true }), within]]);
      // A booking not paid by card: that money is its own, and Xero's notices take it up.
      expect((await savedWithInvoiceLink(NAMED, BOOKING, { ...onInvoice(40, bank), paidByCard: false })).stored).toEqual({});
    });
  });

  it("fails its row where its payments cannot be read, so its Retry comes back to it", async () => {
    m.reconcile.mockRejectedValue(new Error("Xero down"));
    await expect(finishNamedInvoice(NAMED, { bookingId: "booking_1", paymentId: "pay_1", foundCancelled: false })).rejects.toThrow("Xero down");
  });

  it("does not bury a fault the row already carries", async () => {
    // MUTATION: `faultOnRow` ignored.
    m.reconcile.mockRejectedValue(new Error("Xero down"));
    await expect(finishNamedInvoice(NAMED, { bookingId: "booking_1", paymentId: "pay_1", foundCancelled: false, faultOnRow: true })).resolves.toBeUndefined();
  });

  it("fails its row where the treasurer's task cannot be written, whatever fault the row already carries", async () => {
    // MUTATION: `faultOnRow` swallowing the task's failure too, so nobody is ever told.
    m.review.mockRejectedValueOnce(new Error("database gone"));
    await expect(finishNamedInvoice(NAMED, { bookingId: "booking_1", paymentId: "pay_1", foundCancelled: true, faultOnRow: true })).rejects.toThrow("database gone");
  });

  it("needs no email where Xero sent it, nothing is due, or the booking is cancelled", () => {
    const confirmed = { status: "CONFIRMED" };
    expect(foundInvoiceNeedsNoEmail({ amountDue: 200 }, confirmed)).toBe(false);
    expect(foundInvoiceNeedsNoEmail({ amountDue: 200, sentToContact: true }, confirmed)).toBe(true);
    expect(foundInvoiceNeedsNoEmail({ amountDue: 0 }, confirmed)).toBe(true);
    expect(foundInvoiceNeedsNoEmail({ amountDue: 200 }, { status: "CANCELLED" })).toBe(true);
  });
});

it("a create's answer is linked only while its invoice is live", () => {
  expect(liveInvoiceFrom({ body: { invoices: [{ invoiceID: "inv-1", status: "AUTHORISED" as never }] } }).invoiceID).toBe("inv-1");
  expect(() => liveInvoiceFrom({ body: { invoices: [] } })).toThrow("Failed to create Xero invoice");
  expect(() => liveInvoiceFrom({ body: { invoices: [{ invoiceID: "inv-1", status: "DELETED" as never }] } })).toThrow(/already voided or deleted, so the app did not link it/);
});

it("the lines a row sent are read from its stored request, and an unreadable row says none", async () => {
  m.operation.findUnique.mockResolvedValueOnce({ requestPayload: REQUEST });
  expect(await readStoredPrimaryInvoiceLines("op_1")).toEqual({ storedLines: REQUEST.invoices[0]!.lineItems, storedLineAmountTypes: "Inclusive" });
  m.operation.findUnique.mockRejectedValueOnce(new Error("database gone"));
  expect(await readStoredPrimaryInvoiceLines("op_1")).toEqual({ storedLines: null, storedLineAmountTypes: null });
});

it("money paid on an invoice before the app knew of it is taken up, and a failure is answered, never thrown", async () => {
  expect(await takeUpPaymentsOnInvoice("inv-1", CLUB_FORMAT_TEST, {})).toBe(true);
  m.reconcile.mockRejectedValue(new Error("Xero down"));
  expect(await takeUpPaymentsOnInvoice("inv-1", CLUB_FORMAT_TEST, {})).toBe(false);
});

it("an adopted invoice is read for its payments only where something is paid on it", async () => {
  await takeUpPaymentsOnAdopted(null, {});
  await takeUpPaymentsOnAdopted({ invoiceID: "inv-1", amountPaid: 0 }, {});
  expect(m.reconcile).not.toHaveBeenCalled();
  await takeUpPaymentsOnAdopted({ invoiceID: "inv-1", amountPaid: 40 }, {});
  expect(m.reconcile).toHaveBeenCalledWith("inv-1", expect.anything());
});

describe("the note an allocation makes for credit no note backs", () => {
  const note = { entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: "pay_1", correlationKey: remainderNoteKey("pay_1", 2_550) };

  it("is known by its key, which carries its cents", () => {
    expect(isRemainderNoteCreate(note)).toBe(true);
    expect(remainderNoteCents(note)).toBe(2_550);
    for (const over of [{ localId: "pay_10" }, { localId: null }, { correlationKey: null }, { operationType: "ALLOCATE" }]) expect(isRemainderNoteCreate({ ...note, ...over })).toBe(false);
    for (const key of [null, "payment:pay_1:applied-credit-remainder-note:0:v1", "payment:pay_1:applied-credit-remainder-note:1.5:v1"]) expect(remainderNoteCents({ correlationKey: key })).toBeNull();
  });

  it("is not made again while Xero may hold it, unless it is on record", async () => {
    m.unsettled.mockResolvedValue({ id: "op_note" });
    m.link.findFirst.mockResolvedValue(null);
    await expect(assertNoUnansweredRemainderNote("pay_1")).rejects.toThrow(/op_note/);
    m.link.findFirst.mockResolvedValue({ id: "link", xeroObjectId: "cn-1" });
    await expect(assertNoUnansweredRemainderNote("pay_1")).resolves.toBeUndefined();
    expect(await existingRemainderNoteId("pay_1")).toBe("cn-1");
    expect(await remainderNoteAllocated("pay_1")).toBe(true);
    m.unsettled.mockResolvedValue(null);
    m.link.findFirst.mockResolvedValue(null);
    await expect(assertNoUnansweredRemainderNote("pay_1")).resolves.toBeUndefined();
    expect(await remainderNoteAllocated("pay_1")).toBe(false);
  });

  it("its own Retry sends nothing: the allocation makes it", async () => {
    m.operation.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect((await releaseRemainderNote("op_note")).message).toMatch(/^Nothing was sent\. The booking's credit allocation makes this credit note/);
    expect(m.operation.updateMany).toHaveBeenCalledWith({ where: { id: "op_note", status: "FAILED", manuallyResolvedAt: null, xeroObjectId: null }, data: expect.objectContaining({ status: "CANCELLED" }) });
    expect((await releaseRemainderNote("op_note")).message).toMatch(/has moved on/);
  });
});

describe("an allocation Xero holds that the app never recorded", () => {
  const sought = { creditNoteId: "cn-1", invoiceId: "inv-1", cents: 3_000, localId: "slice_1" };
  const holds = (...amounts: number[]) => m.getCreditNote.mockResolvedValue({ body: { creditNotes: [{ allocations: amounts.map((amount) => ({ amount, invoice: { invoiceID: "inv-1" } })) }] } });

  it("is there when the note holds one more of those cents than the app has recorded for others", async () => {
    holds(30);
    m.link.count.mockResolvedValue(0);
    expect(await creditNoteAllocationAlreadyInXero(sought)).toBe(true);
    m.link.count.mockResolvedValue(1);
    expect(await creditNoteAllocationAlreadyInXero(sought)).toBe(false);
    holds(30, 30);
    expect(await creditNoteAllocationAlreadyInXero({ ...sought, localId: null })).toBe(true);
  });

  it("is not there for other cents, and nothing is counted", async () => {
    holds(29.99);
    expect(await creditNoteAllocationAlreadyInXero(sought)).toBe(false);
    expect(m.link.count).not.toHaveBeenCalled();
    expect(await findUnrecordedAllocation([{ invoiceId: "inv-2", cents: 3_000 }], sought, async (matches) => matches)).toBeNull();
  });

  it("is not guessed at when Xero returns no note", async () => {
    m.getCreditNote.mockResolvedValue({ body: {} });
    await expect(creditNoteAllocationAlreadyInXero(sought)).rejects.toThrow(/Nothing was sent/);
  });

  it("is looked for only where an earlier send of the same key did not finish", async () => {
    m.operation.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "earlier" });
    expect(await allocationWasSentBefore("key", "own")).toBe(false);
    expect(await allocationWasSentBefore("key", "own")).toBe(true);
    expect(m.operation.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { correlationKey: "key", operationType: "ALLOCATE", id: { not: "own" }, status: { notIn: ["SUCCEEDED", "CANCELLED"] } } }));
  });
});

describe("a note given for a member's credit still holds the whole credit", () => {
  const check = (over: Partial<CheckableRefundNote>, records: "credit" | "refund" = "credit", contactId: string | null = "contact-1", xeroInvoiceId: string | null = "inv-1") =>
    checkRefundNoteAgainstPayment({
      number: "CN-0040", status: "AUTHORISED", expectedContactId: contactId, paymentInvoice: null, format: CLUB_FORMAT_TEST,
      expectation: { creditNoteNumber: "CN-0040", expectedAmountCents: 4_000, xeroInvoiceId, ownerXeroContactId: contactId, records } as never,
      note: { creditNoteID: "cn-1", type: "ACCRECCREDIT", total: 40, remainingCredit: 40, currencyCode: "NZD", contact: { contactID: "contact-1" }, ...over },
    });
  const spent = "Credit note CN-0040 has already been refunded or used in Xero, in whole or in part, so it cannot stand behind this credit. Find the credit note that still has the whole amount left on it.";
  const on = (invoiceID: string, amount: number) => ({ amount, invoice: { invoiceID } });

  it("whole, or missing only what is on the booking's own invoice", async () => {
    await expect(check({})).resolves.toMatchObject({ creditNoteId: "cn-1", amountCents: 4_000 });
    await expect(check({ remainingCredit: 25, allocations: [on("inv-1", 15)] })).resolves.toMatchObject({ amountCents: 4_000 });
    await expect(check({ payments: [{ status: "DELETED" }] })).resolves.toMatchObject({ amountCents: 4_000 });
  });

  it.each<[string, Partial<CheckableRefundNote>]>([
    ["refunded in cash", { remainingCredit: 0, payments: [{ status: "AUTHORISED" }] }],
    ["refunded, whatever Xero says is left", { payments: [{ status: "AUTHORISED" }] }],
    ["one cent short", { remainingCredit: 39.99 }],
    ["one cent short beside its own invoice", { remainingCredit: 24.99, allocations: [on("inv-1", 15)] }],
    ["of an amount left that Xero did not say", { remainingCredit: undefined }],
  ])("refused: %s", async (_name, over) => {
    await expect(check(over)).rejects.toMatchObject({ status: 409, message: spent });
    // A refund's own note is expected to be spent, so it is recorded as before.
    await expect(check(over, "refund")).resolves.toMatchObject({ amountCents: 4_000 });
  });

  it("its other refusals speak of the credit and the member", async () => {
    await expect(check({ type: "ACCPAYCREDIT" })).rejects.toThrow("so it does not record a credit to a member.");
    await expect(check({}, "credit", null, null)).rejects.toThrow("the member has no Xero contact");
    await expect(check({ contact: { contactID: "contact-2" } }, "credit", "contact-1", null)).rejects.toThrow("than this member, so it does not record this credit.");
    await expect(check({ allocations: [on("inv-9", 1)] })).rejects.toThrow("is allocated to another invoice in Xero, so it does not record this credit.");
  });
});

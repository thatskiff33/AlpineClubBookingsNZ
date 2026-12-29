import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
const h = vi.hoisted(() => ({
  member: vi.fn(), booking: vi.fn(), bookings: vi.fn(), payments: vi.fn(), credits: vi.fn(), slices: vi.fn(), subscriptions: vi.fn(), links: vi.fn(), allocations: vi.fn(), refundLinks: vi.fn(), tasks: vi.fn(), notices: vi.fn(),
  contact: vi.fn(), invoice: vi.fn(), note: vi.fn(), connected: vi.fn(), enabled: vi.fn(), cron: vi.fn(),
  getInvoices: vi.fn(), getCreditNotes: vi.fn(), getInvoice: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {
  member: { findUnique: h.member }, booking: { findUnique: h.booking, findMany: h.bookings },
  payment: { findMany: h.payments }, memberCredit: { findMany: h.credits }, memberCreditNoteAllocation: { findMany: h.slices },
  memberSubscription: { findMany: h.subscriptions },
  bookingModification: { findMany: async () => [] }, bookingEvent: { findMany: h.notices },
  // The columns asked for alone, so a review's column the snapshot stops asking for is a change it cannot see.
  manualRefundTask: { findMany: async (args: { select: Record<string, boolean> }) =>
    (await h.tasks(args)).map((row: Record<string, unknown>) => Object.fromEntries(Object.keys(args.select).map((column) => [column, row[column]]))) },
  // The booking's linked documents, its allocation links, and its payment's refund-note links, by query shape.
  // The row that raised a refund note (`recordedRefundNoteAmountCents`): none here, so a link's stored total stands.
  xeroSyncOperation: { findFirst: async () => null, findMany: async () => [] },
  xeroObjectLink: { findMany: (args: { where: { xeroObjectType?: unknown; localModel?: unknown } }) =>
    args.where.xeroObjectType === "ALLOCATION" ? h.allocations(args) : args.where.localModel === "Payment" ? h.refundLinks(args) : h.links(args) },
} }));
vi.mock("@/lib/admin-modules", () => ({ isEffectiveModuleEnabled: h.enabled }));
vi.mock("@/lib/xero-token-store", () => ({ isXeroConnected: h.connected }));
vi.mock("@/lib/club-format-server", () => ({ clubFormatValues: async () => CLUB_FORMAT_TEST }));
vi.mock("@/lib/xero-api-client", () => ({ callXeroApi: (fn: () => unknown) => fn(), getAuthenticatedXeroClient: async () => ({ tenantId: "test", xero: { accountingApi: { getInvoices: h.getInvoices, getCreditNotes: h.getCreditNotes, getInvoice: h.getInvoice } } }) }));
vi.mock("@/lib/xero-inbound/contact", () => ({ reconcileXeroContact: h.contact }));
vi.mock("@/lib/xero-inbound/invoice", () => ({ reconcileXeroInvoice: h.invoice }));
vi.mock("@/lib/xero-inbound/credit-note", () => ({ reconcileXeroCreditNote: h.note, XeroCreditNoteNotFoundError: class extends Error { constructor(readonly creditNoteId: string) { super("not found"); } } }));
vi.mock("@/lib/xero-cron-runner", () => ({ runXeroInboundCronCycle: h.cron }));
import { syncBookingFromXeroNow, syncMemberFromXeroNow, syncClubFromXeroNow, XeroSyncNowError, xeroSyncNowRefusal } from "@/lib/xero-sync-now";
import { XeroCreditNoteNotFoundError } from "@/lib/xero-inbound/credit-note";
import { IB_LATE_CASH_UNPROVED_EVENT_REASON, SETTLEMENT_MARKER_EVENT_REASONS } from "@/lib/manual-settlement-reversal-event";
import { REFUND_NOTE_LINK_ROLES } from "@/lib/xero-refund-note-status";
const CONTACT = "44320000-0000-4000-8000-000000000001";
describe("sync-now uses only the existing inbound entry points", () => {
  beforeEach(() => {
    h.enabled.mockResolvedValue(true); h.connected.mockResolvedValue(true);
    h.member.mockResolvedValue({ xeroContactId: CONTACT });
    h.booking.mockResolvedValue({ memberId: "member", payment: { id: "payment", xeroInvoiceId: "booking-invoice" } });
    for (const query of [h.bookings, h.payments, h.credits, h.slices, h.subscriptions, h.links, h.allocations, h.refundLinks, h.tasks, h.notices]) query.mockResolvedValue([]);
    h.contact.mockResolvedValue({ backfilledFields: 0 }); h.invoice.mockResolvedValue({ handled: true }); h.note.mockResolvedValue({ mirrorFailed: false });
    h.getInvoices.mockResolvedValue({ body: { invoices: [{ invoiceID: "invoice" }] } });
    h.getCreditNotes.mockResolvedValue({ body: { creditNotes: [{ creditNoteID: "note" }] } });
    h.getInvoice.mockResolvedValue({ body: { invoices: [{ invoiceID: "booking-invoice", creditNotes: [{ creditNoteID: "current-note" }] }] } });
  });
  it("reads the contact's full documents and invokes the scheduled handlers without a club cycle", async () => {
    await syncMemberFromXeroNow("member");
    expect(h.contact).toHaveBeenCalledWith(CONTACT);
    expect(h.getInvoices.mock.calls[0]?.[6]).toEqual([CONTACT]);
    expect(h.getCreditNotes.mock.calls[0]?.[2]).toContain(CONTACT);
    expect(h.invoice).toHaveBeenCalledWith("invoice", CLUB_FORMAT_TEST);
    expect(h.note).toHaveBeenCalledWith("note"); expect(h.cron).not.toHaveBeenCalled();
  });
  it("paginates contact documents rather than stopping at Xero's first page", async () => {
    h.getInvoices.mockResolvedValueOnce({ body: { invoices: Array.from({ length: 100 }, (_, index) => ({ invoiceID: `i${index}` })) } });
    await syncMemberFromXeroNow("member");
    expect(h.getInvoices).toHaveBeenCalledTimes(2);
    expect(h.getInvoices.mock.calls[1]?.[8]).toBe(2);
    expect(h.invoice).toHaveBeenCalledWith("i99", CLUB_FORMAT_TEST);
  });
  it("reports a subscription payment repair and then an unchanged subscription as a no-op", async () => {
    let subscription = { id: "subscription", seasonYear: 2026, status: "UNPAID", paidAt: null as Date | null, xeroInvoiceId: "invoice", voidGeneration: 0 };
    h.subscriptions.mockImplementation(async () => [{ ...subscription }]);
    h.invoice.mockImplementation(async () => {
      subscription = { ...subscription, status: "PAID", paidAt: new Date("2026-07-01T00:00:00.000Z") };
      return { handled: true };
    });
    expect(await syncMemberFromXeroNow("member")).toMatchObject({ changed: 1 });
    expect(await syncMemberFromXeroNow("member")).toMatchObject({ changed: 0, message: "Already in step." });
    expect(h.subscriptions).toHaveBeenCalledWith(expect.objectContaining({ where: { memberId: "member" } }));
  });
  it("includes previously linked notes when Xero omits a removed invoice allocation", async () => {
    h.allocations.mockResolvedValueOnce([{ metadata: { creditNoteId: "historical-note" } }]);
    await syncBookingFromXeroNow("booking");
    expect(h.getInvoice).toHaveBeenCalledWith("test", "booking-invoice");
    expect(h.invoice).toHaveBeenCalledWith("booking-invoice", CLUB_FORMAT_TEST);
    expect(h.note.mock.calls.map((call) => call[0])).toEqual(["current-note", "historical-note"]);
    expect(h.contact).not.toHaveBeenCalled(); expect(h.getInvoices).not.toHaveBeenCalled();
  });
  it("refreshes an unallocated refund note that the invoice does not list", async () => {
    h.booking.mockResolvedValue({ memberId: "member", payment: { id: "payment", xeroInvoiceId: null, xeroRefundCreditNoteId: "refund-note" } });
    h.links.mockResolvedValueOnce([{ xeroObjectId: "linked-note", xeroObjectType: "CREDIT_NOTE" }]);
    await syncBookingFromXeroNow("booking");
    expect(h.note.mock.calls.map((call) => call[0])).toEqual(["linked-note", "refund-note"]);
    expect(h.invoice).not.toHaveBeenCalled();
  });
  it("does not report already-in-step after a mirror failure", async () => {
    h.note.mockResolvedValue({ mirrorFailed: true });
    await expect(syncMemberFromXeroNow("member")).rejects.toThrow("mirror could not finish");
  });
  it("fails without provider work when disconnected", async () => {
    h.connected.mockResolvedValue(false);
    await expect(syncMemberFromXeroNow("member")).rejects.toThrow("not connected");
    expect(h.contact).not.toHaveBeenCalled();
  });
  it("reports incremental invoice repairs even when no webhook events were pending", async () => {
    h.cron.mockResolvedValue({ inboundReconciliation: { invoiceReconciliation: { succeeded: 1 } } });
    const result = await syncClubFromXeroNow();
    expect(result.message).toContain("checked 1 invoice(s)");
    expect(result.message).not.toBe("Already in step.");
  });
  it("whole-club sync uses the shared runner and preserves its overlap refusal", async () => {
    h.cron.mockResolvedValue({ skipped: true, message: "A sync is already running." });
    expect(await syncClubFromXeroNow()).toMatchObject({ message: "A sync is already running." });
    expect(h.cron).toHaveBeenCalledWith();
  });
});

describe("an invoice whose cash Xero gave only in part (ALP-1222)", () => {
  /** What the reconcile of an invoice answers: whether its cash was read in full, and its number. */
  const answer = (invoiceNumber: string | null, invoiceCashIncomplete: boolean) => ({ handled: true, invoiceNumber, internetBankingPaymentSync: { invoiceCashIncomplete } });
  const TOLD = "Xero did not give the payments in full for 1 invoice(s): INV-0042, so the app may not have dealt with every payment. Check each invoice in Xero and the bank statement, or try again later.";
  const syncs: [string, () => Promise<{ changed: number; message: string }>][] = [
    ["booking", () => syncBookingFromXeroNow("booking")],
    ["member", () => syncMemberFromXeroNow("member")],
  ];
  beforeEach(() => {
    h.enabled.mockResolvedValue(true); h.connected.mockResolvedValue(true);
    h.member.mockResolvedValue({ xeroContactId: CONTACT });
    h.booking.mockResolvedValue({ memberId: "member", payment: { id: "payment", xeroInvoiceId: "invoice-guid" } });
    for (const query of [h.bookings, h.payments, h.credits, h.slices, h.subscriptions, h.links, h.allocations, h.refundLinks, h.tasks, h.notices]) query.mockReset().mockResolvedValue([]);
    h.contact.mockResolvedValue({ backfilledFields: 0 }); h.invoice.mockReset().mockResolvedValue(answer("INV-0042", true)); h.note.mockReset().mockResolvedValue({ mirrorFailed: false });
    h.getInvoices.mockResolvedValue({ body: { invoices: [{ invoiceID: "invoice-guid" }] } });
    h.getCreditNotes.mockResolvedValue({ body: { creditNotes: [] } });
    h.getInvoice.mockReset().mockImplementation(async (_tenant: string, id: string) => ({ body: { invoices: [{ invoiceID: id }] } }));
  });
  it.each(syncs)("MUTATION: the %s sync says so, and never that all is in step", async (_scope, sync) => {
    expect(await sync()).toMatchObject({ changed: 0, message: TOLD });
  });
  it.each(syncs)("MUTATION: the %s sync says nothing of it when the cash was read in full", async (_scope, sync) => {
    h.invoice.mockResolvedValue(answer("INV-0042", false));
    expect(await sync()).toMatchObject({ changed: 0, message: "Already in step." });
  });
  it.each(syncs)("the %s sync says so beside the changes it made", async (_scope, sync) => {
    h.payments.mockResolvedValueOnce([{ id: "payment", status: "PENDING" }]).mockResolvedValueOnce([{ id: "payment", status: "SUCCEEDED" }]);
    expect(await sync()).toMatchObject({ changed: 1, message: `Updated 1 financial record(s) and 0 contact field(s); checked 1 invoice(s) and 0 credit note(s). ${TOLD}` });
  });
  it("names only the invoices read in part, by number, and hands an AI app connection no Xero id", async () => {
    const { projectForConnection } = await import("@/lib/connection-projection");
    const { XERO_SYNC_NOW_RECORD_CONNECTION_SHAPE } = await import("@/lib/connection-shapes/finance-xero-sync");
    const answers: Record<string, unknown> = {
      "part-guid": answer("INV-0042", true), "full-guid": answer("INV-0043", false),
      "unnumbered-guid": answer(null, true), "blank-guid": answer("", true),
    };
    h.links.mockResolvedValue(Object.keys(answers).map((id) => ({ xeroObjectId: id, xeroObjectNumber: null, xeroObjectType: "INVOICE", role: "PRIMARY_INVOICE" })));
    h.booking.mockResolvedValue({ memberId: "member", payment: { id: "payment" } });
    h.invoice.mockImplementation(async (id: string) => answers[id]);
    const shaped = projectForConnection(await syncBookingFromXeroNow("booking"), XERO_SYNC_NOW_RECORD_CONNECTION_SHAPE) as { message: string };
    expect(shaped.message).toContain("for 3 invoice(s): INV-0042, 2 invoices with no number, so");
    expect(shaped.message).not.toContain("INV-0043");
    expect(JSON.stringify(shaped)).not.toContain("-guid");
  });
});

describe("a sync whose only change is a review put back or a notice recorded (ALP-1342)", () => {
  /** A dismissed part-payment review, and the same one after later cash put it back on the queue. */
  const dismissed = { id: "review", status: "DISMISSED", amountCents: null, partPaymentReviewXeroPaidAt: null as Date | null };
  const reopened = { ...dismissed, status: "OPEN", partPaymentReviewXeroPaidAt: new Date("2026-07-01T00:00:00.000Z") };
  const syncs: [string, () => Promise<{ changed: number; message: string }>][] = [
    ["booking", () => syncBookingFromXeroNow("booking")],
    ["member", () => syncMemberFromXeroNow("member")],
  ];
  /** The rows as the sync found them, and as its invoice's reconcile left them. */
  const writtenBySync = (query: typeof h.tasks, found: unknown[], left: unknown[]) => {
    query.mockResolvedValue(found);
    h.invoice.mockImplementation(async () => { query.mockResolvedValue(left); return { handled: true }; });
  };
  const UPDATED = "Updated 1 financial record(s) and 0 contact field(s); checked 1 invoice(s) and 0 credit note(s).";
  beforeEach(() => {
    h.enabled.mockResolvedValue(true); h.connected.mockResolvedValue(true);
    h.member.mockResolvedValue({ xeroContactId: CONTACT });
    h.booking.mockResolvedValue({ memberId: "member", payment: { id: "payment", xeroInvoiceId: "invoice" } });
    for (const query of [h.payments, h.credits, h.slices, h.subscriptions, h.links, h.allocations, h.refundLinks, h.tasks, h.notices]) query.mockReset().mockResolvedValue([]);
    h.bookings.mockReset().mockResolvedValue([{ id: "booking", status: "CANCELLED" }]);
    h.contact.mockResolvedValue({ backfilledFields: 0 }); h.invoice.mockReset().mockResolvedValue({ handled: true }); h.note.mockReset().mockResolvedValue({ mirrorFailed: false });
    h.getInvoices.mockResolvedValue({ body: { invoices: [{ invoiceID: "invoice" }] } });
    h.getCreditNotes.mockResolvedValue({ body: { creditNotes: [] } });
    h.getInvoice.mockReset().mockImplementation(async (_tenant: string, id: string) => ({ body: { invoices: [{ invoiceID: id }] } }));
  });
  it.each(syncs)("MUTATION: the %s sync that put a dismissed review back on the queue is not in step", async (_scope, sync) => {
    writtenBySync(h.tasks, [dismissed], [reopened]);
    expect(await sync()).toMatchObject({ changed: 1, message: UPDATED });
    expect(h.tasks).toHaveBeenCalledWith(expect.objectContaining({ where: { bookingId: { in: ["booking"] } } }));
  });
  it.each(syncs)("MUTATION: the %s sync that noted later cash on a review already open is not in step", async (_scope, sync) => {
    writtenBySync(h.tasks, [reopened], [{ ...reopened, partPaymentReviewXeroPaidAt: new Date("2026-07-01T00:01:00.000Z") }]);
    expect(await sync()).toMatchObject({ changed: 1, message: UPDATED });
  });
  it.each(syncs)("MUTATION: the %s sync that recorded a late-cash notice is not in step", async (_scope, sync) => {
    writtenBySync(h.notices, [], [{ id: "notice" }]);
    expect(await sync()).toMatchObject({ changed: 1, message: UPDATED });
    // Every notice on the one list, and no other booking event. Its id alone: an alert claimed or sent since is no change.
    expect(h.notices).toHaveBeenCalledWith({
      where: { bookingId: { in: ["booking"] }, reason: { in: [...SETTLEMENT_MARKER_EVENT_REASONS] } }, orderBy: { id: "asc" }, select: { id: true },
    });
    expect(SETTLEMENT_MARKER_EVENT_REASONS).toEqual(expect.arrayContaining([IB_LATE_CASH_UNPROVED_EVENT_REASON]));
  });
  it.each(syncs)("the %s sync that left the same review and the same notice as it found them is in step", async (_scope, sync) => {
    h.tasks.mockImplementation(async () => [{ ...reopened }]);
    h.notices.mockImplementation(async () => [{ id: "notice" }]);
    expect(await sync()).toMatchObject({ changed: 0, message: "Already in step." });
  });
});

describe("a whole-club sync that read an invoice's cash only in part (ALP-1342)", () => {
  const ran = (partReadInvoiceNumbers: (string | null)[]) => h.cron.mockResolvedValue({
    inboundReconciliation: { inbound: { succeeded: 2, failed: 0 }, invoiceReconciliation: { succeeded: 1, failed: 0 }, partReadInvoiceNumbers },
  });
  const RECONCILED = "Reconciled 2 event(s), updated 0 contact or membership record(s), checked 1 invoice(s), and mirrored 0 credit note(s).";
  beforeEach(() => { h.enabled.mockResolvedValue(true); h.connected.mockResolvedValue(true); h.cron.mockReset(); });
  it("MUTATION: says how many invoices, which ones and where to look, and hands an AI app connection the same", async () => {
    const { projectForConnection } = await import("@/lib/connection-projection");
    const { XERO_SYNC_NOW_CLUB_CONNECTION_SHAPE } = await import("@/lib/connection-shapes/finance-xero-sync");
    ran(["INV-0042", null]);
    const result = await syncClubFromXeroNow();
    expect(result.message).toBe(`${RECONCILED} Xero did not give the payments in full for 2 invoice(s): INV-0042, an invoice with no number, so the app may not have dealt with every payment. Check each invoice in Xero and the bank statement, or try again later.`);
    expect(projectForConnection(result, XERO_SYNC_NOW_CLUB_CONNECTION_SHAPE)).toMatchObject({ message: result.message });
  });
  it("says nothing of it when every invoice's cash was read in full", async () => {
    ran([]);
    expect((await syncClubFromXeroNow()).message).toBe(RECONCILED);
  });
});

describe("missing refund notes (#5233)", () => {
  const refundLink = (role: string, id: string, extra: Record<string, unknown> = {}) => ({
    localModel: "Payment", localId: "payment", xeroObjectType: "CREDIT_NOTE", xeroObjectId: id, xeroObjectNumber: `CN-${id}`, role, active: true, metadata: { total: 25 }, ...extra,
  });
  beforeEach(() => {
    h.enabled.mockResolvedValue(true); h.connected.mockResolvedValue(true);
    h.booking.mockResolvedValue({ memberId: "member", payment: { id: "payment" } });
    for (const query of [h.bookings, h.payments, h.credits, h.slices, h.subscriptions, h.links, h.allocations, h.refundLinks, h.tasks, h.notices]) query.mockReset().mockResolvedValue([]);
    h.note.mockReset().mockImplementation(async (id: string) => {
      if (id === "missing") throw new XeroCreditNoteNotFoundError(id);
      return { mirrorFailed: false };
    });
  });
  it.each(REFUND_NOTE_LINK_ROLES)("collects %s and continues syncing other notes", async (role) => {
    h.links.mockResolvedValue([{ xeroObjectId: "missing", xeroObjectType: "CREDIT_NOTE", role }, { xeroObjectId: "live", xeroObjectType: "CREDIT_NOTE", role }]);
    h.refundLinks.mockResolvedValue([refundLink(role, "missing"), refundLink(role, "live")]);
    expect(await syncBookingFromXeroNow("booking")).toMatchObject({ missingRefundNotes: [
      { creditNoteId: "missing", number: "CN-missing", role, paymentId: "payment", countedCents: 2500, recountOwed: false },
    ] });
    expect(h.note).toHaveBeenCalledWith("live");
  });
  it("passes over a note an officer already retired, which a later sync still finds through its other links", async () => {
    const retired = { retiredNotFoundInXero: { tenantId: "t", organisationName: "Club", actorId: "officer", recounted: true } };
    // The retired note's modification link and allocation still name it; its refund link is inactive and recounted.
    h.links.mockResolvedValue([{ xeroObjectId: "missing", xeroObjectType: "CREDIT_NOTE", role: "MODIFICATION_CREDIT_NOTE" }]);
    h.refundLinks.mockResolvedValue([refundLink("REFUND_CREDIT_NOTE", "missing", { active: false, metadata: { status: "DELETED", total: 25, ...retired } })]);
    expect(await syncBookingFromXeroNow("booking")).toMatchObject({ missingRefundNotes: [] });
  });
  it("offers to finish a retirement whose recount did not finish", async () => {
    const retired = { retiredNotFoundInXero: { tenantId: "t", organisationName: "Club", actorId: "officer", recounted: false } };
    h.refundLinks.mockResolvedValue([refundLink("REFUND_CREDIT_NOTE", "missing", { active: false, metadata: { status: "DELETED", total: 25, ...retired } })]);
    expect(await syncBookingFromXeroNow("booking")).toMatchObject({ missingRefundNotes: [{ creditNoteId: "missing", recountOwed: true }] });
  });
  it("MUTATION: a retirement Xero really voided since owes no recount, whatever its marker says (#5678)", async () => {
    h.refundLinks.mockResolvedValue([refundLink("REFUND_CREDIT_NOTE", "missing", { active: false, metadata: { status: "VOIDED", total: 25, retiredNotFoundInXero: { tenantId: "t", organisationName: "Club", actorId: "officer", recounted: false } } })]);
    expect((await syncBookingFromXeroNow("booking")).missingRefundNotes).toEqual([]);
  });
  it.each([true, false])("lists a retired note by link id even when its recount is complete=%s", async (recounted) => {
    h.refundLinks.mockResolvedValue([refundLink("REFUND_CREDIT_NOTE", "returned", {
      id: "retired-link", active: false, metadata: { status: "DELETED", total: 120, retiredNotFoundInXero: {
        tenantId: "wrong-tenant", actorId: "officer", recounted, retiredAt: "2026-06-30T00:00:00.000Z",
      } },
    })]);
    const result = await syncBookingFromXeroNow("booking");
    // The $120.00 the retired link recorded, though a DELETED link counts nothing now: what Undo would count again.
    expect(result).toMatchObject({ retiredRefundNotes: [{ linkId: "retired-link", creditNoteId: "returned", number: "CN-returned", countedCents: 12000, retiredAt: "2026-06-30T00:00:00.000Z" }] });
    expect(h.note).toHaveBeenCalledWith("returned");
    expect(result.message).toContain("Undo retirement");
  });
  it("does not offer Undo for a retirement a later reading of Xero's has overtaken", async () => {
    // MUTATION: listing on the marker alone (dropping `isStandingRetirement`) fails this test: the VOIDED row is offered.
    h.refundLinks.mockResolvedValue([refundLink("REFUND_CREDIT_NOTE", "voided-since", {
      id: "overtaken-link", active: false, metadata: { status: "VOIDED", total: 120, retiredNotFoundInXero: {
        tenantId: "t", actorId: "officer", recounted: true, retiredAt: "2026-06-30T00:00:00.000Z",
      } },
    })]);
    const result = await syncBookingFromXeroNow("booking");
    expect(result.retiredRefundNotes).toEqual([]);
    expect(result.message).not.toContain("Undo retirement");
  });
  it("still fails on a missing note nobody linked to this payment or retired", async () => {
    h.links.mockResolvedValue([{ xeroObjectId: "missing", xeroObjectType: "CREDIT_NOTE", role: "MODIFICATION_CREDIT_NOTE" }]);
    await expect(syncBookingFromXeroNow("booking")).rejects.toThrow("not found");
  });
  it("names an invoice Xero cannot find and still lists the booking's missing refund note", async () => {
    h.booking.mockResolvedValue({ memberId: "member", payment: { id: "payment", xeroInvoiceId: "gone-invoice" } });
    h.getInvoice.mockRejectedValueOnce(Object.assign(new Error("Not Found"), { response: { statusCode: 404 } }));
    h.refundLinks.mockResolvedValue([refundLink("REFUND_CREDIT_NOTE", "missing")]);
    const result = await syncBookingFromXeroNow("booking");
    expect(result).toMatchObject({ missingInvoiceIds: ["gone-invoice"], missingRefundNotes: [{ creditNoteId: "missing" }] });
    expect(result.message).toContain("Xero has no such invoice");
    expect(h.invoice).not.toHaveBeenCalled();
  });
  it("hands an AI app connection a message that carries no Xero id, naming notes and invoices by number (review B)", async () => {
    const { projectForConnection } = await import("@/lib/connection-projection");
    const { XERO_SYNC_NOW_RECORD_CONNECTION_SHAPE } = await import("@/lib/connection-shapes/finance-xero-sync");
    h.booking.mockResolvedValue({ memberId: "member", payment: { id: "payment", xeroInvoiceId: "gone-invoice-guid" } });
    h.links.mockResolvedValue([{ xeroObjectId: "numbered-invoice-guid", xeroObjectNumber: "INV-0042", xeroObjectType: "INVOICE", role: "PRIMARY_INVOICE" }]);
    const notFound = Object.assign(new Error("Not Found"), { response: { statusCode: 404 } });
    h.getInvoice.mockRejectedValueOnce(notFound).mockRejectedValueOnce(notFound);
    const owed = { retiredNotFoundInXero: { tenantId: "t", organisationName: "Club", actorId: "officer", recounted: false } };
    h.refundLinks.mockResolvedValue([
      refundLink("REFUND_CREDIT_NOTE", "numbered-note-guid"),
      refundLink("REFUND_CREDIT_NOTE", "unnumbered-note-guid", { xeroObjectNumber: null }),
      refundLink("REFUND_REQUEST_CREDIT_NOTE", "owed-note-guid", { active: false, metadata: { status: "DELETED", total: 25, ...owed } }),
    ]);
    h.note.mockImplementation(async (id: string) => { throw new XeroCreditNoteNotFoundError(id); });
    const shaped = projectForConnection(await syncBookingFromXeroNow("booking"), XERO_SYNC_NOW_RECORD_CONNECTION_SHAPE) as { message: string };
    expect(shaped.message).toContain("Xero has no such note for 2 refund-note link(s): CN-numbered-note-guid, a refund note with no number. Check");
    // D(4): a retired link whose recount is owed gets the finish-recount wording, not the retire one.
    expect(shaped.message).toContain("1 retired refund-note link(s) still need their refunded total and cover recounted: CN-owed-note-guid. Use Finish recount.");
    expect(shaped.message).toContain("Xero has no such invoice for 2 linked invoice(s): INV-0042, an invoice with no number;");
    for (const id of ["gone-invoice-guid", "numbered-invoice-guid", "unnumbered-note-guid"]) expect(JSON.stringify(shaped)).not.toContain(id);
  });
  it("still fails on an invoice read error other than not found", async () => {
    h.booking.mockResolvedValue({ memberId: "member", payment: { id: "payment", xeroInvoiceId: "invoice" } });
    h.getInvoice.mockRejectedValueOnce(Object.assign(new Error("Server error"), { response: { statusCode: 500 } }));
    await expect(syncBookingFromXeroNow("booking")).rejects.toThrow("Server error");
  });
  it("still fails member sync on a missing note", async () => {
    h.member.mockResolvedValue({ xeroContactId: CONTACT });
    h.contact.mockResolvedValue({ backfilledFields: 0 });
    h.getInvoices.mockResolvedValue({ body: { invoices: [] } });
    h.getCreditNotes.mockResolvedValue({ body: { creditNotes: [{ creditNoteID: "missing" }] } });
    await expect(syncMemberFromXeroNow("member")).rejects.toThrow("not found");
  });
});

describe("xeroSyncNowRefusal: the answer a sync-now route or the retirement beside it gives (#5233)", () => {
  it("passes a sync-now refusal's own sentence and status through", () => {
    expect(xeroSyncNowRefusal(new XeroSyncNowError("Xero has this note; use Sync from Xero now.", 409), "Could not retire the link."))
      .toEqual({ message: "Xero has this note; use Sync from Xero now.", status: 409 });
  });
  it("answers a handled Xero failure with Xero's guidance and status", () => {
    expect(xeroSyncNowRefusal(Object.assign(new Error("limit"), { name: "XeroDailyLimitError" }), "Could not retire the link."))
      .toEqual({ message: "Xero daily API limit reached. Please try again tomorrow.", status: 429 });
  });
  it("answers anything else with the caller's fallback as a 500, never the raw error", () => {
    expect(xeroSyncNowRefusal(new Error("connect ECONNREFUSED"), "Could not retire the link.")).toEqual({ message: "Could not retire the link.", status: 500 });
  });
});

import "server-only";
import { z } from "zod";
import { asRecord } from "@/lib/xero-json";
import { prisma } from "@/lib/prisma";
import { bookingOwner } from "@/lib/booking-owner";
import { readXeroSendState } from "@/lib/xero-invoicing-guard";
import { XERO_SYNC_MODULE_OFF_MESSAGE } from "@/lib/xero-invoicing-off";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { clubFormatValues } from "@/lib/club-format-server";
import { reconcileXeroContact } from "@/lib/xero-inbound/contact";
import { reconcileXeroInvoice } from "@/lib/xero-inbound/invoice";
import { reconcileXeroCreditNote, XeroCreditNoteNotFoundError } from "@/lib/xero-inbound/credit-note";
import { getXeroApiErrorInfo } from "@/lib/xero-api-errors";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { failIfRecountLeftUnsettled } from "@/lib/xero-inbound/recount-left-unsettled";
import { invoiceCashReadInPart } from "@/lib/xero-inbound/reconcile-operation";
import type { RunXeroInboundReconciliationCycleResult } from "@/lib/xero-inbound/types";
import { runXeroInboundCronCycle } from "@/lib/xero-cron-runner";
import { SETTLEMENT_MARKER_EVENT_REASONS } from "@/lib/manual-settlement-reversal-event";
import type { CreditNote, Invoice } from "xero-node";
import { REFUND_NOTE_LINK_ROLES } from "@/lib/xero-refund-note-status";
import { getRefundContributionCentsFromCreditNoteMetadata } from "@/lib/xero-inbound/amounts";
import { isStandingRetirement, type MissingRefundNote, readRetiredNotFoundInXero, retiredNotFoundInXero } from "@/lib/xero-missing-refund-note";
import { retiredLinkFigureCents } from "@/lib/xero-refund-note-retirement-claim";
import { CARD_REFUND_REVERSAL_INVOICE_ROLE } from "@/lib/xero-card-refund-reversal-outbox";

export const XERO_SYNC_NOW_RATE_LIMIT = { id: "xero-sync-now", limit: 3, windowSeconds: 60 };

export class XeroSyncNowError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** The sentence and status a sync-now route (or the retire beside it) answers a failure with. */
export function xeroSyncNowRefusal(error: unknown, fallback: string): { message: string; status: number } {
  if (error instanceof XeroSyncNowError) return { message: error.message, status: error.status };
  const info = getXeroApiErrorInfo(error, fallback);
  return { message: info.clientMessage, status: info.handled ? info.status : 500 };
}

export async function requireConnection() {
  const state = await readXeroSendState();
  if (state === "module-off") throw new XeroSyncNowError(XERO_SYNC_MODULE_OFF_MESSAGE, 409);
  if (state === "disconnected") throw new XeroSyncNowError("Xero is not connected.", 409);
}

/**
 * Business fields only: a refreshed cache/link timestamp is not a financial change. ALP-1342: a part-payment review
 * put back on the queue or told of later cash, and a settlement notice recorded, are changes though no money moved.
 */
async function businessSnapshot(memberId: string | null, bookingIds: string[]) {
  const [payments, credits, bookings, slices, subscriptions, tasks, notices] = await Promise.all([
    prisma.payment.findMany({
      where: { bookingId: { in: bookingIds } }, orderBy: { id: "asc" },
      select: { id: true, status: true, amountCents: true, refundedAmountCents: true, creditAppliedCents: true, xeroInvoiceId: true, xeroRefundCreditNoteId: true },
    }),
    prisma.memberCredit.findMany({
      where: memberId ? { memberId } : { id: { in: [] } }, orderBy: { id: "asc" },
      select: { id: true, amountCents: true, type: true, appliedToBookingId: true, xeroCreditNoteId: true },
    }),
    prisma.booking.findMany({
      where: { id: { in: bookingIds } }, orderBy: { id: "asc" },
      select: { id: true, status: true },
    }),
    prisma.memberCreditNoteAllocation.findMany({
      where: memberId ? { memberCredit: { memberId } } : { appliedToBookingId: { in: bookingIds } },
      orderBy: { id: "asc" }, select: { id: true, amountCents: true, xeroCreditNoteId: true, appliedToBookingId: true },
    }),
    prisma.memberSubscription.findMany({
      where: memberId ? { memberId } : { id: { in: [] } }, orderBy: { id: "asc" },
      select: { id: true, seasonYear: true, status: true, paidAt: true, xeroInvoiceId: true, voidGeneration: true },
    }),
    prisma.manualRefundTask.findMany({
      where: { bookingId: { in: bookingIds } }, orderBy: { id: "asc" },
      select: { id: true, status: true, amountCents: true, partPaymentReviewXeroPaidAt: true },
    }),
    // The id alone: a notice's snapshot also says when its alert was claimed and sent, which is no change.
    prisma.bookingEvent.findMany({
      where: { bookingId: { in: bookingIds }, reason: { in: [...SETTLEMENT_MARKER_EVENT_REASONS] } }, orderBy: { id: "asc" },
      select: { id: true },
    }),
  ]);
  return new Map<string, string>([payments, credits, bookings, slices, subscriptions, tasks, notices].flatMap((rows, kind) =>
    rows.map((row): [string, string] => [`${kind}:${row.id}`, JSON.stringify(row)]),
  ));
}

function changesBetween(before: Map<string, string>, after: Map<string, string>) {
  return [...new Set([...before.keys(), ...after.keys()])].filter((id) => before.get(id) !== after.get(id)).length;
}

/** Complete contact reads, without consuming or moving any scheduled cursor. */
async function contactDocuments(contactId: string) {
  // Contact ids are stored data, never executable Xero filter text.
  if (!z.uuid().safeParse(contactId).success) throw new XeroSyncNowError("The member's Xero contact link is invalid.", 409);
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const invoices: Invoice[] = [];
  const notes: CreditNote[] = [];
  for (let page = 1; ; page++) {
    const response = await callXeroApi(() => xero.accountingApi.getInvoices(
      tenantId, undefined, undefined, "InvoiceID ASC", undefined, undefined,
      [contactId], undefined, page, true, undefined, undefined, false, 100,
    ), { operation: "getInvoices", resourceType: "INVOICE", workflow: "syncFromXeroNow", context: "syncFromXeroNow invoices" });
    const batch = response.body.invoices ?? [];
    invoices.push(...batch);
    if (batch.length < 100) break;
  }
  for (let page = 1; ; page++) {
    const response = await callXeroApi(() => xero.accountingApi.getCreditNotes(
      tenantId, undefined, `Contact.ContactID==Guid("${contactId}")`, "CreditNoteID ASC", page, undefined, 100,
    ), { operation: "getCreditNotes", resourceType: "CREDIT_NOTE", workflow: "syncFromXeroNow", context: "syncFromXeroNow credit notes" });
    const batch = response.body.creditNotes ?? [];
    notes.push(...batch);
    if (batch.length < 100) break;
  }
  return { invoices, notes };
}

/** Whether the operator has already retired a link to this note as one Xero cannot find (#5233). */
async function retiredAsNotFound(creditNoteId: string): Promise<boolean> {
  const links = await prisma.xeroObjectLink.findMany({
    where: { localModel: "Payment", xeroObjectType: "CREDIT_NOTE", xeroObjectId: creditNoteId, role: { in: [...REFUND_NOTE_LINK_ROLES] } },
    select: { metadata: true },
  });
  return links.some(retiredNotFoundInXero);
}

/**
 * Reconciles each document. A note Xero cannot find fails the sync unless this booking's payment links it (listed,
 * for the officer to retire) or an officer already retired it (#5233): listed again while its recount is owed,
 * otherwise passed over. Also answers the number of each invoice whose cash Xero gave only in part (ALP-1222).
 */
async function reconcileDocuments(invoiceIds: Set<string>, noteIds: Set<string>, refundLinks?: RefundLinkOfBooking[]) {
  const missingRefundNotes: MissingRefundNote[] = [];
  const partReadInvoices: (string | null)[] = [];
  const format = await clubFormatValues();
  for (const id of invoiceIds) {
    const answer = failIfRecountLeftUnsettled(await reconcileXeroInvoice(id, format));
    if (invoiceCashReadInPart(answer)) partReadInvoices.push(answer.invoiceNumber);
  }
  // Includes allocation repair and the #4270 mirror, in their existing order.
  for (const id of noteIds) {
    try {
      const result = failIfRecountLeftUnsettled(await reconcileXeroCreditNote(id));
      if (result.mirrorFailed) throw new XeroSyncNowError("Some records updated, but a credit-note mirror could not finish. It is safe to retry.", 502);
    } catch (error) {
      if (!(error instanceof XeroCreditNoteNotFoundError) || !refundLinks) throw error;
      const links = refundLinks.filter((link) => link.note.creditNoteId === id);
      const listed = links.filter((link) => link.active || link.recountOwed).map((link) => link.note);
      if (listed.length > 0) missingRefundNotes.push(...listed);
      else if (!(await retiredAsNotFound(id))) throw error;
    }
  }
  return { missingRefundNotes, partReadInvoices };
}

/** Names notes and invoices by their Xero number only: the message reaches AI apps, which see no Xero id (`INV-PRIV`). */
function numbered(kind: "refund note" | "invoice", numbers: readonly (string | null)[]) {
  const named = numbers.filter((number): number is string => Boolean(number));
  const unnamed = numbers.length - named.length;
  return [...named, ...(unnamed > 0 ? [`${unnamed === 1 ? (kind === "invoice" ? "an" : "a") : unnamed} ${kind}${unnamed === 1 ? "" : "s"} with no number`] : [])].join(", ");
}

/** The invoices whose cash Xero gave only in part. Such an answer may settle a first payment (ALP-1224) or none at all, so this claims neither. */
function partReadSentence(partReadInvoices: readonly (string | null)[]): string[] {
  return partReadInvoices.length > 0
    ? [`Xero did not give the payments in full for ${partReadInvoices.length} invoice(s): ${numbered("invoice", partReadInvoices)}, so the app may not have dealt with every payment. Check each invoice in Xero and the bank statement, or try again later.`]
    : [];
}

function summary(
  changed: number, invoices: number, creditNotes: number, partReadInvoices: (string | null)[], contactFields = 0,
  missingRefundNotes: MissingRefundNote[] = [], missingInvoices: { id: string; number: string | null }[] = [],
  retiredRefundNotes: RetiredRefundNote[] = [],
) {
  const toRetire = missingRefundNotes.filter((note) => !note.recountOwed);
  const owed = missingRefundNotes.filter((note) => note.recountOwed);
  return {
    changed, invoices, creditNotes, contactFields, missingRefundNotes, retiredRefundNotes, missingInvoiceIds: missingInvoices.map((invoice) => invoice.id),
    message: [
      ...(changed + contactFields > 0
        ? [`Updated ${changed} financial record(s) and ${contactFields} contact field(s); checked ${invoices} invoice(s) and ${creditNotes} credit note(s).`]
        // Not known while an invoice's cash was read only in part.
        : partReadInvoices.length > 0 ? [] : ["Already in step."]),
      ...partReadSentence(partReadInvoices),
      ...(toRetire.length > 0
        ? [`Xero has no such note for ${toRetire.length} refund-note link(s): ${numbered("refund note", toRetire.map((note) => note.number))}. Check the connected Xero organisation before retiring one.`]
        : []),
      ...(owed.length > 0
        ? [`${owed.length} retired refund-note link(s) still need their refunded total and cover recounted: ${numbered("refund note", owed.map((note) => note.number))}. Use Finish recount.`]
        : []),
      ...(retiredRefundNotes.length > 0
        ? [`${retiredRefundNotes.length} refund-note link(s) retired here: ${numbered("refund note", retiredRefundNotes.map((note) => note.number))}. If the connected organisation holds the note after all, use Undo retirement: it is refused where another credit note has replaced this one since.`]
        : []),
      ...(missingInvoices.length > 0
        ? [`Xero has no such invoice for ${missingInvoices.length} linked invoice(s): ${numbered("invoice", missingInvoices.map((invoice) => invoice.number))}; they were not synced.`]
        : []),
    ].join(" "),
  };
}

export async function syncMemberFromXeroNow(memberId: string) {
  await requireConnection();
  const member = await prisma.member.findUnique({ where: { id: memberId }, select: { xeroContactId: true } });
  if (!member) throw new XeroSyncNowError("Member not found.", 404);
  if (!member.xeroContactId) throw new XeroSyncNowError("Link the member to a Xero contact first.", 409);
  const bookings = await prisma.booking.findMany({ where: { memberId }, select: { id: true } });
  const ids = bookings.map((booking) => booking.id);
  const before = await businessSnapshot(memberId, ids);
  const contact = await reconcileXeroContact(member.xeroContactId);
  const { invoices, notes } = await contactDocuments(member.xeroContactId);
  const invoiceIds = new Set(invoices.flatMap((invoice) => invoice.invoiceID ? [invoice.invoiceID] : []));
  const noteIds = new Set(notes.flatMap((note) => note.creditNoteID ? [note.creditNoteID] : []));
  const { partReadInvoices } = await reconcileDocuments(invoiceIds, noteIds);
  return summary(changesBetween(before, await businessSnapshot(memberId, ids)), invoiceIds.size, noteIds.size, partReadInvoices,
    "backfilledFields" in contact ? contact.backfilledFields : 0);
}

export async function syncBookingFromXeroNow(bookingId: string) {
  await requireConnection();
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId }, select: { memberId: true, payment: { select: { id: true, xeroInvoiceId: true, xeroRefundCreditNoteId: true } } },
  });
  if (!booking) throw new XeroSyncNowError("Booking not found.", 404);
  const [modifications, tasks] = await Promise.all([
    prisma.bookingModification.findMany({ where: { bookingId }, select: { id: true } }),
    prisma.manualRefundTask.findMany({ where: { bookingId }, select: { id: true } }),
  ]);
  const links = await prisma.xeroObjectLink.findMany({ where: {
    active: true, xeroObjectType: { in: ["INVOICE", "CREDIT_NOTE"] }, OR: [
      { localModel: "Booking", localId: bookingId },
      ...(booking.payment ? [{ localModel: "Payment", localId: booking.payment.id }] : []),
      { localModel: "BookingModification", localId: { in: modifications.map((row) => row.id) } },
      { localModel: "ManualRefundTask", localId: { in: tasks.map((row) => row.id) } },
    ],
  }, select: { xeroObjectId: true, xeroObjectType: true, xeroObjectNumber: true, role: true } });
  // A reversal invoice records money back in Stripe. It is not a bill to sync as the booking's invoice (`INV-PAY-151`).
  const invoiceIds = new Set(
    links
      .filter((link) => link.xeroObjectType === "INVOICE" && link.role !== CARD_REFUND_REVERSAL_INVOICE_ROLE)
      .map((link) => link.xeroObjectId),
  );
  const noteIds = new Set(links.filter((link) => link.xeroObjectType === "CREDIT_NOTE").map((link) => link.xeroObjectId));
  if (booking.payment?.xeroRefundCreditNoteId) noteIds.add(booking.payment.xeroRefundCreditNoteId);
  // A retired link whose recount is owed is inactive, so it is added here to be offered again.
  const refundLinks = await refundLinksOfPayment(booking.payment?.id);
  for (const link of refundLinks) noteIds.add(link.note.creditNoteId);
  if (booking.payment?.xeroInvoiceId) invoiceIds.add(booking.payment.xeroInvoiceId);
  if (invoiceIds.size + noteIds.size === 0) throw new XeroSyncNowError("This booking has no linked Xero invoices or credit notes.", 409);
  const before = await businessSnapshot(bookingOwner(booking).memberId, [bookingId]);
  // The invoice's credit-note summaries identify notes without reading another
  // contact's documents. Include historical allocation links for deleted allocations.
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  // #5233: an invoice Xero cannot find (raised in another organisation before a reconnect, say) is named and passed
  // over, so the booking's refund notes are still checked and a missing one can be retired.
  const missingInvoices: { id: string; number: string | null }[] = [];
  const invoiceNumber = (id: string) => links.find((link) => link.xeroObjectType === "INVOICE" && link.xeroObjectId === id && link.xeroObjectNumber)?.xeroObjectNumber ?? null;
  for (const id of invoiceIds) {
    const response = await callXeroApi(() => xero.accountingApi.getInvoice(tenantId, id), {
      operation: "getInvoice", resourceType: "INVOICE", workflow: "syncFromXeroNow", context: "syncFromXeroNow booking invoice",
    }).catch((error: unknown) => {
      if (getXeroErrorStatusCode(error) === 404) return null;
      throw error;
    });
    const invoice = response?.body.invoices?.[0];
    if (!invoice?.invoiceID) {
      missingInvoices.push({ id, number: invoiceNumber(id) });
      continue;
    }
    for (const note of invoice.creditNotes ?? []) if (note.creditNoteID) noteIds.add(note.creditNoteID);
  }
  for (const { id } of missingInvoices) invoiceIds.delete(id);
  const allocations = await prisma.xeroObjectLink.findMany({ where: {
    xeroObjectType: "ALLOCATION", OR: [...invoiceIds].map((id) => ({ metadata: { path: ["invoiceId"], equals: id } })),
  }, select: { metadata: true } });
  for (const allocation of allocations) {
    const parsed = z.object({ creditNoteId: z.string() }).safeParse(allocation.metadata);
    if (parsed.success) noteIds.add(parsed.data.creditNoteId);
  }
  const { missingRefundNotes, partReadInvoices } = await reconcileDocuments(invoiceIds, noteIds, refundLinks);
  return summary(changesBetween(before, await businessSnapshot(bookingOwner(booking).memberId, [bookingId])), invoiceIds.size + missingInvoices.length, noteIds.size, partReadInvoices, 0, missingRefundNotes, missingInvoices, refundLinks.flatMap((link) => link.retired ? [link.retired] : []));
}

/** A retired link the booking sync lists for an explicit officer Undo, never restored by syncing. */
export interface RetiredRefundNote extends MissingRefundNote {
  linkId: string;
  retiredAt: string | null;
}

type RefundLinkOfBooking = { note: MissingRefundNote; active: boolean; recountOwed: boolean; retired: RetiredRefundNote | null };

/** The payment's refund-note links: active ones, plus every standing retirement for the officer's Undo (#5678). */
async function refundLinksOfPayment(paymentId: string | undefined): Promise<RefundLinkOfBooking[]> {
  if (!paymentId) return [];
  const rows = await prisma.xeroObjectLink.findMany({
    where: { localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", role: { in: [...REFUND_NOTE_LINK_ROLES] } },
    select: { id: true, localModel: true, localId: true, xeroObjectType: true, xeroObjectId: true, xeroObjectNumber: true, role: true, active: true, metadata: true },
  });
  const links: RefundLinkOfBooking[] = [];
  for (const row of rows) {
    const role = REFUND_NOTE_LINK_ROLES.find((candidate) => candidate === row.role);
    const retired = readRetiredNotFoundInXero(row.metadata);
    const standing = isStandingRetirement(row);
    // A retirement Xero's own void overtook owes no recount of its own: the void made one.
    const recountOwed = !row.active && standing && retired?.recounted === false;
    if (!role || (!row.active && !retired)) continue;
    const note: MissingRefundNote = { creditNoteId: row.xeroObjectId, number: row.xeroObjectNumber, role, paymentId, countedCents: getRefundContributionCentsFromCreditNoteMetadata(row.metadata), recountOwed };
    // A retired link is DELETED, so it counts nothing now: Undo's confirm step names the refund it would count again,
    // by the figure the undo itself judges (`retiredLinkFigureCents`).
    const undoable = retired && standing
      ? { ...note, countedCents: await retiredLinkFigureCents(prisma, row), linkId: row.id, retiredAt: retired.retiredAt }
      : null;
    links.push({ active: row.active, recountOwed, note, retired: undoable });
  }
  return links;
}

export async function syncClubFromXeroNow() {
  await requireConnection();
  const result = await runXeroInboundCronCycle();
  if ("skipped" in result) return { message: result.message, result };
  const count = (value: unknown, key: string) => {
    const amount = asRecord(value)?.[key];
    return typeof amount === "number" ? amount : 0;
  };
  const inbound = asRecord(result.inboundReconciliation) ?? {};
  const mirror = result.creditNoteMirror;
  const errors = count(inbound.inbound, "failed") + count(inbound.contactReconciliation, "errors")
    + count(inbound.membershipReconciliation, "errors") + count(inbound.invoiceReconciliation, "failed")
    + count(mirror, "readFailures") + count(mirror, "mirrorFailures");
  if (errors > 0) throw new XeroSyncNowError(`The sync partly completed with ${errors} failed read(s) or repair(s). Check Xero Sync and retry.`, 502);
  const events = count(inbound.inbound, "succeeded");
  const records = count(inbound.contactReconciliation, "created") + count(inbound.contactReconciliation, "updated") + count(inbound.membershipReconciliation, "updated");
  const invoices = count(inbound.invoiceReconciliation, "succeeded");
  const writtenDown = count(mirror, "writtenDown");
  const restored = count(mirror, "restored");
  // ALP-1342: typed, so renaming the field fails the type check rather than losing the sentence.
  const { partReadInvoiceNumbers = [] } = (result.inboundReconciliation ?? {}) as Partial<RunXeroInboundReconciliationCycleResult>;
  const reconciled = events + records + invoices + writtenDown + restored === 0 ? "Already in step."
    : `Reconciled ${events} event(s), updated ${records} contact or membership record(s), checked ${invoices} invoice(s), and mirrored ${writtenDown + restored} credit note(s).`;
  const message = [reconciled, ...partReadSentence(partReadInvoiceNumbers)].join(" ");
  return { message, events, records, invoices, writtenDown, restored, result };
}

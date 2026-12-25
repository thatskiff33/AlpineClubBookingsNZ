/**
 * Read-only list of the organisations' bank transfers the app wrongly reported
 * as account credit (ALP-1111, `INV-PAY-117`, `INV-PAY-126`). Printed by
 * `pnpm run payments:audit-ib-settled-cash`.
 *
 * Until ALP-1111, a transfer that arrived when the lodge had no beds left
 * cancelled an organisation's booking with no hand-back task, said the money
 * was held as account credit, and queued an account-credit note. An organisation
 * has no account, so nothing was credited; and once that note was in Xero the
 * payment read as refunded, so no screen offers the money back.
 *
 * An organisation's cancelled booking is listed when the app queued that note
 * for its payment - written in the settle's own transaction - or recorded the
 * credit beside that cancellation, and no member credit exists for the
 * cancellation: a booking moved to an organisation after its member was credited
 * is not one of these. No settle since writes either record, so a booking put
 * right since stays listed: the list says where to look, not what is owed.
 *
 * REPORT ONLY - IT NEVER WRITES, NEVER REPAIRS AND CALLS NO PROVIDER.
 */
import { BookingEventType, BookingStatus, CreditType, ManualRefundTaskKind, PaymentSource } from "@prisma/client";
import type { ClubFormat } from "@/lib/club-format";
import { NOT_NON_CANCELLATION_HAND_BACK_WHERE } from "@/lib/manual-refund-task-settlement-rules";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";
import { ACCOUNT_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { IB_LATE_CAPACITY_CANCEL_REASON } from "@/lib/xero-inbound/ib-receipt-reasons";
import { XERO_OUTBOX_ACCOUNT_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";

export interface OrganisationLateCashRow {
  paymentId: string;
  bookingId: string;
  xeroInvoiceNumber: string | null;
  paymentAmountCents: number;
  refundedAmountCents: number;
  /** What the app said it credited; null when its record of saying so is missing. */
  reportedCreditCents: number | null;
  /** The account-credit note: in Xero, queued with the outbox's status, or never queued. */
  creditNote: { state: "inXero"; xeroCreditNoteId: string } | { state: "queued"; status: string } | { state: "none" };
  /** A cancellation's hand-back task names the payment, so an officer may have settled it already; never an edit's or a refund request's. */
  handBackTask: boolean;
}

export async function auditOrganisationLateCash(
  db: Pick<typeof prisma, "payment" | "xeroObjectLink" | "xeroSyncOperation"> = prisma,
): Promise<OrganisationLateCashRow[]> {
  const operations = await db.xeroSyncOperation.findMany({
    where: { localModel: "Payment", queueType: XERO_OUTBOX_ACCOUNT_CREDIT_NOTE_TYPE },
    select: { localId: true, status: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const statusByPayment = new Map(operations.map((operation) => [operation.localId, operation.status]));
  const events = { some: { type: BookingEventType.CANCELLED, reason: IB_LATE_CAPACITY_CANCEL_REASON } };
  const payments = await db.payment.findMany({
    where: {
      source: PaymentSource.INTERNET_BANKING,
      booking: { organisationId: { not: null }, status: BookingStatus.CANCELLED, creditsFromCancellation: { none: { type: CreditType.CANCELLATION_REFUND } } },
      OR: [
        { id: { in: operations.flatMap((operation) => operation.localId ?? []) } },
        { booking: { AND: [{ events }, { events: { some: { type: BookingEventType.CREDITED } } }] } },
      ],
    },
    select: {
      id: true,
      bookingId: true,
      amountCents: true,
      refundedAmountCents: true,
      xeroInvoiceNumber: true,
      booking: {
        select: {
          events: { where: { type: BookingEventType.CREDITED }, select: { amountCents: true }, orderBy: [{ occurredAt: "asc" }, { id: "asc" }], take: 1 },
        },
      },
      manualRefundTasks: { where: { kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK, ...NOT_NON_CANCELLATION_HAND_BACK_WHERE }, select: { id: true }, take: 1 },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (payments.length === 0) return [];
  const notes = await db.xeroObjectLink.findMany({
    where: { localModel: "Payment", localId: { in: payments.map((payment) => payment.id) }, xeroObjectType: "CREDIT_NOTE", role: ACCOUNT_CREDIT_NOTE_ROLE, active: true },
    select: { localId: true, xeroObjectId: true },
  });
  const noteByPayment = new Map(notes.map((note) => [note.localId, note.xeroObjectId]));

  return payments.map((payment) => {
    const xeroCreditNoteId = noteByPayment.get(payment.id);
    const status = statusByPayment.get(payment.id);
    return {
      paymentId: payment.id,
      bookingId: payment.bookingId,
      xeroInvoiceNumber: payment.xeroInvoiceNumber,
      paymentAmountCents: payment.amountCents,
      refundedAmountCents: payment.refundedAmountCents,
      reportedCreditCents: payment.booking.events[0]?.amountCents ?? null,
      creditNote: xeroCreditNoteId ? { state: "inXero", xeroCreditNoteId } : status ? { state: "queued", status } : { state: "none" },
      handBackTask: payment.manualRefundTasks.length > 0,
    };
  });
}

const WHAT_TO_DO =
  "No account holds this money. Settle each booking by the steps under \"Organisations' transfers once reported as credited (ALP-1111)\" in docs/MAINTENANCE.md. Do not ask anyone for money from this list.";

export function formatOrganisationLateCashReport(rows: readonly OrganisationLateCashRow[], format: ClubFormat): string {
  const money = (cents: number) => formatCents(cents, format);
  const lines = [
    "Organisations' bank transfers reported as account credit that was never given (ALP-1111, INV-PAY-117)",
    `  bookings to check: ${rows.length}`,
  ];
  if (rows.length === 0) return lines.join("\n");
  lines.push("");
  for (const row of rows) {
    const note =
      row.creditNote.state === "inXero"
        ? `account-credit note ${row.creditNote.xeroCreditNoteId} is in Xero`
        : row.creditNote.state === "queued"
          ? `account-credit note not in Xero yet (Xero operation ${row.creditNote.status})`
          : "no account-credit note was queued";
    lines.push(
      `  booking ${row.bookingId} payment ${row.paymentId} invoice ${row.xeroInvoiceNumber ?? "not recorded"}: reported as credited ${row.reportedCreditCents === null ? "(not recorded)" : money(row.reportedCreditCents)}, payment figure ${money(row.paymentAmountCents)}, refunded ${money(row.refundedAmountCents)}; ${note}${row.handBackTask ? "; a hand-back task names this payment, so read it first" : ""}`,
    );
  }
  lines.push("", WHAT_TO_DO);
  return lines.join("\n");
}

/**
 * ALP-1125 (`INV-PAY-183`): the officer's record of a re-issued ask whose
 * invoice was not queued, because another invoice for the same booking change
 * is on its way, was sent, or may be in Xero from a send it never answered.
 *
 * Nothing else lists that money: the booking-vs-Xero repair pass reads ANY
 * create on the reducing change as its invoice, whatever that one bills. The
 * audit log is where the review charge path records the same thing
 * (`recordUncollectedEditReviewChargeShare`).
 */
import { createAuditLog } from "@/lib/audit";
import { bookingOwner } from "@/lib/booking-owner";
import { getClubFormat } from "@/lib/club-format-settings";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";
import { asRecord } from "@/lib/xero-json";
import { readSupplementaryInvoiceAttempts } from "@/lib/xero-supplementary-invoice-attempts";
import { withCard } from "@/lib/xero-supplementary-invoice-refusals";
import type { XeroSupplementaryInvoiceEnqueueOutcome } from "@/lib/xero-supplementary-invoice-statuses";

export const REISSUED_ASK_INVOICE_NOT_QUEUED_ACTION = "booking.reissuedAsk.invoiceNotQueued";

/**
 * Records it once for a change. Not where the invoice in the way is this ask's
 * own, sent or failed: it bills the same money and is on the operations list
 * itself. The door and its recovery's replay both ask, one after the other: the
 * recovery's claim keeps them apart. Returns whether a record was written.
 */
export async function recordReissuedAskInvoiceNotQueued(ask: {
  outcome: XeroSupplementaryInvoiceEnqueueOutcome;
  bookingId: string;
  bookingModificationId: string;
  paymentIntentId: string;
  invoiceCents: number;
}): Promise<boolean> {
  if (ask.outcome !== "short-sent" && ask.outcome !== "short-in-flight") return false;
  const { bookingId, bookingModificationId, paymentIntentId, invoiceCents } = ask;

  const { rows } = await readSupplementaryInvoiceAttempts(prisma, { localModel: "BookingModification", changeIds: [bookingModificationId] });
  if (rows.some((row) => asRecord(row.requestPayload)?.paymentIntentId === paymentIntentId)) return false;

  const recorded = await prisma.auditLog.findMany({
    where: { action: REISSUED_ASK_INVOICE_NOT_QUEUED_ACTION, targetId: bookingId },
    select: { metadata: true },
  });
  if (recorded.some((record) => asRecord(record.metadata)?.bookingModificationId === bookingModificationId)) return false;

  const booking = await prisma.booking.findUnique({ where: { id: bookingId }, select: { memberId: true } });
  const amount = formatCents(invoiceCents, await getClubFormat());
  await createAuditLog({
    action: REISSUED_ASK_INVOICE_NOT_QUEUED_ACTION,
    subjectMemberId: booking ? bookingOwner(booking).memberId : null,
    targetId: bookingId,
    entityType: "Booking",
    entityId: bookingId,
    category: "payment",
    severity: "important",
    outcome: "failure",
    summary: `No Xero invoice was queued for the ${amount} this booking's price reduction left to pay`,
    // The ask is always a card request, so an officer billing it by hand is told to look for its payment.
    details: withCard(`A price reduction left the member a smaller extra of ${amount} to pay, and its own Xero invoice was not queued. Another Xero invoice for the same booking change is on its way, was already sent, or may be in Xero from an attempt Xero never answered, and a second one beside it could bill the same money twice. Check the Xero invoices for this booking. If one of them bills the ${amount}, nothing is missing. If not, bill what is missing by hand. Only once everything owed for this booking change is billed, mark every failed operation for it resolved in Xero Operations: a failed one retried later would bill the member again. Record what was done.`),
    metadata: { bookingModificationId, paymentIntentId, invoiceCents, enqueueOutcome: ask.outcome },
  });
  return true;
}

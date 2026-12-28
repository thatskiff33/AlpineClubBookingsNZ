/**
 * ALP-1125 (`INV-PAY-183`): the officer's record of a card ask whose invoice
 * was not queued, because another invoice for the same booking change is on its
 * way, was sent, may be in Xero from a send it never answered, or was marked by an
 * officer as theirs (ALP-1225). The ask is one
 * a price reduction re-issued, or (ALP-1154) one a booking change added, whose
 * deferred invoice a folding increase or a recovered card request asks for.
 *
 * Nothing else lists that money: the booking-vs-Xero repair pass reads ANY
 * create on the change as its invoice, whatever that one bills. The
 * audit log is where the review charge path records the same thing
 * (`recordUncollectedEditReviewChargeShare`).
 */
import { createAuditLog } from "@/lib/audit";
import { bookingOwner } from "@/lib/booking-owner";
import { getClubFormat } from "@/lib/club-format-settings";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";
import { asRecord } from "@/lib/xero-json";
import { isActiveAttempt, readSupplementaryInvoiceAttempts } from "@/lib/xero-supplementary-invoice-attempts";
import { LOOK_IN_XERO_FIRST, MARK_BEFORE_RAISING, RAISE_NOTHING_WHILE_ONE_MAY_GO, withCard } from "@/lib/xero-supplementary-invoice-refusals";
import type { XeroSupplementaryInvoiceEnqueueOutcome } from "@/lib/xero-supplementary-invoice-statuses";

export const REISSUED_ASK_INVOICE_NOT_QUEUED_ACTION = "booking.reissuedAsk.invoiceNotQueued";

/** What each kind of ask is called in the record: in its summary, and at the start of its details. */
const WORDING = {
  "price-reduction-left": {
    summary: (amount: string) => `the ${amount} this booking's price reduction left to pay`,
    details: (amount: string) => `A price reduction left the member a smaller extra of ${amount} to pay`,
  },
  "booking-change-added": {
    summary: (amount: string) => `the ${amount} a change to this booking added`,
    details: (amount: string) => `A booking change added ${amount} for the member to pay`,
  },
} as const;

/**
 * Records it once for a change. Not where the invoice in the way is this ask's
 * own, sent or failed: it bills the same money and is on the operations list
 * itself. Nor where one queued, or standing in Xero, already bills the figure.
 * The door and its recovery's replay both ask, one after the other: the
 * recovery's claim keeps them apart. No lock does, so a later edit asking in the
 * same instant could leave a second copy to read. It moves no money. Returns whether a record was written.
 */
export async function recordReissuedAskInvoiceNotQueued(ask: {
  kind: keyof typeof WORDING;
  outcome: XeroSupplementaryInvoiceEnqueueOutcome;
  bookingId: string;
  bookingModificationId: string;
  paymentIntentId: string;
  invoiceCents: number;
}): Promise<boolean> {
  if (ask.outcome !== "short-sent" && ask.outcome !== "short-in-flight" && ask.outcome !== "officer-marked") return false;
  const { bookingId, bookingModificationId, paymentIntentId, invoiceCents } = ask;

  const { rows, covers, standsInXero } = await readSupplementaryInvoiceAttempts(prisma, { localModel: "BookingModification", changeIds: [bookingModificationId] });
  if (rows.some((row) => asRecord(row.requestPayload)?.paymentIntentId === paymentIntentId)) return false;
  const billed = { localId: bookingModificationId, changeIds: [bookingModificationId], cents: invoiceCents };
  if (rows.some((row) => (isActiveAttempt(row) || standsInXero(row)) && covers(row, billed))) return false;

  const recorded = await prisma.auditLog.findMany({
    where: { action: REISSUED_ASK_INVOICE_NOT_QUEUED_ACTION, targetId: bookingId },
    select: { metadata: true },
  });
  if (recorded.some((record) => asRecord(record.metadata)?.bookingModificationId === bookingModificationId)) return false;

  const booking = await prisma.booking.findUnique({ where: { id: bookingId }, select: { memberId: true } });
  const amount = formatCents(invoiceCents, await getClubFormat());
  const inTheWay =
    ask.outcome === "officer-marked"
      ? `An officer marked an earlier Xero invoice for the same booking change resolved or non-replayable, so that part is theirs to bill, and the app does not say how much of this they billed. ${LOOK_IN_XERO_FIRST}`
      : "Another Xero invoice for the same booking change is on its way, was already sent, or may be in Xero from an attempt Xero never answered, and a second one beside it could bill the same money twice.";
  await createAuditLog({
    action: REISSUED_ASK_INVOICE_NOT_QUEUED_ACTION,
    subjectMemberId: booking ? bookingOwner(booking).memberId : null,
    targetId: bookingId,
    entityType: "Booking",
    entityId: bookingId,
    category: "payment",
    severity: "important",
    outcome: "failure",
    summary: `No Xero invoice was queued for ${WORDING[ask.kind].summary(amount)}`,
    // The ask is always a card request, so an officer billing it by hand is told to look for its payment.
    details: withCard(`${WORDING[ask.kind].details(amount)}, and its own Xero invoice was not queued. ${inTheWay} ${RAISE_NOTHING_WHILE_ONE_MAY_GO} ${MARK_BEFORE_RAISING} Then check the Xero invoices for this booking. If one of them bills the ${amount}, nothing is missing. If not, bill what is missing by hand. Where an invoice for it was voided, find out why first: it may have been voided on purpose. Only once everything owed for this booking change is billed, mark every failed operation for it resolved in Xero Operations: a failed one retried later would bill the member again. Record what was done.`),
    metadata: { bookingModificationId, paymentIntentId, invoiceCents, enqueueOutcome: ask.outcome },
  });
  return true;
}

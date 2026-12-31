import type { Prisma } from "@prisma/client";
import { CAPTURE_KIND_RECEIPTS } from "../../booking-ledger-capture-kinds";
import type { GroupSettlementForPosting } from "../../booking-ledger-group-settlement-posting";
import type { BookingLedgerPosting } from "../../booking-ledger-write";
import { startOfClubDay, type CalendarDate } from "../../club-time";
import { assertGlobalLockHeld } from "../../global-lock-held";
import { CAPTURE_EVIDENCE_KEYS, GROUP_RECEIPT_INVOICE_EVIDENCE_KEY } from "./application-read";
import { bookingOwnerDebtor } from "./booking-journal-read";
import { collectReceiptCredit, receiptFactContext } from "./booking-receipts";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { memberMoneyEventKeys, type MemberMoneyEventKey } from "./keys";
import { postMemberMoneyEvent } from "./post";
import { linkLegacyLinesToPostedBatch } from "./store";
import { readSettlementGroupReceipts, type GroupPaymentIdentity, type SettlementGroupReceipt } from "./stripe-clearing-read";
import { unwindSupersededGroupCapture } from "./superseded-group-capture";

/** Whether a posted receipt may be this payment's: it names it, or does not say enough to rule it out. */
function mayBeReceiptOf(posted: SettlementGroupReceipt["payment"], payment: GroupPaymentIdentity): boolean {
  if (posted.kind === "UNPROVEN") return true;
  if (posted.kind === "CARD") return payment.kind === "CARD" && posted.intent === payment.intent;
  return payment.kind === "BANK" && (posted.invoice === null || posted.invoice === payment.invoice);
}

/**
 * The key this payment's receipt posts under, or null when it must not post (ALP-1367, ALP-1418). A settlement refunded
 * in full can be paid again, and each payment has its own receipt, once: the first keeps the settlement's own key, and a
 * later one takes its card intent's or its Xero invoice's. One already recorded, under any key and even if since
 * reversed, is never recorded again. A later payment is taken as different only on the evidence of every receipt already
 * posted; where one does not say which payment it was, nothing posts and the group census lists the gap.
 */
async function nextReceiptKey(tx: Prisma.TransactionClient, settlementId: string, payment: GroupPaymentIdentity | null): Promise<MemberMoneyEventKey | null> {
  const posted = await readSettlementGroupReceipts(tx, settlementId);
  if (posted.length === 0) return memberMoneyEventKeys.groupReceipt(settlementId);
  if (!payment || posted.some((receipt) => mayBeReceiptOf(receipt.payment, payment))) return null;
  return payment.kind === "CARD" ? memberMoneyEventKeys.groupCardReceipt(settlementId, payment.intent) : memberMoneyEventKeys.groupBankReceipt(settlementId, payment.invoice);
}

/** Which payment the settlement is on now, by what paid it; null when it names none. */
function currentPayment(source: GroupSettlementForPosting["source"], fact: { stripePaymentIntentId: string | null; xeroInvoiceId: string | null }): GroupPaymentIdentity | null {
  if (source === "STRIPE") return fact.stripePaymentIntentId ? { kind: "CARD", intent: fact.stripePaymentIntentId } : null;
  return fact.xeroInvoiceId ? { kind: "BANK", invoice: fact.xeroInvoiceId } : null;
}

export async function postGroupSettlementReceipt(tx: Prisma.TransactionClient, context: BookingJournalContext,
  settlement: GroupSettlementForPosting, shares: readonly BookingLedgerPosting[], receiptDate?: CalendarDate | Date | null): Promise<void> {
  if (isBookingJournalInactive(context)) return;
  await assertGlobalLockHeld(tx, "Post group settlement receipt");
  const fact = await tx.groupBookingSettlement.findUniqueOrThrow({ where: { id: settlement.id }, select: { paidAt: true,
    stripePaymentIntentId: true, xeroInvoiceId: true, groupBooking: { select: { organiserBookingId: true } } } });
  // M6b: an earlier delivery may have recorded this same payment as settling nothing. It is owed back to nobody now, even
  // when the checks below leave the group without a receipt.
  if (fact.stripePaymentIntentId) {
    await unwindSupersededGroupCapture(tx, context, { bookingId: fact.groupBooking.organiserBookingId, paymentIntentId: fact.stripePaymentIntentId });
  }
  if (!shares.length) return;
  const eventKey = await nextReceiptKey(tx, settlement.id, currentPayment(settlement.source, fact));
  if (!eventKey) return;
  const lines = await tx.bookingLedgerLine.findMany({ where: { postingKey: { in: shares.map((share) => share.postingKey) } },
    include: { booking: { select: { memberId: true, organisationId: true } } }, orderBy: { bookingId: "asc" } });
  if (lines.length !== shares.length || lines.reduce((sum, line) => sum + line.amountCents, 0) !== settlement.amountCents) return;
  const amounts = new Map(shares.map((share) => [share.postingKey, share.unitCents]));
  if (lines.some((line) => !line.postingKey || amounts.get(line.postingKey) !== line.amountCents)) return;
  const kind = lines[0]?.kind;
  if ((kind !== "BANK_RECEIPT" && kind !== "CARD_CAPTURE") || lines.some((line) => line.kind !== kind || line.amountCents <= 0)) return;
  const charges = await tx.memberMoneyEvent.count({ where: { eventKey: { in: lines.map((line) => memberMoneyEventKeys.bookingCharge(line.bookingId)) } } });
  if (charges !== lines.length) return;
  const evidence = { settlementId: settlement.id, organiserBookingId: fact.groupBooking.organiserBookingId,
    [CAPTURE_EVIDENCE_KEYS.receipt]: fact.stripePaymentIntentId, [GROUP_RECEIPT_INVOICE_EVIDENCE_KEY]: fact.xeroInvoiceId };
  // The live settle writes paidAt after this door; Xero's civil payment date travels with the call. Beside an earlier
  // receipt, paidAt is still that payment's, so a later one the provider gives no date for takes the settle's own.
  const recordedAt = eventKey === memberMoneyEventKeys.groupReceipt(settlement.id) ? fact.paidAt : null;
  const at = typeof receiptDate === "string" ? new Date(startOfClubDay(receiptDate, context.zone)) : receiptDate ?? recordedAt;
  const clock = at ? receiptFactContext(context, at) : context;
  const source = { kind: "PROVIDER_FACT" as const, id: settlement.id, version: eventKey };
  const instrument = CAPTURE_KIND_RECEIPTS[kind];
  const children = lines.map((line) => ({ line, booking: { bookingId: line.bookingId, lodgeId: line.lodgeId }, debtor: bookingOwnerDebtor(line.booking) }));
  const receipt = await postMemberMoneyEvent(tx, clock, { kind: "RECEIPT", eventKey, origin: instrument.origin, source,
    reason: "Group organiser settlement", legs: [
      { type: "amount", account: instrument.cash, side: "DEBIT", amountCents: settlement.amountCents, evidence },
      ...children.map(({ line, booking, debtor }) => ({ type: "amount" as const, account: "MEMBER_RECEIVABLE" as const,
        side: "CREDIT" as const, amountCents: line.amountCents, booking, debtor, evidence: { ...evidence, settlementLineId: line.id } })),
    ] });
  const credits = await tx.memberMoneyLine.findMany({ where: { journalId: receipt.journalId, account: "MEMBER_RECEIVABLE", side: "CREDIT" } });
  for (const { line, booking, debtor } of children) {
    const sourceLine = credits.find((credit) => credit.bookingId === line.bookingId)!;
    await linkLegacyLinesToPostedBatch(tx, { journalId: receipt.journalId, receivableLegId: sourceLine.id,
      lines: [{ id: line.id, version: line.postingKey ?? line.id }] });
    await collectReceiptCredit(tx, clock, { booking, debtor, eventKey, eventId: receipt.eventId, sourceLine,
      collectKey: memberMoneyEventKeys.groupCollect(settlement.id, line.bookingId), source, applicationId: line.id });
  }
}

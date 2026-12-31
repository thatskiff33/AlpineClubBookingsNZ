import type { Prisma } from "@prisma/client";
import { CAPTURE_KIND_RECEIPTS } from "../../booking-ledger-capture-kinds";
import type { GroupSettlementForPosting } from "../../booking-ledger-group-settlement-posting";
import type { BookingLedgerPosting } from "../../booking-ledger-write";
import { startOfClubDay, type CalendarDate } from "../../club-time";
import { assertGlobalLockHeld } from "../../global-lock-held";
import { CAPTURE_EVIDENCE_KEYS } from "./application-read";
import { bookingOwnerDebtor } from "./booking-journal-read";
import { collectReceiptCredit, receiptFactContext } from "./booking-receipts";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { memberMoneyEventKeys, type MemberMoneyEventKey } from "./keys";
import { postMemberMoneyEvent } from "./post";
import { linkLegacyLinesToPostedBatch } from "./store";
import { readSettlementGroupReceipts } from "./stripe-clearing-read";
import { unwindSupersededGroupCapture } from "./superseded-group-capture";

/**
 * The key this payment's receipt posts under, or null when it must not post (ALP-1367). A settlement refunded in full
 * can be paid again by card, and each payment has its own receipt, once: the first keeps the settlement's own key, and
 * a later card payment takes its intent's. One already recorded, under either key and even if since reversed, is never
 * recorded again. A later payment is taken as different only on the evidence of every receipt already posted; where one
 * does not say which payment it was, nothing posts and the group census lists the gap.
 */
async function nextReceiptKey(tx: Prisma.TransactionClient, settlement: GroupSettlementForPosting, paymentIntentId: string | null): Promise<MemberMoneyEventKey | null> {
  const posted = await readSettlementGroupReceipts(tx, settlement.id);
  if (posted.length === 0) return memberMoneyEventKeys.groupReceipt(settlement.id);
  if (settlement.source !== "STRIPE" || !paymentIntentId) return null;
  if (posted.some(({ payment }) => payment.kind === "UNPROVEN" || (payment.kind === "CARD" && payment.intent === paymentIntentId))) return null;
  return memberMoneyEventKeys.groupCardReceipt(settlement.id, paymentIntentId);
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
  const eventKey = await nextReceiptKey(tx, settlement, fact.stripePaymentIntentId);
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
    [CAPTURE_EVIDENCE_KEYS.receipt]: fact.stripePaymentIntentId, xeroInvoiceId: fact.xeroInvoiceId };
  // The live settle writes paidAt after this door; Xero's civil payment date travels with the call.
  const at = typeof receiptDate === "string" ? new Date(startOfClubDay(receiptDate, context.zone)) : receiptDate ?? fact.paidAt;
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

import type { Prisma } from "@prisma/client";
import type { Invoice } from "xero-node";
import { CAPTURE_KIND_RECEIPTS } from "../../booking-ledger-capture-kinds";
import { LEDGER_ROWS_OLDEST_FIRST } from "../../payment-ledger-order";
import { startOfClubDay } from "../../club-time";
import { assertGlobalLockHeld } from "../../global-lock-held";
import { providerAmountToCents } from "../../money-provider-amount";
import { ORGANISER_EXTRA_RECEIPT_REASON } from "../../organiser-extra-state";
import { CAPTURED_TRANSACTION_STATUS_LIST } from "../../payment-transaction-status";
import { isDeletedXeroPaymentStatus } from "../../xero-payment-status";
import { xeroCalendarDate } from "../../xero-provider-dates";
import { readMemberMoneyApplicationState } from "./application-read";
import { memberMoneyApplicationTotals } from "./application-state";
import { bookingOwnerDebtor, eventPosted } from "./booking-journal-read";
import { collectReceiptCredit, moveMergedDebtorResidue, receiptFactContext, repairExtraReceiptResidue } from "./booking-receipts";
import { extraSettlementLine } from "./extra-receipt-identity";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { memberMoneyEventKeys, type MemberMoneyEventKey } from "./keys";
import { postMemberMoneyEvent, reverseMemberMoneyJournal } from "./post";
import { linkLegacyLinesToPostedBatch } from "./store";

type Db = Prisma.TransactionClient;
const journalSelect = { id: true, eventId: true, reversedBy: { select: { id: true } },
  lines: { select: { id: true } }, applications: { select: { id: true, sourceLineId: true, reversedBy: { select: { id: true } } } } } as const;

/**
 * M6a: this sync's new extra-cash rows become receipts. Existing FAILED rows may be reversed, including the
 * pre-M6a booking receipt; the call that reverses a receipt an earlier one had to keep also receipts the surviving
 * rows that kept cash stood in for. Caller holds global then Payment (INV-LOCK-001..003); settings were resolved
 * before either lock (INV-LOCK-004). No catch-up or provider call.
 */
export async function postOrganiserExtraReceipts(tx: Db, context: BookingJournalContext, input: {
  paymentId: string; transactionIds: readonly string[]; invoice: Invoice;
  /** Rows this call failed: only their retained cash forbids this call's replacement receipts. */
  failedTransactionIds?: readonly string[];
}): Promise<number> {
  if (isBookingJournalInactive(context) || !input.invoice.invoiceID) return 0;
  await assertGlobalLockHeld(tx, "Post organiser extra invoice receipts");
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: input.paymentId },
    include: { booking: { select: { lodgeId: true, memberId: true, organisationId: true } } } });
  if (!await eventPosted(tx, memberMoneyEventKeys.bookingCharge(payment.bookingId))) return 0;
  const booking = { bookingId: payment.bookingId, lodgeId: payment.booking.lodgeId };
  const debtor = bookingOwnerDebtor(payment.booking);
  const instrument = CAPTURE_KIND_RECEIPTS.BANK_RECEIPT;
  // Member merge takes no global lock. A prior call can have posted after its snapshot; repair every extra
  // receipt on this payment under either key, and its reversal, including other invoices and replayed rows.
  const existing = await tx.paymentTransaction.findMany({ where: { paymentId: payment.id,
    reason: ORGANISER_EXTRA_RECEIPT_REASON }, select: { id: true }, orderBy: [...LEDGER_ROWS_OLDEST_FIRST] });
  const postedKeys = await repairExtraReceiptResidue(tx, context, booking, debtor, existing);
  const rows = await tx.paymentTransaction.findMany({ where: { paymentId: input.paymentId,
    xeroInvoiceId: input.invoice.invoiceID, reason: ORGANISER_EXTRA_RECEIPT_REASON,
    status: { in: ["FAILED", ...CAPTURED_TRANSACTION_STATUS_LIST] } },
    orderBy: [...LEDGER_ROWS_OLDEST_FIRST] });
  const lines = await tx.bookingLedgerLine.findMany({ where: { bookingId: booking.bookingId, ...extraSettlementLine,
    anchorId: { in: rows.map((row) => row.id) }, reversesLineId: null, amountCents: { gt: 0 } }, include: { reversedBy: true } });
  const state = await readMemberMoneyApplicationState(tx, booking.bookingId);
  const refundIds = new Set(state.obligations.filter((o) => o.kind === "REFUND").map((o) => o.id));
  const funded = memberMoneyApplicationTotals({ ...state, reservations: [],
    applications: state.applications.filter((a) => refundIds.has(a.obligationId)) }).sources;
  const reversals = [];
  const retained = new Set<string>();
  // Preflight before writing: retaining this reversal's cash forbids its replacement receipts. An older
  // retained receipt must never suppress a later, independent positive delivery.
  for (const row of rows.filter((r) => r.status === "FAILED")) {
    const line = lines.find((l) => l.anchorId === row.id);
    for (const eventKey of postedKeys.get(row.id) ?? []) {
      const receipt = await tx.memberMoneyEvent.findUnique({ where: { eventKey }, select: { journal: { select: journalSelect } } });
      if (!receipt?.journal || receipt.journal.reversedBy) continue;
      // The legacy sync can leave a census gap. Without its reversal line, retain the receipt and
      // suppress this reversal's replacements just as when refund funding prevents reversal.
      if (!line?.reversedBy) {
        retained.add(row.id);
        continue;
      }
      const collection = await tx.memberMoneyEvent.findUnique({ where: { eventKey: memberMoneyEventKeys.collect(eventKey) },
        select: { journal: { select: journalSelect } } });
      const collected = collection?.journal && !collection.journal.reversedBy ? collection.journal : null;
      const sourceIds = [...receipt.journal.lines.map((l) => l.id), ...(collected?.applications.map((a) => a.sourceLineId) ?? [])];
      if (sourceIds.some((id) => (funded.get(id) ?? 0) > 0) || collected?.applications.some((a) => a.reversedBy !== null)) {
        retained.add(row.id);
        continue;
      }
      reversals.push({ row, line: line.reversedBy, receipt: receipt.journal, collection: collected });
    }
  }
  let posted = 0;
  for (const reversal of reversals) {
    const factContext = receiptFactContext(context, reversal.line.postedAt);
    const source = { kind: "PROVIDER_FACT" as const, id: reversal.row.id, version: reversal.line.id };
    if (reversal.collection) {
      await reverseMemberMoneyJournal(tx, factContext, { reversesJournalId: reversal.collection.id, origin: instrument.origin,
        source: { ...source, version: memberMoneyEventKeys.reversal(reversal.collection.id) },
        reason: "Reverse organiser extra receipt collection" });
      posted++;
    }
    // A row with a receipt under both keys reverses both against one legacy line: only the first is its bridge and names it.
    const bridged = await tx.memberMoneySourceLink.findFirst({ where: { bookingLedgerLineId: reversal.line.id }, select: { id: true } });
    const result = await reverseMemberMoneyJournal(tx, factContext, { reversesJournalId: reversal.receipt.id, origin: instrument.origin,
      source: bridged ? { ...source, version: memberMoneyEventKeys.reversal(reversal.receipt.id) } : source, reason: "Reverse organiser extra invoice receipt" });
    const debit = await tx.memberMoneyLine.findFirstOrThrow({ where: { journalId: result.journalId, account: "MEMBER_RECEIVABLE", side: "DEBIT" } });
    if (!bridged) {
      await linkLegacyLinesToPostedBatch(tx, { journalId: result.journalId, receivableLegId: debit.id,
        lines: [{ id: reversal.line.id, version: reversal.line.postingKey ?? reversal.line.id }] });
    }
    await moveMergedDebtorResidue(tx, factContext, booking, debtor, memberMoneyEventKeys.reversal(reversal.receipt.id));
    posted++;
  }
  if (input.failedTransactionIds?.some((id) => retained.has(id))) return posted;
  // A kept receipt stood in for the replacement rows its delivery could not receipt. Once a call reverses and no
  // failed row on the invoice keeps a receipt, it also receipts each captured row after the first failed row that
  // ever held one. Older unreceipted rows are history, and a call that reverses nothing back-posts no row (M9).
  const firstReceiptedFailure = rows.findIndex((r) => r.status === "FAILED" && postedKeys.get(r.id)?.length);
  // Only this door can have withheld a row, so only a row after the payment's first row it receipted itself (its
  // own key) is released. Ledger row order, not a clock: one transaction's rows share `createdAt` (INV-PAY-133).
  // The R01 is no such mark, being older than this door. Earlier cash, and a payment with no such row, wait for M9.
  const ledgerOrder = new Map(existing.map((row, index) => [row.id, index]));
  const firstDoorReceipt = existing.findIndex((r) => postedKeys.get(r.id)?.includes(memberMoneyEventKeys.organiserExtraReceipt(r.id)));
  const released = retained.size === 0 && reversals.length > 0 && firstDoorReceipt >= 0;
  const withheld = (row: { id: string }, index: number) => released && index > firstReceiptedFailure && ledgerOrder.get(row.id)! > firstDoorReceipt;
  for (const [index, row] of rows.entries()) {
    if (row.status === "FAILED" || row.amountCents <= 0) continue;
    if (!input.transactionIds.includes(row.id) && !withheld(row, index)) continue;
    const line = lines.find((l) => l.anchorId === row.id && !l.reversedBy);
    const eventKey: MemberMoneyEventKey = memberMoneyEventKeys.organiserExtraReceipt(row.id);
    // Cash the M4b hook already recorded under its booking-receipt key is not new cash either.
    if (!line || postedKeys.get(row.id)?.length) continue;
    // Amount chooses a date only, never which receipt this call posts. Ambiguous dates use the app record.
    const matches = (input.invoice.payments ?? []).filter((p) => !isDeletedXeroPaymentStatus(p.status)
      && providerAmountToCents(p.amount) === row.amountCents);
    const date = matches.length === 1 ? xeroCalendarDate(matches[0]!.date) : null;
    const factContext = receiptFactContext(context, date ? new Date(startOfClubDay(date, context.zone)) : line.postedAt);
    const source = { kind: "PROVIDER_FACT" as const, id: row.id, version: line.postingKey ?? line.id };
    const evidence = { transactionId: row.id, settlementLineId: line.id, invoiceId: input.invoice.invoiceID,
      xeroPaymentId: matches.length === 1 ? matches[0]!.paymentID ?? null : null, datedBy: date ? "source-date" : "app-record" };
    const receipt = await postMemberMoneyEvent(tx, factContext, { kind: "RECEIPT", eventKey, origin: instrument.origin, source,
      reason: "Organiser extra invoice receipt", legs: [
        { type: "amount", account: instrument.cash, side: "DEBIT", amountCents: row.amountCents, booking, evidence },
        { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: row.amountCents, debtor, booking, evidence },
      ] });
    const sourceLine = await tx.memberMoneyLine.findFirstOrThrow({ where: { journalId: receipt.journalId, account: "MEMBER_RECEIVABLE", side: "CREDIT" } });
    await linkLegacyLinesToPostedBatch(tx, { journalId: receipt.journalId, receivableLegId: sourceLine.id,
      lines: [{ id: line.id, version: line.postingKey ?? line.id }] });
    posted++;
    posted += await collectReceiptCredit(tx, factContext, { booking, debtor, eventKey, eventId: receipt.eventId, sourceLine,
      collectKey: memberMoneyEventKeys.collect(eventKey), source, applicationId: row.id });
  }
  return posted;
}

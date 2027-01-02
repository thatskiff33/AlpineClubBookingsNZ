import type { Prisma } from "@prisma/client";
import type { Invoice } from "xero-node";
import { CAPTURE_KIND_RECEIPTS } from "../../booking-ledger-capture-kinds";
import { LEDGER_ROWS_OLDEST_FIRST } from "../../payment-ledger-order";
import { startOfClubDay } from "../../club-time";
import { assertGlobalLockHeld } from "../../global-lock-held";
import { providerAmountToCents } from "../../money-provider-amount";
import { ORGANISER_EXTRA_RECEIPT_REASON } from "../../organiser-extra-state";
import { CAPTURED_TRANSACTION_STATUS_LIST, isCapturedTransactionStatus } from "../../payment-transaction-status";
import { isDeletedXeroPaymentStatus } from "../../xero-payment-status";
import { xeroCalendarDate } from "../../xero-provider-dates";
import { readMemberMoneyApplicationState } from "./application-read";
import { memberMoneyApplicationTotals } from "./application-state";
import { bookingOwnerDebtor, eventPosted } from "./booking-journal-read";
import { collectReceiptCredit, moveMergedDebtorResidue, receiptFactContext, repairExtraReceiptResidue } from "./booking-receipts";
import { extraReceiptEvents, extraSettlementLine } from "./extra-receipt-identity";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { memberMoneyEventKeys } from "./keys";
import type { MemberMoneyDebtor, MemberMoneyPostingContext } from "./plan";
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
    // Cash the M4b hook already recorded under its booking-receipt key is not new cash either.
    if (!line || postedKeys.get(row.id)?.length) continue;
    // Amount chooses a date only, never which receipt this call posts. Ambiguous dates use the app record.
    const matches = (input.invoice.payments ?? []).filter((p) => !isDeletedXeroPaymentStatus(p.status)
      && providerAmountToCents(p.amount) === row.amountCents);
    const date = matches.length === 1 ? xeroCalendarDate(matches[0]!.date) : null;
    const factContext = receiptFactContext(context, date ? new Date(startOfClubDay(date, context.zone)) : line.postedAt);
    await postExtraReceipt(tx, factContext, { booking, debtor, row, line, evidence: { invoiceId: input.invoice.invoiceID,
      xeroPaymentId: matches.length === 1 ? matches[0]!.paymentID ?? null : null, datedBy: date ? "source-date" : "app-record" } });
    posted++;
    posted += await collectExtraReceipt(tx, factContext, { booking, debtor, row, line });
  }
  return posted;
}

interface ExtraReceipt {
  booking: { bookingId: string; lodgeId: string };
  debtor: MemberMoneyDebtor;
  row: { id: string; amountCents: number };
  /** The row's settlement line in the old ledger. */
  line: { id: string; postingKey: string | null };
}
const extraReceiptSource = ({ row, line }: ExtraReceipt) => ({ kind: "PROVIDER_FACT" as const, id: row.id, version: line.postingKey ?? line.id });

/** One extra's receipt, uncollected: its cash in, its credit on the joiner, and the old line it covers. */
async function postExtraReceipt(tx: Db, at: MemberMoneyPostingContext, extra: ExtraReceipt & { evidence: Record<string, string | null> }): Promise<void> {
  const { booking, debtor, row, line } = extra;
  const instrument = CAPTURE_KIND_RECEIPTS.BANK_RECEIPT;
  const evidence = { transactionId: row.id, settlementLineId: line.id, ...extra.evidence };
  const receipt = await postMemberMoneyEvent(tx, at, { kind: "RECEIPT", eventKey: memberMoneyEventKeys.organiserExtraReceipt(row.id), origin: instrument.origin, source: extraReceiptSource(extra),
    reason: "Organiser extra invoice receipt", legs: [
      { type: "amount", account: instrument.cash, side: "DEBIT", amountCents: row.amountCents, booking, evidence },
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: row.amountCents, debtor, booking, evidence },
    ] });
  const credit = await tx.memberMoneyLine.findFirstOrThrow({ where: { journalId: receipt.journalId, account: "MEMBER_RECEIVABLE", side: "CREDIT" }, select: { id: true } });
  await linkLegacyLinesToPostedBatch(tx, { journalId: receipt.journalId, receivableLegId: credit.id, lines: [{ id: line.id, version: line.postingKey ?? line.id }] });
}

/** What the joiner still owes, collected from an extra's receipt. Returns the batches posted. */
async function collectExtraReceipt(tx: Db, at: MemberMoneyPostingContext, extra: ExtraReceipt): Promise<number> {
  const eventKey = memberMoneyEventKeys.organiserExtraReceipt(extra.row.id);
  const receipt = await tx.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey }, select: { id: true, journal: { select: { id: true } } } });
  const sourceLine = await tx.memberMoneyLine.findFirstOrThrow({ where: { journalId: receipt.journal!.id, account: "MEMBER_RECEIVABLE", side: "CREDIT" } });
  return collectReceiptCredit(tx, at, { booking: extra.booking, debtor: extra.debtor, eventKey, eventId: receipt.id, sourceLine,
    collectKey: memberMoneyEventKeys.collect(eventKey), source: extraReceiptSource(extra), applicationId: extra.row.id });
}

/**
 * #4521 (M9), history alone: one stored extra of a joiner's, on the day its own record says, through the posting above.
 * It is posted and held, or collected once what went back has taken its part. Xero is not asked: the stored row is all
 * there is. Returns whether it did anything: nothing for a row that is no extra, took no money, has no line in the old
 * ledger, or is in the journal already, under either key.
 */
export async function postOrganiserExtraReceiptHistory(tx: Db, context: BookingJournalContext, input: { transactionId: string; receivedAt: Date; step: "hold" | "collect" }): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  await assertGlobalLockHeld(tx, "Post an organiser extra's history");
  const row = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: input.transactionId }, include: { payment: { select: { bookingId: true, booking: { select: { lodgeId: true, memberId: true, organisationId: true } } } } } });
  if (row.reason !== ORGANISER_EXTRA_RECEIPT_REASON || !isCapturedTransactionStatus(row.status) || row.amountCents <= 0) return false;
  const { bookingId, booking: owner } = row.payment;
  if (!await eventPosted(tx, memberMoneyEventKeys.bookingCharge(bookingId))) return false;
  const line = await tx.bookingLedgerLine.findFirst({ where: { bookingId, ...extraSettlementLine, anchorId: row.id, reversesLineId: null, amountCents: { gt: 0 } } });
  if (!line) return false;
  const extra = { booking: { bookingId, lodgeId: owner.lodgeId }, debtor: bookingOwnerDebtor(owner), row, line };
  const at = receiptFactContext(context, input.receivedAt);
  if (input.step === "collect") return (await collectExtraReceipt(tx, at, extra)) > 0;
  if ((await extraReceiptEvents(tx, row.id)).length > 0) return false;
  await postExtraReceipt(tx, at, { ...extra, evidence: { invoiceId: row.xeroInvoiceId, xeroPaymentId: null, datedBy: "app-record" } });
  return true;
}

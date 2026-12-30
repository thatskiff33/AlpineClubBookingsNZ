import type { Prisma } from "@prisma/client";
import { CAPTURE_CASH_ACCOUNTS, CAPTURE_KIND_RECEIPTS, CAPTURE_KINDS, type CaptureKind } from "../../booking-ledger-capture-kinds";
import { groupSettlementShareKey } from "../../booking-ledger-posting-keys";
import { groupOrganiserHandBackTasksWhere, readGroupOrganiserHandBackShares } from "../../group-organiser-hand-back-rules";
import { LEDGER_ROWS_OLDEST_FIRST } from "../../payment-ledger-order";
import { ORGANISER_CHILD_REFUND_KEY_WHERE } from "../../payment-recovery-keys";
import { ORGANISER_EXTRA_RECEIPT_REASON } from "../../organiser-extra-state";
import { CAPTURED_TRANSACTION_STATUS_LIST, isCapturedTransactionStatus, isRecordedRefundStatus } from "../../payment-transaction-status";
import { CAPTURE_EVIDENCE_KEYS, evidenceIntent, readMemberMoneyApplicationState } from "./application-read";
import { memberMoneyApplicationTotals } from "./application-state";
import { eventPosted, readBookingLiveChargeCents } from "./booking-journal-read";
import { extraReceiptIdentity, extraSettlementLine } from "./extra-receipt-identity";
import { memberMoneyEventKeys } from "./keys";
import { cardRefundObligationOfRecoveryKey } from "./refund-obligation-map";

/**
 * THE GROUP CENSUS (#4518, Ledger M6a and M6b). M6b's classes, on what goes back out of a group's one payment
 * (`INV-MONEY-058`). A refund with no R12, and a reservation no refund answered, are the refund census's
 * (`refund-census.ts`), on the joiner's booking as on any other.
 *
 * - `GROUP_CHILD_COUNTED_TWICE`: the receipt credits one joiner more than once.
 * - `GROUP_REFUND_EXCEEDS_RECEIPT`: the group's refunds, on whichever booking, come to more than its payment.
 * - `GROUP_REFUND_WITHOUT_OBLIGATION`: a card refund owed out of a payment in the journal, whose door posted no R05.
 * - `GROUP_REFUND_BEFORE_RECEIPT`: refunds of a group whose payment is not in the journal. History: M9 (#4521) rebuilds it.
 * - `GROUP_CAPTURE_SETTLED_AND_REFUNDED`: the payment settled its group and was also refunded as settling nothing.
 * - `GROUP_CAPTURE_COUNTED_TWICE`: the payment settled its group and still stands as settling nothing, for the cents no refund took back.
 */
export type GroupSettlementCensusClass = "GROUP_RECEIPT_WITHOUT_EVENT" | "GROUP_RECEIPT_AMOUNT_DRIFT"
  | "GROUP_CHILD_COUNTED_TWICE" | "GROUP_SHARE_AMOUNT_DRIFT" | "GROUP_SHARE_UNBRIDGED" | "GROUP_SHARE_UNAPPLIED" | "GROUP_REFUND_EXCEEDS_SHARE"
  | "GROUP_REFUND_EXCEEDS_RECEIPT" | "GROUP_REFUND_WITHOUT_OBLIGATION" | "GROUP_REFUND_BEFORE_RECEIPT" | "GROUP_CAPTURE_SETTLED_AND_REFUNDED" | "GROUP_CAPTURE_COUNTED_TWICE"
  | "EXTRA_RECEIPT_WITHOUT_EVENT" | "EXTRA_RECEIPT_AMOUNT_DRIFT" | "EXTRA_RECEIPT_UNBRIDGED"
  | "EXTRA_RECEIPT_UNDER_OLD_KEY" | "EXTRA_DUPLICATE_BOOKING_RECEIPT" | "EXTRA_REVERSED_RECEIPT_LIVE" | "EXTRA_FAILED_RECEIPT_LIVE";
export interface GroupSettlementCensusFinding {
  settlementId: string; bookingId: string | null; identity: string; kind: GroupSettlementCensusClass; cents: number;
}
type Db = Prisma.TransactionClient;
type AddFinding = (kind: GroupSettlementCensusClass, bookingId: string | null, identity: string, cents: number) => void;

const RECEIPT_SELECT = { journal: { select: { id: true, reversedBy: { select: { id: true } },
  lines: { select: { id: true, account: true, side: true, amountCents: true, bookingId: true } } } } } as const;
type Receipt = NonNullable<Prisma.MemberMoneyEventGetPayload<{ select: typeof RECEIPT_SELECT }>["journal"]>;
type Share = { id: string; bookingId: string; amountCents: number; kind: string };

/** Includes historical, refunded and archived groups. No date cut-off, provider lookup, lock or posting. */
export async function groupSettlementPopulationIds(tx: Db): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const rows = await tx.groupBookingSettlement.findMany({
      where: { OR: [{ status: { in: [...CAPTURED_TRANSACTION_STATUS_LIST] } }, { paidAt: { not: null } }] },
      orderBy: { id: "asc" }, take: 500, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), select: { id: true },
    });
    if (rows.length === 0) break;
    ids.push(...rows.map((row) => row.id));
    cursor = rows.at(-1)!.id;
  }
  return ids;
}

/** A bridge is coverage of this exact receivable leg in this receipt, never a second cash posting. */
async function bridgedTo(tx: Db, legacyLineId: string, journalId: string, creditIds: readonly string[]): Promise<boolean> {
  if (creditIds.length === 0) return false;
  const link = await tx.memberMoneySourceLink.findUnique({ where: { bookingLedgerLineId: legacyLineId },
    select: { journalId: true, postings: { select: { lineId: true, journalId: true } } } });
  return link?.journalId === journalId && link.postings.some((posting) => posting.journalId === journalId && creditIds.includes(posting.lineId));
}

async function checkShare(tx: Db, settlementId: string, share: Share, receipt: Receipt | null, legacyRefundCents: number, add: AddFinding): Promise<void> {
  const credits = receipt?.lines.filter((line) => line.account === "MEMBER_RECEIVABLE" && line.side === "CREDIT" && line.bookingId === share.bookingId) ?? [];
  const credited = credits.reduce((sum, line) => sum + line.amountCents, 0);
  if (receipt && credits.length > 1) add("GROUP_CHILD_COUNTED_TWICE", share.bookingId, share.id, credited - share.amountCents);
  else if (receipt && credited !== share.amountCents) {
    add("GROUP_SHARE_AMOUNT_DRIFT", share.bookingId, share.id, share.amountCents - credited);
  }
  if (!receipt || !await bridgedTo(tx, share.id, receipt.id, credits.map((line) => line.id))) {
    add("GROUP_SHARE_UNBRIDGED", share.bookingId, share.id, share.amountCents);
  }
  if (!receipt || receipt.reversedBy) {
    if (legacyRefundCents > share.amountCents) add("GROUP_REFUND_EXCEEDS_SHARE", share.bookingId, share.id, legacyRefundCents - share.amountCents);
    return;
  }
  const state = await readMemberMoneyApplicationState(tx, share.bookingId);
  const totals = memberMoneyApplicationTotals(state);
  const collection = await tx.memberMoneyEvent.findUnique({
    where: { eventKey: memberMoneyEventKeys.groupCollect(settlementId, share.bookingId) },
    select: { journal: { select: { applications: { select: { sourceLineId: true } } } } },
  });
  // A merge can carry this receipt's collection to a stand-in credit. Count that exact collection's sources too.
  const sources = new Set([...credits.map((line) => line.id), ...(collection?.journal?.applications.map((row) => row.sourceLineId) ?? [])]);
  const applied = [...sources].reduce((sum, id) => sum + (totals.sources.get(id) ?? 0), 0);
  const openCharge = await readBookingLiveChargeCents(tx, share.bookingId) - totals.collected;
  if (openCharge > 0 && credited > applied) add("GROUP_SHARE_UNAPPLIED", share.bookingId, share.id, Math.min(credited - applied, openCharge));
  const receiptTotals = memberMoneyApplicationTotals({ ...state, reservations: [],
    sources: state.sources.filter((source) => sources.has(source.id)),
    applications: state.applications.filter((row) => sources.has(row.sourceLineId)) });
  // The legacy refund and its journal funding describe the same money, so compare rather than add them.
  const funded = Math.max(legacyRefundCents, [...receiptTotals.families.values()].reduce((sum, family) => sum + family.funded, 0));
  if (funded > share.amountCents) add("GROUP_REFUND_EXCEEDS_SHARE", share.bookingId, share.id, funded - share.amountCents);
}

/** What went back out of the group's one payment, against that payment and the debts its doors recorded. */
async function checkRefunds(tx: Db, settlement: { id: string; amountCents: number; paidAt: Date | null; stripePaymentIntentId: string | null; groupBooking: { organiserBookingId: string } }, receipt: Receipt | null,
  refunded: number, add: AddFinding): Promise<void> {
  if (refunded > settlement.amountCents) add("GROUP_REFUND_EXCEEDS_RECEIPT", null, settlement.id, refunded - settlement.amountCents);
  const liveReceipt = receipt && !receipt.reversedBy;
  if (!liveReceipt) {
    if (refunded > 0) add("GROUP_REFUND_BEFORE_RECEIPT", null, settlement.id, refunded);
    if (!settlement.paidAt) return;
  }
  if (!settlement.stripePaymentIntentId) return;
  // What the ORGANISER's booking still holds of the payment as settling nothing: its refund's cash, or only the receipt it stood on.
  const superseded = await tx.memberMoneyLine.findMany({ where: { bookingId: settlement.groupBooking.organiserBookingId, account: "STRIPE_CLEARING", journal: { reversesJournalId: null, reversedBy: null } },
    select: { side: true, amountCents: true, evidence: true } });
  const cents = (side: "DEBIT" | "CREDIT", key: Parameters<typeof evidenceIntent>[1]) => superseded.filter((line) => line.side === side
    && evidenceIntent(line.evidence, key) === settlement.stripePaymentIntentId).reduce((sum, line) => sum + line.amountCents, 0);
  const [taken, returned] = [cents("DEBIT", CAPTURE_EVIDENCE_KEYS.receipt), cents("CREDIT", CAPTURE_EVIDENCE_KEYS.refund)];
  if (returned > 0) add("GROUP_CAPTURE_SETTLED_AND_REFUNDED", null, settlement.stripePaymentIntentId, returned);
  if (!liveReceipt) return;
  if (taken > returned) add("GROUP_CAPTURE_COUNTED_TWICE", null, settlement.stripePaymentIntentId, taken - returned);
  const owed = await tx.paymentRecoveryOperation.findMany({ where: { paymentIntentId: settlement.stripePaymentIntentId, ...ORGANISER_CHILD_REFUND_KEY_WHERE },
    select: { type: true, idempotencyKey: true, bookingId: true, paymentIntentId: true, amountCents: true }, orderBy: { idempotencyKey: "asc" } });
  for (const row of owed) {
    const debt = cardRefundObligationOfRecoveryKey(row);
    if (debt?.kind === "door" && !await eventPosted(tx, memberMoneyEventKeys.refundObligation(debt.ref.scope, debt.ref.id))) {
      add("GROUP_REFUND_WITHOUT_OBLIGATION", row.bookingId, row.idempotencyKey, row.amountCents);
    }
  }
}

async function checkExtras(tx: Db, bookingIds: readonly string[], add: AddFinding): Promise<void> {
  if (bookingIds.length === 0) return;
  const rows = await tx.paymentTransaction.findMany({
    where: { payment: { bookingId: { in: [...bookingIds] } }, reason: ORGANISER_EXTRA_RECEIPT_REASON, amountCents: { gt: 0 } },
    include: { payment: { select: { bookingId: true } } }, orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
  });
  for (const row of rows) {
    const bookingId = row.payment.bookingId;
    const identity = extraReceiptIdentity(row.id);
    // Older M4b events must also be visible: excluding extras in today's writer cannot erase an old duplicate.
    const events = await tx.memberMoneyEvent.findMany({ where: identity.where, select: { eventKey: true, ...RECEIPT_SELECT } });
    const receipt = events.find((event) => event.eventKey === identity.current)?.journal ?? null;
    const lines = await tx.bookingLedgerLine.findMany({ where: { bookingId, anchorId: row.id, ...extraSettlementLine } });
    const originals = lines.filter((line) => line.reversesLineId === null && line.amountCents > 0);
    if (events.some(({ eventKey, journal }) => eventKey !== identity.current && journal && !journal.reversedBy)) {
      if (!receipt || receipt.reversedBy) {
        // A failed row's cash has gone, so its live old-key receipt is cash to reverse, not an expected older record.
        add(row.status === "FAILED" ? "EXTRA_FAILED_RECEIPT_LIVE" : "EXTRA_RECEIPT_UNDER_OLD_KEY", bookingId, row.id, row.amountCents);
        continue;
      }
      add("EXTRA_DUPLICATE_BOOKING_RECEIPT", bookingId, row.id, row.amountCents);
    }
    if (!isCapturedTransactionStatus(row.status)) {
      if (row.status === "FAILED" && receipt && !receipt.reversedBy) add("EXTRA_FAILED_RECEIPT_LIVE", bookingId, row.id, row.amountCents);
      continue;
    }
    if (!receipt) add("EXTRA_RECEIPT_WITHOUT_EVENT", bookingId, row.id, row.amountCents);
    else {
      const debits = receipt.lines.filter((line) => line.side === "DEBIT");
      const bank = debits.filter((line) => line.account === CAPTURE_KIND_RECEIPTS.BANK_RECEIPT.cash).reduce((sum, line) => sum + line.amountCents, 0);
      const credits = receipt.lines.filter((line) => line.side === "CREDIT" && line.account === "MEMBER_RECEIVABLE" && line.bookingId === bookingId);
      const credited = credits.reduce((sum, line) => sum + line.amountCents, 0);
      if (debits.length !== 1 || bank !== row.amountCents || credits.length !== 1 || credited !== row.amountCents || receipt.lines.length !== 2) {
        add("EXTRA_RECEIPT_AMOUNT_DRIFT", bookingId, row.id, row.amountCents - (bank !== row.amountCents ? bank : credited));
      }
      if (receipt.reversedBy) add("EXTRA_REVERSED_RECEIPT_LIVE", bookingId, row.id, row.amountCents);
    }
    const liveLines = originals.filter((line) => !lines.some((other) => other.reversesLineId === line.id));
    const legacyCents = liveLines.reduce((sum, line) => sum + line.amountCents, 0);
    if (liveLines.length > 0 && (liveLines.length !== 1 || legacyCents !== row.amountCents)) {
      add("EXTRA_RECEIPT_AMOUNT_DRIFT", bookingId, row.id, row.amountCents - legacyCents);
    }
    const creditIds = receipt?.lines.filter((line) => line.account === "MEMBER_RECEIVABLE" && line.side === "CREDIT" && line.bookingId === bookingId).map((line) => line.id) ?? [];
    if (liveLines.length === 0) add("EXTRA_RECEIPT_UNBRIDGED", bookingId, row.id, row.amountCents);
    for (const line of liveLines) if (!receipt || !await bridgedTo(tx, line.id, receipt.id, creditIds)) {
      add("EXTRA_RECEIPT_UNBRIDGED", bookingId, line.id, line.amountCents);
    }
  }
}

async function extraRefunds(tx: Db, settlementId: string) {
  const tasks = await tx.manualRefundTask.findMany({ where: groupOrganiserHandBackTasksWhere(settlementId), select: { reviewContext: true } });
  const shares = tasks.flatMap(({ reviewContext }) => readGroupOrganiserHandBackShares(reviewContext)?.shares ?? []);
  const ids = shares.flatMap((share) => share.funding?.map((part) => part.transactionId) ?? []);
  const totals = new Map<string, number>();
  if (!ids.length) return totals;
  const extras = await tx.paymentTransaction.findMany({ where: { id: { in: ids }, reason: ORGANISER_EXTRA_RECEIPT_REASON, status: { in: [...CAPTURED_TRANSACTION_STATUS_LIST] } },
    select: { id: true, amountCents: true, payment: { select: { bookingId: true } } } });
  for (const extra of extras) {
    const bookingId = extra.payment.bookingId;
    const allocated = shares.find((share) => share.bookingId === bookingId)?.funding?.find((part) => part.transactionId === extra.id);
    if (allocated) totals.set(bookingId, (totals.get(bookingId) ?? 0) + Math.min(extra.amountCents, allocated.cents));
  }
  return totals;
}

/** Independent comparison in the caller's repeatable-read, read-only snapshot. Never invokes a posting door. */
export async function readGroupSettlementCensus(tx: Db, settlementId: string): Promise<GroupSettlementCensusFinding[]> {
  const settlement = await tx.groupBookingSettlement.findUniqueOrThrow({ where: { id: settlementId },
    include: { groupBooking: { select: { organiserBookingId: true, joins: { select: { bookingId: true } } } } } });
  const findings: GroupSettlementCensusFinding[] = [];
  const add: AddFinding = (kind, bookingId, identity, cents) => { findings.push({ settlementId, bookingId, identity, kind, cents }); };
  const lines = await tx.bookingLedgerLine.findMany({ where: { anchorKind: "GROUP_SETTLEMENT", anchorId: settlementId,
    side: "SETTLEMENT", kind: { in: [...CAPTURE_KINDS] }, reversesLineId: null }, orderBy: { id: "asc" } });
  const shares = lines.filter((line) => line.postingKey === groupSettlementShareKey(settlementId, line.bookingId) && line.amountCents > 0);
  const receipt = (await tx.memberMoneyEvent.findUnique({ where: { eventKey: memberMoneyEventKeys.groupReceipt(settlementId) }, select: RECEIPT_SELECT }))?.journal ?? null;
  // An unreconciled legacy share plan writes no shares; #3854's booking-ledger census owns that gap.
  if (!receipt && shares.length > 0) add("GROUP_RECEIPT_WITHOUT_EVENT", null, settlementId, settlement.amountCents);
  if (receipt) {
    const debits = receipt.lines.filter((line) => line.side === "DEBIT");
    const cash = debits.filter((line) => CAPTURE_CASH_ACCOUNTS.includes(line.account)).reduce((sum, line) => sum + line.amountCents, 0);
    const expectedCash = shares[0] ? CAPTURE_KIND_RECEIPTS[shares[0].kind as CaptureKind].cash : null;
    if (receipt.reversedBy || debits.length !== 1 || cash !== settlement.amountCents || debits[0]?.account !== expectedCash
      || shares.some((share) => CAPTURE_KIND_RECEIPTS[share.kind as CaptureKind].cash !== expectedCash)) {
      add("GROUP_RECEIPT_AMOUNT_DRIFT", null, settlementId, settlement.amountCents - cash);
    }
    const credited = receipt.lines.filter((line) => line.side === "CREDIT" && line.account === "MEMBER_RECEIVABLE").reduce((sum, line) => sum + line.amountCents, 0);
    if (credited !== settlement.amountCents || receipt.lines.length !== shares.length + 1) {
      add("GROUP_SHARE_AMOUNT_DRIFT", null, settlementId, settlement.amountCents - credited);
    }
  }
  const refundLines = await tx.bookingLedgerLine.findMany({ where: { anchorKind: "GROUP_SETTLEMENT", anchorId: settlementId,
    side: "SETTLEMENT", kind: { in: ["CARD_REFUND", "BANK_REFUND"] } }, select: { bookingId: true, amountCents: true } });
  const extras = refundLines.length && !settlement.stripePaymentIntentId ? await extraRefunds(tx, settlementId) : new Map<string, number>();
  const cardRefunds = settlement.stripePaymentIntentId ? await tx.paymentRefund.findMany({
    where: { stripePaymentIntentId: settlement.stripePaymentIntentId },
    select: { amountCents: true, status: true, payment: { select: { bookingId: true } } },
  }) : [];
  // The mirror line and the card row describe one refund, so compare rather than add them. The group's total reads each whole:
  // a combined refund from before #3653 is one card row on one joiner and a mirror line on every one.
  const refundedOn = (counts: (bookingId: string) => boolean) => Math.max(0,
    -refundLines.filter((line) => counts(line.bookingId)).reduce((sum, line) => sum + line.amountCents, 0)
      - [...extras].reduce((sum, [id, cents]) => counts(id) ? sum + cents : sum, 0),
    cardRefunds.filter((row) => counts(row.payment.bookingId) && isRecordedRefundStatus(row.status)).reduce((sum, row) => sum + row.amountCents, 0));
  for (const share of shares) await checkShare(tx, settlementId, share, receipt, refundedOn((id) => id === share.bookingId), add);
  await checkRefunds(tx, settlement, receipt, refundedOn(() => true), add);
  const bookingIds = [...new Set([...shares.map((share) => share.bookingId), ...settlement.groupBooking.joins.flatMap((join) => join.bookingId ? [join.bookingId] : [])])];
  await checkExtras(tx, bookingIds, add);
  return findings;
}

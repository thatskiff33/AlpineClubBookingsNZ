/**
 * One paid group on a fresh in-memory journal (`member-money-memory-db.ts`), shared by the M6a receipt witnesses and
 * the M6b refund ones (#4518): each joiner's R01, the share line the legacy settle wrote, and the doors and readers the
 * cases drive.
 */
import type { Invoice } from "xero-node";
import { memberMoneyEventKeys as keys, postMemberMoneyEvent, readGroupSettlementCensus } from "@/lib/member-money";
import { postGroupSettlementReceipt, postOrganiserExtraReceipts } from "@/lib/member-money/doors";
import { memberMoneyApplicationTotals } from "@/lib/member-money/internal/application-state";
import type { BookingJournalContext } from "@/lib/member-money/internal/journal-activity";
import { groupSettlementShareKey } from "@/lib/booking-ledger-posting-keys";
import type { BookingLedgerPosting } from "@/lib/booking-ledger-write";
import { ORGANISER_EXTRA_RECEIPT_REASON } from "@/lib/organiser-extra-state";
import { MemberMoneyMemoryDb } from "./member-money-memory-db";
import { memberMoneyTestContext, MEMBER_MONEY_TEST_TAX_ANCHOR } from "./member-money-fixtures";

export const GROUP_TEST_CONTEXT = memberMoneyTestContext();
export const GROUP_TEST_LODGE = "lodge";
export const GROUP_TEST_SETTLEMENT = "settlement";
export const GROUP_TEST_INVOICE = "invoice-extra";
type ShareKind = "BANK_RECEIPT" | "CARD_CAPTURE" | "CASH_RECORDED";
export type GroupTestChild = { cents: number; charge?: number | null; kind?: ShareKind };

/** One paid group on a fresh in-memory journal: each child's R01 and the share line the legacy settle wrote. */
export async function groupJournal(children: Record<string, GroupTestChild>, input: { amountCents?: number } = {}) {
  const db = new MemberMoneyMemoryDb();
  db.globalLockHeld = true;
  const kind = Object.values(children)[0]?.kind ?? "BANK_RECEIPT";
  const amountCents = input.amountCents ?? Object.values(children).reduce((sum, child) => sum + child.cents, 0);
  db.seed("groupBooking", { id: "group", organiserBookingId: "organiser" });
  db.seed("groupBookingSettlement", { id: GROUP_TEST_SETTLEMENT, groupBookingId: "group", source: kind === "CARD_CAPTURE" ? "STRIPE" : "INTERNET_BANKING", status: "SUCCEEDED", amountCents, paidAt: new Date("2026-06-20T01:00:00.000Z"),
    stripePaymentIntentId: kind === "CARD_CAPTURE" ? "pi_group" : null, xeroInvoiceId: kind === "CARD_CAPTURE" ? null : "invoice-group" });
  /** Each joiner's R01 and the share line the legacy settle wrote for it, and the settle's own postings of them. */
  const seedShares = async (paidFor: Record<string, GroupTestChild>, shareKind: ShareKind) => {
    const postings: BookingLedgerPosting[] = [];
    for (const [id, child] of Object.entries(paidFor)) {
      const at = { bookingId: id, lodgeId: GROUP_TEST_LODGE };
      const debtor = { kind: "MEMBER" as const, memberId: `member-${id}` };
      db.seed("booking", { id, lodgeId: GROUP_TEST_LODGE, memberId: debtor.memberId, organiserSettled: true, parentBookingId: "organiser" });
      db.seed("payment", { id: `${id}-payment`, bookingId: id });
      db.seed("groupBookingJoin", { id: `${id}-join`, groupBookingId: "group", bookingId: id });
      const root = keys.bookingCharge(id);
      const charge = child.charge === undefined ? child.cents : child.charge;
      if (charge !== null) await postMemberMoneyEvent(db.tx, GROUP_TEST_CONTEXT, { kind: "CHARGE", eventKey: root, origin: "APP", source: { kind: "BOOKING", id, version: "1" },
        reason: "Synthetic R01", obligations: [{ key: root, kind: "CHARGE", debtor, faceCents: charge, evidence: {} }], legs: [
          { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: charge, booking: at, debtor, obligationKey: root, evidence: {} },
          { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: charge, booking: at, chargeIdentity: `booking:${id}:nights`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
        ] });
      const postingKey = groupSettlementShareKey(GROUP_TEST_SETTLEMENT, id);
      db.seed("bookingLedgerLine", { id: `${id}-share`, ...at, side: "SETTLEMENT", kind: child.kind ?? shareKind, anchorKind: "GROUP_SETTLEMENT", anchorId: GROUP_TEST_SETTLEMENT,
        amountCents: child.cents, postedAt: new Date("2026-06-20T01:00:00.000Z"), postingKey });
      postings.push({ postingKey, unitCents: child.cents } as BookingLedgerPosting);
    }
    return postings;
  };
  const postings = await seedShares(children, kind);
  let sequence = 0;
  const rows = (model: string, where: Record<string, unknown> = {}) => db.rows(model, where);
  const journalOf = (eventKey: string) => {
    const event = rows("memberMoneyEvent", { eventKey })[0];
    return event ? rows("memberMoneyJournal", { eventId: event.id })[0]! : null;
  };
  return {
    db, postings,
    /**
     * The settlement moved to a later payment for joiners who came after, as the app moves it, and settled by it. The
     * first payment's evidence stays on its own receipt. A null `intent` is a bank payment, of `invoice`. `replay` delivers the same payment again.
     */
    async payAgain(paidFor: Record<string, GroupTestChild>, payment: { intent?: string | null; invoice?: string | null; amountCents?: number } = {}) {
      const intent = payment.intent === undefined ? "pi_second" : payment.intent;
      const shares = await seedShares(paidFor, intent ? "CARD_CAPTURE" : "BANK_RECEIPT");
      const total = payment.amountCents ?? Object.values(paidFor).reduce((sum, child) => sum + child.cents, 0);
      const source = intent ? "STRIPE" as const : "INTERNET_BANKING" as const;
      Object.assign(rows("groupBookingSettlement")[0]!, { source, stripePaymentIntentId: intent, xeroInvoiceId: intent ? null : payment.invoice === undefined ? "invoice-second" : payment.invoice, amountCents: total });
      const replay = () => postGroupSettlementReceipt(db.tx, GROUP_TEST_CONTEXT, { id: GROUP_TEST_SETTLEMENT, source, amountCents: total }, shares);
      await replay();
      return { replay, shares, total };
    },
    settle: (receiptDate?: Parameters<typeof postGroupSettlementReceipt>[4], journal: BookingJournalContext = GROUP_TEST_CONTEXT, shares = postings) =>
      postGroupSettlementReceipt(db.tx, journal, { id: GROUP_TEST_SETTLEMENT, source: kind === "CARD_CAPTURE" ? "STRIPE" : "INTERNET_BANKING", amountCents }, shares, receiptDate),
    /** A later organiser-invoice cash row on one child, and the settlement line the legacy sync wrote for it. */
    extra(bookingId: string, cents: number) {
      const n = ++sequence;
      const row = db.seed("paymentTransaction", { id: `extra-${n}`, paymentId: `${bookingId}-payment`, source: "INTERNET_BANKING", kind: "ADDITIONAL", status: "SUCCEEDED",
        amountCents: cents, reason: ORGANISER_EXTRA_RECEIPT_REASON, xeroInvoiceId: GROUP_TEST_INVOICE, createdAt: new Date(Date.UTC(2026, 5, 22, 0, n)), insertionSeq: n })[0]!;
      const line = db.seed("bookingLedgerLine", { id: `extra-line-${n}`, bookingId, lodgeId: GROUP_TEST_LODGE, side: "SETTLEMENT", kind: "BANK_RECEIPT", anchorId: row.id,
        amountCents: cents, postedAt: new Date(Date.UTC(2026, 5, 22, 0, n)), postingKey: `extra-posting-${n}` })[0]!;
      return { id: row.id as string, row, line: line as { id: string } };
    },
    /** Xero deleted the payment: the legacy sync fails the row and, unless a census gap is modelled, reverses its line. */
    fail(extra: { row: Record<string, unknown>; line: { id: string } }, bookingId: string, reverseLine = true) {
      extra.row.status = "FAILED";
      if (reverseLine) db.seed("bookingLedgerLine", { id: `${extra.line.id}-reversal`, bookingId, lodgeId: GROUP_TEST_LODGE, side: "SETTLEMENT", kind: "BANK_RECEIPT", anchorId: extra.row.id,
        reversesLineId: extra.line.id, amountCents: -(extra.row.amountCents as number), postedAt: new Date("2026-06-24T03:00:00.000Z"), postingKey: `${extra.line.id}-reversal` });
    },
    sync: (bookingId: string, transactionIds: string[], input: { failed?: string[]; payments?: { amount: number; date: string; status?: string }[]; journal?: BookingJournalContext; invoiceId?: string | null } = {}) =>
      postOrganiserExtraReceipts(db.tx, input.journal ?? GROUP_TEST_CONTEXT, { paymentId: `${bookingId}-payment`, transactionIds, failedTransactionIds: input.failed,
        invoice: { invoiceID: input.invoiceId === null ? undefined : input.invoiceId ?? GROUP_TEST_INVOICE,
          payments: (input.payments ?? []).map((payment, index) => ({ paymentID: `xero-payment-${index + 1}`, status: "AUTHORISED", ...payment })) } as unknown as Invoice }),
    census: () => readGroupSettlementCensus(db.tx, GROUP_TEST_SETTLEMENT),
    findings: async () => (await readGroupSettlementCensus(db.tx, GROUP_TEST_SETTLEMENT)).map((f) => [f.kind, f.bookingId, f.identity, f.cents]),
    collected: (bookingId: string) => memberMoneyApplicationTotals(db.applicationState(bookingId)).collected,
    event: (eventKey: string) => rows("memberMoneyEvent", { eventKey })[0] ?? null,
    journalOf,
    reversed: (eventKey: string) => rows("memberMoneyJournal", { reversesJournalId: journalOf(eventKey)!.id }).length === 1,
    /** The journal lines of one event, as [account, side, cents, member, booking]. */
    legs(eventKey: string) {
      const journal = journalOf(eventKey);
      return journal && rows("memberMoneyLine", { journalId: journal.id }).map((l) => [l.account, l.side, l.amountCents, l.memberId, l.bookingId]).sort((x, y) => String(x).localeCompare(String(y)));
    },
    /** Whether a legacy settlement line is bridged to the journal of this event. */
    bridged: (lineId: string, journalId: unknown) => rows("memberMoneySourceLink", { bookingLedgerLineId: lineId, journalId }).length === 1,
    creditEvidence(eventKey: string) {
      return rows("memberMoneyLine", { journalId: journalOf(eventKey)!.id, account: "MEMBER_RECEIVABLE" })[0]!.evidence as Record<string, unknown>;
    },
  };
}

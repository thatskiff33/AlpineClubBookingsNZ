import "server-only";

/**
 * OLD SUBSCRIPTION BILLS AND JOINING FEES IN THE MEMBER-MONEY TRIAL RUN (#4521,
 * Ledger M9 part 4a). What the journal would hold of every subscription bill the
 * app made before the ledger recorded them, and of every joining fee invoiced
 * before it. Posted through the live doors, judged, and ALWAYS ROLLED BACK: there
 * is no way to ask it to save.
 *
 * ONE TRANSACTION IS ONE FAMILY'S SEASON: every bill joined to another by a season
 * row they both covered, or by an age-group change to its season bill. Posted in
 * this order, each entry on the day its own record says:
 *
 *   1. bills      each bill's R18, oldest first, through `postSubscriptionCharge`,
 *                 which takes out the voided bills it replaces. Where the newer
 *                 bill is already in the journal, it could not take the old one
 *                 out when it was posted, so that step is run for it now
 *                 (`withdrawReplacedVoidedCharges`): otherwise the season is owed
 *                 twice
 *   2. payments   from the invoices read on the live site (`--read-xero`), by the
 *                 body a live read runs (`recordInvoicePaymentsIn`, R07). One dated
 *                 after the bill was marked paid by hand goes in after the mark, as
 *                 it did: the mark paid the bill, so the later money is held
 *   3. the rest   a close as already paid (the day its members were released),
 *                 first: a mark made before it is then recorded as the cash the
 *                 close left held, which comes to the same as the mark then the
 *                 close. Then, in the order of their own days, a payment marked
 *                 by hand (R08, the day the last of those it covers was marked) and what a cancellation or
 *                 an age-group change let off (R20, the day its credit was
 *                 recorded): a mark pays all that is still owed, so which came
 *                 first decides what it paid
 *   4. cover      a voided bill another invoice covers is cleared, and one no
 *                 longer covered comes back, by the live rule
 *                 (`settleVoidedChargeFromReadIn`), for every season, past and
 *                 current. This is today's answer from the invoices as read, so
 *                 it is dated today, as the live daily look dates it
 *   5. judged     the journal's deferred checks, then the subscription census of
 *                 exactly these bills with nothing excused for its age. One fault
 *                 leaves the whole family's season out
 *
 * EXAMPLE. Sam's 2025 bill of $115.00 was voided and billed again at $92.00; $50.00
 * was paid and the rest let off when he left. The journal would hold $207.00 billed,
 * $50.00 received, $157.00 taken off and nothing owing. It is printed, and nothing
 * is saved.
 *
 * NEVER GUESSED. A bill with a Xero invoice is posted only from what the file proves
 * of that invoice (`provenOldInvoice`); without it the bill is left out as paid in
 * Xero, amount not held. So is one whose file is older than what this database has
 * recorded: a payment the file lacks, or a void. A season row on a Xero invoice no
 * bill in the app names, or marked paid by hand with no bill, is counted and left
 * for part 4b (ALP-1495), and so is one that was moved off such an invoice or cleared
 * when its member became exempt: what was paid on it is still the club's. An old
 * exemption carries no money and is not posted.
 *
 * CONCURRENCY (`INV-LOCK-001` to `003`). The billing confirm's own order:
 * `lock(1)`, because revenue is taken back, the season's key
 * (`lockSubscriptionBillingSeason`), then each bill's row in id order
 * (`lockSubscriptionCharges`); then everything is read again. No new key, no new
 * order, and no provider call: Xero was read before, on the live site, into a file.
 * It holds the club-wide key about once a family, so it is for a restored copy,
 * never the live site (`docs/MAINTENANCE.md`).
 */
import type { Prisma, PrismaClient } from "@prisma/client";

import { AGE_UP_ADJUSTMENT_LOCAL_MODEL } from "@/lib/age-up-credit-payload";
import { isLockTimeout } from "@/lib/booking-ledger-back-post-outcome";
import { getClubFormat } from "@/lib/club-format-settings";
import { clubCalendarDateOf, requireInstant } from "@/lib/club-time";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { countChargeJournals, readChargePositions } from "@/lib/member-money";
import {
  closeSubscriptionCharge,
  isBookingJournalInactive,
  journalOnDay,
  lockSubscriptionCharges,
  postSubscriptionCharge,
  resolveSubscriptionMoneyPostingContext,
  waiveSubscriptionCharge,
  withdrawReplacedVoidedCharges,
} from "@/lib/member-money/doors";
import { isJournalRefusal, plainMessage } from "@/lib/member-money-back-post-booking";
import { judgeMembership, moneyOf, postJoiningFeeHistory, readFeesNotAccountedFor, readOldJoiningFees, type MembershipTrialContext } from "@/lib/member-money-back-post-joining-fees";
import type { TrialLock } from "@/lib/member-money-back-post-report";
import type { JoiningFeeOutcome, MembershipOutcome, MembershipRefusal, MembershipTrial, SeasonOutcome } from "@/lib/member-money-back-post-subscriptions-report";
import { cancellationAllocationLinkWhere, RECORDED_ALLOCATION } from "@/lib/membership-cancellation-credit-links";
import { provenOldInvoice, readInvoicesOf, readTimesOf, type OldInvoiceFile } from "@/lib/old-membership-invoice-read";
import { isTransactionTimeLimit } from "@/lib/prisma-errors";
import { AGE_UP_CREDIT_NOTE_ROLE } from "@/lib/subscription-age-up-credit";
import { lockSubscriptionBillingSeason } from "@/lib/subscription-billing-season-lock";
import { isChargeClosedAsAlreadyPaid, isSubscriptionSettled, membershipChargeNeedsNoInvoice } from "@/lib/subscription-charge-already-paid";
import { invoicesOfAnotherPurpose, invoicesOfAppCharges, OTHER_SUBSCRIPTION_INVOICE_ROLE, seasonInvoiceLink } from "@/lib/subscription-cover-facts";
import { postManualSubscriptionReceiptWhenSettled, SUBSCRIPTION_CHARGE_JOURNAL_SELECT, voidedChargesOf } from "@/lib/subscription-journal-postings";
import { coverReadingsOf, settleVoidedChargeFromReadIn, type CoverReadings } from "@/lib/subscription-void-cover-settle";
import { isVoidedXeroInvoice, readRecordedPaymentIds, recordInvoicePaymentsIn } from "@/lib/subscription-xero-receipts";
import { formatCents } from "@/lib/utils";
import { asRecord } from "@/lib/xero-json";
import { readXeroConnection } from "@/lib/xero-connection";
import { xeroCalendarDate } from "@/lib/xero-provider-dates";
import type { Invoice } from "xero-node";

type Tx = Prisma.TransactionClient;
type Db = Tx | PrismaClient;
type Scope = { seasonYear: number | null; memberIds: readonly string[] | null };

/** Between two families or fees, so whatever waits on the club-wide key gets a turn. */
export const MEMBERSHIP_TRIAL_PAUSE_MS = 250;
const PAGE = 200;

/** A run's context, with what the invoices read say to the rule that asks whether one covers a voided bill. */
export type SeasonContext = MembershipTrialContext & { cover: CoverReadings | null };

/** Refuses a file read from another Xero organisation than this database's own record of its connection. The command asks before it tries anything. */
export async function refuseAnotherOrganisationsFile(client: PrismaClient, invoices: OldInvoiceFile | null): Promise<void> {
  if (invoices && invoices.tenantId !== (await readXeroConnection(client))?.tenantId) {
    throw new Error("The --read-xero file was read from another Xero organisation than the one this database is connected to. Nothing was tried.");
  }
}

/**
 * What every bill and fee of a run is posted with, resolved before any transaction
 * opens (`INV-LOCK-004`). No provider is asked: the club's financial year-end, which
 * only Xero may know, comes from the file.
 */
export async function resolveMembershipTrialContext(client: PrismaClient, invoices: OldInvoiceFile | null): Promise<SeasonContext> {
  const journal = await resolveSubscriptionMoneyPostingContext();
  if (isBookingJournalInactive(journal)) throw new Error(`The trial has nothing to try: ${journal.detail}`);
  await refuseAnotherOrganisationsFile(client, invoices);
  const format = await getClubFormat();
  return { journal, currency: format.currencyCode, invoices, money: (cents) => formatCents(cents, format), cover: invoices ? await coverReadingsOf(readInvoicesOf(invoices), invoices.yearEndMonth) : null };
}

// ---------------------------------------------------------------------------
// What one family's season is
// ---------------------------------------------------------------------------

/** Every bill joined to this one by a season row both covered, or by an age-group change to its season bill, in id order. */
export async function readSeasonBillIds(db: Db, chargeId: string): Promise<string[]> {
  const ids = new Set([chargeId]);
  for (let frontier = [chargeId]; frontier.length > 0;) {
    const rows = await db.membershipSubscriptionChargeCoverage.findMany({ where: { chargeId: { in: frontier } }, select: { subscriptionId: true } });
    const sharing = await db.membershipSubscriptionChargeCoverage.findMany({ where: { subscriptionId: { in: rows.map((row) => row.subscriptionId) } }, select: { chargeId: true } });
    const ageUps = await db.memberSubscriptionAgeUpAdjustment.findMany({ where: { OR: [{ chargeId: { in: frontier } }, { seasonChargeId: { in: frontier } }] }, select: { chargeId: true, seasonChargeId: true } });
    frontier = [...new Set([...sharing.map((row) => row.chargeId), ...ageUps.flatMap((ageUp) => [ageUp.chargeId ?? ageUp.seasonChargeId, ageUp.seasonChargeId])])].filter((id) => !ids.has(id));
    for (const id of frontier) ids.add(id);
  }
  return [...ids].sort();
}

const BILL_SELECT = {
  ...SUBSCRIPTION_CHARGE_JOURNAL_SELECT, seasonYear: true, status: true, appOnly: true, xeroInvoiceId: true,
  coverage: { orderBy: { subscriptionId: "asc" }, select: { subscriptionId: true, releasedAt: true, subscription: { select: { status: true, xeroInvoiceId: true, manuallyMarkedPaidAt: true } } } },
  ageUpAdjustment: { select: { id: true } },
  ageUpSeasonAdjustments: { where: { kind: "CREDIT", status: "CREDITED_ON_INVOICE" }, orderBy: { id: "asc" }, select: { id: true, creditInvoiceId: true, creditInvoiceAmountCents: true } },
} as const satisfies Prisma.MembershipSubscriptionChargeSelect;
type Bill = Prisma.MembershipSubscriptionChargeGetPayload<{ select: typeof BILL_SELECT }>;

/** Thrown where a bill cannot be proved: its family's season is left out with this reason. */
class LeftOut extends Error {
  constructor(readonly reason: MembershipRefusal, readonly detail: string) {
    super(detail);
    this.name = "LeftOut";
  }
}

/** The bills changed between the run's read of them and their locks: the transaction is given up, and the run tries once more. */
class BillsMoved extends Error {}

/** Something that happened to a bill after it was made, on its own day; `order` 0 is a close. Payments are not among them: an invoice's are recorded together. */
type Later = { at: Date; order: number; post: (tx: Tx, context: SeasonContext) => Promise<unknown> };

/** What a cancellation credited on these season rows' invoices, once for each leaver: the first record of it, as the live sender reads it. */
async function readCancellationCredits(tx: Tx, rowIds: readonly string[]) {
  const links = await tx.xeroObjectLink.findMany({ where: { ...cancellationAllocationLinkWhere, localId: { in: [...rowIds] } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { metadata: true, createdAt: true } });
  const credits = new Map<string, { participantId: string; invoiceId: string; cents: number; at: Date }>();
  for (const link of links) {
    const recorded = RECORDED_ALLOCATION.safeParse(link.metadata);
    const participantId = asRecord(link.metadata)?.participantId;
    if (!recorded.success || typeof participantId !== "string" || participantId === "") throw new LeftOut("LET_OFF_DAY_UNKNOWN", "a cancellation's credit on its invoice is recorded without its amount or the leaver it was for");
    if (!credits.has(participantId)) credits.set(participantId, { participantId, invoiceId: recorded.data.invoiceId, cents: recorded.data.amountCents, at: link.createdAt });
  }
  return [...credits.values()];
}

/** The day an age-group credit went on the season invoice: when its credit note was recorded. */
async function ageUpCreditDay(tx: Tx, adjustmentId: string): Promise<Date> {
  const note = await tx.xeroObjectLink.findFirst({
    where: { localModel: AGE_UP_ADJUSTMENT_LOCAL_MODEL, localId: adjustmentId, xeroObjectType: "CREDIT_NOTE", role: AGE_UP_CREDIT_NOTE_ROLE }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { createdAt: true },
  });
  if (!note) throw new LeftOut("LET_OFF_DAY_UNKNOWN", `the age-group credit ${adjustmentId} on its invoice has no record of the day it was given`);
  return note.createdAt;
}


/**
 * What the file must also agree with: this database's own later news of the bill. A
 * payment recorded here that the file lacks, or a void, came after the file was made,
 * and posting from it would show a wrong amount owing.
 */
async function refuseOlderThanTheRecord(tx: Tx, bill: Bill, invoice: Invoice): Promise<void> {
  if (isVoidedXeroInvoice(invoice)) return;
  const older = (what: string) => new LeftOut("AMOUNT_NOT_HELD", `bill ${bill.id}: paid in Xero, amount not held: ${what}, and the --read-xero file does not show it, so the file is older than this database`);
  if (bill.status === "VOIDED") throw older(`its invoice ${bill.xeroInvoiceId} is recorded here as voided`);
  const listed = new Set((invoice.payments ?? []).map((payment) => payment.paymentID));
  const missing = (await readRecordedPaymentIds(tx, bill.id)).find((id) => !listed.has(id));
  if (missing) throw older(`payment ${missing} on its invoice ${bill.xeroInvoiceId} is recorded here, unless it was since deleted in Xero and entered again`);
}

/** The season rows a mark on this bill is asked about: those it bills now; once voided or closed, all it ever did (as `postManualSubscriptionReceiptWhenSettled` asks). */
const askedOfAMark = (bill: Bill) => bill.coverage.filter((row) => bill.status === "VOIDED" || isChargeClosedAsAlreadyPaid(bill) || row.releasedAt === null);

/** The day the last of those members was marked paid by hand, which is when the cash was recorded; null where none was. */
function lastMarkOf(bill: Bill): Date | null {
  const marks = askedOfAMark(bill).flatMap((row) => row.subscription.manuallyMarkedPaidAt ?? []);
  return marks.reduce<Date | null>((last, mark) => (last && last >= mark ? last : mark), null);
}

/**
 * A family's cash was recorded on the day the last of them was settled. Where one was
 * settled with no mark, by becoming exempt or paying on another invoice, no record
 * says which day that was, so money or a let-off dated after the last mark cannot be
 * put before or after the cash.
 */
function refuseUnknownSettlingDay(bill: Bill, since: readonly Date[], context: SeasonContext, invoice: Invoice | null): void {
  const rows = askedOfAMark(bill).map((row) => row.subscription);
  const mark = lastMarkOf(bill);
  const settledUnmarked = rows.some((row) => row.manuallyMarkedPaidAt === null && (row.xeroInvoiceId === null || row.xeroInvoiceId !== bill.xeroInvoiceId));
  if (!mark || !settledUnmarked || !rows.every((row) => isSubscriptionSettled(row.status))) return;
  if (since.some((at) => at > mark) || (invoice && paymentsAfter(invoice, mark, context).length > 0)) {
    throw new LeftOut("SETTLED_DAY_UNKNOWN", `bill ${bill.id}: some of the family were marked paid by hand and the rest settled another way on a day no record gives, and a payment or a let-off came after the last mark`);
  }
}

/** The payments on an invoice dated after the club's day of a mark. One on the same day is taken as before it. */
function paymentsAfter(invoice: Invoice, mark: Date, { journal }: SeasonContext) {
  const markDay = clubCalendarDateOf(requireInstant(mark), journal.zone);
  return (invoice.payments ?? []).filter((payment) => (xeroCalendarDate(payment.date) ?? markDay) > markDay);
}

const oldestFirst = (one: Bill, other: Bill) => one.createdAt.getTime() - other.createdAt.getTime() || (one.id < other.id ? -1 : 1);

/**
 * One family's season, posted and judged in the caller's transaction, which it
 * rolls back. `expected` is the bills the run read before: if they are not the
 * bills found under the locks, nothing is posted (`BillsMoved`).
 */
export async function postSeasonHistory(tx: Tx, expected: readonly string[], context: SeasonContext, onGlobalLock: () => void): Promise<SeasonOutcome> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
  onGlobalLock();
  const seasons = await tx.membershipSubscriptionCharge.findMany({ where: { id: { in: [...expected] } }, distinct: ["seasonYear"], select: { seasonYear: true } });
  if (seasons.length !== 1) throw new Error(`bills ${expected.join(", ")} are of ${seasons.length} seasons; a family's season is one`);
  const seasonYear = seasons[0]!.seasonYear;
  await lockSubscriptionBillingSeason(tx, seasonYear);
  await lockSubscriptionCharges(tx, expected);
  // Everything again, now nothing can move: a bill made for this family since the run read them is not held.
  const chargeIds = await readSeasonBillIds(tx, expected[0]!);
  if (chargeIds.join() !== [...expected].sort().join()) throw new BillsMoved();
  const bills = (await tx.membershipSubscriptionCharge.findMany({ where: { id: { in: chargeIds } }, select: BILL_SELECT })).sort(oldestFirst);
  const before = await readChargePositions(tx, chargeIds);
  const inJournal = new Set(before.filter((position) => position.billedCents !== null).map((position) => position.chargeId));
  const old = bills.filter((bill) => !inJournal.has(bill.id));
  const journalsBefore = await countChargeJournals(tx, chargeIds);
  /** Each old bill on a Xero invoice, with what the file proves of it. */
  const payments: { bill: Bill; invoice: Invoice }[] = [];
  try {
    const rowIds = [...new Set(bills.flatMap((bill) => bill.coverage.map((row) => row.subscriptionId)))];
    const credits = old.length > 0 ? await readCancellationCredits(tx, rowIds) : [];
    const later: Later[] = [];
    // Every old bill is proved before anything is posted.
    for (const bill of old) {
      const cancelled = credits.filter((credit) => credit.invoiceId === bill.xeroInvoiceId);
      const ageUps = bill.ageUpSeasonAdjustments.filter((ageUp) => ageUp.creditInvoiceId !== null && ageUp.creditInvoiceId === bill.xeroInvoiceId && ageUp.creditInvoiceAmountCents !== null);
      if (bill.xeroInvoiceId !== null) {
        const recordedCreditCents = cancelled.reduce((sum, credit) => sum + credit.cents, 0) + ageUps.reduce((sum, ageUp) => sum + ageUp.creditInvoiceAmountCents!, 0);
        const proven = provenOldInvoice(context.invoices, bill.xeroInvoiceId, { cents: bill.chargedAmountCents, currency: context.currency, recordedCreditCents }, context.money);
        if ("reason" in proven) throw new LeftOut(proven.reason, `bill ${bill.id}: ${proven.detail}`);
        await refuseOlderThanTheRecord(tx, bill, proven.invoice);
        payments.push({ bill, invoice: proven.invoice });
      } else if (bill.appOnly && bill.status === "VOIDED") {
        throw new LeftOut("LET_OFF_DAY_UNKNOWN", `bill ${bill.id} was made in the app only and let off when its last member left, and no record says which cancellation let it off`);
      }
      const ageUpDays = await Promise.all(ageUps.map((ageUp) => ageUpCreditDay(tx, ageUp.id)));
      refuseUnknownSettlingDay(bill, [...cancelled.map((credit) => credit.at), ...ageUpDays], context, payments.find((one) => one.bill === bill)?.invoice ?? null);
      if (isChargeClosedAsAlreadyPaid(bill)) {
        const closedAt = bill.coverage.flatMap((row) => row.releasedAt ?? []).sort((one, other) => other.getTime() - one.getTime())[0];
        if (!closedAt) throw new LeftOut("LET_OFF_DAY_UNKNOWN", `bill ${bill.id} was closed as already paid, and no record says on which day`);
        later.push({ at: closedAt, order: 0, post: (db, { journal }) => closeSubscriptionCharge(db, journalOnDay(journal, closedAt), { chargeId: bill.id }) });
      }
      for (const credit of cancelled) {
        later.push({ at: credit.at, order: 2, post: (db, { journal }) => waiveSubscriptionCharge(db, journalOnDay(journal, credit.at), { chargeId: bill.id, waiver: { kind: "cancellation", participantId: credit.participantId }, cents: credit.cents }) });
      }
      for (const [index, ageUp] of ageUps.entries()) {
        const at = ageUpDays[index]!;
        later.push({ at, order: 2, post: (db, { journal }) => waiveSubscriptionCharge(db, journalOnDay(journal, at), { chargeId: bill.id, waiver: { kind: "age-up-credit", adjustmentId: ageUp.id }, cents: ageUp.creditInvoiceAmountCents! }) });
      }
    }
    // A payment marked by hand is asked about through the door a mark goes through, holding every bill that ever covered the row, as a mark does.
    if (old.length > 0) {
      for (const subscriptionId of rowIds) {
        const covering = bills.filter((bill) => bill.coverage.some((row) => row.subscriptionId === subscriptionId));
        const marked = covering[0]!.coverage.find((row) => row.subscriptionId === subscriptionId)!.subscription.manuallyMarkedPaidAt !== null;
        // A family's cash was recorded once the last of them was marked, never at the first mark.
        const markedAt = marked ? lastMarkOf(covering.at(-1)!) : null;
        if (markedAt) later.push({ at: markedAt, order: 1, post: (db, { journal }) => postManualSubscriptionReceiptWhenSettled(db, journal, { subscriptionId, heldChargeIds: covering.map((bill) => bill.id), marking: true }) });
      }
    }

    // 1. Each old bill, oldest first, taking out the voided bills it replaces.
    const voidedBefore = async (bill: Bill) => {
      const replaced = new Set((await voidedChargesOf(tx, { id: { in: bill.coverage.map((row) => row.subscriptionId) } })).map((voided) => voided.id));
      return bills.filter((other) => replaced.has(other.id) && oldestFirst(other, bill) < 0);
    };
    for (const bill of old) {
      const { id, createdAt, components, billingBasis, chargedAmountCents, recipientMemberId } = bill;
      await postSubscriptionCharge(tx, journalOnDay(context.journal, createdAt), {
        facts: { chargeId: id, components, billingBasis, chargedAmountCents, recipientMemberId, coveredSubscriptionIds: bill.ageUpAdjustment ? [] : bill.coverage.map((row) => row.subscriptionId) },
        createdAt, voidedChargeIds: (await voidedBefore(bill)).map((voided) => voided.id),
      });
    }
    // A newer bill already in the journal replaced an old one that was not in it then: take the old one out now, on the newer bill's day.
    for (const bill of bills.filter((one) => inJournal.has(one.id))) {
      const replaced = (await voidedBefore(bill)).filter((voided) => !inJournal.has(voided.id));
      if (replaced.length > 0) await withdrawReplacedVoidedCharges(tx, journalOnDay(context.journal, bill.createdAt), { chargeId: bill.id, voidedChargeIds: replaced.map((voided) => voided.id) });
    }
    // 2. Payments on each old bill's invoice, from the file.
    const afterMark: typeof payments = [];
    for (const { bill, invoice } of payments) {
      const mark = lastMarkOf(bill);
      const since = mark ? paymentsAfter(invoice, mark, context) : [];
      const byThen = (invoice.payments ?? []).filter((payment) => !since.includes(payment));
      if (since.length > 0) afterMark.push({ bill, invoice });
      await recordInvoicePaymentsIn(tx, context.journal, bill.id, { tenantId: context.invoices!.tenantId, invoice: { ...invoice, payments: byThen } });
    }
    // 3. What happened since, in the order of its own days.
    for (const event of later.sort((one, other) => Number(one.order > 0) - Number(other.order > 0) || one.at.getTime() - other.at.getTime() || one.order - other.order)) await event.post(tx, context);
    for (const { bill, invoice } of afterMark) await recordInvoicePaymentsIn(tx, context.journal, bill.id, { tenantId: context.invoices!.tenantId, invoice });
    // 4. A voided bill another invoice covers, or no longer does. With no file nothing is known, and nothing changes.
    if (context.cover) for (const bill of bills.filter((one) => one.status === "VOIDED")) await settleVoidedChargeFromReadIn(tx, context.journal, bill.id, context.cover);
  } catch (error) {
    if (!(error instanceof LeftOut) && !isJournalRefusal(error)) throw error;
    const [reason, detail] = error instanceof LeftOut ? [error.reason, error.detail] as const : ["JOURNAL_REFUSED" as const, plainMessage(error, ...chargeIds)];
    return { kind: "SEASON_LEFT_OUT", seasonYear, chargeIds, reason, detail, billedCents: old.reduce((sum, bill) => sum + bill.chargedAmountCents, 0) };
  }
  // 5. Judged.
  const judged = await judgeMembership(tx, { chargeIds, feeIds: [] }, context.money);
  if (judged.faults) return { kind: "SEASON_LEFT_OUT", seasonYear, chargeIds, reason: "JOURNAL_WOULD_NOT_PASS", detail: judged.faults, billedCents: old.reduce((sum, bill) => sum + bill.chargedAmountCents, 0) };
  const posted = (await countChargeJournals(tx, chargeIds)) !== journalsBefore;
  // A bill meant for Xero that names no invoice: none was made yet, or Xero's answer was lost and it may hold one, paid or not.
  const invoiceUnknown = old.filter((bill) => bill.xeroInvoiceId === null && !membershipChargeNeedsNoInvoice(bill)).map((bill) => ({ kind: "NO_INVOICE_ON_RECORD" as const, cents: bill.chargedAmountCents }));
  // The bill is live here, and its invoice is not in Xero.
  const voidNotRecorded = payments
    .filter(({ bill, invoice }) => bill.status !== "VOIDED" && isVoidedXeroInvoice(invoice))
    .map(({ bill }) => ({ kind: "VOID_NOT_RECORDED" as const, cents: bill.chargedAmountCents }));
  return { kind: posted ? "SEASON_READY" : "SEASON_ALREADY_POSTED", seasonYear, chargeIds, money: moneyOf(await readChargePositions(tx, chargeIds)), notes: [...judged.notes, ...invoiceUnknown, ...voidNotRecorded] };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** Ends a transaction with what it found. Thrown for every one, ready or not: this is the rollback. */
class MembershipRollback<T> extends Error {
  constructor(readonly value: T) {
    super("member-money trial: rolled back");
    this.name = "MembershipRollback";
  }
}

type Tried<T> = { value: T } | { error: unknown };
/** What a trial transaction came to: it always throws, so it is the rollback's value or a failure. Never a save. */
const thrown = <T>(error: unknown): Tried<T> => (error instanceof MembershipRollback ? { value: error.value as T } : { error });
const SAVED = "a trial transaction was saved instead of rolled back";

/** One family's season, in a transaction that always throws its rollback. With `tryFee`, the only places this part opens one. */
async function trySeason(client: Pick<PrismaClient, "$transaction">, chargeIds: readonly string[], context: SeasonContext): Promise<{ result: Tried<SeasonOutcome>; lock: TrialLock | null }> {
  let lockedAt: number | null = null;
  const lock = (): TrialLock | null => (lockedAt === null ? null : { of: chargeIds[0]!, heldMs: Math.round(performance.now() - lockedAt) });
  try {
    await client.$transaction(async (tx) => {
      throw new MembershipRollback(await postSeasonHistory(tx, chargeIds, context, () => { lockedAt ??= performance.now(); }));
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
    throw new Error(SAVED);
  } catch (error) {
    return { result: thrown(error), lock: lock() };
  }
}

/** One joining fee, the same way. It takes no club-wide key, so there is no lock time to say. */
async function tryFee(client: Pick<PrismaClient, "$transaction">, memberId: string, context: MembershipTrialContext): Promise<Tried<JoiningFeeOutcome | null>> {
  try {
    await client.$transaction(async (tx) => {
      throw new MembershipRollback(await postJoiningFeeHistory(tx, memberId, context));
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
    throw new Error(SAVED);
  } catch (error) {
    return thrown(error);
  }
}

/** What a transaction that failed says of its bills or its fee. */
function failureWords(error: unknown, ...ids: string[]): { reason: MembershipRefusal; detail: string } {
  const message = plainMessage(error, ...ids);
  if (isJournalRefusal(error)) return { reason: "JOURNAL_REFUSED", detail: message };
  if (isLockTimeout(error)) return { reason: "LOCK_TIMEOUT", detail: `another writer held these records too long (${message})` };
  if (isTransactionTimeLimit(error)) return { reason: "TOOK_TOO_LONG", detail: `it did not finish within ${LOCK1_HOLDER_TRANSACTION_BUDGET.timeout / 1000} seconds` };
  return { reason: "UNEXPECTED_ERROR", detail: message };
}

/** What the bills of a season that could not be tried are for, by their own rows: read after the failure, and waiting on nobody. */
async function readLeftOutBills(db: PrismaClient, chargeIds: readonly string[]): Promise<{ seasonYear: number | null; billedCents: number }> {
  const bills = await db.membershipSubscriptionCharge.findMany({ where: { id: { in: [...chargeIds] } }, select: { id: true, seasonYear: true, chargedAmountCents: true } });
  const inJournal = new Set((await readChargePositions(db as unknown as Tx, chargeIds)).filter((position) => position.billedCents !== null).map((position) => position.chargeId));
  return { seasonYear: bills[0]?.seasonYear ?? null, billedCents: bills.filter((bill) => !inJournal.has(bill.id)).reduce((sum, bill) => sum + bill.chargedAmountCents, 0) };
}

type RowWithoutABill = { id: string; seasonYear: number | null; invoiceIds: string[] };
const SEASON_LINK = { id: true, localId: true, xeroObjectId: true, role: true, active: true, metadata: true } as const satisfies Prisma.XeroObjectLinkSelect;

/** Which of these invoices, each named for a season row, no bill in the app names. One recorded as something else, such as a joining fee, is not a season's. */
async function withoutABill(db: PrismaClient, links: readonly Prisma.XeroObjectLinkGetPayload<{ select: typeof SEASON_LINK }>[]) {
  // An officer said the invoice is not this member's subscription, or Xero voided it: its own link was turned off.
  const retired = new Set(links.filter((link) => !link.active && link.role === OTHER_SUBSCRIPTION_INVOICE_ROLE).map((link) => `${link.localId} ${link.xeroObjectId}`));
  const named = links.filter((link) => !retired.has(`${link.localId} ${link.xeroObjectId}`));
  const anotherPurpose = await invoicesOfAnotherPurpose(db, named.map((link) => link.xeroObjectId));
  const onAppBills = new Set([...await invoicesOfAppCharges(db, named.map((link) => ({ invoiceID: link.xeroObjectId })))].map((invoice) => invoice.invoiceID));
  return named.filter((link) => !anotherPurpose.has(link.xeroObjectId) && !onAppBills.has(link.xeroObjectId));
}

/**
 * The season rows part 4b is for: with a Xero invoice no bill in the app names, or
 * marked paid by hand with no bill at all.
 *
 * NONE IN SILENCE. The app keeps a link for every invoice a row was ever on, and turns
 * it off when it moves the row to a bill of its own, clears it, or deletes it with the
 * member's Xero contact. What was paid on that invoice is still the club's, so every
 * link is asked, on or off, and every row's own invoice: each is a bill's, was retired
 * or recorded as something else, or is listed here. A link whose row is gone names no
 * member, so only a run over everybody can say it.
 */
async function readRowsWithoutABill(db: PrismaClient, { seasonYear, memberIds }: Scope): Promise<RowWithoutABill[]> {
  const found: RowWithoutABill[] = [];
  const where = { ...(seasonYear === null ? {} : { seasonYear }), ...(memberIds ? { memberId: { in: [...memberIds] } } : {}) } satisfies Prisma.MemberSubscriptionWhereInput;
  for (let cursor: string | undefined; ;) {
    const page: { id: string; seasonYear: number; xeroInvoiceId: string | null; manuallyMarkedPaidAt: Date | null; chargeCoverage: { chargeId: string }[] }[] = await db.memberSubscription.findMany({
      where, orderBy: { id: "asc" }, take: PAGE, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, seasonYear: true, xeroInvoiceId: true, manuallyMarkedPaidAt: true, chargeCoverage: { take: 1, select: { chargeId: true } } },
    });
    if (page.length === 0) break;
    cursor = page.at(-1)!.id;
    const onAppBills = new Set([...await invoicesOfAppCharges(db, page.map((row) => ({ invoiceID: row.xeroInvoiceId })))].map((invoice) => invoice.invoiceID));
    const linked = await withoutABill(db, await db.xeroObjectLink.findMany({ where: { ...seasonInvoiceLink, localId: { in: page.map((row) => row.id) } }, select: SEASON_LINK }));
    for (const row of page) {
      const named = row.xeroInvoiceId !== null && !onAppBills.has(row.xeroInvoiceId) ? [row.xeroInvoiceId] : [];
      const invoiceIds = [...new Set([...named, ...linked.filter((link) => link.localId === row.id).map((link) => link.xeroObjectId)])].sort();
      if (invoiceIds.length > 0 || (row.manuallyMarkedPaidAt !== null && row.chargeCoverage.length === 0)) found.push({ id: row.id, seasonYear: row.seasonYear, invoiceIds });
    }
  }
  if (memberIds) return found;
  const listed = new Set(found.flatMap((row) => row.invoiceIds));
  for (let cursor: string | undefined; ;) {
    const page: Prisma.XeroObjectLinkGetPayload<{ select: typeof SEASON_LINK }>[] = await db.xeroObjectLink.findMany({
      where: seasonInvoiceLink, orderBy: { id: "asc" }, take: PAGE, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), select: SEASON_LINK,
    });
    if (page.length === 0) return found;
    cursor = page.at(-1)!.id;
    const rows = new Set((await db.memberSubscription.findMany({ where: { id: { in: page.map((link) => link.localId) } }, select: { id: true } })).map((row) => row.id));
    const gone = page.filter((link) => !rows.has(link.localId)).map((link) => link.localId);
    if (gone.length === 0) continue;
    for (const link of await withoutABill(db, await db.xeroObjectLink.findMany({ where: { ...seasonInvoiceLink, localId: { in: gone } }, orderBy: { id: "asc" }, select: SEASON_LINK }))) {
      // The member's row was often made again since, and names the same invoice.
      const year = asRecord(link.metadata)?.seasonYear;
      const itsSeason = typeof year === "number" ? year : null;
      if (listed.has(link.xeroObjectId) || (seasonYear !== null && itsSeason !== null && itsSeason !== seasonYear)) continue;
      listed.add(link.xeroObjectId);
      found.push({ id: link.localId, seasonYear: itsSeason, invoiceIds: [link.xeroObjectId] });
    }
  }
}

/**
 * Every invoice the trial may ask about, from this app's own records, in id order:
 * those of subscription bills the journal does not hold, those season rows name or
 * once did that no bill in the app does (part 4b reads these, and one may cover a voided
 * bill), and those of joining fees from before the ledger. What the live site's read
 * asks Xero for (`old-membership-invoice-read.ts`).
 */
export async function listOldInvoiceIds(db: PrismaClient): Promise<string[]> {
  const ids = new Set<string>();
  for (let cursor: string | undefined; ;) {
    const charges = await db.membershipSubscriptionCharge.findMany({
      where: { xeroInvoiceId: { not: null } }, orderBy: { id: "asc" }, take: PAGE, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), select: { id: true, xeroInvoiceId: true },
    });
    if (charges.length === 0) break;
    cursor = charges.at(-1)!.id;
    const positions = await readChargePositions(db as unknown as Tx, charges.map((charge) => charge.id));
    for (const [index, charge] of charges.entries()) if (positions[index]!.billedCents === null) ids.add(charge.xeroInvoiceId!);
  }
  for (const row of await readRowsWithoutABill(db, { seasonYear: null, memberIds: null })) for (const id of row.invoiceIds) ids.add(id);
  for (const fee of await readOldJoiningFees(db, null)) ids.add(fee.invoice.id);
  return [...ids].sort();
}

export async function runMembershipTrial(args: {
  client: PrismaClient;
  /** The file `pnpm run member-money:read-old-invoices` wrote on the live site; null for none. */
  invoices: OldInvoiceFile | null;
  /** This season's bills and rows only. Joining fees have no season, so none is tried. */
  seasonYear?: number | null;
  /** These members' bills, rows and joining fees only. */
  memberIds?: readonly string[] | null;
  /** Called as each finishes, so a long run shows progress. */
  onOutcome?: (outcome: MembershipOutcome) => void;
  pauseMs?: number;
}): Promise<MembershipTrial> {
  const { invoices } = args;
  const context = await resolveMembershipTrialContext(args.client, invoices);
  const outcomes: MembershipOutcome[] = [];
  const locks: TrialLock[] = [];
  const report = (outcome: MembershipOutcome, lock: TrialLock | null) => {
    if (lock) locks.push(lock);
    outcomes.push(outcome);
    args.onOutcome?.(outcome);
  };
  let tried = 0;
  const next = async () => {
    if (tried > 0) await new Promise((resolve) => setTimeout(resolve, args.pauseMs ?? MEMBERSHIP_TRIAL_PAUSE_MS));
    tried += 1;
  };
  const members = args.memberIds?.length ? [...new Set(args.memberIds)] : null;
  const season = args.seasonYear ?? null;

  /** Every bill a family's season has already spoken for. */
  const seen = new Set<string>();
  const oneSeason = async (seed: string) => {
    for (let again = false; ; again = true) {
      const chargeIds = await readSeasonBillIds(args.client, seed);
      for (const id of chargeIds) seen.add(id);
      await next();
      const { result, lock } = await trySeason(args.client, chargeIds, context);
      if ("value" in result) return report(result.value, lock);
      if (result.error instanceof BillsMoved && !again) continue;
      const failure = result.error instanceof BillsMoved ? { reason: "CHANGED_DURING_THE_RUN" as const, detail: "its bills kept changing while the run waited for them" } : failureWords(result.error, ...chargeIds);
      return report({ kind: "SEASON_LEFT_OUT", chargeIds, ...failure, ...(await readLeftOutBills(args.client, chargeIds)) }, lock);
    }
  };
  const billsWhere: Prisma.MembershipSubscriptionChargeWhereInput = {
    ...(season === null ? {} : { seasonYear: season }),
    ...(members ? { OR: [{ recipientMemberId: { in: members } }, { coverage: { some: { subscription: { memberId: { in: members } } } } }] } : {}),
  };
  for (let cursor: string | undefined; ;) {
    const page: { id: string }[] = await args.client.membershipSubscriptionCharge.findMany({ where: billsWhere, orderBy: { id: "asc" }, take: PAGE, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), select: { id: true } });
    if (page.length === 0) break;
    cursor = page.at(-1)!.id;
    for (const { id } of page) if (!seen.has(id)) await oneSeason(id);
  }

  // Counted, and left for part 4b.
  const waiting = await readRowsWithoutABill(args.client, { seasonYear: season, memberIds: members });
  for (const row of waiting) report({ kind: "SEASON_ROW_WAITS", seasonYear: row.seasonYear, subscriptionId: row.id, why: row.invoiceIds.length > 0 ? "BILLED_ONLY_IN_XERO" : "MARKED_PAID_BY_HAND", xeroInvoiceIds: row.invoiceIds }, null);

  if (season === null) {
    for (const fee of await readOldJoiningFees(args.client, members)) {
      await next();
      const result = await tryFee(args.client, fee.memberId, context);
      if ("value" in result) {
        if (result.value) report(result.value, null);
      } else report({ kind: "FEE_LEFT_OUT", memberId: fee.memberId, invoiceId: fee.invoice.id, ...failureWords(result.error, fee.memberId), feeCents: fee.feeCents }, null);
    }
    // Last, every other joining fee link: each invoice said above, or said here.
    const said = new Set(outcomes.flatMap((outcome) => (outcome.kind === "FEE_READY" || outcome.kind === "FEE_LEFT_OUT" ? outcome.invoiceId : [])));
    for (const fee of await readFeesNotAccountedFor(args.client, members, said)) report(fee, null);
  }
  return { outcomes, invoicesReadAt: invoices && readTimesOf(invoices), locks };
}

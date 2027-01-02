import type { Prisma } from "@prisma/client";
import { exactPrefix } from "../../prisma-exact-prefix";
import { isChargeClosedAsAlreadyPaid, isSubscriptionSettled } from "../../subscription-charge-already-paid";
import { isReplacedByLaterCharge, NEWEST_CLAIM, readCoverCandidates } from "../../subscription-cover-facts";
import { eventKeyPrefixOf, memberMoneyEventKeys } from "./keys";
import { journalStandingOfCharges, liveCentsOfCharges } from "./charge-standing";
import { readJoiningFeeCensus } from "./joining-fee-census";
import { receiptsOfCharges, retiredPaymentIds, type ChargeReceipt } from "./subscription-receipt-read";

/**
 * THE SUBSCRIPTION CENSUS (#4519, Ledger M7; `INV-MONEY-061`). Each subscription
 * charge against its journal, and each journal charge against its row, in the
 * caller's one read-only snapshot. It posts nothing and asks no provider.
 *
 * `since` is when M7 was deployed, given by the operator and never guessed: a
 * charge created before it was never posted, and M9 (#4521) back-posts it.
 *
 * FAULTS. A consistent database has none.
 * - `CHARGE_WITHOUT_EVENT`: created since the deploy, with no R18.
 * - `CHARGE_AMOUNT_DRIFT`: R18 is not the charge's frozen amount.
 * - `CHARGE_POSTED_TWICE`: more than one CHARGE event names the charge.
 * - `EVENT_WITHOUT_CHARGE`: an R18 whose charge does not exist, or a receipt of neither a charge nor a joining fee.
 * - `PAID_WITHOUT_PROOF`: the charge reads as paid and the journal holds no payment for the rest. A Xero payment this
 *   app has not read yet, an invoice settled by a credit made in Xero, or a mark the journal missed.
 * - `PAYMENT_ON_UNSETTLED_CHARGE`: a payment marked by hand still stands while a member it covers is not settled.
 * - `PAID_CHARGE_BILLED_AGAIN`: a new bill was not posted because the voided charge it replaces holds a payment.
 * - `REPLACED_CHARGE_STILL_OWED`: a voided charge stands beside the bill that replaced it, so the season is owed twice.
 * - `MARK_WITHOUT_RECEIPT_AFTER_REBILL`: a member is marked paid by hand on a voided family bill, and the rest of the
 *   family was then billed again without them. The old bill is out of the books, so nothing records what they paid. How
 *   much that was is not known (the mark carries no amount), so it is named here and never guessed at as held cash.
 * - `CLEARED_WITHOUT_COVER`: a voided charge was taken out of the books because another invoice covered its members, and
 *   this app now knows of none for one of them who is still a member. The next check of that member brings the debt back, once.
 * - `REVERSAL_DRIFT`: a charge closed as already paid is still owed, or a live one is reversed.
 * - `DELETED_PAYMENT_STANDS`: a receipt whose Xero payment is known to be deleted.
 * - `APP_ONLY_CHARGE_IN_XERO`: a charge billed in the app only has a Xero link or operation.
 * - `JOINING_FEE_*`, and the joining fees in information: `joining-fee-census.ts`.
 *
 * INFORMATION. True and expected, listed so an officer can act.
 * - `CASH_HELD`: money received on a charge that pays nothing now.
 * - `PART_MARKED_FAMILY`: some of a family are marked paid by hand, so no receipt is posted yet.
 * - `NOBODY_LEFT_TO_PAY`: a bill made in the app only still owed after every member it covers left. An older release
 *   approved the cancellation, or the family was part marked paid.
 * - `VOIDED_DEBT_STANDS`: a voided, unpaid charge nobody has billed again, and that no other invoice is known to cover.
 */
export type SubscriptionCensusFault =
  | "CHARGE_WITHOUT_EVENT" | "CHARGE_AMOUNT_DRIFT" | "CHARGE_POSTED_TWICE" | "EVENT_WITHOUT_CHARGE" | "PAID_WITHOUT_PROOF"
  | "PAYMENT_ON_UNSETTLED_CHARGE" | "PAID_CHARGE_BILLED_AGAIN" | "REPLACED_CHARGE_STILL_OWED" | "REVERSAL_DRIFT"
  | "DELETED_PAYMENT_STANDS" | "APP_ONLY_CHARGE_IN_XERO" | "MARK_WITHOUT_RECEIPT_AFTER_REBILL"
  | "CLEARED_WITHOUT_COVER" | "JOINING_FEE_WITHOUT_EVENT" | "JOINING_FEE_AMOUNT_DRIFT" | "JOINING_FEE_INVOICE_DRIFT";
export type SubscriptionCensusNote = "CASH_HELD" | "PART_MARKED_FAMILY" | "NOBODY_LEFT_TO_PAY" | "VOIDED_DEBT_STANDS"
  | "JOINING_FEE_WITHOUT_ROW" | "JOINING_FEE_INVOICE_UNNAMED" | "TWO_JOINING_FEES";
export interface SubscriptionCensusFinding<Kind extends string> { kind: Kind; chargeId: string; seasonYear: number | null; cents: number }
export interface SubscriptionCensus {
  charges: number;
  faults: SubscriptionCensusFinding<SubscriptionCensusFault>[];
  information: SubscriptionCensusFinding<SubscriptionCensusNote>[];
}

const PAGE = 200;
const CHARGE_SELECT = {
  id: true, seasonYear: true, status: true, billingBasis: true, appOnly: true, xeroInvoiceId: true, chargedAmountCents: true, createdAt: true,
  coverage: { select: { subscriptionId: true, releasedAt: true, subscription: { select: {
    status: true, manuallyMarkedPaidAt: true, member: { select: { cancelledAt: true } },
    chargeCoverage: NEWEST_CLAIM,
  } } } },
  ageUpAdjustment: { select: { xeroInvoiceStatus: true } },
} as const satisfies Prisma.MembershipSubscriptionChargeSelect;
type Charge = Prisma.MembershipSubscriptionChargeGetPayload<{ select: typeof CHARGE_SELECT }>;

/** What the journal holds for one charge. */
interface Books {
  /** Null: no R18 at all. */
  postedCents: number | null;
  reversed: boolean;
  /** Taken out whole, by R18's reversal or by a correction of what was left: a re-bill, a close, or another invoice's cover. */
  takenOut: boolean;
  liveCents: number;
  chargeEvents: number;
  receipts: ChargeReceipt[];
}
const collectedOf = (books: Books) => books.receipts.reduce((sum, receipt) => sum + receipt.appliedCents, 0);

async function booksOf(tx: Prisma.TransactionClient, chargeIds: readonly string[]): Promise<Map<string, Books>> {
  const books = new Map<string, Books>(chargeIds.map((id) => [id, { postedCents: null, reversed: false, takenOut: false, liveCents: 0, chargeEvents: 0, receipts: [] }]));
  const events = await tx.memberMoneyEvent.findMany({
    where: { sourceKind: "SUBSCRIPTION", sourceIdentity: { in: [...chargeIds] }, kind: { in: ["CHARGE", "ZERO"] } },
    select: { eventKey: true, kind: true, sourceIdentity: true, journal: { select: { obligations: { select: { faceCents: true } } } } },
  });
  for (const event of events) {
    const book = books.get(event.sourceIdentity)!;
    if (event.kind === "CHARGE") book.chargeEvents++;
    if (event.eventKey !== memberMoneyEventKeys.subscriptionCharge(event.sourceIdentity)) continue;
    book.postedCents = event.journal?.obligations.reduce((sum, obligation) => sum + obligation.faceCents, 0) ?? 0;
  }
  const posted = [...books].filter(([, book]) => book.postedCents !== null).map(([id]) => id);
  for (const [id, cents] of await liveCentsOfCharges(tx, posted)) books.get(id)!.liveCents = cents;
  for (const [id, standing] of await journalStandingOfCharges(tx, posted)) {
    books.get(id)!.reversed = !standing.stands;
    books.get(id)!.takenOut = standing.takenOutBy !== null;
  }
  for (const receipt of await receiptsOfCharges(tx, chargeIds)) books.get(receipt.chargeId)!.receipts.push(receipt);
  return books;
}

/** Whether the app reads a live charge as paid: every member it covers settled, one of them by paying; or a top-up Xero reads as paid. */
function readsAsPaid(charge: Charge): boolean {
  if (charge.ageUpAdjustment) return charge.ageUpAdjustment.xeroInvoiceStatus === "PAID";
  return paidBy(charge.coverage.filter((row) => row.releasedAt === null));
}

const paidBy = (covered: Charge["coverage"]) =>
  covered.some((row) => row.subscription.status === "PAID") && covered.every((row) => isSubscriptionSettled(row.subscription.status));

type Voided = { chargeId: string; subscriptionId: string };

/** The voided charges that covered these subscriptions before, and what the journal holds for them. */
async function voidedBefore(tx: Prisma.TransactionClient, charges: readonly Charge[]): Promise<{ rows: Voided[]; books: Map<string, Books> }> {
  const subscriptionIds = [...new Set(charges.flatMap((charge) => charge.coverage.map((row) => row.subscriptionId)))];
  const rows = await tx.membershipSubscriptionChargeCoverage.findMany({
    where: { subscriptionId: { in: subscriptionIds }, releasedAt: { not: null }, charge: { status: "VOIDED" } }, select: { chargeId: true, subscriptionId: true },
  });
  return { rows, books: await booksOf(tx, [...new Set(rows.map((row) => row.chargeId))]) };
}

/** One charge or joining fee as the journal holds it now: what a list of one subject's money says (`readChargePositions`). */
export interface ChargePosition {
  chargeId: string;
  /** What R18, or R19, charged; null where the journal holds none. */
  billedCents: number | null;
  /** What it still asks for, paid or not: less than `billedCents` once part is let off or it is taken out. */
  liveCents: number;
  receivedCents: number;
  /** The part of what was received that pays it; the rest is held. */
  appliedCents: number;
}

/** What the journal holds for these subscription charges, in their order: the figures this census judges by. */
export async function readChargePositions(tx: Prisma.TransactionClient, chargeIds: readonly string[]): Promise<ChargePosition[]> {
  const books = await booksOf(tx, chargeIds);
  return chargeIds.map((chargeId) => {
    const book = books.get(chargeId)!;
    return { chargeId, billedCents: book.postedCents, liveCents: book.liveCents, receivedCents: book.receipts.reduce((sum, receipt) => sum + receipt.amountCents, 0), appliedCents: collectedOf(book) };
  });
}

/** How many journal entries name these charges or joining fees as their source: a copy-in that adds none posted nothing. */
export const countChargeJournals = (tx: Prisma.TransactionClient, chargeIds: readonly string[]): Promise<number> =>
  tx.memberMoneySourceLink.count({ where: { sourceId: { in: [...chargeIds] } } });

/**
 * `only`: judge these charges and these joining fees and nothing else, so one subject of
 * the member-money trial run (#4521) is judged without reading the whole club. The
 * journal-wide look for an entry with no charge is then left out: it is not about them.
 */
export async function readSubscriptionCensus(tx: Prisma.TransactionClient, input: { since: Date; only?: { chargeIds: readonly string[]; feeIds: readonly string[] } }): Promise<SubscriptionCensus> {
  const census: SubscriptionCensus = { charges: 0, faults: [], information: [] };
  const { only } = input;
  for (let cursor: string | undefined; ;) {
    const page = await tx.membershipSubscriptionCharge.findMany({
      ...(only ? { where: { id: { in: [...only.chargeIds] } } } : {}),
      orderBy: { id: "asc" }, take: PAGE, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), select: CHARGE_SELECT,
    });
    if (page.length === 0) break;
    cursor = page.at(-1)!.id;
    census.charges += page.length;
    const books = await booksOf(tx, page.map((charge) => charge.id));
    const voided = await voidedBefore(tx, page);
    const deleted = await retiredPaymentIds(tx, "MembershipSubscriptionCharge", page.map((charge) => charge.id));
    const inXero = await appOnlyWithXeroWork(tx, page);
    const cleared = page.filter((charge) => charge.status === "VOIDED" && books.get(charge.id)!.takenOut && !isReplacedByLaterCharge(charge));
    const cover = await readCoverCandidates(tx, cleared.flatMap((charge) => charge.coverage.map((row) => row.subscriptionId)));
    for (const charge of page) {
      const fault = (kind: SubscriptionCensusFault, cents: number) => census.faults.push({ kind, chargeId: charge.id, seasonYear: charge.seasonYear, cents });
      const note = (kind: SubscriptionCensusNote, cents: number) => census.information.push({ kind, chargeId: charge.id, seasonYear: charge.seasonYear, cents });
      if (cleared.includes(charge) && charge.coverage.some((row) => row.subscription.member.cancelledAt === null && cover.get(row.subscriptionId)!.length === 0)) fault("CLEARED_WITHOUT_COVER", charge.chargedAmountCents);
      if (inXero.has(charge.id)) fault("APP_ONLY_CHARGE_IN_XERO", charge.chargedAmountCents);
      compareCharge(charge, books.get(charge.id)!, { voided, deletedPayments: deleted, since: input.since }, fault, note);
    }
  }
  const joiningFees = await readJoiningFeeCensus(tx, only?.feeIds);
  census.faults.push(...joiningFees.faults, ...(only ? [] : await eventsWithoutCharge(tx)));
  census.information.push(...joiningFees.information);
  return census;
}

function compareCharge(
  charge: Charge, books: Books,
  context: { voided: Awaited<ReturnType<typeof voidedBefore>>; deletedPayments: ReadonlySet<string>; since: Date },
  fault: (kind: SubscriptionCensusFault, cents: number) => void, note: (kind: SubscriptionCensusNote, cents: number) => void,
): void {
  const replaced = [...new Set(context.voided.rows.filter((row) => row.chargeId !== charge.id
    && charge.coverage.some((covered) => covered.subscriptionId === row.subscriptionId)).map((row) => row.chargeId))].map((id) => context.voided.books.get(id)!);
  if (books.postedCents === null) {
    if (charge.createdAt < context.since) return;
    const paidAlready = replaced.reduce((sum, book) => sum + collectedOf(book), 0);
    if (paidAlready > 0) fault("PAID_CHARGE_BILLED_AGAIN", paidAlready);
    else fault("CHARGE_WITHOUT_EVENT", charge.chargedAmountCents);
    return;
  }
  const collected = collectedOf(books);
  const unpaid = books.liveCents - collected;
  if (books.chargeEvents > 1) fault("CHARGE_POSTED_TWICE", charge.chargedAmountCents);
  if (books.postedCents !== charge.chargedAmountCents) fault("CHARGE_AMOUNT_DRIFT", charge.chargedAmountCents - books.postedCents);
  for (const receipt of books.receipts) if (context.deletedPayments.has(receipt.eventKey.split(":").at(-1)!) && receipt.kind === "xero") fault("DELETED_PAYMENT_STANDS", receipt.amountCents);
  const held = books.receipts.reduce((sum, receipt) => sum + receipt.amountCents - receipt.appliedCents, 0);
  if (held > 0) note("CASH_HELD", held);

  if (isChargeClosedAsAlreadyPaid(charge)) {
    if (books.liveCents !== 0) fault("REVERSAL_DRIFT", books.liveCents);
    return;
  }
  if (charge.status === "VOIDED") {
    // Out of the books either way: reversed whole, or its remainder withdrawn after part was let off.
    if (books.liveCents === 0 && !books.receipts.some((receipt) => receipt.kind === "manual") &&
      charge.coverage.some(({ subscription }) => subscription.manuallyMarkedPaidAt && subscription.chargeCoverage[0]?.chargeId === charge.id)) {
      fault("MARK_WITHOUT_RECEIPT_AFTER_REBILL", charge.chargedAmountCents);
    }
    // A void releases its members, so all it covered say whether it was paid since.
    if (unpaid > 0 && paidBy(charge.coverage)) fault("PAID_WITHOUT_PROOF", unpaid);
    else if (unpaid > 0) note("VOIDED_DEBT_STANDS", unpaid);
    return;
  }
  if (books.reversed) { fault("REVERSAL_DRIFT", charge.chargedAmountCents); return; }
  // Beside this live, posted bill, every voided charge it replaced is out of the books.
  const stillOwed = replaced.reduce((sum, book) => sum + book.liveCents, 0);
  if (stillOwed > 0) fault("REPLACED_CHARGE_STILL_OWED", stillOwed);
  const active = charge.coverage.filter((row) => row.releasedAt === null);
  const settled = active.every((row) => isSubscriptionSettled(row.subscription.status));
  if (unpaid > 0 && readsAsPaid(charge)) fault("PAID_WITHOUT_PROOF", unpaid);
  if (!settled && books.receipts.some((receipt) => receipt.kind === "manual")) fault("PAYMENT_ON_UNSETTLED_CHARGE", collected);
  if (!settled && unpaid > 0 && active.some((row) => row.subscription.manuallyMarkedPaidAt !== null)) note("PART_MARKED_FAMILY", unpaid);
  if (charge.appOnly && unpaid > 0 && active.every((row) => row.subscription.member.cancelledAt !== null)) note("NOBODY_LEFT_TO_PAY", unpaid);
}

async function appOnlyWithXeroWork(tx: Prisma.TransactionClient, charges: readonly Charge[]): Promise<Set<string>> {
  const appOnly = charges.filter((charge) => charge.appOnly);
  if (appOnly.length === 0) return new Set();
  const where = { localModel: "MembershipSubscriptionCharge", localId: { in: appOnly.map((charge) => charge.id) } };
  const links = await tx.xeroObjectLink.findMany({ where, select: { localId: true } });
  const operations = await tx.xeroSyncOperation.findMany({ where, select: { localId: true } });
  return new Set([...appOnly.filter((charge) => charge.xeroInvoiceId !== null).map((charge) => charge.id), ...[...links, ...operations].flatMap((row) => row.localId ?? [])]);
}

/** The other direction: every R18, and every receipt, names a charge or joining fee that exists. */
async function eventsWithoutCharge(tx: Prisma.TransactionClient): Promise<SubscriptionCensusFinding<SubscriptionCensusFault>[]> {
  const prefix = eventKeyPrefixOf(memberMoneyEventKeys.subscriptionCharge);
  const found: SubscriptionCensusFinding<SubscriptionCensusFault>[] = [];
  for (let cursor: string | undefined; ;) {
    const links = await tx.memberMoneySourceLink.findMany({
      where: { sourceKind: "SUBSCRIPTION", OR: [{ journal: { event: { eventKey: exactPrefix(prefix) } } }, { journal: { event: { kind: "RECEIPT" } } }] },
      orderBy: { id: "asc" }, take: PAGE, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, sourceId: true, journal: { select: { lines: { where: { account: "MEMBER_RECEIVABLE" }, select: { amountCents: true } } } } },
    });
    if (links.length === 0) return found;
    cursor = links.at(-1)!.id;
    const rows = await tx.membershipSubscriptionCharge.findMany({ where: { id: { in: links.map((link) => link.sourceId) } }, select: { id: true } });
    const fees = await tx.memberJoiningFeeCharge.findMany({ where: { id: { in: links.map((link) => link.sourceId) } }, select: { id: true } });
    const known = new Set([...rows, ...fees].map((row) => row.id));
    for (const link of links) {
      if (!known.has(link.sourceId)) found.push({ kind: "EVENT_WITHOUT_CHARGE", chargeId: link.sourceId, seasonYear: null, cents: link.journal.lines.reduce((sum, line) => sum + line.amountCents, 0) });
    }
  }
}

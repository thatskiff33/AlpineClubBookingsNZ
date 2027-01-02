import type { Prisma } from "@prisma/client";
import { cardRefundPaidAnotherWayClosesWhere, paidAnotherWayUnpaidCents } from "../../manual-refund-task-settlement-rules";
import { isRecordedRefundStatus } from "../../payment-transaction-status";
import { lockMemberMoneyPayment, readMemberMoneyApplicationState, readRefundObligationsOfBookings } from "./application-read";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { memberMoneyEventKeys } from "./keys";
import { MemberMoneyPlanError } from "./plan";
import { releaseMemberMoneyRefundReservation } from "./post";
import { dashboardAnswers, dashboardPayAgrees, journalCardRefundRowsWhere, postCardRefundCash } from "./refund-cash";
import { cardReceiptLine, closeWithdrawnRefundFamily, familyRefundPayable, OPEN_RESERVATION_WHERE, planRefundFamilyClose, refundAnswerChain, refundFamily, reservationGenerationsWhere, stripeKeyOfReservation,
  type RefundFamilyClose } from "./refund-family";
import { recoveryRowSlices } from "./refund-reservations";
import { refundFamilyKey, type ApplicationObligation, type ApplicationState } from "./application-state";
import { lockedRefundBooking } from "./refund-obligations";
import { compareOrdinal } from "@/lib/ordinal-order";
import { classifyHandBacks, readBookingHandBackJournal } from "./hand-back-census";
import { eventPosted } from "./booking-journal-read";

/**
 * THE REFUND CENSUS AND THE ROLLBACK RULES (#4516, Ledger M4c; plan section 8). Read-only classes for an owner's
 * dry run, the exact reconciliation of reservations a rollback stranded, and the OPERATOR release, the only way
 * a reservation nothing can answer is released.
 *
 * - `STRANDED_RESERVATION`: an open reservation no recorded refund answers. In flight while its sender runs;
 *   stranded once nothing will (a rollback across M4c, a sender that died). Listed, never released here.
 * - `ANSWERABLE_RESERVATION`: an open reservation a recovery row's plan marks made (`madeRefundId`) by a refund
 *   on record: `--reconcile` answers it (or releases it, REFUSED, when that refund failed) through the cash writer.
 * - `CARD_REFUND_WITHOUT_EVENT`: a card refund row with no R12; the next cash-writer run on the payment posts it.
 * - `CARD_REFUND_AMOUNT_DRIFT` (ALP-1367): a succeeded card refund whose cents are not what its R12 took out of Stripe,
 *   whether or not that R12 is applied or since reversed. Stripe's record of a refund can be refreshed after its R12
 *   posted, and a posted journal never changes. Gives the row's cents and the journal's; its `cents` is the first less
 *   the second. Listed only: which is right is a person's to say.
 * - `RESERVATION_SKIPPED_NO_RECEIPT` / `UNAPPLIED_CARD_REFUND`: a live R12 answered to no debt, without or with
 *   an R06 receipt for its capture. A dashboard refund no debt is recorded for (never answered, answered as paying
 *   none, or its answer undone, #5535), a capture with no receipt, a debt not in the journal, a cap the
 *   answer would break, or a debtor a merge moved.
 * - `DASHBOARD_ANSWER_DISAGREES` (#5535, `INV-PAY-176`): the journal says a dashboard refund pays a debt and its record does
 *   not: the answer undone, or answered as paying none, by a release that left the journal alone, or now naming another
 *   slice; or an answer still standing on a refund whose cash is reversed. The next cash-writer run on the payment, or
 *   `--reconcile`, puts it right, except a refund whose R12 itself paid the debt (its cash is never moved by an answer).
 * - `PAID_ANOTHER_WAY_WITHOUT_EVENT`: a "Paid another way" close of one of the payment's card refund rows with no
 *   R14 (#4516 review M3): one made before M4c (M9 back-posts history), or while the journal was inactive.
 * - `KEPT_REST_WITHOUT_CLOSE_OUT`: a part close whose record says the club kept the rest, whose R14 posted
 *   applied to its debt, and whose rest has no close-out (`refund-close-out:<record>`). An R14 posted unapplied
 *   (its debt was never in the journal) has no debt to close out, so it is not listed (round-2 review E).
 * - `REFUND_PAYABLE_UNBALANCED` (#5438): a refund family with a member owing less than nothing, or one withdrawn whole
 *   (its root R05 reversed) whose members do not all net 0. Before #5438 a whole withdrawal after a merge left the
 *   merged-away member at minus what D4 carried on and the survivor's successor at plus it. Listed once per family,
 *   with each member's net (debt key, member id, cents) and `repairable`: exactly the families
 *   `--repair-refund-families` closes on the survivor (`repairBookingRefundFamilies`). One it cannot (a live family
 *   owing less than nothing, or one whose members do not sum to 0) is listed and never touched. The nightly money
 *   check raises the same finding (`readUnbalancedRefundFindings`, #5668, `INV-PAY-166`).
 *
 * #5185 (M4d): and the booking's bank and cash hand-backs, the classes `HAND_BACK_CENSUS_CLASSES` names
 * (`hand-back-census.ts` reads and classifies them).
 */

type Db = Prisma.TransactionClient;

/**
 * THE HAND-BACK CLASSES (#4516, M4d; #5185), defined once: this command lists them, and the booking-ledger census
 * (`booking-ledger:census`, and the nightly money census that runs it) reports each as an integrity kind that holds
 * its gate (`BOOKING_LEDGER_INTEGRITY_KINDS`). What each means: `hand-back-census.ts`.
 */
export const HAND_BACK_CENSUS_CLASSES = [
  "HAND_BACK_WITHOUT_EVENT",
  "HAND_BACK_PAID_WITHOUT_EVENT",
  "UNAPPLIED_HAND_BACK",
  "HAND_BACK_OBLIGATION_DRIFT",
  "GROUP_HAND_BACK_SHARES_DRIFT",
  "KEEP_WITHOUT_EVENT",
  "UNDONE_HAND_BACK_STILL_POSTED",
] as const;
export type HandBackCensusClass = (typeof HAND_BACK_CENSUS_CLASSES)[number];
export type RefundCensusClass = "STRANDED_RESERVATION" | "ANSWERABLE_RESERVATION" | "CARD_REFUND_WITHOUT_EVENT" | "CARD_REFUND_AMOUNT_DRIFT"
  | "RESERVATION_SKIPPED_NO_RECEIPT" | "UNAPPLIED_CARD_REFUND" | "DASHBOARD_ANSWER_DISAGREES" | "PAID_ANOTHER_WAY_WITHOUT_EVENT" | "KEPT_REST_WITHOUT_CLOSE_OUT"
  | "REFUND_PAYABLE_UNBALANCED" | HandBackCensusClass;
/** One member of a refund family and its net refund-payable (credits less debits). Ids only, never a name. */
interface RefundFamilyNet { obligationKey: string; memberId: string | null; cents: number }
export interface RefundCensusFinding {
  bookingId: string; identity: string; kind: RefundCensusClass; cents: number;
  /** `REFUND_PAYABLE_UNBALANCED` only: whether the repair closes this family, and each member's net, root first. */
  repairable?: boolean; nets?: RefundFamilyNet[];
  /** `CARD_REFUND_AMOUNT_DRIFT` only: the refund row's cents, and what its R12 took out of Stripe clearing. */
  rowCents?: number; journalCents?: number;
}
/** One `REFUND_PAYABLE_UNBALANCED` finding, the same for the owner's report and the nightly check (#5668). */
export type UnbalancedRefundFinding = RefundCensusFinding & Required<Pick<RefundCensusFinding, "repairable" | "nets">> & { kind: "REFUND_PAYABLE_UNBALANCED" };

/** Each refund a payment's recovery rows mark made, by the exact attempt key of the slice it made. */
async function madeRefundKeys(tx: Db, paymentId: string): Promise<Map<string, string>> {
  const rows = await tx.paymentRecoveryOperation.findMany({ where: { paymentId, type: { in: ["REFUND_BOOKING_MODIFICATION", "REFUND_SUPERSEDED_PAYMENT"] } },
    select: { id: true, type: true, idempotencyKey: true, bookingId: true, stripeKeyPrefix: true, allocationPlan: true } });
  const keys = new Map<string, string>();
  for (const row of rows) {
    for (const { slice, attemptKey } of recoveryRowSlices(row).slices) {
      if (slice.madeRefundId) keys.set(attemptKey, slice.madeRefundId);
    }
  }
  return keys;
}

/** One population booking, in the caller's read-only repeatable-read snapshot. No provider read, lock or repair. */
export async function readBookingRefundCensus(tx: Db, paymentId: string): Promise<RefundCensusFinding[]> {
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { bookingId: true } });
  const findings: RefundCensusFinding[] = [];
  const add = (kind: RefundCensusClass, identity: string, cents: number) => findings.push({ bookingId: payment.bookingId, identity, kind, cents });
  const state = await readMemberMoneyApplicationState(tx, payment.bookingId);
  const made = await madeRefundKeys(tx, paymentId);
  const refunds = await tx.paymentRefund.findMany({ where: journalCardRefundRowsWhere(paymentId),
    select: { stripeRefundId: true, stripePaymentIntentId: true, status: true, amountCents: true } });
  for (const reservation of state.reservations) {
    const refund = refunds.find((r) => r.stripeRefundId === made.get(stripeKeyOfReservation(reservation.attemptKey)));
    add(refund ? "ANSWERABLE_RESERVATION" : "STRANDED_RESERVATION", reservation.attemptKey, reservation.amountCents);
  }
  const dashboard = await dashboardAnswers(tx, paymentId);
  for (const refund of refunds) {
    const event = await tx.memberMoneyEvent.findUnique({ where: { eventKey: memberMoneyEventKeys.refund(refund.stripeRefundId) },
      select: { journal: { select: { reversedBy: { select: { id: true } }, applications: { select: { id: true } },
        lines: { where: { account: "STRIPE_CLEARING", side: "CREDIT" }, select: { amountCents: true } } } } } });
    if (!event?.journal) {
      if (isRecordedRefundStatus(refund.status)) add("CARD_REFUND_WITHOUT_EVENT", refund.stripeRefundId, refund.amountCents);
      continue;
    }
    // Before the exits below: what an answered or reversed R12 took out is compared the same.
    const journalCents = event.journal.lines.reduce((sum, line) => sum + line.amountCents, 0);
    if (refund.status === "succeeded" && refund.amountCents !== journalCents) {
      findings.push({ bookingId: payment.bookingId, identity: refund.stripeRefundId, kind: "CARD_REFUND_AMOUNT_DRIFT",
        cents: refund.amountCents - journalCents, rowCents: refund.amountCents, journalCents });
    }
    const { live } = await refundAnswerChain(tx, refund.stripeRefundId);
    if (event.journal.reversedBy) {
      if (live) add("DASHBOARD_ANSWER_DISAGREES", refund.stripeRefundId, refund.amountCents);
      continue;
    }
    const answer = live ? await tx.memberMoneyEvent.findUnique({ where: { eventKey: live }, select: { journal: { select: { applications: { select: { id: true } } } } } }) : null;
    const pay = answer?.journal ?? (event.journal.applications.length > 0 ? event.journal : null);
    if (pay) {
      const recorded = dashboard.get(refund.stripeRefundId);
      if (recorded && !(await dashboardPayAgrees(tx, paymentId, refund, recorded.live, pay))) add("DASHBOARD_ANSWER_DISAGREES", refund.stripeRefundId, refund.amountCents);
      continue;
    }
    const receipt = refund.stripePaymentIntentId ? await cardReceiptLine(tx, refund.stripePaymentIntentId, payment.bookingId) : null;
    add(receipt ? "UNAPPLIED_CARD_REFUND" : "RESERVATION_SKIPPED_NO_RECEIPT", refund.stripeRefundId, refund.amountCents);
  }
  const operationIds = (await tx.paymentRecoveryOperation.findMany({ where: { paymentId }, select: { id: true } })).map((row) => row.id);
  const closes = operationIds.length === 0 ? [] : await tx.manualRefundTask.findMany({ where: cardRefundPaidAnotherWayClosesWhere(operationIds),
    select: { id: true, amountCents: true, raisedAmountCents: true } });
  for (const close of closes) {
    const r14 = await tx.memberMoneyEvent.findUnique({ where: { eventKey: memberMoneyEventKeys.paidAnotherWay(close.id) },
      select: { journal: { select: { lines: { where: { account: "MEMBER_RECEIVABLE" }, select: { id: true } } } } } });
    if (!r14) {
      add("PAID_ANOTHER_WAY_WITHOUT_EVENT", close.id, close.amountCents ?? 0);
      continue;
    }
    // Round-2 review E: an R14 posted unapplied (its debt was not in the journal, Dr AR) has no debt to close out.
    if ((r14.journal?.lines.length ?? 0) > 0) continue;
    const keptCents = paidAnotherWayUnpaidCents(close);
    if (keptCents > 0 && !(await tx.memberMoneyEvent.findUnique({ where: { eventKey: memberMoneyEventKeys.refundCloseOut(close.id) }, select: { id: true } }))) {
      add("KEPT_REST_WITHOUT_CLOSE_OUT", close.id, keptCents);
    }
  }
  for (const family of await readUnbalancedRefundFamilies(tx, state)) findings.push(unbalancedRefundFinding(payment.bookingId, family));
  // #5185: only a booking whose R01 is in the journal posts a hand-back event.
  if (!(await eventPosted(tx, memberMoneyEventKeys.bookingCharge(payment.bookingId)))) return findings;
  const handBacks = (await readBookingHandBackJournal(tx, [payment.bookingId])).get(payment.bookingId)!;
  for (const finding of classifyHandBacks(payment.bookingId, handBacks)) add(finding.kind, finding.identity, finding.cents);
  return findings;
}

/**
 * Reconcile on redeploy (plan section 8): every reservation of the payment a recovery row's plan marks made by
 * an exact refund is answered or released through the one cash writer, as if the sender had recorded it. Nothing
 * is matched by amount or time; a reservation no mark names stays open for the OPERATOR release. That one writer also
 * posts any R12 missed, and applies or reverses a dashboard refund's answer to match its record (#5535). `history` is
 * M9's alone (#4521): the day each refund was answered, and, by refund id, the key that made one no row marks (a group
 * joiner's).
 */
export async function reconcileMadeRefundReservations(tx: Db, context: BookingJournalContext, paymentId: string,
  history: Pick<Parameters<typeof postCardRefundCash>[2], "answeredOn"> & { attemptKeys?: ReadonlyMap<string, string> } = {}): Promise<number> {
  if (isBookingJournalInactive(context)) return 0;
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { bookingId: true } });
  await lockMemberMoneyPayment(tx, payment.bookingId);
  const made = await madeRefundKeys(tx, paymentId);
  return postCardRefundCash(tx, context, { paymentId, answeredOn: history.answeredOn, attemptKeys: new Map([...[...made].map(([key, refundId]) => [refundId, key] as const), ...(history.attemptKeys ?? [])]) });
}

/** OPERATOR: release one open reservation with its funding, by an owner's explicit command. The caller audits it. */
export async function releaseReservationByOperator(tx: Db, context: BookingJournalContext, input: { reservationId: string }): Promise<{ bookingId: string; attemptKey: string; amountCents: number }> {
  if (isBookingJournalInactive(context)) throw new MemberMoneyPlanError(["the member-money journal is inactive"]);
  const reservation = await tx.memberMoneyRefundReservation.findUnique({ where: { id: input.reservationId },
    select: { attemptKey: true, amountCents: true, obligation: { select: { lines: { where: { account: "REFUND_PAYABLE", side: "CREDIT" }, select: { bookingId: true } } } } } });
  if (!reservation) throw new MemberMoneyPlanError([`reservation ${input.reservationId} does not exist`]);
  // The debt's own booking: a group organiser's capture (M6b, #4518) is on no PaymentTransaction to read one from.
  const bookingId = reservation.obligation.lines[0]?.bookingId;
  if (!bookingId) throw new MemberMoneyPlanError([`reservation ${input.reservationId}'s debt is on no booking`]);
  await releaseMemberMoneyRefundReservation(tx, context, { bookingId, reservationId: input.reservationId, reason: "OPERATOR",
    source: { kind: "OFFICER_FACT", id: input.reservationId, version: `operator:${reservation.attemptKey}` } });
  return { bookingId, attemptKey: reservation.attemptKey, amountCents: reservation.amountCents };
}

/** Whether a Stripe key holds an open reservation, of any generation: a request made and never answered. */
export async function isRefundReservationOpen(db: Pick<Db, "memberMoneyRefundReservation">, stripeKey: string): Promise<boolean> {
  return (await db.memberMoneyRefundReservation.count({ where: { ...reservationGenerationsWhere(stripeKey), ...OPEN_RESERVATION_WHERE } })) > 0;
}

/**
 * ALP-1054: every open reservation on these charges, by the Stripe key its sender asked under (generation mark
 * dropped, `stripeKeyOfReservation`): a slice claimed and not yet recorded, its cash on its way back. The card plan's
 * hold-back counts the ones no open card refund row covers (`readCardPlanHeldBack`). Read under the booking's
 * Payment row, which every reservation and every release takes first.
 */
export async function readOpenRefundReservationsOnCharges(db: Pick<Db, "memberMoneyRefundReservation">, paymentTransactionIds: readonly string[]):
  Promise<Array<{ stripeKey: string; paymentTransactionId: string; amountCents: number }>> {
  if (paymentTransactionIds.length === 0) return [];
  const open = await db.memberMoneyRefundReservation.findMany({ where: { paymentTransactionId: { in: [...paymentTransactionIds] }, ...OPEN_RESERVATION_WHERE },
    select: { attemptKey: true, paymentTransactionId: true, amountCents: true }, orderBy: { attemptKey: "asc" } });
  return open.map((row) => ({ stripeKey: stripeKeyOfReservation(row.attemptKey), paymentTransactionId: row.paymentTransactionId, amountCents: row.amountCents }));
}

/** A refund family of one booking whose refund-payable does not balance (`REFUND_PAYABLE_UNBALANCED`, #5438). */
interface UnbalancedRefundFamily {
  rootKey: string;
  /** The root R05's journal when the repair closes this family; null for one it never touches. */
  reversedR05JournalId: string | null;
  /** Each member's net refund-payable (credits less debits), root first. */
  nets: RefundFamilyNet[];
}

/** What reading a refund family's balance needs: no raw query, so the nightly check reads a page at once. */
type RefundFamilyDb = Pick<Db, "memberMoneyJournal" | "memberMoneyLine" | "memberMoneyObligation">;

/**
 * The booking's unbalanced refund families: one with a member owing less than nothing, or one withdrawn whole (its
 * root R05 reversed) with any member not at 0. What a family is, and each member's net, are the writers' own
 * (`refundFamily`, `familyRefundPayable`), so the census, the close and the repair cannot disagree. Repairable (its
 * `reversedR05JournalId` set) is the root reversed and `planRefundFamilyClose` planning a close: the one rule
 * `closeWithdrawnRefundFamily` posts by, so what is listed repairable is what the repair closes. Read-only, in the caller's snapshot or under its locks.
 */
async function readUnbalancedRefundFamilies(tx: RefundFamilyDb, state: Pick<ApplicationState, "obligations">): Promise<UnbalancedRefundFamily[]> {
  const refunds = state.obligations.filter((o) => o.kind === "REFUND");
  return refunds.length === 0 ? [] : unbalancedRefundFamilies(refunds, await readRefundFamilyBalances(tx, refunds));
}

/** What a family is judged by: each debt's net refund-payable, and the journal of each root R05 since reversed. Both by obligation id. */
interface RefundFamilyBalances {
  nets: ReadonlyMap<string, number>;
  reversed: ReadonlyMap<string, string>;
}

async function readRefundFamilyBalances(tx: RefundFamilyDb, refunds: readonly ApplicationObligation[]): Promise<RefundFamilyBalances> {
  const nets = await familyRefundPayable(tx, refunds);
  const rootIds = refunds.filter((o) => refundFamilyKey(o.key) === o.key).map((o) => o.id);
  const rootJournals = await tx.memberMoneyObligation.findMany({ where: { id: { in: rootIds } }, select: { id: true, journalId: true } });
  const reversedJournals = new Set((await tx.memberMoneyJournal.findMany({ where: { id: { in: rootJournals.map((o) => o.journalId) } },
    select: { id: true, reversedBy: { select: { id: true } } } })).filter((j) => j.reversedBy !== null).map((j) => j.id));
  return { nets, reversed: new Map(rootJournals.filter((o) => reversedJournals.has(o.journalId)).map((o) => [o.id, o.journalId])) };
}

/** The families out of balance among one booking's refund debts, by root key. The one rule (`INV-SSOT`), however the balances were read. */
function unbalancedRefundFamilies(refunds: readonly ApplicationObligation[], { nets, reversed }: RefundFamilyBalances): UnbalancedRefundFamily[] {
  const roots = [...new Set(refunds.map((o) => refundFamilyKey(o.key)))].sort(compareOrdinal);
  const found: UnbalancedRefundFamily[] = [];
  for (const rootKey of roots) {
    const members = [...refundFamily({ obligations: refunds }, rootKey).members]
      .sort((a, b) => a.key.length - b.key.length || compareOrdinal(a.key, b.key));
    const root = members.find((o) => o.key === rootKey);
    const familyNets = members.map((o) => ({ obligationKey: o.key, memberId: o.memberId, cents: nets.get(o.id)! }));
    const withdrawn = root ? reversed.get(root.id) ?? null : null;
    if (!familyNets.some((o) => o.cents < 0) && (withdrawn === null || familyNets.every((o) => o.cents === 0))) continue;
    const repairable = withdrawn !== null && planRefundFamilyClose(rootKey, members, nets).kind === "close";
    found.push({ rootKey, reversedR05JournalId: repairable ? withdrawn : null, nets: familyNets });
  }
  return found;
}

/** The finding for one unbalanced family. Its cents: what the members owe out of balance, counted once (owed above 0 or below it, the larger). */
function unbalancedRefundFinding(bookingId: string, family: UnbalancedRefundFamily): UnbalancedRefundFinding {
  const cents = Math.max(family.nets.reduce((n, o) => n + Math.max(0, o.cents), 0), family.nets.reduce((n, o) => n + Math.max(0, -o.cents), 0));
  return { bookingId, identity: family.rootKey, kind: "REFUND_PAYABLE_UNBALANCED", cents, repairable: family.reversedR05JournalId !== null, nets: family.nets };
}

/**
 * #5668: the unbalanced families of a page of bookings, for the nightly booking money check, by booking id. Pass the
 * bookings holding a refund debt that is not settled (`BookingHandBackJournal.hasUnsettledRefundDebt`): a family out of
 * balance always leaves one on some booking. A page with none reads nothing here; any other makes one fixed set of
 * reads, however many bookings it holds. Each booking is judged on its own debts by the owner's report's own rule, so
 * its findings are that report's. A family whose lines sit on two bookings is listed on each of them passed here (each
 * where a debt is not settled): the nightly check alerts it once, by its root key.
 */
export async function readUnbalancedRefundFindings(tx: RefundFamilyDb, bookingIds: readonly string[]): Promise<Map<string, UnbalancedRefundFinding[]>> {
  if (bookingIds.length === 0) return new Map();
  const debts = await readRefundObligationsOfBookings(tx, bookingIds);
  const balances = await readRefundFamilyBalances(tx, [...new Map([...debts.values()].flat().map((o) => [o.id, o])).values()]);
  return new Map([...debts].map(([bookingId, own]) =>
    [bookingId, unbalancedRefundFamilies(own, balances).map((family) => unbalancedRefundFinding(bookingId, family))]));
}

/** The reason on every close the owner's repair posts, so the journal tells it from a withdrawal door's own close. */
const REPAIR_REASON = "Owner repair (#5438): a refund debt withdrawn whole after a member merge, closed on the survivor";

/**
 * #5438 REPAIR, owner-run (`member-money:refund-reservations --repair-refund-families`, through
 * `repairRefundFamilies`): close each family of the booking that was withdrawn whole after a merge on the survivor
 * (`closeWithdrawnRefundFamily`), under the R05's exact reversal, so every member nets 0. Journal-only: refund-payable
 * moves between the family's own debts; no member is paid or charged. Its own transaction per booking, taking the
 * withdrawal doors' order (`INV-LOCK-002`): `lock(1)`, the booking row, then the Payment row; everything is re-read
 * under them. Idempotent by event key: a second run, or a family the doors already closed, posts nothing. A family
 * the census lists as not repairable is never touched. Returns the closes posted.
 */
export async function repairBookingRefundFamilies(tx: Db, context: BookingJournalContext, bookingId: string): Promise<RefundFamilyClose[]> {
  if (isBookingJournalInactive(context)) return [];
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
  const booking = await lockedRefundBooking(tx, bookingId);
  await lockMemberMoneyPayment(tx, bookingId);
  const closes: RefundFamilyClose[] = [];
  for (const family of await readUnbalancedRefundFamilies(tx, await readMemberMoneyApplicationState(tx, bookingId))) {
    if (family.reversedR05JournalId === null) continue;
    const close = await closeWithdrawnRefundFamily(tx, context, booking, family.rootKey, memberMoneyEventKeys.reversal(family.reversedR05JournalId),
      { origin: "OFFICER", reason: REPAIR_REASON });
    if (close) closes.push(close);
  }
  return closes;
}

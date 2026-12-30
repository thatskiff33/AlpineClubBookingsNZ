import type { Prisma } from "@prisma/client";
import { cardRefundOperationStripeKeyPrefix } from "../../card-refund-stripe-key-prefix";
import { parseRefundAllocationPlan } from "../../open-card-refund-owed";
import { isStripeKeyOfSenderPrefix, refundSliceStripeIdempotencyKey } from "../../payment-recovery-keys";
import { isRecordedRefundStatus } from "../../payment-transaction-status";
import { lockMemberMoneyPayment, readMemberMoneyApplicationState } from "./application-read";
import { refundFamilyKey } from "./application-state";
import { eventPosted } from "./booking-journal-read";
import { lineDebtor, ownedBy } from "./booking-receipts";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { memberMoneyEventKeys, type RefundObligationScope } from "./keys";
import { releaseMemberMoneyRefundReservation } from "./post";
import {
  asReservationRefusal,
  cardReceiptLine,
  fundRefundFromReceipt,
  refundFamilyTip,
  refundObligationChain,
  reservationGenerationKey,
  reservationGenerationsWhere,
  stripeKeyOfReservation,
} from "./refund-family";
import { postRefundObligation, refundDebtor } from "./refund-obligations";
import { MemberMoneyReservationRefused, reserveMemberMoneyRefund } from "./store";

/**
 * THE RESERVATION STEP (#4516, Ledger M4c; plan section 5). Before a card refund slice is sent, in a short
 * transaction of its own on the root client that takes only the booking's Payment row, the sender claims the
 * slice's refund debt: the debt's family is funded from the slice's own capture receipt, and the reservation is
 * written under Stripe's own idempotency key for that slice, verbatim (`refundSliceStripeIdempotencyKey`).
 *
 * 0. A slice a live dashboard answer records as paid (#5535, `INV-PAY-176`) is refused, whether or not the booking is in
 *    the journal: Stripe made that refund under no key of ours, so a send would be a second refund, not a replay.
 * 1. A capture with no R06 receipt, a booking outside the journal's population, a door whose R05 is not in the
 *    journal, or a receipt on a member a merge moved away from: no reservation. The slice is sent exactly as
 *    today and its refund later posts unapplied (census `RESERVATION_SKIPPED_NO_RECEIPT`, `UNAPPLIED_CARD_REFUND`).
 * 2. A door that defers its R05 to its sender (a superseded intent's refund, an automatic late capture's) gives
 *    its face; the R05 posts here.
 * 3. Every open reservation of the same family on the same capture under one of THIS sender's own keys (its key
 *    prefix's) that the plan being sent no longer carries is released, SUPERSEDED_KEY, and its funding reversed: a
 *    re-plan never strands one. Another sender's open reservation on the same debt is its attempt in flight, never
 *    released here (#4516 review F3): C3 and C4 decide whether there is room beside it. A request the slice was cut from
 *    (`INV-PAY-190`) is released on any capture: the hand-made refund that paid it may be on another charge.
 * 4. The key's own reservations, every generation (`reservationGenerationKey`): an open one is this slice's retry,
 *    replayed only if it reserved the same slice (capture, charge and cents; review L1), else refused, unless the
 *    sender found no refund made under the key and only the cents moved (round-2 review C: released, and the next
 *    generation reserved at the new cents); one that
 *    answered a refund of ours, one Stripe failed later included unless the sender's own read of Stripe frees the key
 *    (`failedRefundFreesKey`), means Stripe made it and will replay it, so nothing is reserved again; otherwise (none,
 *    each released without a refund, or each answered by a dashboard refund since undone or failed, `keyAnswers`, #5535)
 *    the key's next generation is reserved, so the slice never leaves unreserved (review F4).
 * 5. The slice is funded from its receipt, taking back that receipt's own collection for any shortfall.
 * 6. C3 and C4 are checked and the reservation written. A broken cap throws `MemberMoneyReservationRefused`
 *    BEFORE Stripe is asked; nothing here commits, the door that committed earlier stands, and the caller reports
 *    the refusal without retrying it.
 */

type Db = Prisma.TransactionClient;

/** The refund debt a sender's slices pay, as the door that raised it named it. */
export interface CardRefundObligationRef {
  scope: RefundObligationScope;
  id: string;
  /** A door that defers its R05 to the sender (step 2) gives the debt's face here. */
  ensureFaceCents?: number;
}

export interface CardRefundSliceReservation {
  paymentId: string;
  obligation: CardRefundObligationRef;
  /** Stripe's idempotency key for the slice, verbatim. */
  attemptKey: string;
  /** The sender's Stripe key prefix (`idempotencyKeyPrefix`, or a row's own key): the keys it may supersede. Null supersedes none. */
  senderKeyPrefix: string | null;
  /** The capture's `PaymentTransaction`; null for one no `PaymentTransaction` holds, which `heldByIntent` then names. */
  paymentTransactionId: string | null;
  /**
   * M6b (#4518): the intent of a capture no `PaymentTransaction` holds - a group organiser's card payment, or a
   * superseded group intent. Its receipt is found by the intent on this booking (`cardReceiptLine`), and the
   * reservation keeps that receipt's own source id where a capture's `PaymentTransaction` would stand.
   */
  heldByIntent?: string;
  amountCents: number;
  /** Every key of the plan being sent, made slices included: a reservation under any other key is superseded. */
  planAttemptKeys: readonly string[];
  /** The keys of the requests this slice was cut from by an officer's answer (`cutFrom`, `INV-PAY-190`). */
  cutFromAttemptKeys?: readonly string[];
  /**
   * #4516 (round-2 review C): the sender has read Stripe and found no refund made under this key, so an open
   * reservation of it for other cents (a superseded intent's one request, its outstanding amount moved since a
   * crash before Stripe) is stale: released, SUPERSEDED_KEY, and the key's next generation reserved at these
   * cents. Never another capture or charge.
   */
  unsentKeyMayResize?: boolean;
  /**
   * M6b (#4518): the sender has read Stripe and found no live refund under this key, and re-sends a debt whose
   * refund Stripe later failed under the SAME key (an organiser child's, reopened once Stripe has forgotten it). A
   * generation answered by a refund since reversed (R13) then frees the key, so the re-send is reserved again.
   */
  failedRefundFreesKey?: boolean;
}

export type CardRefundReservationOutcome =
  | { outcome: "reserved"; reservationId: string; attemptKey: string; replayed: boolean }
  | { outcome: "skipped"; reason: "inactive" | "outside-population" | "no-receipt" | "no-obligation" | "merged-debtor" | "key-already-decided" };

/** A recovery row's plan, each slice with the attempt key its sender sends it under (`INV-SSOT`). */
export function recoveryRowSlices(row: Parameters<typeof cardRefundOperationStripeKeyPrefix>[0] & { allocationPlan: Prisma.JsonValue }) {
  const senderKeyPrefix = cardRefundOperationStripeKeyPrefix(row);
  return { senderKeyPrefix, slices: (parseRefundAllocationPlan(row.allocationPlan) ?? [])
    .map((slice) => ({ slice, attemptKey: refundSliceStripeIdempotencyKey(senderKeyPrefix, slice) })) };
}

/** How a key's answered generation was spent: by a refund Stripe made under it, or by a dashboard refund, standing or since reversed. */
type KeyAnswer = "ours" | "ours-reversed" | "dashboard" | "dashboard-reversed";

const GENERATION_SELECT = { id: true, attemptKey: true, obligationId: true, stripePaymentIntentId: true, paymentTransactionId: true, amountCents: true,
  obligation: { select: { obligationKey: true } },
  release: { select: { reason: true, stripeRefundId: true, application: { select: { journal: { select: { reversedBy: { select: { id: true } } } } } } } },
} as const satisfies Prisma.MemberMoneyRefundReservationSelect;
type KeyGeneration = Prisma.MemberMoneyRefundReservationGetPayload<{ select: typeof GENERATION_SELECT }>;

const keyGenerations = (tx: Db, stripeKey: string): Promise<KeyGeneration[]> =>
  tx.memberMoneyRefundReservation.findMany({ where: reservationGenerationsWhere(stripeKey), select: GENERATION_SELECT });

/**
 * WHAT ANSWERED EACH GENERATION OF A KEY (#5535, `INV-PAY-176`), the one reading of it; null for one still open, or
 * released with no refund. A refund of ours spends its key, reversed or not: one Stripe later failed is still what the
 * key replays, unless its sender has asked Stripe and found it no longer does (`failedRefundFreesKey`). A dashboard refund never does: Stripe made it under no key of ours, so once its answer is reversed (an
 * officer's Undo, or Stripe failing it) the slice's next send is a new refund.
 */
async function keyAnswers(tx: Db, generations: readonly KeyGeneration[]): Promise<(KeyAnswer | null)[]> {
  const answered = generations.map(({ release }) => (release?.reason === "ANSWERED" ? release : null));
  const refundIds = answered.flatMap((release) => release?.stripeRefundId ?? []);
  const ours = (release: NonNullable<KeyGeneration["release"]>) => (release.application?.journal.reversedBy ? "ours-reversed" : "ours");
  if (refundIds.length === 0) return answered.map((release) => (release ? ours(release) : null));
  const dashboard = new Set((await tx.cardRefundDashboardAnswer.findMany({ where: { stripeRefundId: { in: refundIds }, answered: true },
    select: { stripeRefundId: true } })).map((answer) => answer.stripeRefundId));
  return answered.map((release) => {
    if (!release) return null;
    if (release.stripeRefundId === null || !dashboard.has(release.stripeRefundId)) return ours(release);
    return release.application?.journal.reversedBy ? "dashboard-reversed" : "dashboard";
  });
}

/**
 * THE SLICE A LATE REFUND OF OURS PAID (#5535, `INV-PAY-176`): what a key reserved, when every generation of it was
 * answered by a dashboard refund and each of those answers has been reversed. Nothing else has used the key, so a refund
 * Stripe made under it is the slice's own, found late. Null otherwise: a key with no generation (a refund from before
 * M4c), one open, one released with no refund, or one a refund answers now.
 */
export async function sliceOfUndoneDashboardAnswers(tx: Db, stripeKey: string): Promise<{
  obligationKey: string; stripePaymentIntentId: string; paymentTransactionId: string; amountCents: number;
} | null> {
  const generations = await keyGenerations(tx, stripeKey);
  const [first] = generations; // a key names one slice of one debt, so any generation says which
  if (!first || !(await keyAnswers(tx, generations)).every((answer) => answer === "dashboard-reversed")) return null;
  return { obligationKey: first.obligation.obligationKey, stripePaymentIntentId: first.stripePaymentIntentId,
    paymentTransactionId: first.paymentTransactionId, amountCents: first.amountCents };
}

/**
 * Step 0 (#5535, `INV-PAY-176`): refuse a slice that a live dashboard answer records as paid, by the record itself, so a
 * booking outside the journal, or an answer the journal could not post, is held the same. The answer is written under
 * the Payment row taken here, so it is either seen or waits for this claim. The slices are those its row marks, or the
 * record's own number when the row has lost the mark. One whose refund Stripe has since failed paid nothing: the run
 * recording that failure releases it after this reads.
 */
async function refuseSlicePaidInDashboard(tx: Db, input: CardRefundSliceReservation): Promise<void> {
  const answers = await tx.cardRefundDashboardAnswer.findMany({ where: { paymentId: input.paymentId, answered: true, undoneAt: null, paymentRecoveryOperationId: { not: null } },
    select: { stripeRefundId: true, sliceIndex: true, operation: { select: { id: true, type: true, idempotencyKey: true, bookingId: true, stripeKeyPrefix: true, allocationPlan: true } } } });
  for (const { stripeRefundId, sliceIndex, operation } of answers) {
    const slices = operation ? recoveryRowSlices(operation).slices : [];
    const marked = slices.filter(({ slice }) => slice.madeRefundId === stripeRefundId);
    const paid = marked.length > 0 || sliceIndex === null ? marked : slices.slice(sliceIndex, sliceIndex + 1);
    if (!paid.some(({ attemptKey }) => attemptKey === input.attemptKey)) continue;
    const refund = await tx.paymentRefund.findUnique({ where: { stripeRefundId }, select: { status: true } });
    if (refund && !isRecordedRefundStatus(refund.status)) continue;
    throw new MemberMoneyReservationRefused([`key ${input.attemptKey}'s slice is recorded as paid by Stripe dashboard refund ${stripeRefundId}, so a reservation to send it would refund it twice`]);
  }
}

/** Steps 0-6 for one slice, inside the caller's short root-client transaction. */
export async function reserveCardRefundSlice(tx: Db, context: BookingJournalContext, input: CardRefundSliceReservation): Promise<CardRefundReservationOutcome> {
  const payment = await tx.payment.findUnique({ where: { id: input.paymentId }, select: { bookingId: true } });
  if (payment) {
    await lockMemberMoneyPayment(tx, payment.bookingId);
    await refuseSlicePaidInDashboard(tx, input);
  }
  return claimCardRefundSlice(tx, context, input);
}

/** The Stripe intent the slice is refunded from: its `PaymentTransaction`'s, when that is this payment's, or the one the sender names. */
async function sliceCapture(tx: Db, input: CardRefundSliceReservation): Promise<string | null> {
  if (input.paymentTransactionId === null) return input.heldByIntent ?? null;
  const transaction = await tx.paymentTransaction.findUnique({ where: { id: input.paymentTransactionId }, select: { paymentId: true, stripePaymentIntentId: true } });
  return transaction?.paymentId === input.paymentId ? transaction.stripePaymentIntentId : null;
}

/** Steps 1-6, without step 0: the claim the journal makes for a refund staff made in Stripe: a dashboard answer's (`applyDashboardAnswer`), which that record names, or a superseded group payment's (`postHandMadeSupersededGroupRefund`). */
export async function claimCardRefundSlice(tx: Db, context: BookingJournalContext, input: CardRefundSliceReservation): Promise<CardRefundReservationOutcome> {
  if (isBookingJournalInactive(context)) return { outcome: "skipped", reason: "inactive" };
  const payment = await tx.payment.findUnique({ where: { id: input.paymentId }, select: { bookingId: true } });
  if (!payment || !(await eventPosted(tx, memberMoneyEventKeys.bookingCharge(payment.bookingId)))) return { outcome: "skipped", reason: "outside-population" };
  const bookingId = payment.bookingId;
  await lockMemberMoneyPayment(tx, bookingId);
  const capture = await sliceCapture(tx, input);
  const receipt = capture ? await cardReceiptLine(tx, capture, bookingId) : null;
  if (!capture || !receipt) return { outcome: "skipped", reason: "no-receipt" };
  // What the reservation stands on: the capture's own row, or the receipt's source where no row holds it (M6b).
  const heldBy = input.paymentTransactionId === null
    ? { kind: receipt.source.sourceKind, id: receipt.source.sourceId } : { kind: "PAYMENT" as const, id: input.paymentTransactionId };

  let { live } = await refundObligationChain(tx, input.obligation.scope, input.obligation.id);
  if (!live && input.obligation.ensureFaceCents !== undefined) {
    live = await postRefundObligation(tx, context, { bookingId, scope: input.obligation.scope, id: input.obligation.id,
      amountCents: input.obligation.ensureFaceCents, origin: "APP", debtorRead: "plain" });
  }
  if (!live) return { outcome: "skipped", reason: "no-obligation" };
  const { lodgeId } = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { lodgeId: true } });
  const owner = await refundDebtor(tx, bookingId, "plain");
  const tip = await refundFamilyTip(tx, context, { bookingId, lodgeId }, live, owner);
  // A receipt whose debtor is not the tip's (a merge moved the owner after it posted) cannot fund the tip:
  // applications never cross debtors (`store.ts`). The slice is sent as today and its refund posts unapplied.
  if (!tip || !ownedBy(tip, lineDebtor(receipt))) {
    return { outcome: "skipped", reason: "merged-debtor" };
  }

  const state = await readMemberMoneyApplicationState(tx, bookingId);
  const familyIds = new Set(state.obligations.filter((o) => o.kind === "REFUND" && refundFamilyKey(o.key) === live).map((o) => o.id));
  for (const reservation of state.reservations) {
    const stripeKey = stripeKeyOfReservation(reservation.attemptKey);
    const ownOnCapture = reservation.capture === capture && input.senderKeyPrefix !== null && isStripeKeyOfSenderPrefix(stripeKey, input.senderKeyPrefix);
    if (!familyIds.has(reservation.obligationId) || input.planAttemptKeys.includes(stripeKey)
      || !(ownOnCapture || input.cutFromAttemptKeys?.includes(stripeKey))) continue;
    await releaseMemberMoneyRefundReservation(tx, context, { bookingId, reservationId: reservation.id, reason: "SUPERSEDED_KEY",
      source: { ...heldBy, version: `superseded:${reservation.attemptKey}` } });
  }

  const generations = await keyGenerations(tx, input.attemptKey);
  let open = generations.find((generation) => !generation.release);
  if (open && input.unsentKeyMayResize && familyIds.has(open.obligationId) && open.stripePaymentIntentId === capture
    && open.paymentTransactionId === heldBy.id && open.amountCents !== input.amountCents) {
    await releaseMemberMoneyRefundReservation(tx, context, { bookingId, reservationId: open.id, reason: "SUPERSEDED_KEY",
      source: { ...heldBy, version: `resized:${open.attemptKey}` } });
    open = undefined;
  }
  if (open) {
    // Review L1: a retry replays its own claim only for the same slice. A key that reserved another (a row whose one
    // request carries no slice, sent again for a changed amount) would have Stripe replay the original refund, or
    // refuse the key, not make this one: refused before it is asked.
    if (!familyIds.has(open.obligationId) || open.stripePaymentIntentId !== capture || open.paymentTransactionId !== heldBy.id
      || open.amountCents !== input.amountCents) {
      throw new MemberMoneyReservationRefused([`key ${input.attemptKey} already reserves another slice or debt (${open.amountCents} from ${open.paymentTransactionId})`]);
    }
    return { outcome: "reserved", reservationId: open.id, attemptKey: open.attemptKey, replayed: true };
  }
  const frees = (answer: KeyAnswer | null) => answer === null || answer === "dashboard-reversed" || (answer === "ours-reversed" && input.failedRefundFreesKey === true);
  if (!(await keyAnswers(tx, generations)).every(frees)) return { outcome: "skipped", reason: "key-already-decided" };
  const attemptKey = reservationGenerationKey(input.attemptKey, generations.length + 1);
  const fundingKey = memberMoneyEventKeys.refundFunding(attemptKey);
  const funding = await fundRefundFromReceipt(tx, context, { bookingId, receiptLineId: receipt.id, obligationKey: tip.key, amountCents: input.amountCents,
    fundingKey, source: { ...heldBy, version: fundingKey }, reason: "Fund a card refund slice from its capture" });
  try {
    const reserved = await reserveMemberMoneyRefund(tx, { bookingId, attemptKey, obligationKey: tip.key, stripePaymentIntentId: capture,
      paymentTransactionId: heldBy.id, amountCents: input.amountCents, fundingJournalId: funding!.journalId });
    return { outcome: "reserved", reservationId: reserved.id, attemptKey, replayed: reserved.replayed };
  } catch (error) {
    throw asReservationRefusal(error);
  }
}

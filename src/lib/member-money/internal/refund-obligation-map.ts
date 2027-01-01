import type { Prisma } from "@prisma/client";
import type { CardRefundStillOwedSource } from "../../card-refund-still-owed-keys";
import { makersOfSlice } from "../../card-refund-raised-debts";
import { cardRefundStillOwedOrigin, readCardRefundCarriedFrom } from "../../card-refund-still-owed-origin";
import {
  BOOKING_CANCELLATION_REFUND_RECOVERY_PREFIX,
  BOOKING_MODIFICATION_REFUND_RECOVERY_PREFIX,
  CAPACITY_CLAIM_FAILED_REFUND_RECOVERY_PREFIX,
  EDIT_FINANCIAL_REVIEW_REFUND_RECOVERY_PREFIX,
  REFUND_REQUEST_REFUND_RECOVERY_PREFIX,
  cardRefundFailedLaterRefundId,
  cardRefundStillOwedSource,
  duplicateCaptureIntentIdForRecoveryKey,
  isGroupSettlementRefundRecoveryKey,
  isOrganiserChildRefundKey,
  lateCaptureIntentOfApprovalRefundRecoveryKey,
  organiserChildRefundOwedBy,
} from "../../payment-recovery-keys";
import { parseRefundAllocationPlan } from "../../refund-allocation-plan";
import { refundFamilyKey } from "./application-state";
import { memberMoneyEventKeys, type RefundObligationScope } from "./keys";
import { refundAnswerChain } from "./refund-family";
import type { CardRefundObligationRef } from "./refund-reservations";

/**
 * WHICH REFUND DEBT A CARD REFUND ROW PAYS (#4516, Ledger M4c; plan section 5, "Runner mapping"). One exhaustive
 * map from a recovery row's key to the R05 its door posted, shared by the recovery runner and a "Paid another way"
 * close. A row it cannot map (a group settlement's combined refund, frozen before #3653, M9) sends exactly as today with no
 * reservation, and a close of it posts its bank cash unapplied (R14, Dr AR, Cr BANK; review M3); an obligation not
 * in the journal is the same.
 */

export interface CardRefundRecoveryRow {
  type: string;
  idempotencyKey: string;
  bookingId: string;
  paymentIntentId: string;
  amountCents: number;
}

/** What the key alone says: a door's scope, a failed refund's, a still-owed row's, or nothing. Pure. */
export type CardRefundKeyObligation =
  | { kind: "door"; ref: CardRefundObligationRef }
  | { kind: "failed-later"; stripeRefundId: string }
  | { kind: "still-owed"; source: CardRefundStillOwedSource }
  | null;

const door = (scope: RefundObligationScope, id: string, ensureFaceCents?: number): CardRefundKeyObligation =>
  id.length > 0 ? { kind: "door", ref: { scope, id, ...(ensureFaceCents === undefined ? {} : { ensureFaceCents }) } } : null;

/** M6b (#4518): an organiser child's debt is the one its door posted: the child's cancellation, its edit or its appeal. */
function organiserChildRefundObligation(key: string, childBookingId: string): CardRefundKeyObligation {
  const owedBy = organiserChildRefundOwedBy(key);
  if (owedBy?.door === "appeal") return door("refund-request", owedBy.refundRequestId);
  if (owedBy?.door === "modification") return door("modification", owedBy.bookingModificationId);
  return owedBy ? door("cancellation", childBookingId) : null;
}

export function cardRefundObligationOfRecoveryKey(row: CardRefundRecoveryRow): CardRefundKeyObligation {
  const key = row.idempotencyKey;
  if (isGroupSettlementRefundRecoveryKey(key)) return null;
  if (isOrganiserChildRefundKey(key)) return organiserChildRefundObligation(key, row.bookingId);
  // A superseded intent's refund defers its R05 to the sender, sized as the row is (design section 5, step 2).
  if (row.type === "REFUND_SUPERSEDED_PAYMENT") return door("capture-return", row.paymentIntentId, row.amountCents);
  if (row.type !== "REFUND_BOOKING_MODIFICATION") return null;
  if (key === `${BOOKING_CANCELLATION_REFUND_RECOVERY_PREFIX}${row.bookingId}`) return door("cancellation", row.bookingId);
  if (key.startsWith(`${CAPACITY_CLAIM_FAILED_REFUND_RECOVERY_PREFIX}${row.bookingId}_`)) {
    return door("capture-return", key.slice(`${CAPACITY_CLAIM_FAILED_REFUND_RECOVERY_PREFIX}${row.bookingId}_`.length));
  }
  const duplicate = duplicateCaptureIntentIdForRecoveryKey(row.bookingId, key);
  if (duplicate) return door("capture-return", duplicate);
  const lateCapture = lateCaptureIntentOfApprovalRefundRecoveryKey(key);
  if (lateCapture) return door("capture-return", lateCapture);
  if (key.startsWith(REFUND_REQUEST_REFUND_RECOVERY_PREFIX)) return door("refund-request", key.slice(REFUND_REQUEST_REFUND_RECOVERY_PREFIX.length));
  if (key.startsWith(BOOKING_MODIFICATION_REFUND_RECOVERY_PREFIX)) return door("modification", key.slice(BOOKING_MODIFICATION_REFUND_RECOVERY_PREFIX.length));
  if (key.startsWith(EDIT_FINANCIAL_REVIEW_REFUND_RECOVERY_PREFIX)) return door("review", key.slice(EDIT_FINANCIAL_REVIEW_REFUND_RECOVERY_PREFIX.length));
  const failed = cardRefundFailedLaterRefundId(key);
  if (failed) return { kind: "failed-later", stripeRefundId: failed };
  const source = cardRefundStillOwedSource(key);
  if (source) return { kind: "still-owed", source };
  return null;
}

/** An R05 key back to the door it names: `refund-obligation|<scope>|<id>`, with any chain suffix dropped. */
export function refundDoorOfObligationKey(key: string): CardRefundObligationRef | null {
  const root = refundFamilyKey(key);
  const [head, scope, id] = root.split("|");
  if (head !== "refund-obligation" || !scope || !id) return null;
  const ref = { scope: scope as RefundObligationScope, id };
  return memberMoneyEventKeys.refundObligation(ref.scope, ref.id) === root.split("|after|")[0] ? ref : null;
}

type Db = Pick<Prisma.TransactionClient, "memberMoneyEvent" | "manualRefundTask" | "paymentRecoveryOperation" | "cardRefundDashboardAnswer">;

/**
 * The debts an applied card refund paid, distinct and in application order: its R12's, or (review L4) those of
 * the answer that applied it later, with the event that applied them (#5535: the last of its answers no officer undid,
 * `refundAnswerChain`). Null when neither applies a debt. The one reader of "what a card refund paid" (`INV-SSOT`):
 * the recovery map and the refund note's manifest both use it.
 */
export async function cardRefundAppliedObligations(db: Pick<Prisma.TransactionClient, "memberMoneyEvent">, stripeRefundId: string): Promise<{ eventKey: string; obligationKeys: string[] } | null> {
  const { applied } = await refundAnswerChain(db, stripeRefundId);
  return appliedObligationsOfEvents(db, [memberMoneyEventKeys.refund(stripeRefundId), ...(applied ? [applied] : [])]);
}

/**
 * The debts the first of these events to apply any debt applied, distinct and in application order, with that
 * event's key; null when none of them applies one. The one reader of "what a cash event paid" (`INV-SSOT`): a
 * card refund's reader above and the refund note's manifest, for a bank hand-back's keys, both use it.
 */
export async function appliedObligationsOfEvents(db: Pick<Prisma.TransactionClient, "memberMoneyEvent">, eventKeys: readonly string[]): Promise<{ eventKey: string; obligationKeys: string[] } | null> {
  for (const eventKey of eventKeys) {
    const event = await db.memberMoneyEvent.findUnique({ where: { eventKey },
      select: { journal: { select: { applications: { select: { obligation: { select: { obligationKey: true } } } } } } } });
    const obligationKeys = [...new Set((event?.journal?.applications ?? []).map((a) => a.obligation.obligationKey))];
    if (obligationKeys.length > 0) return { eventKey, obligationKeys };
  }
  return null;
}

/** The debt an applied card refund paid: its R12's pay, or (review L4) the answer that applied it later. */
async function paidByRefund(db: Db, stripeRefundId: string): Promise<string | null> {
  return (await cardRefundAppliedObligations(db, stripeRefundId))?.obligationKeys[0] ?? null;
}

/**
 * The debt a row pays, resolved exactly. A failed-later row owes what the failed refund answered (its R12's pay,
 * or the answer that applied it, reversed by R13); one that posted unapplied and was never answered names no debt.
 * A still-owed row owes what the row it was first owed on did (`cardRefundStillOwedOrigin`).
 */
export async function resolveCardRefundObligation(db: Db, row: CardRefundRecoveryRow): Promise<CardRefundObligationRef | null> {
  const mapped = cardRefundObligationOfRecoveryKey(row);
  if (!mapped) return null;
  if (mapped.kind === "door") return mapped.ref;
  if (mapped.kind === "failed-later") {
    const paid = await paidByRefund(db, mapped.stripeRefundId);
    return paid ? refundDoorOfObligationKey(paid) : null;
  }
  const origin = await cardRefundStillOwedOrigin(db, row.idempotencyKey);
  return origin ? resolveCardRefundObligation(db, origin) : null;
}

/**
 * ALP-1262 (`INV-PAY-190`): THE DEBT EACH SLICE OF A ROW PAYS, in plan order; the row's own alone where it has no plan. A row raised for a failed refund that had repaid several
 * debts owes them all, a slice each, and so does what a part close or an Undo carried off one: each slice's debt is that of the row it was
 * first owed on (`makersOfSlice`). A slice that names no such row, and any other row's, is the row's own debt (`resolveCardRefundObligation`).
 * A failed refund nobody answered for has no debt of its own, yet a slice of its row can still name the card refund a bank close left short
 * of it (ALP-1286): that one's debt is what a payment of the row settles. A slice that names none then has no debt.
 */
export async function resolveCardRefundSliceObligations(db: Db, row: CardRefundRecoveryRow & { id: string; paymentId: string; allocationPlan: Prisma.JsonValue }): Promise<(CardRefundObligationRef | null)[]> {
  const own = await resolveCardRefundObligation(db, row);
  const plan = parseRefundAllocationPlan(row.allocationPlan);
  if (plan === null) return [own];
  if (own !== null && cardRefundObligationOfRecoveryKey(row)?.kind === "door") return plan.map(() => own);
  const rows = await db.paymentRecoveryOperation.findMany({ where: { paymentId: row.paymentId }, orderBy: { id: "asc" },
    select: { id: true, type: true, idempotencyKey: true, bookingId: true, paymentIntentId: true, amountCents: true, allocationPlan: true, succeededAt: true } });
  const links = { rows, payment: undefined, carriedFrom: await readCardRefundCarriedFrom(db, rows.map((each) => each.idempotencyKey)) };
  const from = rows.find((each) => each.id === row.id);
  return plan.map((_, sliceIndex) => {
    const firstOwedOn = from && rows.find((each) => each.id === makersOfSlice(from, sliceIndex, links).at(-1));
    const debt = firstOwedOn ? cardRefundObligationOfRecoveryKey(firstOwedOn) : null;
    return debt?.kind === "door" ? debt.ref : own;
  });
}

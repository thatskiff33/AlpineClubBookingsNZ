/**
 * ALP-1203 (INV-PAY-190): THE PLAN OF A CARD REFUND PART OF WHICH A HAND-MADE STRIPE REFUND PAID.
 *
 * An officer says which debt such a refund repaid. Where its cents cover part of a slice, the slice is cut in two: the piece the
 * refund paid, marked with it on the refund's own charge, and the rest, which the app still owes on the slice's charge. Both
 * remember the request the slice stood for (`cutFrom`), so an Undo puts it back and a refund made under it is still found.
 *
 * THE KEYS. The rest is sent under the key its own cents build (`<prefix>_<charge>_<cents>`), so asking twice makes one refund.
 * Two pieces of one plan never share a key: the hand-paid piece, which nothing sends, takes the next suffix where it would clash
 * with the rest, and the rest takes one only where a request of the row's own stands on that key, or stood there before it was cut:
 * an Undo puts that request back.
 *
 * THE ORDER OF THE SLICES. The rest keeps the slice's place and each hand-paid piece goes to the end, so the slice any other answer
 * names stays where that answer says it is. Pure: the settlement and the Undo read and write under the Payment row's lock.
 */
import type { PaymentRecoveryOperationType } from "@prisma/client";

import { cardRefundOperationStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import { refundSliceKeySuffixOf, refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import { onFreeKey } from "@/lib/refund-slice-retry-key";
import { isUnmadeSlice, parseRefundAllocationPlan, refundSliceCents, type FormerRefundRequest, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";

/** A card refund row as its plan is cut: what its keys are built from, and what it owes. */
export interface CutRow {
  id: string;
  type: PaymentRecoveryOperationType;
  idempotencyKey: string;
  stripeKeyPrefix: string | null;
  bookingId: string;
  amountCents: number;
  allocationPlan: unknown;
  paymentTransactionId: string | null;
}

/** Cents of one hand-made refund that fall on a row. */
export interface RepaidCents {
  stripeRefundId: string;
  /** The charge the refund was made on. */
  paymentTransactionId: string;
  cents: number;
}

/**
 * The slices a row would send. A superseded payment's refund that keeps no plan sends one request, for its whole amount on its own
 * charge, under the row's bare key (`bare`). Null for any other row with no plan: nothing says what it would send.
 */
export function planToCut(row: CutRow): { plan: RefundAllocationSlice[]; bare: boolean } | null {
  const plan = parseRefundAllocationPlan(row.allocationPlan);
  if (plan) return { plan, bare: false };
  if (row.type !== "REFUND_SUPERSEDED_PAYMENT" || !row.paymentTransactionId) return null;
  return { plan: [{ paymentTransactionId: row.paymentTransactionId, amountCents: row.amountCents }], bare: true };
}

const without = (slice: RefundAllocationSlice, ...fields: (keyof RefundAllocationSlice)[]): RefundAllocationSlice =>
  Object.fromEntries(Object.entries(slice).filter(([field]) => !fields.includes(field as keyof RefundAllocationSlice))) as unknown as RefundAllocationSlice;

/** `INV-SSOT`: the request this slice stands for as it is now. `bare`: it is the row's one unkeyed request (`planToCut`). */
export const requestOfSlice = (prefix: string, slice: RefundAllocationSlice, bare = false): FormerRefundRequest => ({
  paymentTransactionId: slice.paymentTransactionId,
  amountCents: slice.amountCents,
  stripeKey: bare ? prefix : refundSliceStripeIdempotencyKey(prefix, slice),
});

/** The key each slice stands on, and those it stood on before it was cut, which an Undo can put it back on. */
const keysTakenBy = (prefix: string, slices: readonly RefundAllocationSlice[]): string[] =>
  slices.flatMap((slice) => [refundSliceStripeIdempotencyKey(prefix, slice), ...(slice.cutFrom ?? []).map((former) => former.stripeKey)]);

/** The slice on the first key of its cents that nothing else stands on, whatever key it had. */
function onFirstFreeKey(prefix: string, slice: RefundAllocationSlice, taken: ReadonlySet<string>): RefundAllocationSlice {
  return onFreeKey(prefix, without(slice, "stripeKeySuffix"), (key) => taken.has(key));
}

/** Marks the slice with the refund, of whose cents it takes `cents`: whole where that is all of it, cut in two where it is part. */
function payFromSlice(prefix: string, plan: readonly RefundAllocationSlice[], bare: boolean, index: number, refund: RepaidCents, cents: number): RefundAllocationSlice[] {
  const slice = plan[index]!;
  const whole = cents === slice.amountCents;
  // Stripe made this very request by another hand: the mark alone says so, as for every exact match.
  if (whole && !bare && slice.paymentTransactionId === refund.paymentTransactionId) {
    return plan.map((each, at) => (at === index ? { ...each, madeRefundId: refund.stripeRefundId } : each));
  }
  const cutFrom = [...(slice.cutFrom ?? []), requestOfSlice(prefix, slice, bare)];
  const taken = new Set([...keysTakenBy(prefix, plan.filter((_, at) => at !== index)), ...cutFrom.map((each) => each.stripeKey)]);
  // Each piece keeps the row the debt came off, so what a raised row owes is still told debt by debt (`card-refund-raised-debts.ts`).
  const from = {
    ...(slice.madeByOperationId === undefined ? {} : { madeByOperationId: slice.madeByOperationId }),
    ...(slice.carriedDebt === undefined ? {} : { carriedDebt: slice.carriedDebt }),
  };
  const paid = { paymentTransactionId: refund.paymentTransactionId, amountCents: cents, madeRefundId: refund.stripeRefundId, cutFrom, ...from };
  if (whole) return plan.map((each, at) => (at === index ? { ...onFirstFreeKey(prefix, { ...each, ...paid }, taken) } : each));
  const rest = onFirstFreeKey(prefix, { ...slice, amountCents: slice.amountCents - cents, cutFrom }, taken);
  const piece = onFirstFreeKey(prefix, paid, new Set([...taken, refundSliceStripeIdempotencyKey(prefix, rest)]));
  return [...plan.map((each, at) => (at === index ? rest : each)), piece];
}

/** The unpaid slices these cents land on, each with what it takes: the refund's own slice first, then whole ones, then part of one. */
function landingSlices(plan: readonly RefundAllocationSlice[], refund: RepaidCents): { index: number; cents: number }[] {
  const open = plan.flatMap((slice, index) => (isUnmadeSlice(slice) ? [{ slice, index }] : []));
  const own = open.find(({ slice }) => slice.paymentTransactionId === refund.paymentTransactionId && slice.amountCents === refund.cents);
  if (own) return [{ index: own.index, cents: refund.cents }];
  const lands: { index: number; cents: number }[] = [];
  let left = refund.cents;
  for (const { slice, index } of open) {
    if (left < slice.amountCents) continue;
    lands.push({ index, cents: slice.amountCents });
    left -= slice.amountCents;
  }
  const part = left > 0 ? open.find(({ index }) => !lands.some((each) => each.index === index)) : undefined;
  return part ? [...lands, { index: part.index, cents: left }] : lands;
}

/** Whether these cents would land on a slice this rejects (`sliceResendsAFailure`): its money is another refund's story. */
export function landsOn(row: CutRow, refunds: readonly RepaidCents[], rejects: (slice: RefundAllocationSlice) => boolean): boolean {
  const from = planToCut(row);
  if (!from) return false;
  let { plan } = from;
  for (const refund of refunds) {
    if (landingSlices(plan, refund).some(({ index }) => rejects(plan[index]!))) return true;
    plan = planPaidBy({ ...row, allocationPlan: plan }, [refund]) ?? plan;
  }
  return false;
}

/** The row's plan with these refunds' cents paid off it, whole slices first. Null where the row has no plan to cut. */
export function planPaidBy(row: CutRow, refunds: readonly RepaidCents[]): RefundAllocationSlice[] | null {
  const from = planToCut(row);
  if (!from) return null;
  const prefix = cardRefundOperationStripeKeyPrefix(row);
  let { plan, bare } = from;
  for (const refund of refunds) {
    for (const { index, cents } of landingSlices(plan, refund)) {
      plan = payFromSlice(prefix, plan, bare, index, refund, cents);
      bare = false;
    }
  }
  return plan;
}

/** The suffix a former request's key carries after its first generation's. */
const suffixOf = (prefix: string, former: FormerRefundRequest) => {
  const suffix = refundSliceKeySuffixOf(former.stripeKey, prefix, former);
  return suffix ? { stripeKeySuffix: suffix } : {};
};

/** A slice as it stood for this request, with its former ones before it. */
const requestAgain = (prefix: string, slice: RefundAllocationSlice, former: FormerRefundRequest, before: readonly FormerRefundRequest[]): RefundAllocationSlice => ({
  ...without(slice, "stripeKeySuffix", "madeRefundId", "cutFrom"),
  paymentTransactionId: former.paymentTransactionId,
  amountCents: former.amountCents,
  ...suffixOf(prefix, former),
  ...(before.length > 0 ? { cutFrom: [...before] } : {}),
});

/**
 * The plan with this refund's cents owed again: its mark off a slice it paid whole, and each piece cut for it folded back. Where no
 * other refund paid a piece of the same slice, the slice and its key are as they were; otherwise the rest grows by those cents.
 * `plan` is null where the row stored none before it was cut. `owed` is each slice of it that is owed again.
 */
export function planWithoutRefund(row: CutRow, refundId: string): { plan: RefundAllocationSlice[] | null; owed: RefundAllocationSlice[] } {
  const prefix = cardRefundOperationStripeKeyPrefix(row);
  let plan = parseRefundAllocationPlan(row.allocationPlan) ?? [];
  const owed = new Set<RefundAllocationSlice>();
  const freed = (slice: RefundAllocationSlice) => {
    owed.add(slice);
    return slice;
  };
  for (;;) {
    const at = plan.findIndex((slice) => slice.madeRefundId === refundId);
    if (at < 0) return { plan, owed: plan.filter((slice) => owed.has(slice)) };
    const piece = plan[at]!;
    const whole = piece.cutFrom?.[0];
    if (!whole) {
      plan = plan.map((slice, index) => (index === at ? freed(without(slice, "madeRefundId", "ownRefundIds")) : slice));
      continue;
    }
    const family = plan.flatMap((slice, index) => (sameCut(slice, piece) ? [index] : []));
    const first = family[0]!;
    if (family.every((index) => isUnmadeSlice(plan[index]!) || plan[index]!.madeRefundId === refundId)) {
      const restored = freed(requestAgain(prefix, plan[first]!, whole, []));
      if (whole.stripeKey === prefix) return { plan: null, owed: [restored] };
      plan = plan.flatMap((slice, index) => (index === first ? [restored] : family.includes(index) ? [] : [slice]));
      continue;
    }
    const rest = family.find((index) => isUnmadeSlice(plan[index]!));
    const amountCents = piece.amountCents + (rest === undefined ? 0 : plan[rest]!.amountCents);
    const formers = (rest === undefined ? piece : plan[rest]!).cutFrom!;
    // The cents one of its earlier requests asked for: that request is put back.
    const again = formers.findIndex((former) => former.amountCents === amountCents && former.paymentTransactionId === whole.paymentTransactionId);
    const keeps = rest === undefined ? at : Math.min(at, rest);
    const others = keysTakenBy(prefix, plan.filter((_, index) => index !== at && index !== rest));
    const grown = freed(again > 0
      ? requestAgain(prefix, plan[keeps]!, formers[again]!, formers.slice(0, again))
      : onFirstFreeKey(prefix, { ...without(plan[keeps]!, "madeRefundId"), paymentTransactionId: whole.paymentTransactionId, amountCents, cutFrom: formers }, new Set([...others, ...formers.map((each) => each.stripeKey)])));
    plan = plan.flatMap((slice, index) => (index === keeps ? [grown] : index === at || index === rest ? [] : [slice]));
  }
}

/**
 * `INV-SSOT`: which debt of a row raised for a person a slice is, whatever an answer has cut since: the key of the whole slice. Such a
 * row's own key is the prefix of its Stripe keys (`createStillOwedCardRefundRow`, and the row of a refund that failed later).
 */
export const raisedDebtKey = (rowKey: string, slice: RefundAllocationSlice): string => slice.cutFrom?.[0]?.stripeKey ?? refundSliceStripeIdempotencyKey(rowKey, slice);

/** Whether two slices are pieces of one slice an officer's answer cut. */
const sameCut = (left: RefundAllocationSlice, right: RefundAllocationSlice): boolean =>
  left.cutFrom?.[0] !== undefined && left.cutFrom[0].stripeKey === right.cutFrom?.[0]?.stripeKey;

/** The other pieces of the slices this refund paid part of: what the app still owes of them, has sent, or another refund paid. */
export function otherPiecesOfCut(allocationPlan: unknown, refundId: string): RefundAllocationSlice[] {
  const plan = parseRefundAllocationPlan(allocationPlan) ?? [];
  const paid = plan.filter((slice) => slice.madeRefundId === refundId);
  return plan.filter((slice) => slice.madeRefundId !== refundId && paid.some((piece) => sameCut(slice, piece)));
}

/** The slices of a row marked with this refund. */
export function slicesPaidBy(allocationPlan: unknown, refundId: string): { slice: RefundAllocationSlice; sliceIndex: number }[] {
  return (parseRefundAllocationPlan(allocationPlan) ?? []).flatMap((slice, sliceIndex) => (slice.madeRefundId === refundId ? [{ slice, sliceIndex }] : []));
}

/** `INV-SSOT`: the cents of a row this refund is marked as paying. */
export const centsPaidBy = (allocationPlan: unknown, refundId: string): number => refundSliceCents(slicesPaidBy(allocationPlan, refundId).map(({ slice }) => slice));

/**
 * `INV-SSOT`: what the app itself sends of a row: its amount less the slices paid by refunds an officer said were made by hand. What
 * the member is told, the booking's history and the notes to Xero all read it, so none says the app sent what a person did.
 */
export function appSentCents(row: { amountCents: number; allocationPlan: unknown }, madeByHand: ReadonlySet<string>): number {
  const byHand = (parseRefundAllocationPlan(row.allocationPlan) ?? []).filter((slice) => slice.madeRefundId && madeByHand.has(slice.madeRefundId));
  return Math.max(0, row.amountCents - refundSliceCents(byHand));
}

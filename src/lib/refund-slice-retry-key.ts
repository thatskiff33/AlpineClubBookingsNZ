import { nextRefusedRefundKeySuffix, refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { sameCardDebt } from "@/lib/refund-slice-evidence";

export function onFreeKey(prefix: string, slice: RefundAllocationSlice, taken: (key: string) => boolean): RefundAllocationSlice {
  let next = slice;
  while (taken(refundSliceStripeIdempotencyKey(prefix, next))) next = { ...next, stripeKeySuffix: nextRefusedRefundKeySuffix(next.stripeKeySuffix) };
  return next;
}

/** `INV-PAY-190`: slices of a new row, each on a key of its own: an answer that cuts two debts of one charge and amount, and its Undo, tell them apart by it. */
export function onOwnKeys(slices: readonly RefundAllocationSlice[]): RefundAllocationSlice[] {
  const keyed: RefundAllocationSlice[] = [];
  for (const slice of slices) {
    const taken = new Set(keyed.map((each) => refundSliceStripeIdempotencyKey("", each)));
    keyed.push(onFreeKey("", slice, (key) => taken.has(key)));
  }
  return keyed;
}

/**
 * A refused slice's next unused key. Equal halves of a cut share a charge and cents, so their suffixes must stay distinct.
 * Keep the whole original plan reserved, including made slices, and add each fresh allocation before moving another slice.
 * Earlier requests in cutFrom are reserved too: an Undo may put one back. The row's prefix is common to its slices, so the
 * charge/cents/suffix tail identifies a collision without needing the caller's prefix (including a former bare request).
 */
export function nextRefusedRefundSliceKeySuffix(slice: RefundAllocationSlice, reserved: readonly RefundAllocationSlice[]): string {
  const former = reserved.flatMap((each) => each.cutFrom ?? []);
  let suffix = slice.stripeKeySuffix;
  for (const each of reserved) {
    // A sibling may already have used every earlier generation before reaching its current key.
    if (sameCardDebt(each, slice) && each.stripeKeySuffix &&
      (!suffix || each.stripeKeySuffix.localeCompare(suffix, "en", { numeric: true }) > 0)) {
      suffix = each.stripeKeySuffix;
    }
  }
  const retry = { ...slice, stripeKeySuffix: nextRefusedRefundKeySuffix(suffix) };
  return onFreeKey("", retry, (tail) => former.some((request) => request.stripeKey.endsWith(tail))).stripeKeySuffix!;
}

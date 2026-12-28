import { nextRefusedRefundKeySuffix, refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { sameCardDebt } from "@/lib/refund-slice-evidence";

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
  let tail: string;
  do {
    suffix = nextRefusedRefundKeySuffix(suffix);
    tail = refundSliceStripeIdempotencyKey("", { ...slice, stripeKeySuffix: suffix });
  } while (former.some((request) => request.stripeKey.endsWith(tail)));
  return suffix;
}

import { isRefusedRefundKeySuffix } from "@/lib/payment-recovery-keys";

/** One slice of a card refund's frozen plan (`PaymentRecoveryOperation.allocationPlan`): what goes back on which charge. */
export interface RefundAllocationSlice {
  paymentTransactionId: string;
  amountCents: number;
  /** #4083: the slice's key generation after Stripe refused it (`refundSliceStripeIdempotencyKey`). */
  stripeKeySuffix?: string;
  /** #4083: Stripe made it (this refund) on an attempt that met a refusal: never sent again, still this plan's. */
  madeRefundId?: string;
  /** #4104: the refunds that made this slice and that Stripe failed later, each moving it to its next key; it is still owed. */
  failedRefundIds?: string[];
  /** #4166: a failed-later row's maker of the failed refund, by its metadata (`card-refund-failed-later.ts`); null for none, absent before #4166. */
  madeByOperationId?: string | null;
  /** #5535: on a CLOSED row, this slice's match was undone and its debt moved to a row of its own; no refund fills it here again. */
  owedAgain?: true;
  /** #5535: on that row of its own, the dashboard refund whose match was undone; an officer may say it paid this debt after all. */
  undoneRefundId?: string;
  /** #5535: on that row, when its debt was first raised (ISO): a dashboard refund made since then may have paid it, though the row is newer. */
  owedSince?: string;
  /** #5535: on that row, refunds of ours that paid its debt before it moved, each first recorded while another refund stood here (`markOwnRefundsOnMovedDebts`): one pays the debt if that refund fails or its match is undone. */
  ownRefundIds?: string[];
  /**
   * ALP-1203 (INV-PAY-190): an officer said a hand-made Stripe refund paid part of this debt, or paid it on another charge, so
   * this is one piece of the slice that owed it. Every request the app could have made for that slice before, oldest first: the
   * first is the whole debt, which an Undo puts back, and a refund found under any of them holds the row.
   */
  cutFrom?: FormerRefundRequest[];
  /**
   * ALP-1203 (INV-PAY-190): on the rest a part close left owed of a row that owed several debts, which of that row's debts this is
   * (`raisedDebtKey`), so a refund that pays the rest is told as paying the debt it paid. On the row of a refund that failed later, which
   * debt of another row that refund was paying, by its mark there or by what a closed one is short of.
   */
  carriedDebt?: string;
  /**
   * ALP-1203 (INV-PAY-190): on a row a bank payment closed (`planAtBankClose`), the refund the owed figure then counted on this slice
   * by its amount, unmarked. So the bank did not pay this slice, whatever is said of that refund later or becomes of it.
   */
  countedAtClose?: string;
}

/** One request a slice stood for before it was cut: the refund it would have asked for, and its Stripe key. */
export interface FormerRefundRequest {
  paymentTransactionId: string;
  amountCents: number;
  stripeKey: string;
}

/** `INV-SSOT`: a slice the row still has to send: no refund made it, and its debt has not moved to another row. */
export const isUnmadeSlice = (slice: Pick<RefundAllocationSlice, "madeRefundId" | "owedAgain">): boolean => !slice.madeRefundId && !slice.owedAgain;

function isFormerRefundRequest(value: unknown): value is FormerRefundRequest {
  if (!value || typeof value !== "object") return false;
  const { paymentTransactionId, amountCents, stripeKey } = value as Record<string, unknown>;
  return (
    typeof paymentTransactionId === "string" && paymentTransactionId.length > 0 &&
    typeof amountCents === "number" && Number.isInteger(amountCents) && amountCents > 0 &&
    typeof stripeKey === "string" && stripeKey.length > 0
  );
}

/**
 * Parse a persisted allocation plan (#1097); null when absent or malformed. A
 * slice's key generation after a refusal (#4083) is kept, so a replay sends it,
 * and so is the mark of a slice Stripe made beside one it refused, which the
 * runner never sends again and which still fills here, as this row's.
 */
export function parseRefundAllocationPlan(
  value: unknown,
): RefundAllocationSlice[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const slices: RefundAllocationSlice[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return null;
    const { paymentTransactionId, amountCents, stripeKeySuffix, madeRefundId, failedRefundIds, madeByOperationId, owedAgain, undoneRefundId, owedSince, ownRefundIds, cutFrom, carriedDebt, countedAtClose } =
      entry as Record<string, unknown>;
    if (
      typeof paymentTransactionId !== "string" ||
      !paymentTransactionId ||
      typeof amountCents !== "number" ||
      !Number.isInteger(amountCents) ||
      amountCents <= 0 ||
      (stripeKeySuffix !== undefined && !isRefusedRefundKeySuffix(stripeKeySuffix)) ||
      (madeRefundId !== undefined && (typeof madeRefundId !== "string" || !madeRefundId)) ||
      (failedRefundIds !== undefined &&
        (!Array.isArray(failedRefundIds) || !failedRefundIds.every((id) => typeof id === "string" && id.length > 0))) ||
      (madeByOperationId !== undefined && madeByOperationId !== null && (typeof madeByOperationId !== "string" || !madeByOperationId)) ||
      (owedAgain !== undefined && owedAgain !== true) ||
      (undoneRefundId !== undefined && (typeof undoneRefundId !== "string" || !undoneRefundId)) ||
      (owedSince !== undefined && (typeof owedSince !== "string" || Number.isNaN(Date.parse(owedSince)))) ||
      (ownRefundIds !== undefined &&
        (!Array.isArray(ownRefundIds) || !ownRefundIds.every((id) => typeof id === "string" && id.length > 0))) ||
      (cutFrom !== undefined && (!Array.isArray(cutFrom) || cutFrom.length === 0 || !cutFrom.every(isFormerRefundRequest))) ||
      (carriedDebt !== undefined && (typeof carriedDebt !== "string" || !carriedDebt)) ||
      (countedAtClose !== undefined && (typeof countedAtClose !== "string" || !countedAtClose))
    ) {
      return null;
    }
    slices.push({
      paymentTransactionId,
      amountCents,
      ...(stripeKeySuffix === undefined ? {} : { stripeKeySuffix }),
      ...(madeRefundId === undefined ? {} : { madeRefundId }),
      ...(failedRefundIds === undefined ? {} : { failedRefundIds: [...(failedRefundIds as string[])] }),
      ...(madeByOperationId === undefined ? {} : { madeByOperationId: madeByOperationId as string | null }),
      ...(owedAgain === undefined ? {} : { owedAgain: true as const }),
      ...(undoneRefundId === undefined ? {} : { undoneRefundId: undoneRefundId as string }),
      ...(owedSince === undefined ? {} : { owedSince: owedSince as string }),
      ...(ownRefundIds === undefined ? {} : { ownRefundIds: [...(ownRefundIds as string[])] }),
      ...(cutFrom === undefined
        ? {}
        : { cutFrom: (cutFrom as FormerRefundRequest[]).map((each) => ({ paymentTransactionId: each.paymentTransactionId, amountCents: each.amountCents, stripeKey: each.stripeKey })) }),
      ...(carriedDebt === undefined ? {} : { carriedDebt }),
      ...(countedAtClose === undefined ? {} : { countedAtClose }),
    });
  }
  return slices;
}

/** The cents a set of refund slices asks for. */
export function refundSliceCents(slices: ReadonlyArray<RefundAllocationSlice>): number {
  return slices.reduce((sum, slice) => sum + slice.amountCents, 0);
}

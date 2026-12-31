import type { DateModificationResponse, DateModificationTransactionResult } from "@/lib/booking-date-modification-transaction-result";

/** What a date change answers its caller, from what committed and the provider steps after it (split out of the service, ALP-1230). */
export function dateModificationResponse(
  result: DateModificationTransactionResult,
  { additionalPaymentClientSecret, stripeRefundId }: { additionalPaymentClientSecret?: string | null; stripeRefundId?: string | null },
): DateModificationResponse {
  return {
    booking: result.booking,
    priceDiffCents: result.priceDiffCents,
    changeFeeCents: result.changeFeeCents,
    refundAmountCents: result.refundAmountCents,
    accountCreditAmountCents: result.accountCreditAmountCents,
    appliedCreditGivenBackCents: result.appliedCreditGivenBackCents,
    heldForCheckCents: result.heldForCheckCents,
    settlementMethod: result.settlementMethod,
    policyRetainedAmountCents: result.policyRetainedAmountCents,
    additionalAmountCents: result.additionalAmountCents,
    billedToOrganiserCents: result.billedToOrganiserCents,
    additionalPaymentClientSecret: additionalPaymentClientSecret ?? null,
    stripeRefundId: stripeRefundId ?? null,
    promoRemoved: result.promoRemoved,
    promoCoverage: result.promoCoverage,
    choreWarnings: result.choreWarnings,
    capacityOverridden: result.capacityOverridden,
    otherHalfNotice: result.otherHalfNotice,
  };
}

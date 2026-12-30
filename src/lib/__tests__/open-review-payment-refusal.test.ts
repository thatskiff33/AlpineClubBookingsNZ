import { describe, expect, it } from "vitest";

import { openReviewPaymentRefusal } from "@/lib/open-review-payment-refusal";
import { PAYMENT_PROCESSING_BODY, SUPERSEDED_PAYMENT_PROCESSING_BODY } from "@/lib/payment-recovery-contract";

/** ALP-1276 (`INV-MOD-013`): "No money was taken" is said only where it is true. */
describe("openReviewPaymentRefusal", () => {
  it.each([null, { status: "requires_payment_method" }, { status: "canceled" }])("names the officer over %o", (intent) => {
    expect(openReviewPaymentRefusal(intent, false)).toEqual({
      code: "OPEN_REVIEW_BLOCKS_PAYMENT",
      error: "An officer needs to look at this booking before it can be paid. No money was taken.",
    });
  });

  it("says a payment still going through is processing", () => {
    expect(openReviewPaymentRefusal({ status: "processing" }, false)).toEqual(PAYMENT_PROCESSING_BODY);
  });

  it("says an earlier payment is on its way back", () => {
    expect(openReviewPaymentRefusal(null, true)).toEqual(SUPERSEDED_PAYMENT_PROCESSING_BODY);
  });
});

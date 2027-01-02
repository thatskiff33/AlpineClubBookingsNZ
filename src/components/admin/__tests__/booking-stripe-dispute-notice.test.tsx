/** ALP-1455: which payment the officer is told is disputed, and what that holds back (`INV-PAY-154`). */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { BookingStripeDisputeNotice } from "@/components/admin/booking-stripe-dispute-notice";
import type { ShownDispute } from "@/lib/group-payment-disputes";

const lines = (...disputes: ShownDispute[]) =>
  [...renderToStaticMarkup(<BookingStripeDisputeNotice disputes={disputes} />).matchAll(/<(?:li|p)[^>]*>([^<]*)</g)]
    .map(([, text]) => text!.replaceAll("&#x27;", "'"));

const OWN_HOLD = "No card refund or account credit is issued for this payment while a dispute is open or lost; a cancellation is handed to the treasurer.";
const EARLIER_HOLD = "No card refund is made out of that earlier payment while its dispute is open or lost. It does not hold back refunds from the payment the group is on now.";

describe("BookingStripeDisputeNotice", () => {
  it("keeps an ordinary booking's wording", () => {
    expect(lines({ stripeDisputeId: "dp_1", status: "OPEN", on: "this-booking" })).toEqual(["Disputed by cardholder - open (Stripe dispute dp_1)", OWN_HOLD]);
  });

  it("tells the organiser's two payments apart, and says what each holds", () => {
    expect(lines(
      { stripeDisputeId: "dp_2", status: "OPEN", on: "this-booking" },
      { stripeDisputeId: "dp_1", status: "LOST", on: "earlier-group-payment" },
    )).toEqual([
      "Disputed by cardholder - open (Stripe dispute dp_2)",
      "Disputed by cardholder - lost (Stripe dispute dp_1), on an earlier card payment for this group",
      OWN_HOLD,
      EARLIER_HOLD,
    ]);
  });

  it("tells a joiner's officer it is the organiser's payment, and where a refund still owed goes", () => {
    expect(lines({ stripeDisputeId: "dp_1", status: "LOST", on: "organiser-payment" })).toEqual([
      "Disputed by cardholder - lost (Stripe dispute dp_1), on the group organiser's card payment that paid for this booking",
      "No card refund is made out of that payment while a dispute is open or lost. A refund still owed for this booking goes to the treasurer.",
    ]);
  });

  it("a won dispute holds nothing, beside another that still does", () => {
    expect(lines({ stripeDisputeId: "dp_1", status: "WON", on: "earlier-group-payment" })).toHaveLength(1);
    expect(lines(
      { stripeDisputeId: "dp_2", status: "WON", on: "this-booking" },
      { stripeDisputeId: "dp_1", status: "OPEN", on: "earlier-group-payment" },
    ).slice(2)).toEqual([EARLIER_HOLD]);
  });
});

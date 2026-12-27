import { isStripeResourceMissingError, readStripeErrorFields } from "@/lib/stripe-errors";

/**
 * `INV-PAY-186`: Stripe did not list the refunds on ANOTHER card charge of the payment, which the row does not refund. A refund there
 * can have paid its debt, so the row is not sent; but its own charge is healthy, and Stripe's bare words ("No such payment_intent")
 * would send an officer to that one. The message names the charge to look at and what to do.
 *
 * `permanent`: Stripe says this account has no such charge, or has it in the other mode. No retry fixes that, so the runner stops at
 * once (`unretryableRecoveryCause`). Any other failure can pass, and is tried again as before.
 *
 * STATED LIMIT: the app never decides for itself that a charge it cannot read held no refund. While it stays unreadable, every
 * card refund on the payment stops here, and only "Paid another way" settles one.
 */
export class OtherCardChargeUnreadError extends Error {
  readonly permanent: boolean;

  constructor(paymentIntentId: string, cause: unknown) {
    const permanent = isStripeResourceMissingError(cause);
    super(
      `The app could not read the refunds on another card charge of this payment, ${paymentIntentId}, and one of them may already have paid this debt, so it sent nothing (INV-PAY-186). The charge this refund is for is not the problem. Stripe said: ${readStripeErrorFields(cause).message.replace(/\.?$/, ".")} ${
        permanent
          ? `Retrying would be answered the same way, so the app stopped. Look for ${paymentIntentId} in the Stripe dashboard, in live and test mode. If this site's Stripe account has it, tell whoever looks after the site: the app may be reading the wrong account or mode. If it does not, trying the card again would stop here again: count everything the member has had back, in Stripe and by bank transfer, and if money is still owed, use Paid another way in Stuck States.`
          : `If the app has stopped trying, look at the refunds on ${paymentIntentId} in the Stripe dashboard first. If none of them paid this debt, use Try the card again in Stuck States once Stripe is answering, or Paid another way if that is not offered.`
      }`,
      { cause },
    );
    this.name = "OtherCardChargeUnreadError";
    this.permanent = permanent;
  }
}

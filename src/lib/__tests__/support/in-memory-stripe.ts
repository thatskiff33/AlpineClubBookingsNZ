/**
 * Stripe, in memory, for a real-PostgreSQL suite that mints, captures and
 * refunds card payments through the real doors.
 *
 * It installs itself on the shared `stripe-race-double.ts` hooks, so the suite
 * still registers that double for `@/lib/stripe`. Install it before each case
 * and call `resetStripeRaceHooks` after it. `prefix` keeps the ids of two
 * suites on one database apart, and names what a suite's clean-up may delete:
 * its webhook events start `evt_<prefix>_`.
 *
 * Test support only.
 */
import { randomUUID } from "node:crypto";
import type Stripe from "stripe";

import { stripeChargeCurrency } from "@/lib/stripe-charge-currency";
import { stripeRaceHooks } from "./stripe-race-double";

export type FakeIntent = {
  id: string; object: "payment_intent"; amount: number; currency: string; status: Stripe.PaymentIntent.Status;
  client_secret: string; payment_method: string | null; metadata: Record<string, string>; latest_charge: string | null;
};

export function inMemoryStripe(prefix: string) {
  const stripe = {
    intents: new Map<string, FakeIntent>(),
    refunds: [] as Array<{ paymentIntentId: string; amountCents?: number }>,
    /** Saved-card charges asked for. */
    charges: 0,
    events: 0,

    /** Starts empty. No saved card can be charged until `allowSavedCards`. */
    install(): void {
      stripe.intents.clear();
      stripe.refunds = [];
      stripe.charges = 0;
      stripeRaceHooks.customer = async () => ({ id: `cus_${prefix}`, object: "customer", metadata: {} });
      stripeRaceHooks.create = async (args) => ({ ...mint(args) });
      stripeRaceHooks.get = async (id) => ({ ...known(id) });
      stripeRaceHooks.cancel = async (id) => {
        const intent = known(id);
        if (intent.status === "succeeded" || intent.status === "canceled") return { paymentIntent: { ...intent }, canceled: false };
        intent.status = "canceled";
        return { paymentIntent: { ...intent }, canceled: true };
      };
      stripeRaceHooks.charge = async () => {
        stripe.charges += 1;
        throw new Error("fake Stripe: this case charges no saved card");
      };
      stripeRaceHooks.refund = async (args) => {
        stripe.refunds.push({ paymentIntentId: args.paymentIntentId, amountCents: args.amountCents });
        return {
          id: `re_${prefix}_${stripe.refunds.length}_${args.paymentIntentId}`, object: "refund", amount: args.amountCents, currency: "nzd", status: "succeeded",
          reason: "requested_by_customer", created: Date.UTC(2026, 6, 1) / 1000, charge: `ch_${args.paymentIntentId}`,
          payment_intent: args.paymentIntentId, metadata: args.metadata ?? {},
        };
      };
    },

    /** A saved card charged off-session goes through at once. */
    allowSavedCards(): void {
      stripeRaceHooks.charge = async (args) => {
        stripe.charges += 1;
        const { id } = mint(args);
        stripe.capture(id);
        return { ...known(id) };
      };
    },

    /** The payment goes through at Stripe; nothing has told the app. */
    capture(intentId: string): void {
      Object.assign(known(intentId), { status: "succeeded", payment_method: `pm_${prefix}`, latest_charge: `ch_${intentId}` });
    },

    /** Stripe's `payment_intent.succeeded` for it, a new event each time. */
    succeededEvent(intentId: string): Stripe.Event {
      stripe.events += 1;
      return {
        id: `evt_${prefix}_${stripe.events}`, object: "event", type: "payment_intent.succeeded", request: null,
        data: { object: { ...known(intentId) } },
      } as unknown as Stripe.Event;
    },
  };

  function known(id: string): FakeIntent {
    const intent = stripe.intents.get(id);
    if (!intent) throw new Error(`fake Stripe: no such intent ${id}`);
    return intent;
  }

  function mint(args: { amountCents: number; format: Parameters<typeof stripeChargeCurrency>[0]; metadata?: Record<string, string> }): FakeIntent {
    const id = `pi_${prefix}_${randomUUID().replaceAll("-", "")}`;
    const intent: FakeIntent = {
      id, object: "payment_intent", amount: args.amountCents, currency: stripeChargeCurrency(args.format),
      status: "requires_payment_method", client_secret: `${id}_secret`, payment_method: null, metadata: args.metadata ?? {}, latest_charge: null,
    };
    stripe.intents.set(id, intent);
    return intent;
  }

  return stripe;
}

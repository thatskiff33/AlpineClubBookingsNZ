import type Stripe from "stripe";
import { vi } from "vitest";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import { stripeRaceHooks } from "./stripe-race-double";

/** Stripe: keeps every refund, answers a repeated key with the first one, and lists what it keeps by charge. */
export function refundProvider(paid: { id: string; charge: { id: string; intentId: string } }, seconds: (minute: number) => number, owed: number) {
  const kept: Stripe.Refund[] = [];
  const asked: string[] = [];
  const answers = { lost: 0, down: false };
  let madeAt = seconds(0);
  const refund = (id: string, over: Partial<Stripe.Refund>) =>
    ({ id: `re_${paid.id}_${id}`, object: "refund", currency: "nzd", status: "succeeded", payment_intent: paid.charge.intentId, metadata: {}, ...over }) as Stripe.Refund;
  stripeRaceHooks.refund = async (args) => {
    const key = args.idempotencyKey ?? "";
    if (answers.down) throw new Error("Too many requests hit the API too quickly.");
    asked.push(key);
    let made = kept.find((each) => each.metadata?.[REFUND_SLICE_KEY_METADATA] === key);
    if (!made) {
      made = refund(`app${kept.length + 1}`, { amount: args.amountCents, metadata: args.metadata as Stripe.Metadata, payment_intent: args.paymentIntentId, created: Math.max(madeAt, Math.floor(new Date().getTime() / 1000)) });
      kept.push(made);
    }
    if (answers.lost > 0) {
      answers.lost -= 1;
      throw new Error("socket hang up");
    }
    return made;
  };
  stripeRaceHooks.listRefunds = vi.fn(async (intentId: string) => kept.filter((each) => each.payment_intent === intentId));
  return {
    kept, asked, answers,
    /** One an officer made in the Stripe dashboard, at that minute. */
    dashboard: (id: string, minute: number, amount = owed, charge = paid.charge) => {
      madeAt = seconds(minute);
      const made = refund(id, { amount, payment_intent: charge.intentId, created: madeAt });
      kept.push(made);
      return made;
    },
    /** One of the app's own, made at that minute under that key, whose reply never came. */
    app: (id: string, minute: number, amount: number, key: string, charge = paid.charge) => {
      const made = refund(id, { amount, payment_intent: charge.intentId, created: seconds(minute), metadata: { [REFUND_SLICE_KEY_METADATA]: key } });
      kept.push(made);
      return made;
    },
    becomes: (refundId: string, status: "failed" | "canceled") => {
      const at = kept.findIndex((each) => each.id === refundId);
      kept[at] = { ...kept[at]!, status };
    },
    /** What the member has had by card. */
    out: () => kept.reduce((cents, each) => cents + (each.status === "failed" || each.status === "canceled" ? 0 : each.amount), 0),
  };
}

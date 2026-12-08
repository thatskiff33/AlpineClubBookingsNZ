/**
 * Where the GST Stripe charges on its fee is recorded (#4520, follow-up to
 * #5777, INV-MONEY-056, INV-CONFIG-001).
 *
 * The Prisma enum `StripeFeeTaxTreatment` must name exactly these values. The
 * plan builder, the fee poster and the clearing report all read this module,
 * so the rule is not copied.
 *
 * `STRIPE_FEES` is today's behaviour and the default, including when the
 * settings row is absent: every fee component, the `tax` one included, posts
 * to Stripe fees. `INPUT_GST` posts a component whose stored type is exactly
 * `"tax"` to the input-GST account and leaves every other component on Stripe
 * fees. Neither treatment posts member GST (`GST_PAYABLE`).
 */

export const STRIPE_FEE_TAX_TREATMENTS = ["STRIPE_FEES", "INPUT_GST"] as const;

export type StripeFeeTaxTreatment = (typeof STRIPE_FEE_TAX_TREATMENTS)[number];

export const DEFAULT_STRIPE_FEE_TAX_TREATMENT: StripeFeeTaxTreatment = "STRIPE_FEES";

/** Stripe's own name for the GST it adds to a fee, stored on `fee_details`. */
const STRIPE_FEE_TAX_COMPONENT_TYPE = "tax";

export function isStripeFeeTaxTreatment(value: string): value is StripeFeeTaxTreatment {
  return (STRIPE_FEE_TAX_TREATMENTS as readonly string[]).includes(value);
}

/** The journal account one stored fee component posts to under this treatment. */
export function stripeFeeComponentAccount(
  treatment: StripeFeeTaxTreatment,
  componentType: string,
): "STRIPE_FEES" | "INPUT_GST" {
  if (treatment === "INPUT_GST" && componentType === STRIPE_FEE_TAX_COMPONENT_TYPE) return "INPUT_GST";
  return "STRIPE_FEES";
}

const FEE_ON_STRIPE_FEES =
  "a FEE batch posts only Stripe fees legs against exactly one Stripe clearing leg";
const FEE_ON_INPUT_GST =
  "a FEE batch posts Stripe's tax component to input GST and its other components to Stripe fees, against exactly one Stripe clearing leg";

type FeeShapeLeg = { account: string; evidence?: { component?: unknown } };

function componentTypeOf(leg: FeeShapeLeg): string | null {
  const value = leg.evidence?.component;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The FEE shape for the treatment in force, or null when the legs match it.
 * A missing or `STRIPE_FEES` treatment keeps the original rule, including its
 * wording. `INPUT_GST` allows a fee with no tax component (Stripe fees and
 * clearing only) and a fee that is only tax (input GST and clearing only).
 */
export function stripeFeeBatchShapeProblem(
  treatment: StripeFeeTaxTreatment,
  legs: readonly FeeShapeLeg[],
): string | null {
  const clearing = legs.filter((leg) => leg.account === "STRIPE_CLEARING").length;
  const fees = legs.filter((leg) => leg.account === "STRIPE_FEES").length;
  const input = legs.filter((leg) => leg.account === "INPUT_GST").length;
  if (treatment !== "INPUT_GST") {
    if (fees < 1 || clearing !== 1 || fees + clearing !== legs.length) return FEE_ON_STRIPE_FEES;
    return null;
  }
  const labelled = legs.every((leg) => {
    if (leg.account === "STRIPE_CLEARING") return true;
    const component = componentTypeOf(leg);
    if (component === null) return false;
    if (component === STRIPE_FEE_TAX_COMPONENT_TYPE) return leg.account === "INPUT_GST";
    return leg.account === "STRIPE_FEES";
  });
  if (clearing !== 1 || fees + input < 1 || fees + input + clearing !== legs.length || !labelled) return FEE_ON_INPUT_GST;
  return null;
}

/**
 * The clearing report's note on the input-GST coding row. Undefined when the
 * club posts fee tax separately and a Xero account is set, so the row shows
 * the code alone. The other treatment does not say the account is unused:
 * fees already posted there still need a code after the club switches back.
 */
export function stripeFeeTaxCodingNote(treatment: StripeFeeTaxTreatment, code: string | null): string | undefined {
  if (treatment !== "INPUT_GST") {
    return "Fees recorded from now on keep this tax on the Stripe fees leg. A fee already posted to this account still needs its Xero code.";
  }
  if (code === null) return "No Xero account is set for GST on Stripe fees. Set it before an export sends this leg.";
  return undefined;
}

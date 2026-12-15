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
 * `"tax"` to the input-GST account only when `stripeFeeTaxTreatmentOn` says
 * the fee's own date is GST-registered, and leaves every other component on
 * Stripe fees. A club not registered for GST cannot record input GST here.
 * Neither treatment posts member GST (`GST_PAYABLE`).
 */

export const STRIPE_FEE_TAX_TREATMENTS = ["STRIPE_FEES", "INPUT_GST"] as const;

export type StripeFeeTaxTreatment = (typeof STRIPE_FEE_TAX_TREATMENTS)[number];

export const DEFAULT_STRIPE_FEE_TAX_TREATMENT: StripeFeeTaxTreatment = "STRIPE_FEES";

/** Stripe's own name for the GST it adds to a fee, stored on `fee_details`. */
const STRIPE_FEE_TAX_COMPONENT_TYPE = "tax";

/**
 * The GST inside a fee as Stripe stored it (#4997): the sum of its `tax`
 * components, in Stripe's sign. Null when the stored components cannot be read
 * or do not add up to the fee, the same refusal the journal's R16 makes, so the
 * Xero poster never claims GST from components the journal would refuse.
 */
export function stripeFeeTaxComponentCents(feeDetails: unknown, feeCents: number): number | null {
  if (!Array.isArray(feeDetails)) return null;
  let total = 0;
  let tax = 0;
  for (const detail of feeDetails) {
    const { type, amount } = (detail ?? {}) as { type?: unknown; amount?: unknown };
    if (typeof type !== "string" || typeof amount !== "number" || !Number.isSafeInteger(amount)) return null;
    total += amount;
    if (type === STRIPE_FEE_TAX_COMPONENT_TYPE) tax += amount;
  }
  return total === feeCents ? tax : null;
}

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

/**
 * The treatment a fee posts under. The club's choice of input GST applies
 * only when that fee's own date falls in a GST-registered period. Otherwise
 * the tax stays on the fee. A club not registered for GST cannot record
 * input GST here.
 */
export function stripeFeeTaxTreatmentOn(
  chosen: StripeFeeTaxTreatment,
  feeDateIsGstRegistered: boolean,
): StripeFeeTaxTreatment {
  return chosen === "INPUT_GST" && feeDateIsGstRegistered ? "INPUT_GST" : "STRIPE_FEES";
}

/** Shown when input GST is saved and the period in force today is not GST-registered. */
export const STRIPE_FEE_TAX_UNREGISTERED_TODAY_WARNING =
  "The period in force today is not GST-registered. A club not registered for GST cannot record input GST here, so a fee dated in an unregistered period keeps that tax on the Stripe fees leg.";

/** Why `member-money:stripe-postings --enable` refuses while input GST is chosen. */
export const STRIPE_POSTINGS_ENABLE_DRAIN_REFUSAL =
  "Stripe fee and payout postings stay off while the tax is recorded as input GST, until the previous application version has drained. Pass --previous-colour-drained once it has. That version cannot read an input-GST journal line.";

/** Why saving input GST is refused while fee recording is already on. */
export const STRIPE_FEE_TAX_DRAIN_REQUIRED_MESSAGE =
  "Stripe fee recording is already on. Saving input GST would post a journal line the previous version of this application cannot read. Confirm that version has finished before saving.";

/** Why saving input GST is refused when the GST history cannot be read. */
export const STRIPE_FEE_TAX_HISTORY_UNREADABLE_MESSAGE =
  "The club's GST history could not be read, so this choice was not saved.";

export function stripePostingsEnableRefusal(treatment: StripeFeeTaxTreatment, previousColourDrained: boolean): string | null {
  if (treatment === "INPUT_GST" && !previousColourDrained) return STRIPE_POSTINGS_ENABLE_DRAIN_REFUSAL;
  return null;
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
 * Every non-clearing leg must name a component and sit on
 * `stripeFeeComponentAccount` for that component, against exactly one Stripe
 * clearing leg. `INPUT_GST` allows a fee with no tax component and a fee that
 * is only tax. The wording stays the treatment's own sentence.
 */
export function stripeFeeBatchShapeProblem(
  treatment: StripeFeeTaxTreatment,
  legs: readonly FeeShapeLeg[],
): string | null {
  const clearing = legs.filter((leg) => leg.account === "STRIPE_CLEARING").length;
  const labelled = legs.every((leg) => {
    if (leg.account === "STRIPE_CLEARING") return true;
    const component = componentTypeOf(leg);
    if (component === null) return false;
    return leg.account === stripeFeeComponentAccount(treatment, component);
  });
  if (clearing !== 1 || legs.length - clearing < 1 || !labelled) {
    return treatment === "INPUT_GST" ? FEE_ON_INPUT_GST : FEE_ON_STRIPE_FEES;
  }
  return null;
}

/**
 * The clearing report's note on the input-GST coding row. Undefined when the
 * club posts fee tax separately and a Xero account is set, so the row shows
 * the code alone. After a switch back to Stripe fees, the "already posted"
 * sentence appears only when this report's snapshot holds an input-GST leg.
 */
export function stripeFeeTaxCodingNote(
  treatment: StripeFeeTaxTreatment,
  code: string | null,
  holdsInputGstLegs: boolean,
): string | undefined {
  if (treatment !== "INPUT_GST") {
    if (!holdsInputGstLegs) return undefined;
    return "Fees recorded from now on keep this tax on the Stripe fees leg. A fee already posted to this account still needs its Xero code.";
  }
  if (code === null) return "No Xero account is set for GST on Stripe fees. Set it before an export sends this leg.";
  return undefined;
}

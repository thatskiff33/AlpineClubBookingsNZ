/**
 * What an amount box is CALLED, and what it says when it refuses what was
 * typed: the one home of both sentences (#5748; `INV-SSOT`, `INV-CONFIG-006`).
 *
 * A club chooses its currency, so neither sentence may name one. About twenty
 * forms each wrote their own "Amount ($)" and "Enter an amount in dollars and
 * cents", which told a club charging in euros to type dollars. Both are built
 * here from the club's format instead: the label carries the currency CODE, and
 * the refusal shows one amount twice, as the club writes it and as the box
 * takes it.
 *
 * WHY THE EXAMPLE IS SHOWN TWICE. An amount box takes a plain number with a
 * decimal point (`parseDecimalDollarsToCents`), whatever the club's format. A
 * German-format euro club writes "25,00 €" and must type "25.00"; saying only
 * one of the two leaves the officer to guess the other.
 *
 * Client-safe: no server imports. The format arrives as data, from
 * `useClubFormat()` in the browser and `clubFormatValues()` on the server.
 * `amount-field-wording-census.test.ts` refuses a hand-written copy of either.
 */

import { formatCents, formatCentsPlain } from "@/lib/utils";

import type { ClubFormat } from "@/lib/club-format";

/** The amount every example uses unless a form has a more telling one. */
const DEFAULT_EXAMPLE_CENTS = 2_500;

/**
 * An amount box's label or column heading: the field's name, then the club's
 * currency code, e.g. `Amount (NZD)`. A `qualifier` follows the code:
 * `Flat whole-lodge night rate (NZD, optional)`.
 */
export function amountFieldLabel(
  name: string,
  format: ClubFormat,
  qualifier?: string,
): string {
  return `${name} (${qualifier ? `${format.currencyCode}, ${qualifier}` : format.currencyCode})`;
}

export interface InvalidAmountMessageOptions {
  /**
   * What to enter, as it reads after "Enter": `a fee`, `the discount amount`,
   * `a positive amount` where zero is refused too. Defaults to `an amount`.
   */
  what?: string;
  /** The example amount, in cents. Defaults to 25.00. */
  exampleCents?: number;
  /**
   * Only where a negative amount is allowed: what one does, e.g.
   * `to take credit away`. Adds the negative of the example.
   */
  negative?: string;
  /**
   * What the box turns down that the example does not show, e.g.
   * `no currency symbol, thousands separator, or leading zero`.
   */
  refuses?: string;
}

/**
 * What an amount box says when it cannot read what was typed, e.g.
 * `Enter an amount. For $25.00, enter 25.00.`
 */
export function invalidAmountMessage(
  format: ClubFormat,
  options: InvalidAmountMessageOptions = {},
): string {
  const {
    what = "an amount",
    exampleCents = DEFAULT_EXAMPLE_CENTS,
    negative,
    refuses,
  } = options;
  const typed = formatCentsPlain(exampleCents);
  const signed = negative ? `, or -${typed} ${negative}` : "";
  const tail = refuses ? ` — ${refuses}` : "";
  return `Enter ${what}. For ${formatCents(exampleCents, format)}, enter ${typed}${signed}${tail}.`;
}

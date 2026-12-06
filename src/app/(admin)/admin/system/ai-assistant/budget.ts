import { invalidAmountMessage } from "@/lib/amount-field-copy";
import { parseDecimalDollarsToCents } from "@/lib/money-input";
import { formatCents, formatCentsPlain } from "@/lib/utils";
import type { ClubFormat } from "@/lib/club-format";
import { AI_ASSISTANT_MAX_MONTHLY_BUDGET_CENTS } from "@/config/ai-spend";

// Money helpers for the AI assistant monthly spend cap. All money is integer
// cents of the club's configured currency (#3354); the editor shows a plain
// two-decimal amount. The upper bound is the settings route's own
// (`AI_ASSISTANT_MAX_MONTHLY_BUDGET_CENTS`). Cap 0 disables all paid answers
// (hard-off).

/**
 * Integer cents → a fixed 2dp dollars string for the editor input (e.g. 1000 →
 * "10.00"). Kept as its own name (#3302) because callers reach for
 * "centsToDollars" for an editable input value, not a displayed amount, but it
 * is `formatCentsPlain` underneath, not a second copy of it.
 *
 * The ONE definition (#3302 SSOT review): the AI Diagnostics spend-cap card
 * imports this one rather than keeping its own copy, so there is exactly one
 * `centsToDollars` in `src/`, not two with the same name and body.
 */
export function centsToDollars(cents: number): string {
  return formatCentsPlain(cents);
}

export type ParseBudgetResult =
  | { ok: true; cents: number }
  | { ok: false; error: string };

/**
 * Parse a typed amount in the club's currency (a plain number such as `10.00`)
 * into integer cents, enforcing the 0..`AI_ASSISTANT_MAX_MONTHLY_BUDGET_CENTS`
 * bound and at most two decimal places. Rejects blanks, non-numbers, negatives,
 * and over-precise input so a fat-finger cannot silently truncate.
 */
export function parseDollarsToCents(input: string, format: ClubFormat): ParseBudgetResult {
  const trimmed = input.trim();
  if (trimmed === "") {
    return { ok: false, error: "Enter a monthly spend cap." };
  }
  // #2685: the canonical exact parser owns the grammar AND the conversion, so
  // this file no longer keeps a private copy of either. It refuses anything the
  // repository refuses everywhere else — a negative, a stray "$", a suffix, more
  // than two decimal places — and never turns one into a silent zero.
  const cents = parseDecimalDollarsToCents(trimmed);
  if (cents === null) {
    return {
      ok: false,
      // The message names every reason the parser actually refuses, not just
      // the decimal places. It also turns down a leading zero ("007.50"), a
      // currency symbol and a thousands separator, and an operator told only
      // about decimal places has no way to see what is wrong with "007.50"
      // (#2685 review).
      error:
        invalidAmountMessage(format, { exampleCents: 1_000, refuses: "no currency symbol, thousands separator, or leading zero" }),
    };
  }
  if (cents > AI_ASSISTANT_MAX_MONTHLY_BUDGET_CENTS) {
    return {
      ok: false,
      error: `The monthly cap cannot exceed ${formatCents(AI_ASSISTANT_MAX_MONTHLY_BUDGET_CENTS, format)}.`,
    };
  }
  return { ok: true, cents };
}

import { chargeAxisDisplayName } from "@/lib/membership-charge-axis";
import { seasonYearsLabel } from "@/lib/season-label";

/** What a subscription charge keeps of the lines its Xero invoice was raised with. */
export interface ChargeLineSource {
  seasonYear: number;
  coveredMonths: number;
  chargedAmountCents: number;
  membershipTypeName: string | null;
  subscriptionCategoryName: string | null;
  xeroAccountCode: string | null;
  xeroItemCode: string | null;
  components: readonly { chargedAmountCents: number; xeroAccountCode: string; xeroItemCode: string | null; description: string }[];
}

/**
 * The lines of a subscription charge's invoice, for the writer that raises it and for the
 * membership check, which asks what a voided bill looked like when Xero does not list it
 * (ALP-1445, `INV-SSOT`). One line per frozen component snapshot (#1932, E6), in the order
 * given.
 *
 * THE FALLBACK IS THE ONE PLACE IN THIS FLOW THAT DERIVES TEXT WHEN ASKED. Every other
 * line reads `component.description`, a persisted column written at plan time, so those
 * stay byte-identical to what Xero holds whatever the deriving code now says. It is taken
 * only by a pre-backfill charge carrying no component rows, and uses
 * `chargeAxisDisplayName` (`INV-SSOT-009`) because a category charge's
 * `membershipTypeName` is null.
 *
 * The season follows the club's own year-end, resolved and passed because the outbox
 * worker never seeds the cache (#3116; `season-label.ts` has the reasoning). The invoice
 * is still found by its immutable `Reference`, never by this text.
 */
export function chargeInvoiceLines(charge: ChargeLineSource, yearEndMonth: number): { amountCents: number; accountCode: string; itemCode: string | null; description: string }[] {
  if (charge.components.length > 0) {
    return charge.components.map((component) => ({
      amountCents: component.chargedAmountCents,
      accountCode: component.xeroAccountCode,
      itemCode: component.xeroItemCode,
      description: component.description,
    }));
  }
  return [{
    amountCents: charge.chargedAmountCents,
    // The writer refuses a charge with no account before it asks for its lines.
    accountCode: charge.xeroAccountCode ?? "",
    itemCode: charge.xeroItemCode,
    description: `${chargeAxisDisplayName(charge)} membership ${seasonYearsLabel(charge.seasonYear, yearEndMonth)} (${charge.coveredMonths} month${charge.coveredMonths === 1 ? "" : "s"})`,
  }];
}

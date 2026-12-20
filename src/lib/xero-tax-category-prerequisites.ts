import { clubTaxPeriodOn, type ClubTaxSchedule } from "@/lib/club-tax-settings";
import { compareCalendarDates, type CalendarDate } from "@/lib/club-time";
import {
  ACCOUNT_MAPPING_DEFAULTS,
  ACCOUNT_MAPPING_KEYS,
  OPENING_CREDITS_MAPPING_KEY,
  normalizeMappingCode,
  type AccountMappingKey,
} from "@/lib/xero-account-mapping-keys";
import {
  xeroTaxCategoryLabel,
  xeroTaxCategoryRateProblem,
  type MappedXeroTaxCategory,
} from "@/lib/xero-tax-categories";
import type { XeroTaxRateOption } from "@/lib/xero-tax-rate-options";

/**
 * WHAT A LINE IN A MAPPED TAX CATEGORY NEEDS BEFORE IT CAN BE SET UP (#5209).
 * Two such lines: #4988's spent opening credit on the Opening Credits account
 * (Exempt), and #5917's goodwill line on an expense account (Sales tax on
 * expenses). Pure: the caller reads the schedule, the category's mapping,
 * Xero's rates and the account mappings outside any transaction
 * (`INV-LOCK-004`) and passes them in. Kept apart from `xero-tax-categories.ts`
 * because it reads the tax schedule's rules, which the client-side card does not
 * need.
 */

/**
 * Whether a registered period is in force on `today` or scheduled after it:
 * while one is, a category other than income can carry tax on a document.
 */
export function registeredNowOrLater(schedule: ClubTaxSchedule, today: CalendarDate): boolean {
  return clubTaxPeriodOn(schedule, today).gstRegistered
    || schedule.some((period) => period.gstRegistered && compareCalendarDates(period.effectiveFrom, today) > 0);
}

/** The categories a settings save can require before it sets up a line in one (#4988, #5917). */
export type PrerequisiteXeroTaxCategory = Extract<MappedXeroTaxCategory, "EXEMPT" | "SALES_TAX_ON_EXPENSES">;

/**
 * Whether `category` must be mapped before a line in it can be set up: yes
 * while today's period or any scheduled later one is registered, so a
 * scheduled registration cannot start with such a line and no rate for it.
 * `taxType` is the category's mapping for the connected organisation, null
 * when unmapped there; `rates` is null when Xero could not be read. The rate
 * must pass `xeroTaxCategoryRateProblem` (Exempt 0%, expenses usable on
 * expenses). Null means nothing is missing.
 */
export function categoryPrerequisiteProblem(
  category: PrerequisiteXeroTaxCategory,
  {
    schedule,
    today,
    taxType,
    rates,
  }: {
    schedule: ClubTaxSchedule;
    today: CalendarDate;
    taxType: string | null;
    rates: readonly XeroTaxRateOption[] | null;
  },
): string | null {
  if (!registeredNowOrLater(schedule, today)) return null;
  const label = xeroTaxCategoryLabel(category);
  if (taxType === null) {
    return `The club is, or is scheduled to be, GST-registered: map the ${label} tax category on the Xero setup screen first.`;
  }
  if (rates === null) return `Xero's tax rates could not be read, so the ${label} tax category cannot be checked. Try again.`;
  return xeroTaxCategoryRateProblem(rates, category, taxType);
}

/** `categoryPrerequisiteProblem` for the Exempt line (the Opening Credits account, #4988). */
export function exemptPrerequisiteProblem({
  schedule,
  today,
  exemptTaxType,
  rates,
}: {
  schedule: ClubTaxSchedule;
  today: CalendarDate;
  exemptTaxType: string | null;
  rates: readonly XeroTaxRateOption[] | null;
}): string | null {
  return categoryPrerequisiteProblem("EXEMPT", { schedule, today, taxType: exemptTaxType, rates });
}

/**
 * The OTHER account-mapping keys whose effective code is the Opening Credits
 * code (#4988): a row's own code, else the key's application default, compared
 * case- and whitespace-insensitively. Reports only; the caller decides.
 *
 * The Opening Credits key is never one of them (#5375 item 2). Its own row
 * always carries its own code, so once #4988 made it an account-mapping key it
 * would have reported itself on every save and no club could map it.
 */
export function openingCreditsAccountConflicts({
  openingCreditsCode,
  mappings,
}: {
  openingCreditsCode: string | null | undefined;
  mappings: ReadonlyArray<{ key: string; code: string | null }>;
}): AccountMappingKey[] {
  const target = normalizeMappingCode(openingCreditsCode)?.toUpperCase();
  if (!target) return [];
  return ACCOUNT_MAPPING_KEYS.filter((key) => {
    if (key === OPENING_CREDITS_MAPPING_KEY) return false;
    const explicit = normalizeMappingCode(mappings.find((row) => row.key === key)?.code);
    const effective = explicit ?? normalizeMappingCode(ACCOUNT_MAPPING_DEFAULTS[key]);
    return effective?.toUpperCase() === target;
  });
}

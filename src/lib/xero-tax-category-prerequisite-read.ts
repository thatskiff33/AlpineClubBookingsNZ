import { loadClubTaxSchedule } from "@/lib/club-tax-settings";
import { clubToday } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { prisma } from "@/lib/prisma";
import { xeroTaxCategoryLabel } from "@/lib/xero-tax-categories";
import { loadXeroTaxCategoryMappings, mappedTaxTypeFor } from "@/lib/xero-tax-category-mappings";
import {
  categoryPrerequisiteProblem,
  registeredNowOrLater,
  type PrerequisiteXeroTaxCategory,
} from "@/lib/xero-tax-category-prerequisites";
import type { XeroTaxRateOption } from "@/lib/xero-tax-rate-options";
import { readXeroTaxRatesForMappings, XeroTaxRatesOrganisationMismatchError } from "@/lib/xero-tax-rates";

/**
 * THE ACCOUNT MAPPING SAVE'S READ OF A TAX CATEGORY PREREQUISITE (#4988,
 * #5917): `categoryPrerequisiteProblem` over what is stored now. The Opening
 * Credits account asks it of Exempt, a goodwill expense account of Sales tax
 * on expenses, so both saves are refused by one rule in the same words.
 *
 * Xero's rates are read fresh, and only when they are needed: the category is
 * mapped in the connected organisation and a registered period is in force or
 * scheduled. `ratesUnreadable` says the problem is that Xero could not be
 * asked, or was reconnected to another organisation during the save (#5368),
 * which a retry may cure. Never inside a transaction (`INV-LOCK-004`).
 */
export async function readCategoryPrerequisiteProblem(
  category: PrerequisiteXeroTaxCategory,
): Promise<{ problem: string | null; ratesUnreadable: boolean }> {
  const [schedule, zone, mappings] = await Promise.all([
    loadClubTaxSchedule(prisma),
    readClubTimeZoneOutsideRequest(),
    loadXeroTaxCategoryMappings(),
  ]);
  const today = clubToday(zone);
  const taxType = mappedTaxTypeFor(mappings, category);
  let rates: XeroTaxRateOption[] | null = null;
  let ratesUnreadable = false;
  const { tenantId } = mappings;
  if (taxType !== null && tenantId !== null && registeredNowOrLater(schedule, today)) {
    try {
      // #5368: judged only against the mapping's own organisation.
      rates = await readXeroTaxRatesForMappings({ tenantId }, { fresh: true });
    } catch (error) {
      if (error instanceof XeroTaxRatesOrganisationMismatchError) {
        return { problem: categoryCheckReconnected(category), ratesUnreadable: true };
      }
      ratesUnreadable = true;
    }
  }
  return { problem: categoryPrerequisiteProblem(category, { schedule, today, taxType, rates }), ratesUnreadable };
}

/** Whether a registered period is in force today or scheduled (`registeredNowOrLater`), read now. */
export async function readRegisteredNowOrLater(): Promise<boolean> {
  const [schedule, zone] = await Promise.all([loadClubTaxSchedule(prisma), readClubTimeZoneOutsideRequest()]);
  return registeredNowOrLater(schedule, clubToday(zone));
}

// #5368: a reconnect between the mapping read and the rates read; a retry after a reload can pass.
function categoryCheckReconnected(category: PrerequisiteXeroTaxCategory): string {
  return `Xero was reconnected to a different organisation while this was being saved, so the ${xeroTaxCategoryLabel(category)} tax category cannot be checked. Reload the page and try again.`;
}

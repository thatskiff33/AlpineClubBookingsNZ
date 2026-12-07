import { clubTaxPeriodOn, loadClubTaxSchedule } from "@/lib/club-tax-settings";
import { clubToday } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { prisma } from "@/lib/prisma";
import { normalizeXeroAccountClass } from "@/lib/xero-account-class";
import { MAPPING_LABELS, normalizeMappingCode } from "@/lib/xero-account-mapping-keys";
import { readLastStoredChartOfAccounts, type XeroAccount } from "@/lib/xero-admin-cache";
import { codeMintLine } from "@/lib/xero-applied-credit-mint-accounts";
import { hutFeeMappingLineCodes } from "@/lib/xero-hut-fee-account-rule";
import { getResolvedAccountMapping, getResolvedAccountMappingWithFallback } from "@/lib/xero-mappings";
import { expenseRateReason, rateRefusedOnExpenses, readRefundableTaxTypes } from "@/lib/xero-refund-expense-tax";
import {
  openingCreditsExemptHealthProblem,
  openingCreditsSharedAccountHealthProblem,
} from "@/lib/xero-opening-credits-exempt-guards";
import { getXeroConnectedOrganisation } from "@/lib/xero-organisation";
import { xeroTaxCategoryLabel, xeroTaxCategoryRateProblem } from "@/lib/xero-tax-categories";
import { loadXeroTaxCategoryMappings, type XeroTaxCategoryMappings } from "@/lib/xero-tax-category-mappings";
import { xeroTaxCodeProblem, type XeroTaxRateOption } from "@/lib/xero-tax-rate-options";
import { readXeroTaxRatesForMappingsOrNull } from "@/lib/xero-tax-rates";
import { countOpenXeroTaxOverrideMismatches, xeroTaxOverridePauseProblem } from "@/lib/xero-tax-override-safeguard";

/**
 * DOES XERO STILL AGREE WITH THE CLUB'S TAX TREATMENT? (#4632). The writer
 * checks a period's code when it is saved; this checks the period in force
 * today against what Xero says now, since a treasurer can archive a rate or
 * change the organisation's tax status in Xero at any time. The cases:
 *
 * - the code in force is missing, inactive or not usable on revenue;
 * - its rate in Xero differs from the period's rate;
 * - the organisation's `PaysTax` disagrees with the registered flag;
 * - a mapped tax category (#5209) names a rate Xero no longer has, has made
 *   inactive, or no longer fits the category, or was mapped in a different
 *   Xero organisation from the one connected now;
 * - the Opening Credits account is mapped, a registered period applies today
 *   or is scheduled, and the Exempt category has no usable rate (#4988), so
 *   spent opening credits are waiting or will wait, and a card booking's
 *   invoice operation fails;
 * - the Opening Credits account is stored on the Xero account another mapping
 *   uses (#4988), which the mapping screen and the config import refuse, each
 *   under the key the other holds (#5391), but a row written before that, or
 *   straight to the database, can still carry;
 * - Hut Fee Refunds is mapped to an expense account and Xero says a code a
 *   refund note can still carry cannot be used on expenses (#5235), so Xero
 *   would reject refund credit notes;
 * - a goodwill credit note's line names an expense account, its own or the
 *   Hut Fee Refunds one it falls back to, and Xero says the same of a code it
 *   can still carry (#5563).
 *
 * And one the app found itself (#5208, #5473): Xero changed the GST sent on an
 * invoice or an edit credit note, so the journal's GST overrides are paused
 * until finance resumes them.
 *
 * Read outside any transaction. `checked` is false when Xero could not be read
 * at all, so a screen says "not checked" rather than "fine".
 */
export interface XeroTaxHealth {
  checked: boolean;
  problems: string[];
}

export async function readXeroTaxHealth(): Promise<XeroTaxHealth> {
  const [schedule, zone, organisation, mappings, pausedDocuments] = await Promise.all([
    loadClubTaxSchedule(prisma),
    readClubTimeZoneOutsideRequest(),
    getXeroConnectedOrganisation(),
    loadXeroTaxCategoryMappings(),
    countOpenXeroTaxOverrideMismatches(),
  ]);
  // #5368: after the mappings, and from their organisation, because the mappings are judged against these rates.
  const rates = await readXeroTaxRatesForMappingsOrNull(mappings);
  const today = clubToday(zone);
  const period = clubTaxPeriodOn(schedule, today);
  const problems: string[] = [];
  const codeProblem = rates === null ? null : xeroTaxCodeProblem(rates, period);
  if (codeProblem) problems.push(codeProblem);
  // A failed read may still carry the last good value; prefer it (`XeroConnectedOrganisation`).
  const paysTax = organisation.paysTax;
  if (paysTax !== null && paysTax !== period.gstRegistered) {
    problems.push(
      period.gstRegistered
        ? "The club's tax setting says it is GST-registered, but Xero says the organisation does not pay tax."
        : "The club's tax setting says it is not GST-registered, but Xero says the organisation pays tax.",
    );
  }
  problems.push(...categoryProblems(mappings, rates));
  // #4988: the state the settings screens refuse to create, reported when it arises another way.
  const openingCredits = await openingCreditsExemptHealthProblem({ schedule, today, mappings, rates });
  if (openingCredits) problems.push(openingCredits);
  const sharedAccount = await openingCreditsSharedAccountHealthProblem(mappings);
  if (sharedAccount) problems.push(sharedAccount);
  problems.push(...(await expenseAccountProblems(rates)));
  const pause = xeroTaxOverridePauseProblem(pausedDocuments);
  if (pause) problems.push(pause);
  return { checked: rates !== null || paysTax !== null, problems };
}

/**
 * A CREDIT NOTE LINE ON AN EXPENSE ACCOUNT ITS TAX CODE CANNOT SIT ON (#5235,
 * #5563). Two kinds of line carry the club's own sales tax code onto an
 * account that may be an expense account, each judged on the account its
 * sender's own coder names:
 *
 * - a refund line, on the Hut Fee Refunds account (`hutFeeMappingLineCodes`).
 *   The mapping save refuses to create this; it is reported when it arises
 *   another way, such as a rate changed in Xero;
 * - a goodwill line, on the Goodwill & Write-Offs account (`codeMintLine`,
 *   which codes both the grant's own note and a legacy grant's share of a
 *   booking's remainder note). That mapping takes expense accounts only, and
 *   while it is unset the line is the Hut Fee Refunds line (`INV-INT-021`),
 *   which the warning then names. No save refuses this one (#5563 is a
 *   warning only).
 *
 * Both are asked of the same tax codes (`readRefundableTaxTypes`: every
 * registered period refundable bookings can still anchor to, and every period
 * from today on). A goodwill note carries one of them too: a grant's note
 * takes the period in force when it is queued, today's or one scheduled, and a
 * legacy grant spent on a booking takes that booking's.
 *
 * Reads the stored rows and the chart last stored, never Xero: the chart is
 * read even after its hour is up, so a warning does not clear itself once
 * nobody has opened an account screen for a while. Nothing is reported that
 * cannot be established: no stored chart or one that could not be read, a code
 * the chart does not list, or a line that takes its account from a Xero item.
 * Nothing is read while Xero's rates could not be read.
 */
async function expenseAccountProblems(rates: readonly XeroTaxRateOption[] | null): Promise<string[]> {
  if (rates === null) return [];
  // The rates first: a club with no registered period a note can reach, or
  // whose codes Xero allows on expenses, has nothing to place in the chart.
  const rate = rateRefusedOnExpenses(await readRefundableTaxTypes(), rates);
  if (!rate) return [];
  const [refunds, goodwill, chart] = await Promise.all([
    getResolvedAccountMapping("hutFeeRefunds"),
    getResolvedAccountMappingWithFallback("goodwillWriteOffs"),
    readLastStoredChartOfAccounts(),
  ]);
  if (!chart) return [];
  const problems: string[] = [];
  if (expenseAccountNamed(chart, hutFeeMappingLineCodes(refunds).accountCode)) {
    problems.push(
      `${MAPPING_LABELS.hutFeeRefunds} is mapped to an expense account. ${expenseRateReason(rate, "refund credit notes")} Map ${MAPPING_LABELS.hutFeeRefunds} to a revenue account, or ask your accountant which account and tax rate refunds should use.`,
    );
  }
  // The amount is no part of how a line is coded.
  const goodwillAccount = expenseAccountNamed(chart, codeMintLine(goodwill, 0).accountCode);
  if (goodwillAccount) {
    const reason = expenseRateReason(rate, "goodwill credit notes");
    const label = MAPPING_LABELS.goodwillWriteOffs;
    const fallbackLabel = MAPPING_LABELS[goodwill.sourceKey];
    problems.push(
      goodwill.usingFallback
        ? `${label} has no account chosen, so goodwill credit notes use the ${fallbackLabel} account, ${goodwillAccount.code}, which is an expense account. ${reason} Map ${fallbackLabel} to a revenue account, or ask your accountant which account and tax rate goodwill should use.`
        : `${label} is mapped to expense account ${goodwillAccount.code}. ${reason} Ask your accountant which account and tax rate goodwill should use.`,
    );
  }
  return problems;
}

/** The chart's row for the account a line names, when it is an expense account; null for no code, an unlisted one, or another class. */
function expenseAccountNamed(chart: readonly XeroAccount[], lineAccountCode: string | null | undefined): XeroAccount | null {
  const code = normalizeMappingCode(lineAccountCode);
  const account = code ? chart.find((row) => normalizeMappingCode(row.code) === code) : undefined;
  return account && normalizeXeroAccountClass(account.class) === "EXPENSE" ? account : null;
}

/** A mapped category Xero can no longer carry. A tenant mismatch needs no Xero read; a rate problem does. */
function categoryProblems(mappings: XeroTaxCategoryMappings, rates: readonly XeroTaxRateOption[] | null): string[] {
  // Not connected: there is no organisation to judge against, and nothing sends.
  if (mappings.tenantId === null) return [];
  return mappings.rows.flatMap((row) => {
    if (!row.currentTenant) {
      return [`${xeroTaxCategoryLabel(row.category)}: mapped in a different Xero organisation from the one connected now; map it again.`];
    }
    const problem = rates === null ? null : xeroTaxCategoryRateProblem(rates, row.category, row.taxType);
    return problem ? [problem] : [];
  });
}

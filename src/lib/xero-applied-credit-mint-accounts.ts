/**
 * Where a minted applied-credit remainder note's money lands (#2717).
 *
 * The engine in `xero-applied-credit-allocation.ts` mints ONE credit note for
 * the credit lots that have no floating Xero note of their own. This module is
 * the accounting POLICY that note's lines follow — which Xero mapping each
 * share posts to, and how a share becomes a coded line — kept apart from the
 * orchestration because it is a rule a treasurer can be shown, with no Prisma,
 * no provider client and no outbox in it. A grant's own note (#4431) codes its
 * one line by the same rule. What the senders read for it (the chart, the
 * category taxes) is `xero-mint-line-resolution.ts`.
 *
 * The rule the owner settled on 10 Aug 2026 is in `mintSliceMappingKey`.
 */
import { CreditType } from "@prisma/client";
import type { LineItem } from "xero-node";
import type { XeroAccountClass } from "./xero-account-class";
import { xeroLineTax, type XeroTaxRendering } from "./xero-tax-rendering";
import { xeroTaxCategoryLabel, type XeroTaxCategoryKey } from "./xero-tax-categories";
import {
  MAPPING_LABELS,
  OPENING_CREDITS_MAPPING_KEY,
  type AccountMappingKey,
} from "./xero-account-mapping-keys";
import { hutFeeMappingLineCodes } from "./xero-hut-fee-account-rule";
import type { ResolvedAccountMappingWithFallback } from "./xero-mappings";

/**
 * The Xero mappings a minted remainder note's lines can post to (#2717).
 *
 * Three: discretionary goodwill the club chose to bear, a member's own money
 * being handed back, and credit brought across from a club's old system with an
 * opening-credit import (#4988). `INV-INT-021` registers all three keys; the
 * other two fall back to `hutFeeRefunds` while unset.
 */
export type MintSliceMappingKey =
  | "goodwillWriteOffs"
  | "hutFeeRefunds"
  | typeof OPENING_CREDITS_MAPPING_KEY;

/**
 * The order minted lines are emitted in. Fixed and independent of ledger order,
 * so the recorded request payload and every replay of it agree.
 */
const MINT_SLICE_MAPPING_KEY_ORDER: readonly MintSliceMappingKey[] = [
  "hutFeeRefunds",
  OPENING_CREDITS_MAPPING_KEY,
  "goodwillWriteOffs",
];

/**
 * Which Xero mapping ONE noteless slice posts to (#2717; owner, 10 Aug 2026).
 *
 * A noteless legacy `ADMIN_ADJUSTMENT` is the discretionary case this mint
 * still covers. A grant approved after #4431 already carries its own note, so
 * spend allocates that note and this function is not asked. Revenue stays at
 * what was billed and the legacy grant shows as its own EXPENSE line.
 *
 * EVERY OTHER TYPE IS THE MEMBER'S OWN MONEY and stays on `hutFeeRefunds`,
 * which is exactly where it went before #2717:
 *  - `CANCELLATION_REFUND` — including the #1547 restore of credit whose
 *    funding note a prior cancel consumed. That row is permanently noteless
 *    (`stampCancellationCreditXeroNote` stamps the credit a note names, else
 *    three literal descriptions, and "Credit restored from cancelled booking …"
 *    is neither), so
 *    keying off "has it got a note yet?" would book it as goodwill for ever;
 *  - `BOOKING_MODIFICATION_REFUND` — a downward reprice, likewise not goodwill;
 *  - `BOOKING_APPLIED` — a positive row here is the #1887 clamp's offset, which
 *    reverses an application rather than granting anything.
 *
 * The third population the note-based test could not distinguish is an ordinary
 * cancellation or modification refund read during the window BEFORE its note
 * arrives from the outbox worker. Keying on the type instead of the note makes
 * that window irrelevant: where the money lands no longer depends on worker
 * latency.
 *
 * AN OPENING CREDIT HAS ITS OWN MAPPING (#4988, `INV-PAY-162`; owner,
 * 16 Nov 2026). It is stored as an `ADMIN_ADJUSTMENT` row, but it restates a
 * balance the club already owed the member under its old system, not goodwill
 * the club chose to grant, so the lot's `openingCredit` flag, not its type,
 * decides. It posts to `openingCredits`, which a club that already carries the
 * old credit in Xero points at that liability account. While that mapping is
 * unset it resolves to `hutFeeRefunds` verbatim (`INV-INT-021`), so the line is
 * coded exactly as it was before the mapping existed.
 */
export function mintSliceMappingKey(slice: {
  creditType: CreditType;
  openingCredit: boolean;
}): MintSliceMappingKey {
  if (slice.openingCredit) return OPENING_CREDITS_MAPPING_KEY;
  return slice.creditType === CreditType.ADMIN_ADJUSTMENT
    ? "goodwillWriteOffs"
    : "hutFeeRefunds";
}

/** One mapping's share of a minted remainder note. */
export interface PlannedMintGroup {
  mappingKey: MintSliceMappingKey;
  amountCents: number;
}

/**
 * Split the minted remainder into per-mapping shares (#2717).
 *
 * Conservation is by construction: every slice lands in exactly one group and
 * the groups sum to `mintTotalCents`, so the note's total, its allocation
 * against the invoice and its idempotency key are all unchanged by the split.
 * Empty groups are dropped, so the common single-population case yields exactly
 * one group and one line — as it always did.
 */
export function planMintGroups(
  slices: readonly { creditType: CreditType; openingCredit: boolean; amountCents: number }[],
): PlannedMintGroup[] {
  const totals = new Map<MintSliceMappingKey, number>();
  for (const slice of slices) {
    const key = mintSliceMappingKey(slice);
    totals.set(key, (totals.get(key) ?? 0) + slice.amountCents);
  }
  return MINT_SLICE_MAPPING_KEY_ORDER.filter(
    (key) => (totals.get(key) ?? 0) > 0,
  ).map((mappingKey) => ({ mappingKey, amountCents: totals.get(mappingKey)! }));
}

/**
 * The tax category a minted line carries when it is NOT sales tax on income.
 * Two (owner decisions, `INV-PAY-162` and #5917):
 *  - Exempt (#4988; 17 Nov 2026), on the share the club's own Opening Credits
 *    mapping codes;
 *  - Sales tax on expenses (#5917; 20 Dec 2026), on a goodwill share whose
 *    account the club's Xero chart classes as an expense account.
 */
export type MintLineTaxCategory = Extract<XeroTaxCategoryKey, "EXEMPT" | "SALES_TAX_ON_EXPENSES">;

/**
 * The mapping keys whose minted line can carry a {@link MintLineTaxCategory}
 * (#4988, #5917): Opening Credits (Exempt) and Goodwill & Write-Offs (Sales tax
 * on expenses, on an expense account). The one list a sender asks for both
 * consequences: such a mapping's read must fail loudly rather than fall back,
 * because "could not be read" would otherwise code the share as income on the
 * refund account; and such a share's tax is asked before the first provider
 * write, because it can refuse the mint.
 */
export const MINT_LINE_CATEGORY_KEYS: ReadonlySet<AccountMappingKey> = new Set<AccountMappingKey>([
  OPENING_CREDITS_MAPPING_KEY,
  "goodwillWriteOffs",
]);

/**
 * Each category's resolved line tax, from `resolveXeroCategoryLineTax` for the
 * note's anchor. A category no line carries is absent.
 */
export type MintLineCategoryTaxes = Partial<Record<MintLineTaxCategory, { taxType?: string }>>;

/**
 * The account and item coding ONE minted line carries, before it becomes a
 * `LineItem`. Two shares that resolve to the same coding are merged, which is
 * what keeps an unconfigured club's note byte-identical to the pre-#2717 one.
 */
export interface MintLineCoding {
  accountCode?: string;
  itemCode?: string;
  amountCents: number;
  /**
   * Absent on an income line, which takes the note's own treatment, as it
   * always has. Set by `codeMintLine` alone.
   */
  taxCategory?: MintLineTaxCategory;
}

/**
 * The class the club's Xero chart of accounts gives an account code, or null
 * when the chart does not list the code or does not say (`chartAccountClass`).
 */
export type MintLineAccountClassOf = (accountCode: string) => XeroAccountClass | null;

/**
 * The account code whose chart class decides a minted line's tax (#5917), or
 * null when no class is asked: the share is not goodwill, or its line names no
 * account (an item carries it). A goodwill share is asked whichever mapping
 * supplied its account, its own or the Hut Fee Refunds one it falls back to,
 * because the line lands on that account either way.
 */
export function mintLineAccountToClassify(
  mappingKey: AccountMappingKey,
  mapping: ResolvedAccountMappingWithFallback,
): string | null {
  if (mappingKey !== "goodwillWriteOffs") return null;
  return hutFeeMappingLineCodes(mapping).accountCode ?? null;
}

/**
 * Apply the pre-#2717 line-coding rule to one resolved mapping, through the
 * shared `hutFeeMappingLineCodes` (#5703): the default hut-fee account is left
 * OFF the line when an item code carries the account and the club never chose
 * a code of its own, so Xero takes the account from the item exactly as it did
 * before. `mappingKey` is the mapping the share ASKED for, not the one that
 * answered (`mapping.sourceKey`).
 *
 * THE EXEMPT LINE (#4988; owner decisions of 17 Nov 2026, `INV-PAY-162`). A
 * share is in the Exempt tax category when, and only when, the Opening Credits
 * mapping ITSELF supplied its account: the club set that mapping, so the line
 * is the spent opening credit coded to the club's liability account. While the
 * mapping is unset the share resolves through its `hutFeeRefunds` fallback
 * (`sourceKey` is then `hutFeeRefunds`), carries no category, and is coded and
 * taxed exactly as it was before the mapping existed. No other key is ever the
 * source of an Exempt line.
 *
 * THE GOODWILL LINE ON AN EXPENSE ACCOUNT (#5917; owner, 20 Dec 2026). Xero
 * refuses a sales-tax-on-income rate on an expense account, so a goodwill share
 * whose account the club's chart classes as EXPENSE carries the Sales tax on
 * expenses category (`INV-CONFIG-008`). `accountClassOf` is the chart's answer
 * (`mintLineAccountToClassify` names the code it is asked of), or null when
 * the note carries no tax at all (an unregistered period), where the class
 * decides nothing and is not asked. A code the chart cannot class is refused
 * here: the send fails and is retried, and the line is never sent under the
 * income code on a guess. Any other class (revenue, say) leaves the line as it
 * always was.
 */
export function codeMintLine(
  mappingKey: AccountMappingKey,
  mapping: ResolvedAccountMappingWithFallback,
  amountCents: number,
  accountClassOf: MintLineAccountClassOf | null,
): MintLineCoding {
  const coding: MintLineCoding = { amountCents, ...hutFeeMappingLineCodes(mapping) };
  if (mapping.sourceKey === OPENING_CREDITS_MAPPING_KEY) {
    coding.taxCategory = "EXEMPT";
    return coding;
  }
  const accountCode = mintLineAccountToClassify(mappingKey, mapping);
  if (accountCode === null || accountClassOf === null) return coding;
  const accountClass = accountClassOf(accountCode);
  if (accountClass === null) {
    throw new Error(
      `${MAPPING_LABELS.goodwillWriteOffs}: the club's Xero chart of accounts does not list account ${accountCode} with a class, so whether the goodwill line is income or an expense, and so its tax, cannot be decided. Nothing was sent; check the account mapping on the Xero setup screen.`,
    );
  }
  if (accountClass === "EXPENSE") coding.taxCategory = "SALES_TAX_ON_EXPENSES";
  return coding;
}

/**
 * Turn the coded shares into the note's line items, merging any two whose
 * coding is identical. That merge is what makes an unset `goodwillWriteOffs` or
 * `openingCredits` a no-op: each share resolves to the hut-fee-refund mapping
 * and collapses back into the single line an upgrading club has always had.
 *
 * The tax category is part of the coding (#4988, #5917): lines in different
 * categories are never folded together, even where they name the same
 * account, because the merged line could carry only one of the tax types.
 */
export function mintLineItems(
  codings: readonly MintLineCoding[],
  description: string,
  /** The note's tax treatment (#4632), resolved from its anchor by the caller. */
  taxRendering: XeroTaxRendering,
  /**
   * Each non-income category's tax field (#4988, #5917), from
   * `resolveXeroCategoryLineTax` for the same anchor. The sender resolves only
   * the categories its codings carry, and before any provider write.
   */
  categoryTaxes: MintLineCategoryTaxes = {},
): LineItem[] {
  const merged: MintLineCoding[] = [];
  for (const coding of codings) {
    const existing = merged.find(
      (candidate) =>
        candidate.accountCode === coding.accountCode &&
        candidate.itemCode === coding.itemCode &&
        candidate.taxCategory === coding.taxCategory,
    );
    if (existing) {
      existing.amountCents += coding.amountCents;
    } else {
      merged.push({ ...coding });
    }
  }
  return merged.map((coding) => {
    const lineItem: LineItem = {
      description,
      quantity: 1,
      unitAmount: coding.amountCents / 100,
      ...mintLineTax(coding, taxRendering, categoryTaxes),
    };
    if (coding.itemCode) {
      lineItem.itemCode = coding.itemCode;
    }
    if (coding.accountCode) {
      lineItem.accountCode = coding.accountCode;
    }
    return lineItem;
  });
}

/**
 * The tax field one minted line spreads in. An income line takes the note's
 * treatment, exactly as before #4988. A line in another category takes the
 * field its sender resolved for that category; one that was never resolved is
 * refused here rather than sent under the income code.
 */
function mintLineTax(
  coding: MintLineCoding,
  taxRendering: XeroTaxRendering,
  categoryTaxes: MintLineCategoryTaxes,
): { taxType?: string } {
  if (coding.taxCategory === undefined) return xeroLineTax(taxRendering);
  const resolved = categoryTaxes[coding.taxCategory];
  if (resolved === undefined) {
    throw new Error(
      `A minted line in the ${xeroTaxCategoryLabel(coding.taxCategory)} tax category was given no resolved tax; it is never sent under the income code.`,
    );
  }
  return resolved;
}

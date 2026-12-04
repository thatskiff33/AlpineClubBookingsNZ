/**
 * WHICH ACCOUNT A HUT-FEE LINE NAMES - the item-and-account rule, in one place
 * (#5703, `INV-SSOT`). Xero takes a line's account from its item unless the
 * line names one, so the default hut-fee account is left OFF a line that
 * carries an item code, unless the club chose that code itself.
 *
 * Pure and free of Prisma, so a policy module that must stay so (the
 * applied-credit mint, `xero-applied-credit-mint-accounts.ts`) applies the same
 * rule rather than a copy. The item-code precedence that feeds it lives in
 * `xero-hut-fee-line-codes.ts`.
 */
import type { LineItem } from "xero-node";
import { DEFAULT_HUT_FEE_ACCOUNT_CODE } from "@/lib/xero-account-mapping-keys";

/** Xero uses the item's account unless the line overrides it. */
export function applyHutFeeLineCodes(
  lineItem: LineItem,
  codes: {
    itemCode: string | null | undefined;
    accountCode: string;
    accountCodeExplicitlyConfigured: boolean;
  },
): LineItem {
  if (codes.itemCode) {
    lineItem.itemCode = codes.itemCode;
  }
  if (!codes.itemCode || codes.accountCode !== DEFAULT_HUT_FEE_ACCOUNT_CODE || codes.accountCodeExplicitlyConfigured) {
    lineItem.accountCode = codes.accountCode;
  }
  return lineItem;
}

export type MappingLineCodes = { itemCode?: string | null; code?: string | null; codeExplicitlyConfigured: boolean };

/**
 * The codes for a line coded straight from one resolved mapping: its item
 * code, and its account or the default hut-fee account under the rule in
 * `applyHutFeeLineCodes` (#5703). The refund and account-credit notes, the
 * applied-credit mint, the change-fee and price-adjustment lines and the kept
 * late-capture invoice all code a line this way.
 */
export function hutFeeMappingLineCodes(mapping: MappingLineCodes): Pick<LineItem, "itemCode" | "accountCode"> {
  return applyHutFeeLineCodes({}, {
    itemCode: mapping.itemCode,
    accountCode: mapping.code ?? DEFAULT_HUT_FEE_ACCOUNT_CODE,
    accountCodeExplicitlyConfigured: mapping.codeExplicitlyConfigured,
  });
}

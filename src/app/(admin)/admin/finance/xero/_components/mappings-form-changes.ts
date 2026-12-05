/**
 * Whether the Account Mappings form differs from what was last saved (#5735).
 *
 * The section's Save is dirty-gated (docs/ARCHITECTURE.md, "Admin/member
 * layer"): an unchanged form sends nothing, so no audit row says the mappings
 * were updated when they were not. The form holds three saved parts, each sent
 * by its own route, so each part's comparison is kept apart: a save sends only
 * the parts that changed. A missing entry and a `null` code are the same
 * "not set".
 */

import { hutFeeGridChanged } from "./hut-fee-grid";
import type { AccountMappings, EntranceFeeMap, HutFeeMap } from "./types";

function keysOf(...maps: ReadonlyArray<object>): Set<string> {
  return new Set(maps.flatMap((map) => Object.keys(map)));
}

/** The account codes and the credit-note item codes, both sent by the account-mappings route. */
export function accountMappingsChanged(saved: AccountMappings, current: AccountMappings): boolean {
  const savedRows: Record<string, AccountMappings[keyof AccountMappings] | undefined> = saved;
  const currentRows: Record<string, AccountMappings[keyof AccountMappings] | undefined> = current;
  return [...keysOf(saved, current)].some(
    (key) =>
      (savedRows[key]?.code ?? null) !== (currentRows[key]?.code ?? null) ||
      (savedRows[key]?.itemCode ?? null) !== (currentRows[key]?.itemCode ?? null),
  );
}

/** The joining-fee item codes. */
export function joiningFeeCodesChanged(saved: EntranceFeeMap, current: EntranceFeeMap): boolean {
  return [...keysOf(saved, current)].some(
    (key) => (saved[key]?.itemCode ?? null) !== (current[key]?.itemCode ?? null),
  );
}

/** Each part of the form beside its last saved copy. */
interface MappingsFormSnapshot {
  accounts: { saved: AccountMappings; current: AccountMappings };
  hutFees: { saved: HutFeeMap; current: HutFeeMap };
  joiningFees: { saved: EntranceFeeMap; current: EntranceFeeMap };
}

/**
 * Which route a save needs: the account-mappings route for the account and
 * credit-note codes, the item-code route for the hut-fee grid and joining fees.
 */
export function mappingsFormChanges({ accounts, hutFees, joiningFees }: MappingsFormSnapshot): {
  accounts: boolean;
  itemCodes: boolean;
} {
  return {
    accounts: accountMappingsChanged(accounts.saved, accounts.current),
    itemCodes:
      hutFeeGridChanged(hutFees.saved, hutFees.current) ||
      joiningFeeCodesChanged(joiningFees.saved, joiningFees.current),
  };
}

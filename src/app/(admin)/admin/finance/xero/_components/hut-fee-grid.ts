/**
 * Pure helpers for the admin hut-fee Xero item-code grid (#1930, E4).
 *
 * Hut-fee item codes are keyed `${membershipTypeId}_${seasonType}_${ageTier|FLAT}`,
 * mirroring the membership-type-keyed rate rows: rows = rate-bearing membership
 * types, columns = age tiers (or a single FLAT cell when the type prices from a
 * flat all-ages rate). Kept out of the React component so the grid model is
 * unit-testable.
 */

import { selectTypesRequiringHutRates } from "@/lib/membership-type-rate-coverage";
// The cell key, its season types and its FLAT cell have one home, shared with
// the mappings route and the invoice resolver (INV-SSOT).
import {
  FLAT_KEY,
  SEASON_TYPES,
  hutFeeCellKey,
  parseHutFeeKey,
} from "@/lib/xero-hut-fee-cell-key";
import type { HutFeeMap, HutFeeSaveBody } from "./types";

export interface HutFeeRateType {
  id: string;
  key: string;
  name: string;
  bookingBehavior: "MEMBER_RATE" | "NON_MEMBER_RATE" | "BLOCK_BOOKING";
  ageGroupsApply: boolean;
}

/**
 * Rate-bearing membership types shown as grid rows: every active MEMBER_RATE
 * type plus the built-in NON_MEMBER type (the non-member rate holder). Other
 * NON_MEMBER_RATE and BLOCK_BOOKING types carry zero own hut-fee rows — the
 * D2 invariant, `INV-MOD-007` — and are not shown. The rule itself is asked in
 * one place (#2933).
 */
export function filterHutFeeRateTypes<
  T extends { isActive: boolean; key: string; bookingBehavior: string },
>(types: T[]): T[] {
  return selectTypesRequiringHutRates(types);
}

/** The tier cells one type's row carries: each age tier, or the single FLAT cell. */
export function hutFeeCellsForType(
  type: Pick<HutFeeRateType, "ageGroupsApply">,
  tiers: readonly string[],
): Array<string | typeof FLAT_KEY> {
  return type.ageGroupsApply ? [...tiers] : [FLAT_KEY];
}

/** Every cell key across the grid (used by "copy first item to all"). */
export function allHutFeeCellKeys(
  types: ReadonlyArray<Pick<HutFeeRateType, "id" | "ageGroupsApply">>,
  tiers: readonly string[],
): string[] {
  const keys: string[] = [];
  for (const type of types) {
    for (const season of SEASON_TYPES) {
      for (const cell of hutFeeCellsForType(type, tiers)) {
        keys.push(hutFeeCellKey(type.id, season, cell));
      }
    }
  }
  return keys;
}

/**
 * The stored mappings the grid can show: those of the given rate types. A cell
 * of any other type (one deleted since, #5628) is left out of the form, so a
 * save never sends back a cell the officer cannot see.
 */
export function hutFeeMappingsForTypes(
  mappings: HutFeeMap = {},
  types: ReadonlyArray<Pick<HutFeeRateType, "id">>,
): HutFeeMap {
  const typeIds = new Set(types.map((type) => type.id));
  return Object.fromEntries(
    Object.entries(mappings).filter(([key]) => {
      const typeId = parseHutFeeKey(key)?.membershipTypeId;
      return typeId !== undefined && typeIds.has(typeId);
    }),
  );
}

/**
 * The `hutFees` body a save sends (#5707): every cell the grid holds, and an
 * explicit `null` for each cell that was saved and is now unset, which the
 * route deletes. The route leaves a cell the body does not name untouched, so
 * a cleared cell that was simply left out came back on reload. "Clear all"
 * therefore sends `null` for every saved cell.
 */
export function hutFeeSaveBody(saved: HutFeeMap, current: HutFeeMap): HutFeeSaveBody {
  const body: HutFeeSaveBody = { ...current };
  for (const key of Object.keys(saved)) {
    if (!Object.hasOwn(current, key)) body[key] = null;
  }
  return body;
}

/**
 * How many saved cells a save would delete that the grid has no column for
 * (#5707): an all-ages code on a type that now prices by age group, or a code
 * for an age group no longer used. Only "Clear all" unsets one, so the form
 * says how many before the save. Counted from the save body itself, so the
 * notice and the request cannot disagree.
 */
export function hiddenHutFeeClearCount(
  saved: HutFeeMap,
  current: HutFeeMap,
  types: ReadonlyArray<Pick<HutFeeRateType, "id" | "ageGroupsApply">>,
  tiers: readonly string[],
): number {
  const shown = new Set(allHutFeeCellKeys(types, tiers));
  return Object.entries(hutFeeSaveBody(saved, current)).filter(([key, value]) => value === null && !shown.has(key)).length;
}

/**
 * Whether a save would change any stored hut-fee cell (#5735): some entry of
 * the save body differs from what was saved. Read off the save body itself, as
 * the hidden-clear count is, so "is there anything to save" and "what a save
 * sends" cannot disagree (INV-SSOT).
 */
export function hutFeeGridChanged(saved: HutFeeMap, current: HutFeeMap): boolean {
  return Object.entries(hutFeeSaveBody(saved, current)).some(
    ([key, value]) => (value?.itemCode ?? null) !== (saved[key]?.itemCode ?? null),
  );
}

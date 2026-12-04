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
import { FLAT_KEY, SEASON_TYPES, formatHutFeeKey, parseHutFeeKey } from "@/lib/xero-hut-fee-cell-key";
import type { HutFeeMap } from "./types";

// The key format and its parts have one home, shared with the mappings route.
export const HUT_FEE_FLAT_KEY = FLAT_KEY;
export const HUT_FEE_SEASON_TYPES = SEASON_TYPES;

export type HutFeeSeasonType = (typeof HUT_FEE_SEASON_TYPES)[number];

export interface HutFeeRateType {
  id: string;
  key: string;
  name: string;
  bookingBehavior: "MEMBER_RATE" | "NON_MEMBER_RATE" | "BLOCK_BOOKING";
  ageGroupsApply: boolean;
}

/** Composite cell key: `${membershipTypeId}_${seasonType}_${ageTier|FLAT}`. */
export function hutFeeCellKey(
  membershipTypeId: string,
  seasonType: HutFeeSeasonType,
  ageTier: string | typeof HUT_FEE_FLAT_KEY,
): string {
  return formatHutFeeKey(membershipTypeId, seasonType, ageTier);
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
): Array<string | typeof HUT_FEE_FLAT_KEY> {
  return type.ageGroupsApply ? [...tiers] : [HUT_FEE_FLAT_KEY];
}

/** Every cell key across the grid (used by "copy first item to all"). */
export function allHutFeeCellKeys(
  types: ReadonlyArray<Pick<HutFeeRateType, "id" | "ageGroupsApply">>,
  tiers: readonly string[],
): string[] {
  const keys: string[] = [];
  for (const type of types) {
    for (const season of HUT_FEE_SEASON_TYPES) {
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

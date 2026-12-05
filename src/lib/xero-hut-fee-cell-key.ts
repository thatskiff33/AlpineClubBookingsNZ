/**
 * The hut-fee item-code cell key the admin mappings route and form exchange
 * (#1930, E4): `${membershipTypeId}_${seasonType}_${ageTier|FLAT}`. No database
 * import, so the client grid parses a key the same way the route does.
 */

export const AGE_TIERS = ["INFANT", "CHILD", "YOUTH", "ADULT"] as const;
export const SEASON_TYPES = ["WINTER", "SUMMER"] as const;
export const FLAT_KEY = "FLAT";

type AgeTierValue = (typeof AGE_TIERS)[number];
export type HutFeeSeasonType = (typeof SEASON_TYPES)[number];
type SeasonTypeValue = HutFeeSeasonType;

// One parsed hut-fee composite key (#1930, E4):
// `${membershipTypeId}_${seasonType}_${ageTier|FLAT}`. `ageTier` null = the
// flat (all-ages) cell of an ageGroupsApply=false membership type.
export interface HutFeeKeyParts {
  membershipTypeId: string;
  seasonType: SeasonTypeValue;
  ageTier: AgeTierValue | null;
}

/**
 * Parse a hut-fee composite key. Returns null for malformed keys — including
 * the retired `${ageTier}_${seasonType}_${isMember}` shape, which the mappings
 * route no longer reads or writes. The `isMember` column itself was dropped by the
 * #2130 STEP 2 contract migration
 * (20260721130000_contract_drop_ismember_and_agetier_xero_columns), so nothing
 * can write that shape any more; parsing it still returns null so an old
 * client or a hand-crafted key fails cleanly rather than half-matching.
 */
export function parseHutFeeKey(compositeKey: string): HutFeeKeyParts | null {
  const parts = compositeKey.split("_");
  if (parts.length !== 3) return null;
  const [membershipTypeId, seasonTypeStr, tierStr] = parts;
  if (!membershipTypeId) return null;
  if (!SEASON_TYPES.includes(seasonTypeStr as SeasonTypeValue)) return null;
  if (tierStr !== FLAT_KEY && !AGE_TIERS.includes(tierStr as AgeTierValue)) {
    return null;
  }
  return {
    membershipTypeId,
    seasonType: seasonTypeStr as SeasonTypeValue,
    ageTier: tierStr === FLAT_KEY ? null : (tierStr as AgeTierValue),
  };
}

/**
 * Build a hut-fee cell key: the one builder the grid, the mappings route and
 * the invoice resolver share, and the shape `parseHutFeeKey` reads back.
 * `ageTier` null (or `FLAT_KEY`) is the flat all-ages cell.
 */
export function hutFeeCellKey(
  membershipTypeId: string,
  seasonType: string,
  ageTier: string | null,
): string {
  return `${membershipTypeId}_${seasonType}_${ageTier ?? FLAT_KEY}`;
}

/**
 * The stored Xero item-code mappings in the shape the admin mappings route
 * reads and writes (#1930, E4): hut-fee cells keyed
 * `${membershipTypeId}_${seasonType}_${ageTier|FLAT}`, and joining-fee rows by
 * category. Hut-fee cells of a membership type that no longer exists are kept
 * out of the form (#5628).
 */
import { prisma } from "@/lib/prisma";

export const AGE_TIERS = ["INFANT", "CHILD", "YOUTH", "ADULT"] as const;
const SEASON_TYPES = ["WINTER", "SUMMER"] as const;
export const FLAT_KEY = "FLAT";

type AgeTierValue = (typeof AGE_TIERS)[number];
type SeasonTypeValue = (typeof SEASON_TYPES)[number];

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

type ItemCodeMappingRow = {
  category: string;
  ageTier: string | null;
  seasonType: string | null;
  membershipTypeId: string | null;
  entranceFeeCategory: string | null;
  itemCode: string | null;
  amountCents: number | null;
};

// Blue/green runtime-prep (#2130): name ONLY the columns buildResponseBody
// reads so the deployed client stops SELECTing XeroItemCodeMapping.isMember
// before the #2130 contract migration drops that legacy key column. Matches
// ItemCodeMappingRow field-for-field, so the serialised response is unchanged.
const ITEM_CODE_MAPPING_SELECT = {
  category: true,
  ageTier: true,
  seasonType: true,
  membershipTypeId: true,
  entranceFeeCategory: true,
  itemCode: true,
  amountCents: true,
} as const;


/**
 * Serialise DB rows into the response shape. Hut fees are keyed by membership
 * type (#1930, E4); `membershipTypeId`-less HUT_FEE rows are hidden. The #2130
 * STEP 2 contract migration deleted the last of them along with the `isMember`
 * column, but the check is kept defensively — a fork's database or an older
 * bundle can still present one.
 */
function buildResponseBody(rows: ItemCodeMappingRow[]) {
  const hutFees: Record<string, { itemCode: string }> = {};
  const entranceFees: Record<string, { itemCode: string | null; amountCents: number | null }> = {};
  for (const row of rows) {
    if (
      row.category === "HUT_FEE" &&
      row.membershipTypeId &&
      row.seasonType &&
      row.itemCode
    ) {
      const key = `${row.membershipTypeId}_${row.seasonType}_${row.ageTier ?? FLAT_KEY}`;
      hutFees[key] = { itemCode: row.itemCode };
    } else if (row.category === "JOINING_FEE" && row.entranceFeeCategory) {
      entranceFees[row.entranceFeeCategory] = {
        itemCode: row.itemCode ?? null,
        amountCents: row.amountCents,
      };
    }
  }
  return { hutFees, entranceFees };
}

/**
 * Every stored mapping in the response shape, less any hut-fee row whose
 * membership type no longer exists (#5628). Deleting or merging a type used to
 * leave its rows behind; the form then sent them back and the save refused
 * them. The foreign key added with #5628 deletes a type's rows with it,
 * so this filter matters only to a database that still holds such a row.
 */
export async function readCurrentItemCodeMappings() {
  const rows = await prisma.xeroItemCodeMapping.findMany({ select: ITEM_CODE_MAPPING_SELECT });
  const typeIds = [
    ...new Set(rows.flatMap((row) => (row.membershipTypeId ? [row.membershipTypeId] : []))),
  ];
  const types = typeIds.length
    ? await prisma.membershipType.findMany({ where: { id: { in: typeIds } }, select: { id: true } })
    : [];
  const liveTypeIds = new Set(types.map((type) => type.id));
  return buildResponseBody(
    rows.filter((row) => !row.membershipTypeId || liveTypeIds.has(row.membershipTypeId)),
  );
}

/**
 * The stored hut-fee cells of membership types that no longer exist, in the
 * response shape (#5628). The save forgives such a cell only when it repeats
 * one of these exactly: that is a deleted type's row a form sent back, not
 * something an officer typed.
 */
export async function readLeftBehindHutFeeCells(missingTypeIds: readonly string[]) {
  if (missingTypeIds.length === 0) return {};
  const rows = await prisma.xeroItemCodeMapping.findMany({
    where: { category: "HUT_FEE", membershipTypeId: { in: [...missingTypeIds] } },
    select: ITEM_CODE_MAPPING_SELECT,
  });
  return buildResponseBody(rows).hutFees;
}

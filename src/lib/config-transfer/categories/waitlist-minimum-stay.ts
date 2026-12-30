import { strFromU8, strToU8 } from "fflate";
import type { WaitlistMinimumStayBasis } from "@prisma/client";

import { ConfigTransferBundleError, type BundleEntry } from "../bundle";
import { parseCsv, serialiseCsv } from "../csv";
import type { ExportContext } from "../export-types";
import {
  changedFields,
  hashRow,
  type ApplyContext,
  type CategoryApplyResult,
  type CategoryPlanResult,
  type PlanContext,
  type PlanItem,
  type ReadDb,
} from "../import-types";
import { registerEntity } from "../registry";
import { RowValidator } from "../values";
import { bundledLodgeSlugs } from "./bundled-lodge-slugs";
import { compareOrdinal } from "@/lib/ordinal-order";
import { WAITLIST_MINIMUM_STAY_BASES } from "@/lib/waitlist-minimum-stay-bases";
import { waitlistMinimumStayScopeKey } from "@/lib/waitlist-minimum-stay-policy";

/**
 * The waitlist's minimum-stay setting (`INV-CAP-044`), carried inside the
 * `booking-policies` category.
 *
 * OPTIONAL, unlike its two neighbours: a bundle exported before the setting
 * existed has no file, so an absent file leaves the target's answers alone and
 * the preview says so. A file that is present is the complete set, as theirs
 * are: a scope it leaves out is DELETED, back to what that scope follows. A
 * blank `basis` is a lodge that follows its club.
 */

export const WAITLIST_MINIMUM_STAY_FILE =
  "booking-policies/waitlist-minimum-stay.csv";

const FIELDS = ["scope", "basis"] as const;
const ENTITY = "waitlist-minimum-stay-policy";

export const WAITLIST_MINIMUM_STAY_NOT_CARRIED_WARNING =
  `${WAITLIST_MINIMUM_STAY_FILE} is not in this bundle, so the waitlist's ` +
  "minimum-stay setting stays as it is here.";

registerEntity({
  entity: ENTITY,
  category: "booking-policies",
  // The database enforces one row per scope (unique scopeKey).
  tier: "key-strong",
  format: "csv",
  file: WAITLIST_MINIMUM_STAY_FILE,
  naturalKey: ["scope"],
  singleton: false,
  fields: [...FIELDS],
});

type Scope = "club-wide" | `lodge:${string}`;

type CurrentRow = {
  id: string;
  scopeKey: string;
  lodgeId: string | null;
  basis: WaitlistMinimumStayBasis | null;
  version: number;
};

type ParsedRow = {
  scope: Scope;
  lodgeSlug: string | null;
  data: { basis: WaitlistMinimumStayBasis | null };
};

async function loadCurrent(db: ReadDb): Promise<{
  byScope: Map<Scope, CurrentRow>;
  lodgeIdBySlug: Map<string, string>;
}> {
  const [lodges, rows] = await Promise.all([
    db.lodge.findMany({ select: { id: true, slug: true } }),
    db.waitlistMinimumStayPolicy.findMany({
      select: {
        id: true,
        scopeKey: true,
        lodgeId: true,
        basis: true,
        version: true,
      },
    }),
  ]);
  const slugById = new Map(lodges.map((lodge) => [lodge.id, lodge.slug]));
  return {
    byScope: new Map(
      rows.map((row): [Scope, CurrentRow] => [
        // The foreign key means a row's lodge is always in the list.
        row.lodgeId ? `lodge:${slugById.get(row.lodgeId)}` : "club-wide",
        row,
      ]),
    ),
    lodgeIdBySlug: new Map(lodges.map((lodge) => [lodge.slug, lodge.id])),
  };
}

function parseRows(
  bytes: Uint8Array,
  knownLodgeSlugs: ReadonlySet<string>,
  errors: string[],
): ParsedRow[] {
  let rows: Record<string, string>[];
  try {
    const csv = parseCsv(strFromU8(bytes), { strictColumnCount: true });
    if (csv.headers.join(",") !== FIELDS.join(",")) {
      errors.push(
        `${WAITLIST_MINIMUM_STAY_FILE}: header must be exactly ${FIELDS.join(",")}`,
      );
      return [];
    }
    rows = csv.rows;
  } catch (error) {
    errors.push(
      `${WAITLIST_MINIMUM_STAY_FILE}: ${error instanceof Error ? error.message : "invalid CSV"}`,
    );
    return [];
  }

  const seen = new Set<Scope>();
  const parsed: ParsedRow[] = [];
  rows.forEach((raw, index) => {
    const at = `${WAITLIST_MINIMUM_STAY_FILE} row ${index + 2}`;
    const before = errors.length;
    const v = new RowValidator(WAITLIST_MINIMUM_STAY_FILE, index, errors);
    const scopeCell = v.required("scope", raw.scope);
    const basis = v.enumOrNull(
      "basis",
      "WaitlistMinimumStayBasis",
      raw.basis,
    ) as WaitlistMinimumStayBasis | null;

    const lodgeSlug =
      scopeCell.startsWith("lodge:") && scopeCell.length > 6
        ? scopeCell.slice(6)
        : null;
    if (lodgeSlug === null && scopeCell !== "club-wide") {
      errors.push(`${at}: scope — expected "club-wide" or "lodge:<slug>"`);
    }
    if (lodgeSlug !== null && !knownLodgeSlugs.has(lodgeSlug)) {
      errors.push(
        `${at}: scope — lodge slug "${lodgeSlug}" does not exist in the target or selected lodge-config bundle`,
      );
    }
    // The database CHECK refuses this too; here it is a sentence in the preview.
    if (scopeCell === "club-wide" && v.ok && basis === null) {
      errors.push(
        `${at}: basis — the club-wide scope has nothing above it to follow; use ${WAITLIST_MINIMUM_STAY_BASES.join(" or ")}`,
      );
    }
    const scope: Scope = lodgeSlug === null ? "club-wide" : `lodge:${lodgeSlug}`;
    if (seen.has(scope)) {
      errors.push(`${WAITLIST_MINIMUM_STAY_FILE}: duplicate row for ${scope}`);
    }
    seen.add(scope);
    if (errors.length === before) {
      parsed.push({ scope, lodgeSlug, data: { basis } });
    }
  });
  return parsed.sort((a, b) => compareOrdinal(a.scope, b.scope));
}

export async function exportWaitlistMinimumStay(
  ctx: ExportContext,
): Promise<BundleEntry> {
  const { byScope } = await loadCurrent(ctx.db);
  const rows = [...byScope]
    .sort(([a], [b]) => compareOrdinal(a, b))
    .map(([scope, row]) => ({ scope, basis: row.basis ?? "" }));
  // Always emitted, header-only for a club that never answered: this source DOES
  // carry the setting, and its answer is the built-in one.
  return {
    path: WAITLIST_MINIMUM_STAY_FILE,
    category: "booking-policies",
    rowCount: rows.length,
    bytes: strToU8(serialiseCsv([...FIELDS], rows)),
  };
}

export async function planWaitlistMinimumStay(
  ctx: PlanContext,
): Promise<CategoryPlanResult> {
  const items: PlanItem[] = [];
  const errors: string[] = [];
  const bytes = ctx.files.get(WAITLIST_MINIMUM_STAY_FILE);
  if (!bytes) {
    return {
      items,
      warnings: [WAITLIST_MINIMUM_STAY_NOT_CARRIED_WARNING],
      errors,
      fingerprintParts: [],
    };
  }

  const current = await loadCurrent(ctx.db);
  const parsed = parseRows(
    bytes,
    new Set([...current.lodgeIdBySlug.keys(), ...bundledLodgeSlugs(ctx)]),
    errors,
  );
  // A malformed file must never read as an intentional clear.
  if (errors.length > 0) {
    return { items, warnings: [], errors, fingerprintParts: [] };
  }

  const fingerprintParts = [...current.byScope.values()]
    .sort((a, b) => compareOrdinal(a.id, b.id))
    .map(
      (row) =>
        `${ENTITY}:${row.id}:${row.version}:${hashRow(["basis", "scopeKey", "lodgeId"], row)}`,
    );
  for (const row of parsed) {
    const lodgeId = row.lodgeSlug
      ? (current.lodgeIdBySlug.get(row.lodgeSlug) ?? "pending")
      : "club";
    fingerprintParts.push(`${ENTITY}-lodge:${row.scope}:${lodgeId}`);
    const existing = current.byScope.get(row.scope) ?? null;
    const changed = changedFields(row.data, existing);
    items.push({
      entity: ENTITY,
      key: row.scope,
      action: existing ? (changed.length ? "update" : "unchanged") : "create",
      changedFields: changed.length ? changed : undefined,
    });
  }
  const carried = new Set(parsed.map((row) => row.scope));
  for (const scope of current.byScope.keys()) {
    if (!carried.has(scope)) {
      items.push({ entity: ENTITY, key: scope, action: "delete" });
    }
  }
  return { items, warnings: [], errors, fingerprintParts };
}

/** Runs under the `minimum-stay-policy-set` lock the category's apply takes. */
export async function applyWaitlistMinimumStay(
  ctx: ApplyContext,
  result: CategoryApplyResult,
): Promise<void> {
  const bytes = ctx.files.get(WAITLIST_MINIMUM_STAY_FILE);
  if (!bytes) return;
  const current = await loadCurrent(ctx.tx);
  const errors: string[] = [];
  const parsed = parseRows(
    bytes,
    new Set(current.lodgeIdBySlug.keys()),
    errors,
  );
  const [firstError] = errors;
  if (firstError !== undefined) throw new ConfigTransferBundleError(firstError);

  for (const row of parsed) {
    const existing = current.byScope.get(row.scope);
    const lodgeId = row.lodgeSlug
      ? (current.lodgeIdBySlug.get(row.lodgeSlug) ?? null)
      : null;
    if (!existing) {
      await ctx.tx.waitlistMinimumStayPolicy.create({
        data: {
          scopeKey: waitlistMinimumStayScopeKey(lodgeId),
          lodgeId,
          version: 1,
          ...row.data,
        },
        select: { id: true },
      });
      result.created += 1;
      continue;
    }
    if (changedFields(row.data, existing).length === 0) {
      result.unchanged += 1;
      continue;
    }
    const updated = await ctx.tx.waitlistMinimumStayPolicy.updateMany({
      where: { id: existing.id, version: existing.version },
      data: { ...row.data, version: existing.version + 1 },
    });
    if (updated.count !== 1) {
      throw new Error(`The waitlist setting for ${row.scope} changed during import`);
    }
    result.updated += 1;
  }

  const carried = new Set(parsed.map((row) => row.scope));
  for (const [scope, existing] of current.byScope) {
    if (carried.has(scope)) continue;
    const deleted = await ctx.tx.waitlistMinimumStayPolicy.deleteMany({
      where: { id: existing.id, version: existing.version },
    });
    if (deleted.count !== 1) {
      throw new Error(`The waitlist setting for ${scope} changed during import`);
    }
    result.deleted += 1;
  }
}

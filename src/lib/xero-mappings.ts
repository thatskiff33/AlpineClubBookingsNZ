/**
 * Xero Reference Mappings
 *
 * Resolves Xero account codes and item codes from configured DB tables, with
 * legacy fallbacks. Also categorises entrance fees and produces stable
 * idempotency keys for entrance-fee invoices.
 */

import { EntranceFeeCategory, type AgeTier, type Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { buildXeroIdempotencyKey } from "@/lib/xero-sync";
import { getEffectiveJoiningFee } from "@/lib/authoritative-fees";
import { clubToday, dateOnlyInstantOf } from "@/lib/club-time";
import { lodgeNullTolerantScope } from "@/lib/lodges";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { hutFeeCellKey } from "@/lib/xero-hut-fee-cell-key";
import {
  JOINING_FEE_EXEMPT_MESSAGE,
  resolveMemberJoiningFeeClassification,
} from "@/lib/joining-fee";
import {
  ACCOUNT_MAPPING_DEFAULTS,
  isCodeExplicitlyConfigured,
  resolveAccountMappingSource,
  resolveMappingCode,
  type AccountMappingKey,
} from "@/lib/xero-account-mapping-keys";

export interface EntranceFeeContext {
  category: EntranceFeeCategory;
  feeMapping: {
    itemCode: string | null;
    amountCents: number | null;
  };
  description?: string | null;
  /**
   * Organisations/schools (the NOT_APPLICABLE age tier) are exempt from
   * joining fees — owner decision, 2026-07-07 (#1440 follow-up). Both
   * invoice paths skip (never bill) when this is set, even when an explicit
   * amount override is supplied.
   */
  exempt?: boolean;
  /**
   * The resolved membership type x age tier the amount was keyed by (#1931,
   * E5). Carried for correlation-key derivation and diagnostics; absent on the
   * exempt/unresolved paths.
   */
  membershipTypeId?: string | null;
  ageTier?: AgeTier | null;
}

// Re-exported under the legacy name for importers not yet swept to the new
// symbol; the message copy now says "joining fees".
export const ENTRANCE_FEE_EXEMPT_MESSAGE = JOINING_FEE_EXEMPT_MESSAGE;

export type ResolvedAccountMapping = {
  code: string | null;
  itemCode: string | null;
  codeExplicitlyConfigured: boolean;
};

// `isCodeExplicitlyConfigured` lives in the pure registry module (#2717) so the
// admin picker can call it too, and is re-exported here because the resolver is
// where every server caller already looks for it.
export { isCodeExplicitlyConfigured } from "@/lib/xero-account-mapping-keys";

/** A stored mapping row, or what a save or an import would leave stored. */
type AccountMappingRow = { code: string | null; itemCode?: string | null };

/**
 * What `getResolvedAccountMapping` answers for a row already read: the one rule,
 * so a writer judging the rows a save would leave (#5917) codes exactly as the
 * senders will. Blank is not a choice (#2717): a row stored with an empty code
 * falls back exactly as an unset one does, rather than sending an empty
 * accountCode to Xero for the outbox to retry on for ever.
 */
function resolvedAccountMappingOfRow(key: string, row: AccountMappingRow | null | undefined): ResolvedAccountMapping {
  return {
    code: resolveMappingCode(key, row?.code),
    itemCode: row?.itemCode ?? null,
    codeExplicitlyConfigured: isCodeExplicitlyConfigured(row),
  };
}

export async function getResolvedAccountMapping(
  key: string,
  store: Prisma.TransactionClient | typeof prisma = prisma,
  /** #4988: a caller for whom "unset" and "could not be read" must not look alike asks for the throw. */
  options: { throwOnReadError?: boolean } = {},
): Promise<ResolvedAccountMapping> {
  try {
    const mapping = await store.xeroAccountMapping.findUnique({
      where: { key },
      select: { code: true, itemCode: true },
    });
    return resolvedAccountMappingOfRow(key, mapping);
  } catch (error) {
    if (options.throwOnReadError) throw error;
    return {
      code: ACCOUNT_MAPPING_DEFAULTS[key] ?? null,
      itemCode: null,
      codeExplicitlyConfigured: false,
    };
  }
}

export type ResolvedAccountMappingWithFallback = ResolvedAccountMapping & {
  /**
   * The key whose mapping actually supplied `code` and `itemCode`: the
   * requested key when the club configured it, otherwise its registered
   * fallback (`INV-INT-021`).
   */
  sourceKey: AccountMappingKey;
  /** True when the requested key is unset and its fallback is in force. */
  usingFallback: boolean;
};

/**
 * Resolve a mapping key honouring its registered fallback (#2717,
 * `INV-INT-021`).
 *
 * While a key with a fallback is unset this returns the FALLBACK key's
 * resolution verbatim — code, item code and `codeExplicitlyConfigured` alike —
 * so a club that upgrades into a new mapping key and does nothing keeps posting
 * exactly where it posted before. `codeExplicitlyConfigured` therefore
 * describes whichever mapping is in force, which is what the line-coding rules
 * at the call sites need; `usingFallback` is the separate fact the setup screen
 * needs, and it is derived from the REQUESTED key's own flag.
 *
 * A key with no registered fallback resolves exactly as
 * `getResolvedAccountMapping` does.
 */
export async function getResolvedAccountMappingWithFallback(
  key: AccountMappingKey,
  store: Prisma.TransactionClient | typeof prisma = prisma,
  /**
   * Applies to the requested key's read AND its fallback's (#5917): a caller
   * that cannot afford a guessed account (a category-carrying line) must not
   * get the fallback's application default when the fallback's own read fails.
   */
  options: { throwOnReadError?: boolean } = {},
): Promise<ResolvedAccountMappingWithFallback> {
  const requested = await getResolvedAccountMapping(key, store, options);
  const { sourceKey, usingFallback } = resolveAccountMappingSource(
    key,
    requested.codeExplicitlyConfigured,
  );
  if (!usingFallback) return { ...requested, sourceKey, usingFallback: false };
  const fallback = await getResolvedAccountMapping(sourceKey, store, options);
  return { ...fallback, sourceKey, usingFallback: true };
}

/**
 * `getResolvedAccountMappingWithFallback` over rows already read (#5917): the
 * mapping save, the configuration import and the tax category clear judge the
 * account a goodwill line WOULD name once their write lands, by the senders'
 * own rule. Pure; a key absent from `rows` reads as unset.
 */
export function resolveAccountMappingFromRows(
  key: AccountMappingKey,
  rows: readonly (AccountMappingRow & { key: string })[],
): ResolvedAccountMappingWithFallback {
  const rowOf = (wanted: string) => rows.find((row) => row.key === wanted);
  const requested = resolvedAccountMappingOfRow(key, rowOf(key));
  const { sourceKey, usingFallback } = resolveAccountMappingSource(key, requested.codeExplicitlyConfigured);
  if (!usingFallback) return { ...requested, sourceKey, usingFallback: false };
  return { ...resolvedAccountMappingOfRow(sourceKey, rowOf(sourceKey)), sourceKey, usingFallback: true };
}

/**
 * Read a Xero account code from the DB, falling back to the hard-coded default.
 * Returns null for unconfigured optional mappings (e.g. stripeFees).
 */
export async function getAccountMapping(key: string): Promise<string | null> {
  const mapping = await getResolvedAccountMapping(key);
  return mapping.code;
}

/**
 * Get the Xero Item Code for a given mapping key.
 * Returns null if not configured.
 */
async function getItemCodeMapping(key: string): Promise<string | null> {
  const mapping = await getResolvedAccountMapping(key);
  return mapping.itemCode;
}

type MappingStore = Prisma.TransactionClient | typeof prisma;

/** What one fee schedule's components stamp on their invoice lines. */
type FeeScheduleCodes = { accountCodes: string[]; itemCodes: string[] };

/** Which of a fee schedule's components carry a code of their own, and the two columns that hold it. */
const FEE_SCHEDULE_CODES = {
  where: { OR: [{ xeroItemCode: { not: null } }, { xeroAccountCode: { not: null } }] },
  select: { xeroItemCode: true, xeroAccountCode: true },
  distinct: ["xeroItemCode", "xeroAccountCode"],
} satisfies Prisma.MembershipAnnualFeeComponentFindManyArgs & Prisma.SubscriptionCategoryFeeComponentFindManyArgs;

/**
 * The two fee schedules billing can charge from: the membership type's, and the
 * independent subscription category's. Every historical fee row contributes, as
 * prior seasons were billed under retired ones. Each read throws on failure, and
 * the caller decides what that means.
 */
const FEE_SCHEDULE_ROWS = [
  (store: MappingStore) => store.membershipAnnualFeeComponent.findMany(FEE_SCHEDULE_CODES),
  (store: MappingStore) => store.subscriptionCategoryFeeComponent.findMany(FEE_SCHEDULE_CODES),
] as const;

async function readFeeScheduleCodes(
  rowsOf: (typeof FEE_SCHEDULE_ROWS)[number],
  store: MappingStore,
): Promise<FeeScheduleCodes> {
  const rows = await rowsOf(store);
  return {
    accountCodes: rows.flatMap((row) => row.xeroAccountCode || []),
    itemCodes: rows.flatMap((row) => row.xeroItemCode || []),
  };
}

/**
 * Every account and item code a membership fee can be invoiced with: both fee
 * schedules' own, and the `subscriptionIncome` mapping they fall back to
 * (ALP-1462). Unlike {@link getSubscriptionItemCodes} it THROWS when any of them
 * cannot be read, because its caller must not take "could not be read" for "no
 * fee uses this code".
 */
export async function getMembershipFeeCodes(
  store: MappingStore = prisma,
): Promise<{ accountCodes: ReadonlySet<string>; itemCodes: ReadonlySet<string> }> {
  const [mapping, ...schedules] = await Promise.all([
    getResolvedAccountMapping("subscriptionIncome", store, { throwOnReadError: true }),
    ...FEE_SCHEDULE_ROWS.map((rowsOf) => readFeeScheduleCodes(rowsOf, store)),
  ]);
  return {
    accountCodes: new Set([...schedules.flatMap(({ accountCodes }) => accountCodes), ...(mapping.code ? [mapping.code] : [])]),
    itemCodes: new Set([...schedules.flatMap(({ itemCodes }) => itemCodes), ...(mapping.itemCode ? [mapping.itemCode] : [])]),
  };
}

/**
 * The full set of Xero item codes that mark an invoice line as a membership
 * subscription when fee-schedule look-through is enabled (#2109). It is the
 * distinct non-null `MembershipAnnualFeeComponent.xeroItemCode` values (every
 * historical fee row contributes — prior seasons were billed under retired fee
 * rows) UNION the distinct non-null `SubscriptionCategoryFeeComponent.xeroItemCode`
 * values UNION the single configured `subscriptionIncome.itemCode`, sorted for
 * a stable preview. Closed-loop invariant: because billing stamps exactly
 * those component codes onto each invoice line — on EITHER billing axis —
 * this detection set is a superset of every code the billing pipeline can
 * stamp.
 *
 * The single `subscriptionIncome.itemCode` is always folded in so the flat
 * "fallback item code" stays in the matching set even when no fee row carries
 * an item code. Safe-fallback error style mirrors `getResolvedAccountMapping`:
 * a read failure degrades to whatever the mapping lookup could still resolve
 * rather than throwing into the caller's Xero round-trip.
 */
export async function getSubscriptionItemCodes(
  store: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<string[]> {
  const codes = new Set<string>();
  for (const rowsOf of FEE_SCHEDULE_ROWS) {
    try {
      for (const code of (await readFeeScheduleCodes(rowsOf, store)).itemCodes) codes.add(code);
    } catch {
      // Best effort, each schedule on its own: the other one, and the flat item
      // code the mapping resolves below, still take part in matching.
    }
  }
  const mapping = await getResolvedAccountMapping("subscriptionIncome", store);
  if (mapping.itemCode) codes.add(mapping.itemCode);
  return Array.from(codes).sort();
}

/**
 * The distinct non-null Xero item codes configured for NON-subscription fees —
 * hut-fee income, hut fees, joining fees, and promo codes (#2109). Used by the
 * settings preview
 * to warn when a fee-schedule subscription code also identifies one of these,
 * which would let an unpaid hut/promo invoice masquerade as a subscription in
 * the widened (union) detection set. Best-effort: a read failure yields an empty
 * set (no warning) rather than blocking the settings read.
 */
export async function getNonSubscriptionFeeItemCodes(
  store: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<string[]> {
  const codes = new Set<string>();
  try {
    const [itemCodeRows, accountMappingRows, promoRows] = await Promise.all([
      store.xeroItemCodeMapping.findMany({
        where: { itemCode: { not: null } },
        select: { itemCode: true },
        distinct: ["itemCode"],
      }),
      store.xeroAccountMapping.findMany({
        where: {
          key: {
            in: [
              "hutFeeItem",
              "hutFeeRefundItem",
              "entranceFeeItem",
              "hutFeesIncome",
            ],
          },
          itemCode: { not: null },
        },
        select: { itemCode: true },
      }),
      store.promoCode.findMany({
        where: { xeroItemCode: { not: null } },
        select: { xeroItemCode: true },
        distinct: ["xeroItemCode"],
      }),
    ]);
    for (const row of itemCodeRows) if (row.itemCode) codes.add(row.itemCode);
    for (const row of accountMappingRows)
      if (row.itemCode) codes.add(row.itemCode);
    for (const row of promoRows)
      if (row.xeroItemCode) codes.add(row.xeroItemCode);
  } catch {
    // Best-effort overlap detection only; degrade to no warning on read failure.
  }
  return Array.from(codes).sort();
}

// Resolver for hut-fee Xero item codes keyed by membership type (#1930, E4).
// `byKey` is `${membershipTypeId}_${seasonType}_${ageTier|"FLAT"}` ->
// itemCode. A guest's code is resolved from its BookingGuest.rateMembershipType
// snapshot; a NULL snapshot (pre-refactor booking) falls back
// isMember -> FULL/NON_MEMBER, which — because the backfill fanned the old
// isMember=true code to FULL and isMember=false code to NON_MEMBER — yields the
// same code the legacy `${ageTier}_${seasonType}_${isMember}` key did.
export interface HutFeeItemCodeResolver {
  byKey: Map<string, string>;
  fullTypeId: string | null;
  nonMemberTypeId: string | null;
  legacyItemCode: string | null;
  // Count of membership-type-keyed rows found, for `.size > 0`-style guards
  // that decide whether to attach any per-guest item code at all.
  size: number;
}

/**
 * The season type the hut-fee item codes are keyed on, for a stay starting on
 * `checkIn` at the booking's own lodge (#2913: lodges may run different season
 * windows, so an unscoped read could take another lodge's season and its item
 * code). One lookup for the original invoice, its update, the group-settlement
 * invoice and the itemised modification documents (#3530, `INV-SSOT`).
 */
export async function getHutFeeSeasonType(
  checkIn: Date,
  lodgeId: string,
): Promise<string | null> {
  const season = await prisma.season.findFirst({
    where: {
      startDate: { lte: checkIn },
      endDate: { gte: checkIn },
      active: true,
      ...lodgeNullTolerantScope(lodgeId),
    },
    select: { type: true },
  });
  return season?.type ?? null;
}

/**
 * Build the hut-fee item-code resolver keyed by membership type (#1930, E4).
 * Reads the membership-type-keyed HUT_FEE rows (membershipTypeId set); a truly
 * empty table falls back to the legacy flat `hutFeeItem`.
 */
export async function getHutFeeItemCodeMap(): Promise<HutFeeItemCodeResolver> {
  const byKey = new Map<string, string>();

  const [rows, builtInTypes, legacyItemCode] = await Promise.all([
    // Blue/green runtime-prep (#2130): name ONLY the columns this mapper reads.
    // This stopped the deployed client SELECTing XeroItemCodeMapping.isMember one
    // release BEFORE the #2130 STEP 2 contract migration dropped that legacy key
    // column; keep the select narrow regardless. The loop below
    // consumes exactly these four fields, so return values are unchanged.
    prisma.xeroItemCodeMapping.findMany({
      where: { category: "HUT_FEE" },
      select: {
        membershipTypeId: true,
        seasonType: true,
        ageTier: true,
        itemCode: true,
      },
    }),
    prisma.membershipType.findMany({
      where: { key: { in: ["FULL", "NON_MEMBER"] } },
      select: { id: true, key: true },
    }),
    getItemCodeMapping("hutFeeItem"),
  ]);

  for (const row of rows) {
    if (row.membershipTypeId && row.seasonType && row.itemCode) {
      byKey.set(
        hutFeeCellKey(row.membershipTypeId, row.seasonType, row.ageTier),
        row.itemCode,
      );
    }
  }

  const typeIdByKey = new Map(builtInTypes.map((t) => [t.key, t.id]));
  return {
    byKey,
    fullTypeId: typeIdByKey.get("FULL") ?? null,
    nonMemberTypeId: typeIdByKey.get("NON_MEMBER") ?? null,
    legacyItemCode: legacyItemCode ?? null,
    size: byKey.size,
  };
}

/**
 * Whether the hut-fee resolver is configured at all: it carries membership-type
 * keyed rows OR the legacy flat `hutFeeItem` code. Mirrors main's
 * `hutFeeItemCodeMap.size > 0` guard (the legacy map was pre-filled from
 * `hutFeeItem` when the keyed table was empty), so callers fall back to the
 * single `hutFeesIncome` item code exactly when main did (#1930, E4).
 */
export function isHutFeeResolverConfigured(
  resolver: HutFeeItemCodeResolver,
): boolean {
  return resolver.byKey.size > 0 || resolver.legacyItemCode != null;
}

/**
 * Resolve one guest's hut-fee Xero item code (#1930, E4). Prefers the guest's
 * rateMembershipType snapshot; a NULL snapshot falls back isMember ->
 * FULL/NON_MEMBER. Within a type, prefers the exact age-tier row then the flat
 * (FLAT) row.
 *
 * Fallback semantics are byte-identical to main's boolean-keyed map:
 *   - keyed rows exist, lookup misses -> null (the line stays account-coded;
 *     the legacy `hutFeeItem` is NOT consulted once keyed rows exist),
 *   - keyed table EMPTY (genuine legacy-only install) -> the flat `hutFeeItem`
 *     (main pre-filled every key with it),
 *   - no seasonType -> null; the caller falls back to the single
 *     `hutFeesIncome` item code (never `hutFeeItem`), matching main's
 *     `(map && seasonType) ? ... : itemCode` precedence.
 */
export function resolveHutFeeItemCode(
  resolver: HutFeeItemCodeResolver,
  guest: {
    ageTier: string;
    isMember: boolean;
    rateMembershipTypeId?: string | null;
  },
  seasonType: string | null | undefined,
): string | null {
  if (!seasonType) return null;
  if (resolver.byKey.size === 0) return resolver.legacyItemCode;
  const typeId =
    guest.rateMembershipTypeId ??
    (guest.isMember ? resolver.fullTypeId : resolver.nonMemberTypeId);
  if (!typeId) return null;
  return (
    resolver.byKey.get(hutFeeCellKey(typeId, seasonType, guest.ageTier)) ??
    resolver.byKey.get(hutFeeCellKey(typeId, seasonType, null)) ??
    null
  );
}

// #2543's member / non-member narration lives in `rate-membership-label.ts`
// (pure, no database import) so the booking's history and audit text can say
// the same words as the invoice line (#3530, `INV-SSOT`); re-exported here so
// the Xero builders keep their one import.
export { describeGuestRateMembershipLabel } from "@/lib/rate-membership-label";

/**
 * Get the Xero item code for a joining-fee category. The item code still keys
 * on the (retained) entranceFeeCategory column — the migration re-keyed those
 * rows to category "JOINING_FEE" and carried the item codes forward
 * byte-identically. Amounts no longer come from here; they resolve from the
 * JoiningFee schedule (see getJoiningFeeContext).
 */
export async function getJoiningFeeItemCode(
  category: EntranceFeeCategory
): Promise<string | null> {
  const row = await prisma.xeroItemCodeMapping.findFirst({
    where: { category: "JOINING_FEE", entranceFeeCategory: category },
    select: { itemCode: true },
  });
  if (row?.itemCode) return row.itemCode;
  return getItemCodeMapping("entranceFeeItem");
}

/** A member's joining fee before any Xero mapping: what the money journal needs. */
export type JoiningFeeTerms = Omit<EntranceFeeContext, "feeMapping"> & { amountCents: number | null };

/** The joining-fee terms (`getJoiningFeeTerms`) with the Xero item code an invoice line needs. */
export async function getEntranceFeeContext(...args: Parameters<typeof getJoiningFeeTerms>): Promise<EntranceFeeContext> {
  const { amountCents, ...terms } = await getJoiningFeeTerms(...args);
  return { ...terms, feeMapping: { itemCode: terms.exempt ? null : await getJoiningFeeItemCode(terms.category), amountCents } };
}

/**
 * Resolve the joining-fee terms for a member (#1931, E5): the display
 * category (Adult | Family | Youth | Child, type-driven for Family), the
 * authoritative amount from the JoiningFee schedule keyed by the member's
 * membership type x age tier. Organisations/schools
 * (N/A age tier) are exempt before any type/amount lookup. A type with no fee
 * rows resolves a null amount, which both invoice paths turn into a graceful
 * "no joining fee configured" skip. Accepts an optional transaction client
 * (#1886) so approval resolves fees for rows created inside the open tx.
 */
export async function getJoiningFeeTerms(
  memberId: string,
  store: Prisma.TransactionClient | typeof prisma = prisma,
  /**
   * Threaded straight through to `resolveMemberJoiningFeeClassification`, which
   * REQUIRES it whenever `store` is a transaction client — see its docblock for
   * why (#2870): a zone read there sits on the global client under the approval
   * path's advisory locks, and the season selects an immutable invoice's amount.
   */
  seasonYear?: number,
  /**
   * The day the JoiningFee schedule's effective window is evaluated on.
   *
   * REQUIRED WHENEVER `store` IS NOT THE GLOBAL CLIENT, on exactly the same
   * concurrency rule as `seasonYear` above and enforced the same way (#3123).
   * Omitted with the global client — a read-only or post-commit path — the
   * club's persisted zone is read here, which is correct and costs nothing
   * under no contention. Before #3123 this was not a parameter at all and
   * `getEffectiveJoiningFee` defaulted it from the ENVIRONMENT's zone, so a
   * club configured behind its container's zone billed a joining fee from a
   * schedule row that had not taken effect yet.
   */
  asOf?: Date
): Promise<JoiningFeeTerms> {
  if (store !== prisma && asOf === undefined) {
    throw new Error(
      "getJoiningFeeTerms needs an explicit asOf when it is given a " +
        "transaction client: resolving the club's timezone here would read " +
        "ClubTimeSettings on the global client while that transaction holds the " +
        "application and member-lifecycle advisory locks, and the day it produces " +
        "selects the JoiningFee schedule row whose amount lands on an immutable " +
        "invoice.",
    );
  }
  const classification = await resolveMemberJoiningFeeClassification(
    memberId,
    store,
    seasonYear
  );

  if (classification.exempt) {
    // Exempt: no fee mapping is looked up and callers must not bill, even
    // with an explicit amount override.
    return {
      category: "ADULT",
      amountCents: null,
      exempt: true,
    };
  }

  const category = classification.category;
  const amountCents = classification.membershipTypeId
    ? (
        await getEffectiveJoiningFee(
          { membershipTypeId: classification.membershipTypeId, ageTier: classification.ageTier },
          asOf ??
            dateOnlyInstantOf(clubToday(await readClubTimeZoneOutsideRequest())),
          store,
        )
      ).amountCents
    : null;
  return {
    category,
    amountCents,
    membershipTypeId: classification.membershipTypeId,
    ageTier: classification.ageTier,
  };
}

// Outbox correlation/dedupe key (#1931, E5): moves to v2 for the re-keyed
// joining-fee model. Keyed by member + derived category + amount — within a
// member the category+amount uniquely identifies the charge, and cross-member
// collisions are impossible (memberId is in the key). Kept DISTINCT from the
// member-scoped mint key below, which is the true anti-double-mint guard and
// stays at v1 so it keeps matching pre-rename mints.
export function buildEntranceFeeInvoiceIdempotencyKey(
  memberId: string,
  category: EntranceFeeCategory,
  amountCents: number
) {
  return buildXeroIdempotencyKey(
    "member",
    memberId,
    "joining-fee-invoice",
    category,
    amountCents,
    "v2"
  );
}

// F21 (#1886): the Xero `createInvoices` idempotency key for the entrance-fee
// mint is member-scoped ONLY — it deliberately omits amount and category so
// that two operations racing for the same member (e.g. a re-enqueue carrying a
// different amount override or a reclassified category, which produce distinct
// correlation keys and therefore both slip past the enqueue-time dedupe)
// converge on ONE Xero invoice instead of minting two. This mirrors the
// member-scoped contact idempotency key in `findOrCreateXeroContact` (F7,
// #1355), which is the codebase's established way to serialise concurrent
// provider creates WITHOUT holding a DB lock across a Xero call. An entrance
// fee is a one-time per-member charge, so a member-only key matches the
// domain. Kept distinct from the amount-scoped correlation key above, which
// still governs outbox-operation dedupe semantics.
//
// ALP-1394: after a void it also names every invoice of this fee voided so far.
// Xero answers a repeated key with its first answer for some minutes, which
// would hand the voided invoice back. The first invoice's key is unchanged.
export function buildEntranceFeeInvoiceMintIdempotencyKey(memberId: string, voidedInvoiceIds: readonly string[] = []) {
  return buildXeroIdempotencyKey(
    "member",
    memberId,
    "entrance-fee-invoice",
    "mint",
    "v1",
    ...voidedInvoiceIds
  );
}

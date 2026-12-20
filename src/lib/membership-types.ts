import type {
  AgeTier,
  MembershipTypeBookingBehavior,
  MembershipTypeSubscriptionBehavior,
  Prisma,
  Role,
  SubscriptionStatus,
} from "@prisma/client";
import type { CalendarDate } from "@/lib/club-time";
import type { AgeTierSettingData } from "@/lib/policies/age-tier";
import {
  ADMIN_LIST_LIABILITY_SIDE,
  liabilityRuleFor,
  resolveMemberSeasonLiability,
  type SubscriptionLiabilitySettings,
} from "@/lib/policies/subscription";
import { buildUniqueCatalogueKey, normalizeCatalogueText } from "@/lib/catalogue-key";
import { isKeyResolvedRateHolder } from "@/lib/membership-type-rate-coverage";

export const MEMBERSHIP_TYPE_BOOKING_BEHAVIORS = [
  "MEMBER_RATE",
  "NON_MEMBER_RATE",
  "BLOCK_BOOKING",
] as const satisfies readonly MembershipTypeBookingBehavior[];

export const MEMBERSHIP_TYPE_BOOKING_BEHAVIOR_LABELS: Record<
  MembershipTypeBookingBehavior,
  string
> = {
  MEMBER_RATE: "Member rate",
  NON_MEMBER_RATE: "Non-member rate",
  BLOCK_BOOKING: "Block booking",
};

export const MEMBERSHIP_TYPE_SUBSCRIPTION_BEHAVIORS = [
  "REQUIRED",
  "NOT_REQUIRED",
  "BASED_ON_AGE_TIER",
] as const satisfies readonly MembershipTypeSubscriptionBehavior[];

// Age tiers an admin can tick as "allowed" for a membership type. Includes the
// explicit "N/A (no age)" option (NOT_APPLICABLE, sorted last) so
// organisation/school types can be configured as age-exempt (#2069). This feeds
// the create/update zod enums, the normalizer, and the dialog checkbox list.
export const MEMBERSHIP_TYPE_AGE_TIERS = [
  "INFANT",
  "CHILD",
  "YOUTH",
  "ADULT",
  "NOT_APPLICABLE",
] as const satisfies readonly AgeTier[];

// The default allowed-tier set for a new membership type when the caller omits
// allowedAgeTiers. Deliberately the four real age tiers only — N/A is opt-in and
// must never be pre-selected or silently added to a default (#2069).
export const DEFAULT_MEMBERSHIP_TYPE_AGE_TIERS = [
  "INFANT",
  "CHILD",
  "YOUTH",
  "ADULT",
] as const satisfies readonly AgeTier[];

export const BUILT_IN_MEMBERSHIP_TYPES = [
  {
    key: "FULL",
    name: "Full",
    description: "Default full club membership.",
    bookingBehavior: "MEMBER_RATE",
    subscriptionBehavior: "REQUIRED",
    sortOrder: 0,
  },
  {
    key: "ASSOCIATE",
    name: "Associate",
    description:
      "Associate or reserve-style membership. Clubs can rename this label without changing policy.",
    bookingBehavior: "NON_MEMBER_RATE",
    subscriptionBehavior: "REQUIRED",
    sortOrder: 1,
  },
  {
    key: "LIFE",
    name: "Life",
    description:
      "Life membership starts with member booking-rate policy and no Annual Membership Fee requirement.",
    bookingBehavior: "MEMBER_RATE",
    subscriptionBehavior: "NOT_REQUIRED",
    sortOrder: 2,
  },
  {
    key: "SCHOOL",
    name: "School",
    description:
      "School or education-organisation booking contact. Does not grant member access or Annual Membership Fee obligations.",
    bookingBehavior: "NON_MEMBER_RATE",
    subscriptionBehavior: "NOT_REQUIRED",
    sortOrder: 3,
  },
  {
    key: "NON_MEMBER",
    name: "Non-Member",
    description:
      "General public or guest contact. Does not grant member access or Annual Membership Fee obligations.",
    bookingBehavior: "NON_MEMBER_RATE",
    subscriptionBehavior: "NOT_REQUIRED",
    sortOrder: 4,
  },
  {
    key: "FAMILY",
    name: "Family",
    description:
      "Membership granted through a family subscription or explicit family assignment.",
    bookingBehavior: "MEMBER_RATE",
    subscriptionBehavior: "REQUIRED",
    sortOrder: 5,
  },
  {
    // Operational account, not a membership (#2149). Role is a pure permission
    // level, so the ADMIN membership TYPE is the sole authority that a bare admin
    // account (no explicit season assignment) never owes a subscription. It
    // blocks lodge bookings for the account itself — a real fee-paying human who
    // happens to hold the admin permission is assigned a real membership type
    // (Full etc.) and is unaffected by this fallback.
    key: "ADMIN",
    name: "Admin",
    description:
      "Operational administrator account. Carries no Annual Membership Fee obligation and does not book the lodge as itself.",
    bookingBehavior: "BLOCK_BOOKING",
    subscriptionBehavior: "NOT_REQUIRED",
    sortOrder: 6,
  },
  {
    // Shared lodge kiosk account (#2149). Operational, so it never owes a
    // subscription, but it MUST remain able to create bookings on behalf of
    // members (kiosk booking), so it keeps member booking-rate semantics.
    key: "LODGE",
    name: "Lodge",
    description:
      "Shared lodge kiosk account. Carries no Annual Membership Fee obligation but keeps member booking-rate access for kiosk bookings.",
    bookingBehavior: "MEMBER_RATE",
    subscriptionBehavior: "NOT_REQUIRED",
    sortOrder: 7,
  },
] as const satisfies ReadonlyArray<{
  key: string;
  name: string;
  description: string;
  bookingBehavior: MembershipTypeBookingBehavior;
  subscriptionBehavior: MembershipTypeSubscriptionBehavior;
  sortOrder: number;
}>;

/** Expected booking policy for the two built-ins resolved directly by key. */
export function canonicalKeyResolvedRateHolderBookingBehavior(type: {
  key: string;
}): MembershipTypeBookingBehavior | null {
  if (!isKeyResolvedRateHolder(type)) return null;
  const builtIn = BUILT_IN_MEMBERSHIP_TYPES.find((row) => row.key === type.key);
  if (!builtIn) throw new Error("INV-LIFE-093: key-resolved rate holder has no built-in definition");
  return builtIn.bookingBehavior;
}

const BUILT_IN_MEMBERSHIP_TYPE_KEYS = BUILT_IN_MEMBERSHIP_TYPES.map(
  (type) => type.key,
);

export type BuiltInMembershipTypeKey =
  (typeof BUILT_IN_MEMBERSHIP_TYPES)[number]["key"];

function isBuiltInMembershipTypeKey(key: string): key is BuiltInMembershipTypeKey {
  return (BUILT_IN_MEMBERSHIP_TYPE_KEYS as readonly string[]).includes(key);
}

const BUILT_IN_MEMBERSHIP_TYPE_ALLOWED_AGE_TIERS = {
  FULL: ["INFANT", "CHILD", "YOUTH", "ADULT"],
  ASSOCIATE: ["ADULT"],
  LIFE: ["ADULT"],
  SCHOOL: ["CHILD", "YOUTH", "ADULT"],
  NON_MEMBER: ["INFANT", "CHILD", "YOUTH", "ADULT"],
  FAMILY: ["INFANT", "CHILD", "YOUTH", "ADULT"],
  // Operational fallback types (#2149): a single real person tier keeps them off
  // the N/A path (N/A is opt-in only and would force the age-exempt branch).
  ADMIN: ["ADULT"],
  LODGE: ["ADULT"],
} as const satisfies Record<BuiltInMembershipTypeKey, readonly AgeTier[]>;

export function normalizeMembershipTypeAgeTiers(
  ageTiers: readonly AgeTier[],
): AgeTier[] {
  const requested = new Set(ageTiers);
  return MEMBERSHIP_TYPE_AGE_TIERS.filter((ageTier) => requested.has(ageTier));
}

// Age-exemption classification of a membership type, derived purely from its
// configured `allowedAgeTiers` (#2106). This is the single source that decides
// whether a member on the type is forced to the no-age N/A tier, may hand-pick
// it, or may never hold it:
//   FORCED     — the set is EXACTLY {NOT_APPLICABLE}; every member on the type
//                carries N/A (mirrors the org/school force, but driven by type).
//   ALLOWED    — N/A appears alongside one or more real person tiers, so an
//                admin can hand-pick N/A per member while others keep a real
//                tier.
//   DISALLOWED — N/A is absent; no member on the type may hold it.
// `ageGroupsApply` (a pricing-shape flag) is deliberately NOT consulted.
export type MembershipTypeAgeExemption = "FORCED" | "ALLOWED" | "DISALLOWED";

export function membershipTypeAgeExemption(
  allowedAgeTiers: readonly AgeTier[] | null | undefined,
): MembershipTypeAgeExemption {
  const tiers = allowedAgeTiers ?? [];
  const includesNotApplicable = tiers.includes("NOT_APPLICABLE");
  if (!includesNotApplicable) {
    return "DISALLOWED";
  }
  const includesPersonTier = tiers.some((tier) => tier !== "NOT_APPLICABLE");
  return includesPersonTier ? "ALLOWED" : "FORCED";
}

export function validateMembershipTypeRuleConfiguration(params: {
  allowedAgeTiers: readonly AgeTier[];
  subscriptionBehavior?: MembershipTypeSubscriptionBehavior;
}): string | null {
  if (params.allowedAgeTiers.length === 0) {
    return "Select at least one allowed age tier.";
  }
  // Owner decision (#2106): the age-exempt N/A option must never bypass the
  // subscription lockout on a paying type. N/A members are exempt from every
  // age-based subscription requirement, so a type that offers N/A (FORCED or
  // ALLOWED) is only valid when its subscription behaviour is "not required".
  if (
    params.subscriptionBehavior !== undefined &&
    params.allowedAgeTiers.includes("NOT_APPLICABLE") &&
    params.subscriptionBehavior !== "NOT_REQUIRED"
  ) {
    return 'The "N/A (no age)" tier is only allowed on membership types whose subscription behaviour is "not required".';
  }
  return null;
}

// Owner decision (#2106): a membership-type allowed-tiers edit is blocked while
// current/future-season assignments on the type would be stranded by the change.
// Two independent stranding cases are covered (either one blocks):
//   1. Becoming FORCED (only-N/A) — offends every member currently on a real
//      person tier (they cannot silently be force-flipped to N/A; reassign or
//      reclassify them first).
//   2. Removing N/A from the allowed set (FORCED→DISALLOWED *and* the
//      ALLOWED→DISALLOWED stranding the earlier guard missed) — offends every
//      NON-ORG member currently on N/A. Organisation members are exempt: the org
//      force keeps them N/A globally regardless of the type's tiers (#1440), so
//      dropping N/A never strands them.
// When neither case applies (e.g. FORCED→ALLOWED keeps N/A; an ordinary
// person-tier narrowing that neither creates FORCED nor removes N/A) this
// returns an empty list.
export function membershipTypeForcedEditOffendingTiers(params: {
  previousAllowedAgeTiers: readonly AgeTier[];
  nextAllowedAgeTiers: readonly AgeTier[];
  affectedMembers: readonly { ageTier: AgeTier; isOrganisation: boolean }[];
}): AgeTier[] {
  const nextAllowed = new Set(params.nextAllowedAgeTiers);
  const previous = membershipTypeAgeExemption(params.previousAllowedAgeTiers);
  const next = membershipTypeAgeExemption(params.nextAllowedAgeTiers);
  const createsForced = previous !== "FORCED" && next === "FORCED";
  const removesNotApplicable =
    params.previousAllowedAgeTiers.includes("NOT_APPLICABLE") &&
    !nextAllowed.has("NOT_APPLICABLE");
  if (!createsForced && !removesNotApplicable) {
    return [];
  }
  const offending = new Set<AgeTier>();
  for (const member of params.affectedMembers) {
    if (member.ageTier === "NOT_APPLICABLE") {
      // Dropping N/A strands a non-org member currently on N/A; org members are
      // exempt (global org force keeps them N/A regardless of the type).
      if (removesNotApplicable && !member.isOrganisation) {
        offending.add("NOT_APPLICABLE");
      }
      continue;
    }
    // A real person tier the new set does not cover strands the member. Only
    // reachable when becoming FORCED (only-N/A excludes every real tier); an
    // ordinary allowed-tier narrowing is out of scope for this guard.
    if (createsForced && !nextAllowed.has(member.ageTier)) {
      offending.add(member.ageTier);
    }
  }
  return [...offending];
}

export async function replaceMembershipTypeRuleConfiguration(
  db: Pick<Prisma.TransactionClient, "membershipTypeAgeTier">,
  membershipTypeId: string,
  config: {
    allowedAgeTiers?: readonly AgeTier[];
  },
): Promise<void> {
  if (config.allowedAgeTiers !== undefined) {
    await db.membershipTypeAgeTier.deleteMany({ where: { membershipTypeId } });
    if (config.allowedAgeTiers.length > 0) {
      await db.membershipTypeAgeTier.createMany({
        data: config.allowedAgeTiers.map((ageTier) => ({
          membershipTypeId,
          ageTier,
        })),
        skipDuplicates: true,
      });
    }
  }
}

type MembershipTypeWithAssignmentCount = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  publicDescription: string | null;
  publiclyListed: boolean;
  isActive: boolean;
  isBuiltIn: boolean;
  bookingBehavior: MembershipTypeBookingBehavior;
  subscriptionBehavior: MembershipTypeSubscriptionBehavior;
  ageGroupsApply?: boolean;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
  allowedAgeTiers?: Array<{ ageTier: AgeTier }>;
  _count?: {
    assignments: number;
    annualFees?: number;
  };
};

interface MembershipTypeSeedClient {
  membershipType: {
    upsert(args: {
      where: { key: string };
      update: Record<string, never>;
      create: {
        key: string;
        name: string;
        description: string;
        isActive: true;
        isBuiltIn: true;
        bookingBehavior: MembershipTypeBookingBehavior;
        subscriptionBehavior: MembershipTypeSubscriptionBehavior;
        sortOrder: number;
      };
    }): Promise<unknown>;
    findMany(args: {
      where: { key: { in: string[] } };
      select: { id: true; key: true };
    }): Promise<Array<{ id: string; key: string }>>;
  };
  member: {
    findMany(args: {
      select: { id: true; role: true };
    }): Promise<Array<{ id: string; role: Role }>>;
  };
  seasonalMembershipAssignment: {
    createMany(args: {
      data: Array<{
        memberId: string;
        seasonYear: number;
        membershipTypeId: string;
      }>;
      skipDuplicates: true;
    }): Promise<{ count: number }>;
  };
  membershipTypeAgeTier?: {
    createMany(args: {
      data: Array<{
        membershipTypeId: string;
        ageTier: AgeTier;
      }>;
      skipDuplicates: true;
    }): Promise<{ count: number }>;
  };
}

export function serializeMembershipType(type: MembershipTypeWithAssignmentCount) {
  return {
    id: type.id,
    key: type.key,
    name: type.name,
    description: type.description,
    publicDescription: type.publicDescription,
    publiclyListed: type.publiclyListed,
    isActive: type.isActive,
    isBuiltIn: type.isBuiltIn,
    bookingBehavior: type.bookingBehavior,
    subscriptionBehavior: type.subscriptionBehavior,
    ageGroupsApply: type.ageGroupsApply ?? true,
    sortOrder: type.sortOrder,
    createdAt: type.createdAt.toISOString(),
    updatedAt: type.updatedAt.toISOString(),
    assignmentCount: type._count?.assignments ?? 0,
    allowedAgeTiers: (type.allowedAgeTiers ?? []).map((item) => item.ageTier),
  };
}

export function normalizeMembershipTypeText(
  value: string | null | undefined,
): string | null {
  return normalizeCatalogueText(value);
}

export async function buildUniqueMembershipTypeKey(
  db: {
    membershipType: {
      findUnique(args: {
        where: { key: string };
        select: { id: true };
      }): Promise<{ id: string } | null>;
    };
  },
  name: string,
): Promise<string> {
  return buildUniqueCatalogueKey(name, async (key) =>
    Boolean(await db.membershipType.findUnique({ where: { key }, select: { id: true } })));
}

/**
 * The built-in type a role falls back to when a member has no season
 * assignment. Takes `Role` only (#5407), and maps each `Role` explicitly; an
 * untyped value (a cast, a fixture) still returns the billable `FULL`, so an
 * arbitrary string here could put a member on a type that owes a
 * subscription. A caller holding a wider value narrows it at its own boundary
 * (`isRole`, `isNonMemberRole`).
 */
export function defaultMembershipTypeKeyForRole(
  role: Role,
): BuiltInMembershipTypeKey {
  // Exhaustive (#5407): a new Role value fails to compile here until it is
  // given its own type, rather than falling through to the billable FULL.
  switch (role) {
    case "USER":
      return "FULL";
    case "SCHOOL":
      return "SCHOOL";
    case "NON_MEMBER":
      return "NON_MEMBER";
    // #2149: operational accounts fall back to their own NOT_REQUIRED built-in
    // types so a bare account (no explicit season assignment) is never treated
    // as owing a subscription and, for LODGE, keeps member booking-rate access.
    case "ADMIN":
      return "ADMIN";
    case "LODGE":
      return "LODGE";
    default: {
      // Unreachable for a Role. An untyped value (a test fixture, a cast) keeps
      // the answer it always had, so no runtime result changes here.
      const unmapped: never = role;
      void unmapped;
      return "FULL";
    }
  }
}

/**
 * Existing members keep their stored role-default type when it is archived.
 * Archiving prevents new assignments; it does not erase booking policy or an
 * annual-billing obligation. Callers may select different columns, but both
 * must use this unfiltered stored-row lookup (INV-SSOT-001, INV-MONEY-016).
 * Billing deliberately has no synthetic fallback if the row is absent.
 */
export function storedRoleDefaultMembershipTypeWhere(keys: string[]) {
  return { key: { in: keys } } satisfies Prisma.MembershipTypeWhereInput;
}

/**
 * The DISPLAY NAME of the built-in type a role falls back to when a member has
 * no season assignment (#2978), e.g. `NON_MEMBER` -> "Non-Member".
 *
 * PREFERS THE CLUB'S OWN ROW, and that is the whole point of the parameter.
 * `MembershipType.name` is editable — `PATCH /api/admin/membership-types/[id]`
 * writes it with no built-in guard, and the ASSOCIATE seed's own description
 * invites it ("Clubs can rename this label without changing policy") — so a club
 * that calls its `NON_MEMBER` type "Visitor" must read "Visitor" everywhere.
 * Hard-coding the seed name here would put one club's wording into the generic
 * product on one screen and the club's own wording on every other, which
 * `INV-CONFIG-001` forbids. The seed name is the fallback for exactly one case:
 * no row for that key is to hand (the caller has not loaded them yet, or the row
 * is genuinely absent), which mirrors what
 * `resolveMembershipTypePoliciesForMembers` does with the same two sources.
 *
 * `liveTypes` is deliberately a plain list rather than a database read: every
 * caller is a client component that already holds the club's types.
 */
export function defaultMembershipTypeNameForRole(
  role: Role,
  liveTypes?: ReadonlyArray<{ key: string; name: string }>,
): string {
  const key = defaultMembershipTypeKeyForRole(role);
  const clubName = liveTypes?.find((type) => type.key === key)?.name?.trim();
  if (clubName) return clubName;
  return BUILT_IN_MEMBERSHIP_TYPES.find((type) => type.key === key)?.name ?? key;
}

/**
 * Each built-in type's subscription behaviour in THIS club (#5451): the stored,
 * club-editable row, keyed by built-in key, which a member with no season
 * assignment falls back to through their role. Billing reads the same rows
 * (`storedRoleDefaultMembershipTypeWhere`), so the lists agree with it. Only a
 * missing row (an unseeded database: built-ins cannot be deleted) takes the
 * seed value, as `resolveMembershipTypePoliciesForMembers` does for booking;
 * billing raises `MISSING_MEMBERSHIP_ASSIGNMENT` there instead.
 */
export type RoleDefaultSubscriptionBehaviors = Readonly<
  Record<BuiltInMembershipTypeKey, MembershipTypeSubscriptionBehavior>
>;

/** Overlays the club's stored built-in rows on the seed values. */
export function roleDefaultSubscriptionBehaviors(
  storedRows: ReadonlyArray<{ key: string; subscriptionBehavior: MembershipTypeSubscriptionBehavior }>,
): RoleDefaultSubscriptionBehaviors {
  const behaviors = Object.fromEntries(
    BUILT_IN_MEMBERSHIP_TYPES.map((type) => [type.key, type.subscriptionBehavior]),
  ) as Record<BuiltInMembershipTypeKey, MembershipTypeSubscriptionBehavior>;
  for (const row of storedRows) {
    if (isBuiltInMembershipTypeKey(row.key)) behaviors[row.key] = row.subscriptionBehavior;
  }
  return behaviors;
}

/** The stored rows, by billing's unfiltered lookup (archived still counts, `INV-MONEY-016`). */
export async function loadRoleDefaultSubscriptionBehaviors(
  db: Pick<Prisma.TransactionClient, "membershipType">,
): Promise<RoleDefaultSubscriptionBehaviors> {
  return roleDefaultSubscriptionBehaviors(
    await db.membershipType.findMany({
      where: storedRoleDefaultMembershipTypeWhere([...BUILT_IN_MEMBERSHIP_TYPE_KEYS]),
      select: { key: true, subscriptionBehavior: true },
    }),
  );
}

/**
 * Effective membership-type subscription behaviour for a member (#2149). The
 * membership TYPE is the sole authority for whether a subscription is owed:
 * an explicit season assignment wins; with no assignment the member's role maps
 * to its default type, read from the club's stored row (#5451,
 * `RoleDefaultSubscriptionBehaviors`) as billing reads it. This is the shared,
 * DB-free primitive the admin members list, the subscriptions list, and the CSV
 * export all use so their exempt classification cannot drift from billing.
 * Role carries NO exemption of its own; it only selects the fallback type when
 * no assignment exists.
 */
export function effectiveSubscriptionBehavior(
  assignmentBehavior: MembershipTypeSubscriptionBehavior | null | undefined,
  role: Role,
  roleDefaults: RoleDefaultSubscriptionBehaviors,
): MembershipTypeSubscriptionBehavior {
  return assignmentBehavior ?? roleDefaults[defaultMembershipTypeKeyForRole(role)];
}

/**
 * Shared "subscription not required" (exempt) decision for display surfaces
 * (#2149): the admin members list, its CSV export and the subscriptions list.
 * It is the ONE liability rule (#5190, `resolveMemberSeasonLiability`) on
 * the side `ADMIN_LIST_LIABILITY_SIDE` names: billing (owner decision Q2,
 * 22 Nov 2026). While the club is `NOT_CHOSEN` the flag says who the billing
 * run charges, which can differ from who booking access lets book; once the
 * club has chosen, the two are the same rule. Under "Age today" a member is
 * not required only when neither their tier today nor their season-start tier
 * owes, so one who aged into a free tier keeps showing their season invoice's
 * status. Their SQL filters are built from the same settings and side by
 * `subscriptionNotRequiredMemberConditions`.
 */
export function isSubscriptionNotRequiredForMembershipType(params: {
  subscriptionBehavior: MembershipTypeSubscriptionBehavior | null | undefined;
  member: { ageTier: AgeTier; dateOfBirth: Date | null };
  seasonRowStatus: SubscriptionStatus | null | undefined;
  seasonYear: number;
  /** The club's resolved year-end month, which dates `seasonYear` (#5604). */
  yearEndMonth: number;
  /** The club's today: the day "Age today" reads the member's age on. */
  today: CalendarDate;
  ageTierSettings: AgeTierSettingData[];
  liabilitySettings: SubscriptionLiabilitySettings;
}): boolean {
  return !resolveMemberSeasonLiability({
    subscriptionBehavior: params.subscriptionBehavior,
    member: params.member,
    seasonRowStatus: params.seasonRowStatus,
    seasonYear: params.seasonYear,
    yearEndMonth: params.yearEndMonth,
    asOf: params.today,
    rule: liabilityRuleFor(ADMIN_LIST_LIABILITY_SIDE, params.liabilitySettings),
    ageTierSettings: params.ageTierSettings,
  }).owesForSeason;
}

// test seam
export async function ensureBuiltInMembershipTypes(
  db: MembershipTypeSeedClient,
): Promise<void> {
  for (const type of BUILT_IN_MEMBERSHIP_TYPES) {
    await db.membershipType.upsert({
      where: { key: type.key },
      update: {},
      create: {
        key: type.key,
        name: type.name,
        description: type.description,
        isActive: true,
        isBuiltIn: true,
        bookingBehavior: type.bookingBehavior,
        subscriptionBehavior: type.subscriptionBehavior,
        sortOrder: type.sortOrder,
      },
    });
  }

  if (!db.membershipTypeAgeTier) return;

  const seededTypes = await db.membershipType.findMany({
    where: { key: { in: [...BUILT_IN_MEMBERSHIP_TYPE_KEYS] } },
    select: { id: true, key: true },
  });
  const allowedAgeTierRows = seededTypes.flatMap((type) =>
    BUILT_IN_MEMBERSHIP_TYPE_ALLOWED_AGE_TIERS[
      type.key as BuiltInMembershipTypeKey
    ].map((ageTier) => ({
      membershipTypeId: type.id,
      ageTier,
    })),
  );

  if (allowedAgeTierRows.length > 0) {
    await db.membershipTypeAgeTier.createMany({
      data: allowedAgeTierRows,
      skipDuplicates: true,
    });
  }
}

export async function backfillCurrentSeasonMembershipAssignments(
  db: MembershipTypeSeedClient,
  /**
   * REQUIRED since CT-4 group F1 (#2870). It used to default to
   * `getSeasonYear()`, which read the HOST's month; the correct answer needs the
   * club's PERSISTED zone, and THIS MODULE MAY NOT REACH IT. `admin/members/_utils.ts`
   * imports the pure membership-type helpers here and six `"use client"`
   * components import that, so an edge to `club-time-zone-runtime` — static OR
   * dynamic, since `client-server-boundary-census.test.ts` follows both — would
   * compile `club-time-zone-env` into the browser bundle (`INV-OPS-013`).
   *
   * So the season arrives as a value. Both callers are seeds that already hold
   * the club's zone, which is the right place for the decision anyway.
   */
  seasonYear: number,
): Promise<{ createdCount: number; seasonYear: number }> {
  await ensureBuiltInMembershipTypes(db);

  const [types, members] = await Promise.all([
    db.membershipType.findMany({
      where: { key: { in: [...BUILT_IN_MEMBERSHIP_TYPE_KEYS] } },
      select: { id: true, key: true },
    }),
    db.member.findMany({ select: { id: true, role: true } }),
  ]);

  const typeIdByKey = new Map(types.map((type) => [type.key, type.id]));
  const data = members
    .map((member) => {
      const key = defaultMembershipTypeKeyForRole(member.role);
      const membershipTypeId = typeIdByKey.get(key);
      return membershipTypeId
        ? {
            memberId: member.id,
            seasonYear,
            membershipTypeId,
          }
        : null;
    })
    .filter(
      (
        assignment,
      ): assignment is {
        memberId: string;
        seasonYear: number;
        membershipTypeId: string;
      } => assignment !== null,
    );

  if (data.length === 0) {
    return { createdCount: 0, seasonYear };
  }

  const result = await db.seasonalMembershipAssignment.createMany({
    data,
    skipDuplicates: true,
  });

  return { createdCount: result.count, seasonYear };
}

export function membershipTypeOrderBy(): Prisma.MembershipTypeOrderByWithRelationInput[] {
  return [{ sortOrder: "asc" }, { name: "asc" }, { id: "asc" }];
}

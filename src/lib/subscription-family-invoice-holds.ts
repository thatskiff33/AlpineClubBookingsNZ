import type {
  AgeTier,
  MembershipFeeBillingBasis,
  MembershipTypeSubscriptionBehavior,
  Prisma,
  PrismaClient,
  Role,
  SubscriptionStatus,
} from "@prisma/client";

import { chargeFamilyAxisKey } from "@/lib/membership-charge-axis";
import { subscriptionFeeTier } from "@/lib/policies/subscription";
import { isSubscriptionSettled } from "@/lib/subscription-charge-already-paid";
import { findOtherLiveInvoices } from "@/lib/subscription-other-live-invoice";

/**
 * What holds a family back from a (second) PER_FAMILY charge for a season
 * (#2147 FINDING 1, #2161): one of its members is already billed for the
 * family, or an officer marked the family as already invoiced.
 *
 * One rule with two callers: the billing preview, over every family, and the
 * confirm, which asks it again for one family just before that family's charge
 * is written (ALP-1303). Both the reads and the judgement live here, so the two
 * cannot disagree about who holds a family.
 */
type Store = Prisma.TransactionClient | PrismaClient;

/**
 * Every family-group membership whose member already holds a LIVE season Xero
 * invoice (xeroInvoiceId not null, or another live one recorded beside it,
 * ALP-1343) OR an ACTIVE coverage claim (releasedAt IS NULL).
 * The preview's per-member skip-set only suppresses the invoice-HOLDER;
 * a family group billed PER_FAMILY would otherwise mint a SECOND family charge
 * to the recipient because a not-yet-invoiced child (no invoice link, no
 * coverage row) still proceeds through the PER_FAMILY branch and folds the whole
 * family in. It takes no member scope: a scoped NEW_MEMBER_APPROVAL run for just
 * a child must still see the billing member's live invoice on the same family
 * group. The subset is bounded by the number of invoiced/covered members, so
 * this stays cheap.
 */
export async function findFamilyInvoiceHolders(db: Store, { seasonYear, familyGroupId }: { seasonYear: number; familyGroupId?: string }, knownInvoices?: Awaited<ReturnType<typeof findOtherLiveInvoices>>) {
  const otherInvoices = knownInvoices ?? await findOtherLiveInvoices(db);
  const holders = await db.familyGroupMember.findMany({
    where: {
      ...(familyGroupId ? { familyGroupId } : {}),
      member: {
        subscriptions: {
          some: {
            seasonYear,
            OR: [
              { xeroInvoiceId: { not: null } },
              ...(otherInvoices.size > 0 ? [{ id: { in: [...otherInvoices.keys()] } }] : []),
              { chargeCoverage: { some: { releasedAt: null } } },
            ],
          },
        },
      },
    },
    select: {
      familyGroupId: true,
      memberId: true,
      // #2161 (D1): the holder's own resolved billing basis decides whether a
      // bare live invoice suppresses the family fee, so the same policy/fee
      // resolution the main loop performs (assignment-first membership type →
      // per-tier fee → billingBasis) must run for holders too. Holders may be
      // OUTSIDE the preview's scoped member set, so the resolution inputs are
      // fetched here.
      member: {
        select: {
          firstName: true,
          lastName: true,
          role: true,
          dateOfBirth: true,
          ageTier: true,
          seasonalMembershipAssignments: {
            where: { seasonYear },
            take: 1,
            select: {
              membershipType: { select: { id: true, key: true, name: true, subscriptionBehavior: true } },
              // Billing review fix: a holder's bare invoice may be the
              // difference invoice for a CATEGORY-axis closed family charge,
              // not a type-axis one, so the holder key built below needs to
              // know which axis this holder's own assignment is actually on.
              subscriptionCategory: { select: { id: true, isActive: true } },
            },
          },
          subscriptions: {
            where: { seasonYear },
            take: 1,
            select: {
              id: true,
              xeroInvoiceId: true,
              xeroInvoiceNumber: true,
              status: true,
              // #2161 (D1): where an active coverage claim is the trigger, the
              // basis is derived from the CHARGE row it belongs to (simpler and
              // exact) — a PER_FAMILY charge for this group suppresses; a
              // PER_MEMBER charge's coverage does not. Its invoice and decision
              // date say whether the live invoice is the one it raised, and at
              // which tier (ALP-1330).
              chargeCoverage: {
                where: { releasedAt: null },
                select: {
                  chargeId: true,
                  charge: { select: { billingBasis: true, familyGroupId: true, xeroInvoiceId: true, decisionDate: true } },
                },
              },
            },
          },
        },
      },
    },
  });
  return holders.map((holder) => ({ ...holder, liveInvoices: liveInvoicesOf(holder.member.subscriptions[0], otherInvoices) }));
}

/** The invoices a season row is live on: the one it names first, then each other one recorded (ALP-1343). */
function liveInvoicesOf(
  sub: { id: string; xeroInvoiceId: string | null; xeroInvoiceNumber: string | null } | undefined,
  otherInvoices: Awaited<ReturnType<typeof findOtherLiveInvoices>>,
): LiveInvoice[] {
  if (!sub) return [];
  const named = sub.xeroInvoiceId === null ? [] : [{ id: sub.xeroInvoiceId, number: sub.xeroInvoiceNumber }];
  return [...named, ...(otherInvoices.get(sub.id) ?? []).filter(({ id }) => id !== sub.xeroInvoiceId)];
}

/**
 * #2161 (D2): every ACTIVE operator "already invoiced" marker for the season. An
 * active marker suppresses its family group's PER_FAMILY charge regardless of
 * the D1 predicate, closing the double-billing window D1 re-opens for a
 * mixed-basis family whose live invoice sits on a PER_MEMBER-billed member.
 */
export function findActiveFamilyInvoiceMarkers(db: Store, { seasonYear, familyGroupId }: { seasonYear: number; familyGroupId?: string }) {
  return db.familyGroupSeasonInvoiceMarker.findMany({
    where: { seasonYear, releasedAt: null, ...(familyGroupId ? { familyGroupId } : {}) },
    select: {
      familyGroupId: true,
      note: true,
      markedAt: true,
      markedBy: { select: { firstName: true, lastName: true } },
    },
  });
}

type FamilyInvoiceHolder = Awaited<ReturnType<typeof findFamilyInvoiceHolders>>[number];
type LiveInvoice = { id: string; number: string | null };
type HolderMembershipType = { id: string; subscriptionBehavior: MembershipTypeSubscriptionBehavior };

type FamilyHoldVerdict =
  | {
      holds: true;
      /** The live invoice that holds the family; where a family charge's claim does, the one on the member's row. */
      invoice: LiveInvoice | null;
      /** The season row's status, or null where another invoice holds the family: it is not that one's (ALP-1343). */
      rowStatus: SubscriptionStatus | null;
      /** #2161 FINDING 1: held by the fail-closed unresolvable-basis path, so the officer can see WHY. */
      basisUnresolvable: boolean;
    }
  | {
      holds: false;
      /** With `differenceInvoiceFor`: the invoice that passed as it. */
      invoice: LiveInvoice | null;
      /**
       * The closed charge's axis key, when this member's invoice WOULD have held
       * the family but passed as Finance's difference invoice (#4110 round 5).
       */
      differenceInvoiceFor: string | null;
    };

export type FamilyInvoiceHoldRule = ReturnType<typeof createFamilyInvoiceHoldRule>;

/** The rule, over the memoized fee, age-tier and closed-charge answers its preview resolved. */
export function createFamilyInvoiceHoldRule({ db, seasonYear, ...resolve }: {
  db: Store;
  seasonYear: number;
  /** Make `roleDefaultType` answer for these members; it reads only what it has not read yet. */
  loadRoleDefaultTypes: (members: ReadonlyArray<FamilyInvoiceHolder["member"]>) => Promise<void>;
  roleDefaultType: (role: Role) => HolderMembershipType | undefined;
  /** The tier the main loop prices a BASED_ON_AGE_TIER member from (INV-SSOT-001). */
  liabilityTier: (member: { dateOfBirth: Date | null; ageTier: AgeTier }, behavior: MembershipTypeSubscriptionBehavior) => Promise<AgeTier | null>;
  /** The tier a PER_MEMBER part-season charge decided on `decidedOn` was priced at; null when there is no such answer. */
  partSeasonTierOn: (
    member: { dateOfBirth: Date | null; ageTier: AgeTier },
    membershipType: HolderMembershipType,
    decidedOn: Date,
  ) => Promise<AgeTier | null>;
  feeFor: (membershipTypeId: string, ageTier: AgeTier | null) => Promise<{ billingBasis: MembershipFeeBillingBasis } | null>;
  /** #4110 rounds 4 and 5: a member of the closed charge at this key whose bare invoice may be its difference invoice. */
  isDifferenceInvoiceHolder: (familyAxisKey: string, memberId: string) => boolean;
  /** Per member a closed charge covered for this family, whether the preview read their subscription as settled. */
  settledUnderClosedCharges: (familyGroupId: string) => ReadonlyMap<string, boolean> | undefined;
}) {
  // The holder's effective membership type: the season's assignment, else
  // their role's default type — the main loop's own fallback.
  const membershipTypeOf = (holder: FamilyInvoiceHolder["member"]) =>
    holder.seasonalMembershipAssignments[0]?.membershipType ?? resolve.roleDefaultType(holder.role);
  // Billing review fix: the holder's own CURRENT assignment, same source the
  // charge-minting loop reads when it decides which axis's key to write a
  // closed charge's coverage/difference-invoice rows under — so the holder
  // key built below reconstructs the SAME key, on whichever axis the
  // holder's own closed family charge actually used.
  const activeCategoryOf = (holder: FamilyInvoiceHolder["member"]) => {
    const category = holder.seasonalMembershipAssignments[0]?.subscriptionCategory;
    return category && category.isActive ? category : null;
  };

  // ALP-1330: the tier one of the holder's live invoices was priced at. "Age today"
  // bills a member who ages into owing at their new tier, so that is the tier of
  // an invoice raised on their own part-season charge, and only of that one. An
  // invoice no charge of theirs raised may be the family's from before they aged
  // up: it keeps the season-start tier, where an exempt tier with no fee leaves
  // the basis unknown and the family held. So the part-season tier can only
  // clear a family, never hold one the season-start tier would clear.
  const billedTierOf = async (holder: FamilyInvoiceHolder["member"], membershipType: HolderMembershipType, invoice: LiveInvoice) => {
    const [sub] = holder.subscriptions;
    const raisedOn = sub?.chargeCoverage.find(({ charge }) =>
      charge.billingBasis === "PER_MEMBER" && charge.xeroInvoiceId === invoice.id)?.charge;
    const partSeasonTier = raisedOn ? await resolve.partSeasonTierOn(holder, membershipType, raisedOn.decisionDate) : null;
    return partSeasonTier ?? subscriptionFeeTier(
      membershipType.subscriptionBehavior,
      await resolve.liabilityTier(holder, membershipType.subscriptionBehavior),
      holder.ageTier,
    );
  };

  // #2161 (D1): resolve one member's OWN effective billing basis using the SAME
  // policy/fee resolution the main loop performs (assignment-first membership
  // type → per-tier fee → billingBasis). It must work for holders OUTSIDE the
  // scoped member set, which it does because the holder query fetched the same
  // resolution inputs and the role-default types cover holder roles too.
  const billingBasisOf = async (holder: FamilyInvoiceHolder["member"], invoice: LiveInvoice): Promise<MembershipFeeBillingBasis | null> => {
    const membershipType = membershipTypeOf(holder);
    if (!membershipType || membershipType.subscriptionBehavior === "NOT_REQUIRED") return null;
    // A holder on an active subscription category is billed through the
    // category, and every category charge is PER_FAMILY (there is no
    // per-member category fee). Their membership type's own fee basis is
    // irrelevant: reading it would let a category holder whose type fee is
    // PER_MEMBER pass as "their own personal invoice", so a bare invoice that
    // is really the category family's would neither hold the family nor
    // raise the rebill-beside-an-invoice warning (#4496 review, billing
    // defect 3).
    if (activeCategoryOf(holder)) return "PER_FAMILY";
    const fee = await resolve.feeFor(membershipType.id, await billedTierOf(holder, membershipType, invoice));
    return fee?.billingBasis ?? null;
  };

  /**
   * #2147 FINDING 1 + #2161 (D1): whether one holder suppresses ITS family
   * group's PER_FAMILY charge. Coverage trigger: an active claim from a
   * PER_FAMILY charge for THIS family group suppresses (a PER_MEMBER charge's
   * coverage does not). Bare live-invoice trigger (legacy, no charge row):
   * suppress only if the holder's OWN resolved basis is PER_FAMILY. A member
   * with several live invoices (ALP-1343) holds the family when ANY of them
   * would hold it alone.
   *
   * `ownChargeIds`: the charges the asking confirm has written so far. A family
   * on two PER_FAMILY types is billed one charge for each, so the first must not
   * hold back the second.
   */
  const judge = async (row: FamilyInvoiceHolder, ownChargeIds: readonly string[] = []): Promise<FamilyHoldVerdict> => {
    const sub = row.member.subscriptions[0];
    const coverageSuppresses = (sub?.chargeCoverage ?? []).some(
      (claim) => claim.charge.billingBasis === "PER_FAMILY"
        && claim.charge.familyGroupId === row.familyGroupId
        && !ownChargeIds.includes(claim.chargeId),
    );
    if (coverageSuppresses) return { holds: true, basisUnresolvable: false, invoice: row.liveInvoices[0] ?? null, rowStatus: sub?.status ?? null };
    let passed: FamilyHoldVerdict = { holds: false, differenceInvoiceFor: null, invoice: null };
    for (const invoice of row.liveInvoices) {
      const verdict = await judgeInvoice(row, invoice);
      if (verdict.holds) return verdict;
      if (!passed.differenceInvoiceFor) passed = verdict;
    }
    return passed;
  };

  /** One live invoice, judged on its own: the bare-invoice half of {@link judge}. */
  const judgeInvoice = async (row: FamilyInvoiceHolder, invoice: LiveInvoice): Promise<FamilyHoldVerdict> => {
    const [sub] = row.member.subscriptions;
    // #2161 FINDING 1 (FAIL CLOSED): a bare live-invoice holder (no PER_FAMILY
    // coverage claim) suppresses its family unless its OWN basis PROVABLY
    // resolves to a non-PER_FAMILY (PER_MEMBER-ish) value. A null / unresolvable
    // basis — NOT_REQUIRED type, no resolvable type, or no fee row for the type
    // — keeps the family SUPPRESSED rather than silently minting a second family
    // invoice off a not-yet-billed child (e.g. a Life Member parent holding the
    // legacy family invoice resolves to a NOT_REQUIRED basis of null). Suppression
    // lifts ONLY on a proven PER_MEMBER basis — the sole basis under which the
    // holder's live invoice can be their own per-member invoice. PER_FAMILY and
    // NO_INVOICE holders never generate a personal invoice, so a live invoice on
    // them can only be a legacy/family invoice and must keep suppressing. Escape
    // paths for a family wrongly suppressed this way: fix the holder's membership
    // type / fee config, or void the stale invoice in Xero (link nulled + coverage
    // released, then the group re-bills as one entry — see
    // docs/guides/subscriptions.md).
    const basis = await billingBasisOf(row.member, invoice);
    if (basis === "PER_MEMBER") return { holds: false, differenceInvoiceFor: null, invoice: null };
    // #4110 review rounds 4 and 5: a bare invoice held by a member a closed
    // charge for this family and type covered without a standing payment —
    // exempt at a close, or reversed under an older charge — is Finance's
    // difference invoice (decision 4), and the closed charge decides whether
    // the family owes, so it does not suppress. Any other bare invoice,
    // including one held by a member paid at the newest close (their own
    // family invoice), keeps suppressing as #2161 requires.
    //
    // Billing review fix: a holder's bare invoice can be the difference
    // invoice for either axis's closed family charge. Holders are stored under
    // the CLOSED CHARGE's own axis key, so this lookup key must be built the
    // same way: from the holder's own CURRENT category assignment when active,
    // never hardcoding subscriptionCategoryId null. A holder reassigned off
    // that category since the charge closed misses here — the same staleness
    // the main loop's own assignment-first resolution already accepts
    // everywhere else.
    const category = activeCategoryOf(row.member);
    const membershipType = membershipTypeOf(row.member);
    const holderKey = category || membershipType
      ? chargeFamilyAxisKey({
          seasonYear,
          familyGroupId: row.familyGroupId,
          membershipTypeId: category ? null : membershipType?.id ?? null,
          subscriptionCategoryId: category?.id ?? null,
        })
      : null;
    if (holderKey && resolve.isDifferenceInvoiceHolder(holderKey, row.memberId)) {
      return { holds: false, differenceInvoiceFor: holderKey, invoice };
    }
    return { holds: true, basisUnresolvable: basis == null, invoice, rowStatus: sub && sub.xeroInvoiceId === invoice.id ? sub.status : null };
  };

  // The difference invoices the preview let past, as its warning about an entry
  // billed beside one names them (CLOSED_FAMILY_REBILL_BESIDE_INVOICE).
  const warnedInvoices = new Set<string>();
  const warnedInvoiceKey = ({ familyGroupId, memberId }: FamilyInvoiceHolder, { invoice }: FamilyHoldVerdict) =>
    JSON.stringify([familyGroupId, memberId, invoice?.number ?? invoice?.id]);

  // Whether a charge closed as already paid still bills its family (#4110), and
  // whose invoice may be its difference invoice, both turn on who it covered is
  // settled. The preview worked that out from these answers, so a changed one
  // means asking it again rather than deciding it a second time here.
  const isClosedCoverUnchanged = async (familyGroupId: string): Promise<boolean> => {
    const cover = resolve.settledUnderClosedCharges(familyGroupId);
    if (!cover) return true;
    const rows = await db.memberSubscription.findMany({
      where: { seasonYear, memberId: { in: [...cover.keys()] } },
      select: { memberId: true, status: true },
    });
    const settledNow = new Map(rows.map((row) => [row.memberId, isSubscriptionSettled(row.status)]));
    return [...cover].every(([memberId, settled]) => settledNow.get(memberId) === settled);
  };

  return {
    /** The preview's question, asked of every holder in the season. */
    async judgeForPreview(row: FamilyInvoiceHolder): Promise<FamilyHoldVerdict> {
      const verdict = await judge(row);
      if (!verdict.holds && verdict.differenceInvoiceFor) warnedInvoices.add(warnedInvoiceKey(row, verdict));
      return verdict;
    },
    /**
     * ALP-1303: whether nothing has come to hold this family back since the
     * preview, on `db` as it stands now. A Xero check links an invoice, and an
     * officer marks a family or a payment, without the season key, so any of
     * them can commit after the confirm rebuilt its preview. A difference
     * invoice this entry (`familyAxisKey`) should have warned about, and did
     * not, counts too. These are plain reads that lock nothing: what commits
     * after them is not seen.
     */
    async isFamilyStillClear(familyGroupId: string, familyAxisKey: string, ownChargeIds: readonly string[]): Promise<boolean> {
      if ((await findActiveFamilyInvoiceMarkers(db, { seasonYear, familyGroupId })).length > 0) return false;
      if (!(await isClosedCoverUnchanged(familyGroupId))) return false;
      const holders = await findFamilyInvoiceHolders(db, { seasonYear, familyGroupId });
      await resolve.loadRoleDefaultTypes(holders.map((row) => row.member));
      for (const holder of holders) {
        const verdict = await judge(holder, ownChargeIds);
        if (verdict.holds) return false;
        if (verdict.differenceInvoiceFor === familyAxisKey && !warnedInvoices.has(warnedInvoiceKey(holder, verdict))) return false;
      }
      return true;
    },
  };
}

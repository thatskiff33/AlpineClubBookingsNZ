import { adminMenuPath } from "@/lib/admin-menu-path";
import { createHmac, timingSafeEqual } from "crypto";
import {
  AccessRole,
  Role,
  SchoolMemberClassificationKind,
  type Member,
  type Prisma,
} from "@prisma/client";
import { reconcileEmailInheritanceForMemberChange } from "@/lib/member-email-inheritance";
import { actorIsFullAdmin, wouldRemoveLastFullAdmin } from "@/lib/admin-account-guards";
import { memberHoldsFullAdminRole } from "@/lib/access-roles";
import { buildStructuredAuditLogCreateArgs, getAuditRequestContext } from "@/lib/audit";
import {
  describeChildSideDepth,
  describeParentSideDepth,
  MAX_FAMILY_LINK_GENERATIONS,
  MAX_PARENT_LINK_CHAIN_LENGTH,
} from "@/lib/member-family-link-depth";
import { OPEN_DELETION_REQUEST_STATUSES } from "@/lib/deletion-request-decision";
import { deleteOwnedMemberPhotoBlobs } from "@/lib/member-photo";
import { memberDisplayName } from "@/lib/member-serialization";
import { isBookingJournalInactive, postMemberCreditMergeTransfer, postMemberMergeTransfer, resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { MemberCreditLedgerBusyError, tryLockMemberCreditLedgers } from "@/lib/member-credit-ledger-lock";
import { lockFamilyGroupsOf } from "@/lib/family-group-membership";
import { prisma } from "@/lib/prisma";
import { getAuthSecret, requireAuthSecret } from "@/lib/runtime-config";
import { findMemberContactChangeMergeBlocker } from "@/lib/xero-contact-create-recovery";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { lockAdultMemberHostingPolicySet } from "@/lib/adult-member-hosting-policy-set";
import { lockHostingCoverageOwners } from "@/lib/adult-member-hosting-coverage-lock";
import { buildMemberMergeHostingCoveragePlan, enqueueMemberMergeHostingCoveragePlan, memberMergeHostingCoveragePlanFingerprint } from "@/lib/adult-member-hosting-merge-coverage-plan";
import {
  HostingCoverageParticipantRetryError,
  proveMemberMergeHostingCoverageParticipants,
  withMemberMergeParticipantRows,
  type HostingCoverageQueueParticipantProof,
} from "@/lib/adult-member-hosting-queue-participants";
import { lockCapturedLoserOwnedBookings, MemberMergeBookingOwnershipDriftError } from "@/lib/member-merge-booking-lock";
import { describePartnerSharedSweepReason, partnerShareSweepCounterpartNames, partnerShareSweepNights, type SweptPartnerSharedAllocation } from "@/lib/partner-share-sweep";
import { acquireMemberMergePartnerSharedLodgeLocks, lockPartnerShareLodgesAppearedSincePrefix, UnlockedPartnerShareLodgeError } from "@/lib/partner-share-sweep-locks";
import { sweepUnbackedFutureSharedDoublesWithLocksHeld } from "@/lib/partner-share-unbacked-sweep";
import { sendAdminPartnerShareSweptAlert } from "@/lib/email";
import logger from "@/lib/logger";
import { acquireMemberPartnerLinkLocks } from "@/lib/member-partner-lock";
import { canonicalPartnerPair } from "@/lib/member-partner-link-shared";
import { acquireMemberLifecycleLocks } from "@/lib/member-lifecycle-lock";
import {
  MEMBER_PARENT_PARTNER_CONFLICT_MESSAGE,
  acquireMemberParentPartnerPairLocks,
  isMemberParentPartnerExclusionViolation,
  loadMemberMergeExclusivityTopology,
} from "@/lib/member-parent-partner-exclusivity";
import { clubTodayDateOnlyInstant } from "@/lib/club-time/server";
import { MONEY_ROSTER_DROP_NOTES } from "@/lib/member-merge-drop-notes";
import { MEMBER_MERGE_RELATION_SPECS, mergeDelegate } from "@/lib/member-merge-relations";
import { MEMBER_MERGE_PAYMENT_ATTRIBUTION_SPEC, moveMergedPaymentAttributionLast } from "@/lib/member-merge-payment-attribution";
import { captureMemberMergeMoveRowIds, findMemberMergeResidualReferences } from "@/lib/member-merge-residual-references";
import {
  diffFieldMergePatches,
  mergeMemberFields,
  type FieldMergeRow,
} from "@/lib/member-merge-field-rules";
import { attachMergeDietaryRequirements, isDietaryFieldEnabled } from "@/lib/member-dietary";
import { redactDietaryMergeRow } from "@/lib/member-dietary-field";
import { isPrismaUniqueConstraintError } from "@/lib/prisma-errors";

/**
 * E11 (#1937) — additive, master-wins member profile merge.
 *
 * The whole operation runs in ONE interactive transaction guarded first by the
 * hosting policy-set lock, then — since #2595, because merge repairs future
 * shared-double bed placements it invalidates — every affected lodge capacity
 * key in sorted order (and deliberately NOT the global cohort `lock(1)`, whose
 * cost over a 120s merge is why the lodge set is derived from future
 * guest-nights instead), then the dual `member-lifecycle:{id}` advisory lock, so
 * the fixed lodge -> member order holds, and finally the two
 * `member-partner-link:{id}` keys — because merge both re-points partner links
 * and reads them to decide which future shared doubles to delete
 * (see docs/CONCURRENCY_AND_LOCKING.md).
 * The hosting drain takes the same sorted keys for its claimed owner and actor,
 * then refreshes the exact queue payload. For a queue row that already exists,
 * this handshake starts here, before any relation move. After the moves, one
 * sorted Member row-lock statement covers master, loser and the exact queue
 * owners, followed by a plan re-read and late queue-pointer sweeps. Policy and
 * config-transfer reconciliation cannot interleave because it shares the
 * policy-set lock.
 * It re-points every Member-referencing relation onto the master, additively
 * fills the master's blank scalar fields from the loser, removes any future
 * shared DOUBLE bed the merge left without a confirmed partnership behind it
 * (#2595, step 3b, alerted after commit), tidies the loser's
 * Xero links, writes one critical audit, and hard-deletes the loser. There are
 * NO Xero API calls anywhere in this module — the loser's Xero contact is left
 * for manual clean-up (surfaced as a preview warning).
 *
 * WHAT IS NOT IN HERE (#3128). The declarative half was split out when this was
 * the largest production file in the repository. (Four test files are larger.)
 * `member-merge-relations.ts` holds the table classifying every
 * Member-referencing relation into a bucket; `member-merge-snapshot-columns.ts`
 * the scalar columns captured in the loser's snapshot;
 * `member-merge-schema-coverage.ts` the DMMF and `schema.prisma` checks that
 * fail CI when either list falls behind the schema; and
 * `member-merge-field-rules.ts` the master-wins scalar field merge.
 *
 * ALL FOUR ARE LEAVES: none of them imports anything from here, and none reads
 * the database, opens a transaction or takes a lock. That is the property that
 * made them separable, and it is the property to preserve — if one of them ever
 * needs something from this file, the seam was wrong rather than the import.
 *
 * THIS FILE IMPORTS ONLY TWO OF THEM, and the other two are worth being honest
 * about. `member-merge-relations.ts` and `member-merge-field-rules.ts` are read
 * here. `member-merge-snapshot-columns.ts` and `member-merge-schema-coverage.ts`
 * have NO production consumer at all: their only reader is
 * `member-merge-dmmf.test.ts`. That was already true when they lived inside this
 * file as exports nothing here used — the split did not create it, it made it
 * visible. They stay in `src/lib/` rather than moving under `__tests__` because
 * the snapshot column list is a statement about what a merge preserves, which is
 * a product decision a test happens to enforce, not a test fixture. Do not read
 * "the engine depends on all four", because it depends on two.
 */

export type MergeDbClient = Prisma.TransactionClient | typeof prisma;

export class MemberMergeError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400,
    public readonly code?: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "MemberMergeError";
  }
}

/** The booking-ownership 409. The count check and a spent booking wait both use it (#4860). */
function bookingOwnershipDrift(): MemberMergeError {
  return new MemberMergeError(
    "Booking ownership changed while the merge was running. Nothing was saved. Re-run the preview and try again.",
    409,
    "merge_drift_in_transaction",
    { driftFields: ["Booking.member"] },
  );
}

// ---------------------------------------------------------------------------
// Relation classification (the declarative FK universe)
// ---------------------------------------------------------------------------

/**
 * The Member self-relation FK columns — the family links: parent, secondary
 * parent, email inheritance, details-confirmed-by. Derived from the spec
 * table's `selfRelation` flag, which is HAND-WRITTEN — the derivation alone
 * guarantees nothing about a fifth self-relation. What enforces it is the
 * DMMF/schema test in member-merge-dmmf.test.ts, which asserts the flag in
 * both directions against the schema (every singular Member→Member FK-owning
 * relation is flagged, only those, all bucket `move`), so a new self-relation
 * added WITHOUT the flag fails CI instead of silently escaping both the
 * under-lock drift re-check in `executeMemberMerge` and #2445's
 * master-row-excluding, id-bounded sweep (#2437).
 */
export const MEMBER_SELF_RELATION_COLUMNS: readonly string[] =
  MEMBER_MERGE_RELATION_SPECS.filter((s) => s.selfRelation).map((s) => s.column);

export type FamilyLinkDrift = {
  /** The self-relation column that moved. */
  column: string;
  /**
   * Which side moved: the master's own outgoing link, the duplicate's own
   * outgoing link, or another member's row that still points AT the duplicate
   * after the moves (an inbound link written mid-merge).
   */
  where: "master" | "duplicate" | "inbound";
};

/**
 * #2437 — the family links on which the under-lock state disagrees with the
 * transaction-opening snapshot the merge plan was built from.
 *
 * The four self-relation columns are written by admin paths that take no
 * `member-lifecycle` advisory lock (`admin-members-service.ts` and the
 * dependents link route), so a link can land between the merge's opening
 * snapshot and its writes. #2445 already stopped the CORRUPTION arm of that
 * race — `applyMoves` excludes the master's own row, so the master can never
 * become its own parent. What remained was SILENT LOSS: a link pointing at the
 * duplicate that lands mid-merge survives the moves un-repointed, and the
 * duplicate's hard-delete then nulls it via `onDelete: SetNull` — no error, no
 * warning, no audit entry; the admin's just-saved link is simply gone. This
 * differ detects every such interleaving from the fresh under-lock read so the
 * merge can refuse with the same 409 the field-patch drift check uses (owner
 * decision 1 Aug 2026: detect and refuse; deliberately NOT a new advisory-lock
 * participant and NOT a DB CHECK constraint).
 *
 * "Unchanged" is measured against what the merge ITSELF has done to these
 * columns by the time of the fresh read, not against the raw snapshot:
 *
 *  - MASTER row: step 1 (`nullSelfRelationCycles`) nulls a snapshot value equal
 *    to the loser id, and `applyMoves` excludes the master's row, so the
 *    expected value is the snapshot's with that one transform applied. Step 1
 *    is VALUE-CONDITIONAL and 409s itself when the pointer moved under it, and
 *    a successful null holds the master's row lock to commit — that pairing is
 *    what makes the `null` expectation here enforceable rather than a
 *    tautology over step 1's own write (the differ still fails closed on a
 *    surviving pointer as defense-in-depth). The live master-arm detections at
 *    this step are therefore the columns step 1 did NOT touch.
 *  - DUPLICATE row: step 3 (`applyMoves`) re-points captured non-master rows
 *    whose column equals the loser id — including, degenerately, the
 *    duplicate's own.
 *  - INBOUND rows: after step 3 no OTHER row may still reference the loser in
 *    any of the four columns; one that does was written after the token
 *    re-derivation captured that column's rows (the moves are id-bounded to
 *    that capture, so a later row is deliberately NOT swept) and would be
 *    silently nulled by the hard-delete — or, had it been swept, silently
 *    absorbed onto the master without the family-graph guards ever seeing it.
 *
 * Values are normalised with `?? null` so an absent column (a narrower select,
 * a mock row) compares like a null one.
 */
export function diffSelfRelationLinkState(params: {
  masterId: string;
  loserId: string;
  masterSnapshot: Record<string, unknown>;
  loserSnapshot: Record<string, unknown>;
  masterAtWrite: Record<string, unknown>;
  loserAtWrite: Record<string, unknown>;
  /** Rows other than master/loser still referencing the loser at write time. */
  inboundAtWrite: readonly Record<string, unknown>[];
}): FamilyLinkDrift[] {
  const value = (row: Record<string, unknown>, column: string): unknown =>
    row[column] ?? null;
  const drifts: FamilyLinkDrift[] = [];
  for (const column of MEMBER_SELF_RELATION_COLUMNS) {
    const masterSnapshotValue = value(params.masterSnapshot, column);
    const masterExpected =
      masterSnapshotValue === params.loserId ? null : masterSnapshotValue;
    if (value(params.masterAtWrite, column) !== masterExpected) {
      drifts.push({ column, where: "master" });
    }

    const loserSnapshotValue = value(params.loserSnapshot, column);
    const loserExpected =
      loserSnapshotValue === params.loserId ? params.masterId : loserSnapshotValue;
    if (value(params.loserAtWrite, column) !== loserExpected) {
      drifts.push({ column, where: "duplicate" });
    }

    if (params.inboundAtWrite.some((row) => value(row, column) === params.loserId)) {
      drifts.push({ column, where: "inbound" });
    }
  }
  return drifts;
}

/**
 * Club-admin vocabulary for the four self-relation columns, matching the
 * changelog's register ("who a member's parent or second parent is, whose
 * email address they share, and who confirmed their details"). The 409 message
 * is the WHOLE admin-facing contract — the merge page renders `data.error`
 * verbatim and never reads `details` — so it must not name raw database
 * columns; the raw column stays in `details.driftFamilyLinks` for machine
 * consumers and the audit trail. Unknown columns (a future fifth
 * self-relation) fall back to the column name rather than hiding.
 */
const FAMILY_LINK_LABELS: Record<string, string> = {
  parentMemberId: "parent",
  secondaryParentId: "second parent",
  inheritEmailFromId: "shared email address",
  // #2716: the CHOICE behind the shared address, which the merge moves in step
  // with the pointer. Two labels rather than one because a drift on either is a
  // real, separately-recoverable state, and collapsing them would tell an admin
  // the addresses conflict when what conflicts is who was chosen.
  inheritEmailChoiceId: "who the shared email address was inherited from",
  detailsConfirmedByMemberId: "details confirmed by",
};

/** Plain-English rendering of one family-link drift entry for the 409 message. */
export function describeFamilyLinkDrift(drift: FamilyLinkDrift): string {
  const label = FAMILY_LINK_LABELS[drift.column] ?? drift.column;
  switch (drift.where) {
    case "master":
      return `${label} (on the surviving member)`;
    case "duplicate":
      return `${label} (on the duplicate)`;
    case "inbound":
      return `${label} (another member now links to the duplicate)`;
  }
}

/**
 * The one 409 every family-link drift arm throws (#2437): step 1's
 * value-conditional nulling when the master's pointer moved under it, and the
 * step-5 under-lock differ. Same code and message register as the #2243 field
 * drift so the route and the merge page need no new handling.
 */
function familyLinkDriftError(drifts: readonly FamilyLinkDrift[]): MemberMergeError {
  return new MemberMergeError(
    `These family links changed while the merge was running: ${drifts
      .map(describeFamilyLinkDrift)
      .join(", ")}. ` +
      "Nothing was saved. Re-run the preview and try again.",
    409,
    "merge_drift_in_transaction",
    { driftFamilyLinks: [...drifts] },
  );
}

// ---------------------------------------------------------------------------
// Partner-link merge plan (pure)
// ---------------------------------------------------------------------------

export type PartnerLinkRow = {
  id: string;
  memberAId: string;
  memberBId: string;
  status: string;
};

export type PartnerLinkPlan = {
  deleteIds: string[];
  updates: { id: string; memberAId: string; memberBId: string }[];
  warnings: string[];
};

/**
 * Re-point the loser's partner links onto the master, honouring the
 * `memberAId < memberBId` CHECK, deleting self-pairs and duplicates, and
 * keeping at most one CONFIRMED partner for the master.
 */
export function planPartnerLinkMerge(
  loserLinks: readonly PartnerLinkRow[],
  masterLinks: readonly PartnerLinkRow[],
  masterId: string,
  loserId: string,
): PartnerLinkPlan {
  const deleteIds: string[] = [];
  const updates: { id: string; memberAId: string; memberBId: string }[] = [];
  const warnings: string[] = [];

  // Track master's partners (pairs already present) and confirmed state, folding
  // in each re-pointed loser link so later loser links see the new reality.
  // The master<->loser pair itself is excluded: it becomes a self-pair and is
  // deleted, so a CONFIRMED master<->loser link must NOT count as the master's
  // confirmed partner (a loser's genuine CONFIRMED link to a third member is
  // re-pointed, not dropped).
  const masterPartners = new Set<string>();
  let masterHasConfirmed = false;
  for (const link of masterLinks) {
    const other = link.memberAId === masterId ? link.memberBId : link.memberAId;
    if (other === loserId) continue;
    masterPartners.add(other);
    if (link.status === "CONFIRMED") masterHasConfirmed = true;
  }

  for (const link of loserLinks) {
    const other = link.memberAId === loserId ? link.memberBId : link.memberAId;

    if (other === masterId) {
      // Loser <-> master link becomes a self-pair after re-point.
      deleteIds.push(link.id);
      continue;
    }

    if (masterPartners.has(other)) {
      // Master is already linked to this partner: drop loser's duplicate.
      deleteIds.push(link.id);
      if (link.status === "CONFIRMED") {
        warnings.push(
          `Duplicate partner link with the same member dropped (master already linked).`,
        );
      }
      continue;
    }

    if (link.status === "CONFIRMED" && masterHasConfirmed) {
      // Master already has its one confirmed partner; drop loser's confirmed link.
      deleteIds.push(link.id);
      warnings.push(
        `Loser's confirmed partner link dropped — the master already has a confirmed partner.`,
      );
      continue;
    }

    const pair = canonicalPartnerPair(masterId, other);
    updates.push({ id: link.id, ...pair });
    masterPartners.add(other);
    if (link.status === "CONFIRMED") masterHasConfirmed = true;
  }

  return { deleteIds, updates, warnings };
}

// ---------------------------------------------------------------------------
// Preview token (HMAC over ids + both updatedAt + outcome digest)
// ---------------------------------------------------------------------------

const PREVIEW_TOKEN_VERSION = 1;

// Production requires the auth secret (#4638); elsewhere a local key is the fallback.
function getPreviewSecret(): string {
  if (process.env.NODE_ENV === "production") {
    return requireAuthSecret(
      "AUTH_SECRET or NEXTAUTH_SECRET is required for member merge preview tokens",
    );
  }
  return getAuthSecret() ?? "member-merge-preview-local-secret";
}

function outcomeDigest(preview: MemberMergePreviewCore): string {
  const canonical = JSON.stringify({
    fieldMerge: preview.fieldMerge.map((r) => ({ f: r.field, r: r.result, s: r.source })),
    relationMoves: preview.relationMoves,
    collisions: preview.collisions,
    blockers: preview.blockers.map((b) => b.code),
  });
  return createHmac("sha256", getPreviewSecret()).update(canonical).digest("hex");
}

function tokenPayload(
  masterId: string,
  loserId: string,
  masterUpdatedAt: Date,
  loserUpdatedAt: Date,
  preview: MemberMergePreviewCore,
): string {
  return JSON.stringify({
    version: PREVIEW_TOKEN_VERSION,
    masterId,
    loserId,
    masterUpdatedAt: masterUpdatedAt.toISOString(),
    loserUpdatedAt: loserUpdatedAt.toISOString(),
    digest: outcomeDigest(preview),
  });
}

export function buildMemberMergePreviewToken(
  masterId: string,
  loserId: string,
  masterUpdatedAt: Date,
  loserUpdatedAt: Date,
  preview: MemberMergePreviewCore,
): string {
  return createHmac("sha256", getPreviewSecret())
    .update(tokenPayload(masterId, loserId, masterUpdatedAt, loserUpdatedAt, preview))
    .digest("hex");
}

function verifyPreviewToken(expected: string, provided: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Preview types
// ---------------------------------------------------------------------------

export type MergeBlocker = { code: string; label: string; count?: number };

export type MemberMergePreviewCore = {
  fieldMerge: FieldMergeRow[];
  relationMoves: { model: string; count: number }[];
  collisions: { model: string; resolution: string; count: number }[];
  blockers: MergeBlocker[];
  warnings: string[];
};

export type MemberMergePreview = MemberMergePreviewCore & {
  masterId: string;
  loserId: string;
  masterName: string;
  loserName: string;
  confirmationPhrase: string;
  previewToken: string;
};

// ---------------------------------------------------------------------------
// Guards (preview AND re-checked in-transaction)
// ---------------------------------------------------------------------------

type GuardMember = Pick<
  Member,
  "id" | "active" | "archivedAt" | "firstName" | "lastName" | "email"
> & { accessRoles: { role: AccessRole | null }[] };

/** Normalise a confirmation phrase: trim + collapse internal whitespace. */
export function normalizeConfirmationText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function memberMergeConfirmationPhrase(loserName: string): string {
  return `MERGE ${normalizeConfirmationText(loserName)}`;
}

async function countPendingLifecycleOrFamily(
  db: MergeDbClient,
  memberId: string,
): Promise<number> {
  const [lifecycle, family, deletion] = await Promise.all([
    db.memberLifecycleActionRequest.count({
      where: { memberId, status: "REQUESTED" },
    }),
    db.familyGroupJoinRequest.count({
      where: {
        status: "PENDING",
        OR: [
          { requesterId: memberId },
          { invitedMemberId: memberId },
          { linkedMemberId: memberId },
          { subjectMemberId: memberId },
        ],
      },
    }),
    // An open self-service account-deletion request must block the merge:
    // DeletionRequest.member is classified `move`, so without this guard a
    // loser's pending deletion would silently re-point to the master and a
    // later approval would anonymise/wipe the MERGED record (cross-check:
    // MEMBER_DELETE_BLOCKER_SPECS `account_deletion_requests`).
    db.deletionRequest.count({
      where: { memberId, status: { in: OPEN_DELETION_REQUEST_STATUSES } },
    }),
  ]);
  return lifecycle + family + deletion;
}

/**
 * A RUNNING member-contact CREATE is the short-lived reservation that fences its
 * provider call against merge. A provider-created contact whose local Member
 * link failed is the durable recovery form of that same identity proof.
 * `XeroSyncOperation.localId` deliberately has no Member foreign key, so refuse
 * either exact state before deleting a participant.
 */
async function evaluateContactCreateRecoveryBlockers(
  db: MergeDbClient,
  masterId: string,
  loserId: string,
): Promise<MergeBlocker[]> {
  const [masterPending, loserPending] = await Promise.all([
    findMemberContactChangeMergeBlocker(masterId, db),
    findMemberContactChangeMergeBlocker(loserId, db),
  ]);
  const blockers: MergeBlocker[] = [];
  // #2623 T7: name the exact operation and the screen that clears it. A member
  // whose link has since been repaired reads as clean everywhere else, so an
  // unexplained refusal left the operator with nothing to search for.
  const remedy = (operationId: string) =>
    `Wait for it to finish, or resolve the failed Xero operation (${operationId}) under ${adminMenuPath("xero", { within: ["Xero Operations"] })}, before merging.`;
  if (masterPending) {
    blockers.push({
      code: "master_xero_contact_create_recovery_pending",
      label: `The master has a Xero contact change in progress or awaiting local-link recovery. ${remedy(masterPending.operationId)}`,
    });
  }
  if (loserPending) {
    blockers.push({
      code: "loser_xero_contact_create_recovery_pending",
      label: `The duplicate has a Xero contact change in progress or awaiting local-link recovery. ${remedy(loserPending.operationId)}`,
    });
  }
  return blockers;
}

/**
 * Full guard matrix, shared by preview and execute. Returns structured blockers
 * (non-throwing) so the preview can render them; execute throws on any blocker.
 */
export async function evaluateMemberMergeGuards(params: {
  db: MergeDbClient;
  actorMemberId: string;
  master: GuardMember | null;
  loser: GuardMember | null;
  masterId: string;
  loserId: string;
}): Promise<MergeBlocker[]> {
  const { db, actorMemberId, master, loser, masterId, loserId } = params;
  const blockers: MergeBlocker[] = [];

  if (masterId === loserId) {
    blockers.push({ code: "same_member", label: "A member cannot be merged into itself." });
    return blockers;
  }
  if (!master) {
    blockers.push({ code: "master_missing", label: "The master member was not found." });
  }
  if (!loser) {
    blockers.push({ code: "loser_missing", label: "The duplicate member was not found." });
  }
  if (!master || !loser) return blockers;

  if (!(await actorIsFullAdmin(db, actorMemberId))) {
    blockers.push({
      code: "not_full_admin",
      label: "Only a Full Admin can merge member profiles.",
    });
  }

  if (!master.active || master.archivedAt) {
    blockers.push({
      code: "master_inactive",
      label: "The master member must be active and not archived.",
    });
  }

  if (loserId === actorMemberId) {
    blockers.push({
      code: "loser_is_actor",
      label: "You cannot merge your own member record into another.",
    });
  }

  if (memberHoldsFullAdminRole(loser)) {
    blockers.push({
      code: "loser_is_admin",
      label: "The duplicate holds an admin access role. Demote it before merging.",
    });
  }
  if (await wouldRemoveLastFullAdmin(db, loserId)) {
    blockers.push({
      code: "loser_last_admin",
      label: "The duplicate is the last Full Admin and cannot be removed.",
    });
  }

  const [masterPending, loserPending] = await Promise.all([
    countPendingLifecycleOrFamily(db, masterId),
    countPendingLifecycleOrFamily(db, loserId),
  ]);
  if (masterPending > 0) {
    blockers.push({
      code: "master_pending_requests",
      label: "The master has pending lifecycle/deletion/family requests. Resolve them first.",
      count: masterPending,
    });
  }
  if (loserPending > 0) {
    blockers.push({
      code: "loser_pending_requests",
      label: "The duplicate has pending lifecycle/deletion/family requests. Resolve them first.",
      count: loserPending,
    });
  }

  // A MEANINGFUL loser subscription (invoiced / paid / charge-covered) that
  // collides with ANY master row for the same season would be dropped by the
  // keep-master resolver — deleting payment history (and a coverage-backed row
  // would surface as a late P2003, MembershipSubscriptionChargeCoverage is
  // onDelete: Restrict). Block regardless of whether the MASTER's row is
  // meaningful: a meaningless master row must never absorb a paid loser row.
  // Only a meaningless colliding loser row may be dropped by the resolver.
  const blockedSeasons = await countBlockedSubscriptionSeasons(db, masterId, loserId);
  if (blockedSeasons > 0) {
    blockers.push({
      code: "subscription_collision",
      label:
        "The duplicate has an invoiced/paid membership subscription for a season the master also has a subscription row for. Resolve the duplicate subscription before merging.",
      count: blockedSeasons,
    });
  }

  // A SCHOOL IS NOT A PERSON, AND A MERGE SAYS TWO ROWS ARE ONE PERSON
  // (#3369, stage 4 of programme #2912; `INV-LIFE`).
  //
  // Every school the club ever took a booking from used to be a Member row with
  // the school's name in `firstName` and a blank surname. Stage 4 moved those
  // bookings onto the school's `Organisation` and left the row behind, holding
  // nothing but its history. Folding one of those rows into a person — in
  // either direction — would put a school's past under a person's name and
  // re-create the school-as-person model this whole programme exists to end.
  //
  // TWO TESTS, AND THE SECOND IS WHY THIS COVERS THE CLASS RATHER THAN A
  // POPULATION.
  //
  // The first is the RECORDED classification: `SchoolMemberClassification` is
  // what an officer or the census decided, with its evidence, so the refusal can
  // say which decision it is acting on. A row classified PERSON is a real
  // teacher and merges exactly as anyone else does — the common case, and
  // deliberately not blocked.
  //
  // On its own that would have covered only the rows the cutover census reached.
  // The census asks about members that OWN A BOOKING, and the school approval's
  // hold-recovery path still mints a school-shaped contact — the school's name,
  // a blank surname, `role: SCHOOL`, no login — AFTER the census has run. Such a
  // row is never classified, so a guard reading the table alone would let a
  // school minted last week merge into a person with no blocker at all.
  //
  // So the second test is the SHAPE, and using a shape here is sound where using
  // one to CLASSIFY would not be. The classification module refuses to call a
  // blank surname plus no login a proof — quite right, because it is deciding
  // what a row IS. This is deciding whether to REFUSE, and the shape is exactly
  // the "cannot tell" the census hands to a person: an unclassified row that
  // looks like a school is a question, and a merge is not the place to answer
  // one. An officer who knows it is a teacher records that with
  // `pnpm run db:school-classification-census --classify <id> --as PERSON`,
  // which takes any member id, and the merge then proceeds.
  //
  // If a school really has been recorded twice, the two `Organisation` records
  // are what an officer merges — a decision about the school, taken where the
  // school lives.
  const classified = await db.schoolMemberClassification.findMany({
    where: { memberId: { in: [masterId, loserId] } },
    select: { memberId: true, classification: true },
  });
  const classifiedById = new Map(
    classified.map((row) => [row.memberId, row.classification]),
  );
  const schoolShaped = await db.member.findMany({
    where: {
      id: { in: [masterId, loserId] },
      role: Role.SCHOOL,
      lastName: "",
      canLogin: false,
    },
    select: { id: true },
  });
  const schoolShapedIds = new Set(schoolShaped.map((row) => row.id));

  const organisationSides = [masterId, loserId].filter((id) => {
    const recorded = classifiedById.get(id);
    if (recorded === SchoolMemberClassificationKind.ORGANISATION) return true;
    // A recorded PERSON outranks the shape: that is somebody's decision, made
    // with evidence this function cannot see.
    if (recorded === SchoolMemberClassificationKind.PERSON) return false;
    return schoolShapedIds.has(id);
  });
  if (organisationSides.length > 0) {
    const sides = organisationSides.map((id) =>
      id === masterId ? "master" : "duplicate",
    );
    const undecided = organisationSides.some((id) => !classifiedById.has(id));
    const howToProceed = undecided
      ? " If it is really a person, record that decision first: pnpm run db:school-classification-census --classify <memberId> --as PERSON --by \"<you>\" --because \"<what you checked>\"."
      : "";
    blockers.push({
      code: "organisation_row",
      label:
        sides.length === 2
          ? `Both records are schools, not people. Merge the two organisation records instead.${howToProceed}`
          : `The ${sides[0]} record is a school, not a person, and cannot be merged with one. If two records exist for the same school, merge the organisations instead.${howToProceed}`,
      count: organisationSides.length,
    });
  }

  blockers.push(...(await evaluateFamilyLinkGraphBlockers(db, masterId, loserId)));
  const exclusivityTopology = await loadPlannedMemberMergeExclusivityTopology(
    db,
    masterId,
    loserId,
  );
  if (exclusivityTopology.conflictingPairCount > 0) {
    blockers.push({
      code: "parent_partner_overlap",
      label: MEMBER_PARENT_PARTNER_CONFLICT_MESSAGE,
      count: exclusivityTopology.conflictingPairCount,
    });
  }
  blockers.push(
    ...(await evaluateContactCreateRecoveryBlockers(db, masterId, loserId)),
  );

  return blockers;
}

/**
 * #2255: merge is a parent-link WRITER, and until now an ungated one.
 *
 * It never creates a link by hand, which is exactly why it slipped past the
 * per-link guards: `applyMoves` re-points every inbound `parentMemberId` /
 * `secondaryParentId` from the loser onto the master, and the master keeps its
 * own outbound links. Collapsing two nodes into one therefore JOINS their
 * family chains, and two things the link-time cap forbids become reachable:
 *
 *  - DEPTH. Master four generations deep with nobody below, loser heading three
 *    generations of its own — neither breaches the cap alone, and the merged
 *    node spans six generations.
 *  - CYCLES. If master and loser are already related by parentage in either
 *    direction, the merged node becomes its own ancestor. `nullSelfRelationCycles`
 *    does not catch this: it only nulls MASTER columns whose value equals the
 *    loser id, so a loop closed through a third member (master → X, X → loser;
 *    merge loser into master and X's parent becomes master, which X is already
 *    the child of) survives it intact.
 *
 * Refusing is the right answer rather than repairing: which link to drop is a
 * statement about who is responsible for whom, and that is the admin's to make.
 *
 * The post-merge shape is simulated from the two members' own chains rather
 * than by re-implementing the mover, so the check cannot drift out of step with
 * it by being subtly more permissive. On the DESCENDANT side that simulation is
 * exact — inbound links move, so the merged node really does carry the deeper
 * of the two subtrees. On the ANCESTOR side it deliberately OVER-counts: the
 * loser's own parent columns die with the hard-deleted row, so the merged node
 * actually keeps only the MASTER's ancestors, and taking the max of the two can
 * refuse a merge that would in fact have fitted. That is the direction to err
 * in — it fails closed, and the refusal is actionable (unlink one of them
 * first), whereas an under-count would silently create the fifth generation the
 * whole cap exists to prevent.
 */
async function evaluateFamilyLinkGraphBlockers(
  db: MergeDbClient,
  masterId: string,
  loserId: string,
): Promise<MergeBlocker[]> {
  const [masterUp, masterDown, loserUp, loserDown] = await Promise.all([
    describeParentSideDepth(db, masterId),
    describeChildSideDepth(db, masterId),
    describeParentSideDepth(db, loserId),
    describeChildSideDepth(db, loserId),
  ]);

  const relatedByParentage =
    masterUp.ancestorIds.includes(loserId) ||
    masterDown.descendantIds.includes(loserId) ||
    loserUp.ancestorIds.includes(masterId) ||
    loserDown.descendantIds.includes(masterId);

  if (relatedByParentage) {
    return [
      {
        code: "family_link_cycle",
        label:
          "These two members are already recorded as relatives of each other (one is the other's parent, grandparent, or descendant). Merging them would link the family back on itself. Remove the parent link between them first.",
      },
    ];
  }

  // The merged node carries the deeper of the two chains on each side.
  const mergedAncestorGenerations = Math.max(
    masterUp.ancestorGenerations,
    loserUp.ancestorGenerations,
  );
  const mergedDescendantGenerations = Math.max(
    masterDown.descendantGenerations,
    loserDown.descendantGenerations,
  );
  if (
    mergedAncestorGenerations + mergedDescendantGenerations >
    MAX_PARENT_LINK_CHAIN_LENGTH
  ) {
    return [
      {
        code: "family_link_depth",
        label: `Merging these members would make one family chain longer than ${MAX_FAMILY_LINK_GENERATIONS} generations. Unlink one of them from their family first, then merge.`,
      },
    ];
  }

  return [];
}

const MEANINGFUL_SUBSCRIPTION_OR: Prisma.MemberSubscriptionWhereInput["OR"] = [
  { status: { in: ["UNPAID", "PAID", "OVERDUE"] } },
  { xeroInvoiceId: { not: null } },
  { xeroInvoiceNumber: { not: null } },
  { xeroOnlineInvoiceUrl: { not: null } },
  { paidAt: { not: null } },
  // #2147: chargeCoverage is now a list — ANY coverage row (active or a retained
  // released one) makes the loser subscription meaningful for merge-collision.
  { chargeCoverage: { some: {} } }, { ageUpAdjustments: { some: {} } }, // #5190 PR 3: age-up rows too
];

/**
 * Seasons where a MEANINGFUL loser subscription collides with ANY master
 * subscription row. The master side is deliberately NOT filtered on
 * meaningfulness: the keep-master resolver drops the LOSER's colliding row, so
 * the question is only whether the loser row being dropped carries payment
 * history — not whether the master's surviving row does.
 */
async function countBlockedSubscriptionSeasons(
  db: MergeDbClient,
  masterId: string,
  loserId: string,
): Promise<number> {
  const [masterAll, loserMeaningful] = await Promise.all([
    db.memberSubscription.findMany({
      where: { memberId: masterId },
      select: { seasonYear: true },
    }),
    db.memberSubscription.findMany({
      where: { memberId: loserId, OR: MEANINGFUL_SUBSCRIPTION_OR },
      select: { seasonYear: true },
    }),
  ]);
  const masterSeasons = new Set(masterAll.map((s) => s.seasonYear));
  return loserMeaningful.filter((s) => masterSeasons.has(s.seasonYear)).length;
}

// ---------------------------------------------------------------------------
// Preview builder
// ---------------------------------------------------------------------------

type CountingDelegate = { count: (args: unknown) => Promise<number> };
type FindManyDelegate<Row> = { findMany: (args: unknown) => Promise<Row[]> };
type UpdateManyDelegate = {
  updateMany: (args: unknown) => Promise<{ count: number }>;
};

async function countLoserRows(
  db: MergeDbClient,
  delegate: string,
  column: string,
  loserId: string,
): Promise<number> {
  const model = mergeDelegate<CountingDelegate>(db, delegate);
  return model.count({ where: { [column]: loserId } });
}

/**
 * The one predicate every self-relation MOVE derivation shares (#2437): rows
 * pointing at the duplicate, excluding the master's own row. Used by the
 * preview's move counts, the execute-time token re-derivation / id capture,
 * and the moved-id audit sample, so the three can never disagree about which
 * rows count as "moved" — the master's own pointer at the duplicate is CLEARED
 * by step 1, not moved, and is surfaced as a preview warning instead.
 */
function selfRelationMoveWhere(
  column: string,
  masterId: string,
  loserId: string,
): Record<string, unknown> {
  return { [column]: loserId, id: { not: masterId } };
}

/**
 * FK-less member-id columns the merge MOVES rather than snapshots, as
 * `{ key, delegate, column }` (#2243). They own no `@relation`, so they cannot
 * live in `MEMBER_MERGE_RELATION_SPECS` (which must equal the FK-owner universe
 * exactly) — this is where the preview counts, the token digest, and
 * `applyMoves` all read them from, so the three can never drift apart.
 *
 * `BookingRequest.convertedMemberId` is the identity pointer to the member a
 * booking request converted INTO, replayed as a live member id by
 * `claimAlreadyConvertedBookingRequest` — not an actor/audit snapshot.
 * `HostingCoverageReevaluation.actorMemberId` is live too: the drain promotes
 * it into the incident's real Member foreign key, so queued attribution must
 * follow a merged person onto the surviving profile. Merge and drain share the
 * sorted lifecycle handshake for an already-existing queue row, and the drain
 * refreshes its exact claimed row. The post-move participant fence and late
 * sweeps cover an ordinary producer that reaches this transaction after the
 * first relation sweep; policy/config-transfer reconciliation is already
 * serialised by the shared policy-set lock.
 */
export const MEMBER_MERGE_FK_LESS_MOVE_COLUMNS: readonly {
  key: string;
  delegate: string;
  column: string;
}[] = [
  {
    key: "BookingRequest.convertedMemberId",
    delegate: "bookingRequest",
    column: "convertedMemberId",
  },
  {
    key: "HostingCoverageReevaluation.actorMemberId",
    delegate: "hostingCoverageReevaluation",
    column: "actorMemberId",
  },
];

async function countFkLessMoveRows(
  db: MergeDbClient,
  loserId: string,
): Promise<{ model: string; count: number }[]> {
  // Each column carries its own count instead of a second array read back by
  // position, so the two can never fall out of step (#2800).
  const counted = await Promise.all(
    MEMBER_MERGE_FK_LESS_MOVE_COLUMNS.map(async (c) => ({
      key: c.key,
      count: await countLoserRows(db, c.delegate, c.column, loserId),
    })),
  );
  return counted.flatMap(({ key, count }) =>
    count > 0 ? [{ model: key, count }] : [],
  );
}

export async function buildMemberMergePreview(params: {
  masterId: string;
  loserId: string;
  actorMemberId: string;
  db?: MergeDbClient;
}): Promise<MemberMergePreview> {
  const db = params.db ?? prisma;
  const { masterId, loserId, actorMemberId } = params;

  const [masterFull, loserFull] = await Promise.all([
    db.member.findUnique({ where: { id: masterId } }),
    db.member.findUnique({ where: { id: loserId } }),
  ]);

  const guardMaster = masterFull ? toGuardMember(masterFull, await loadRoles(db, masterId)) : null;
  const guardLoser = loserFull ? toGuardMember(loserFull, await loadRoles(db, loserId)) : null;

  const blockers = await evaluateMemberMergeGuards({
    db,
    actorMemberId,
    master: guardMaster,
    loser: guardLoser,
    masterId,
    loserId,
  });

  if (!masterFull || !loserFull) {
    throw new MemberMergeError(
      "Both members must exist to preview a merge.",
      404,
      "member_missing",
      { blockers },
    );
  }

  // The merge grant verifies Full Admin and the two ids itself; nothing here
  // is inferred from the blockers, which can return before that check.
  const [masterForMerge, loserForMerge] = await attachMergeDietaryRequirements(
    db,
    actorMemberId,
    masterFull,
    loserFull,
  );
  const { diff } = mergeMemberFields(
    masterForMerge as unknown as Record<string, unknown>,
    loserForMerge as unknown as Record<string, unknown>,
  );

  const warnings: string[] = [];
  const relationMoves: { model: string; count: number }[] = [];
  const collisions: { model: string; resolution: string; count: number }[] = [];

  // Relation move counts (loser rows that will re-point). Resolve models are
  // reported as collisions with their resolution. Self-relation counts exclude
  // the master's own row — its pointer at the duplicate is CLEARED by step 1,
  // not moved, and is warned about explicitly below (#2437). The predicate is
  // shared with the execute-time token re-derivation, so the digest agrees.
  const moveSpecs = MEMBER_MERGE_RELATION_SPECS.filter((s) => s.bucket === "move");
  const moveCounts = await Promise.all(
    moveSpecs.map(async (s) => {
      if (!s.selfRelation) {
        return { key: s.key, count: await countLoserRows(db, s.delegate, s.column, loserId) };
      }
      const delegate = mergeDelegate<CountingDelegate>(db, s.delegate);
      return {
        key: s.key,
        count: await delegate.count({
          where: selfRelationMoveWhere(s.column, masterId, loserId),
        }),
      };
    }),
  );
  for (const { key, count } of moveCounts) {
    if (count > 0) relationMoves.push({ model: key, count });
  }
  relationMoves.push(...(await countFkLessMoveRows(db, loserId)));

  // The loser's own OUTBOUND self-relation columns (parent, inheritEmailFrom,
  // ...) die with the loser: the master keeps its own values and only INBOUND
  // references to the loser are re-pointed. Surface the discard explicitly.
  const discardedSelfRefs = MEMBER_MERGE_RELATION_SPECS.filter(
    (s) => s.selfRelation,
  )
    .filter((s) => {
      const v = (loserFull as unknown as Record<string, unknown>)[s.column];
      return v != null && v !== masterId;
    })
    .map((s) => s.field);
  if (discardedSelfRefs.length > 0) {
    warnings.push(
      `The duplicate's own ${discardedSelfRefs.join(", ")} link(s) are discarded — the master keeps its own (inbound references to the duplicate are still re-pointed).`,
    );
  }

  // The MASTER's own self-relation columns pointing at the duplicate are
  // CLEARED by the merge (a surviving member cannot be linked to a record that
  // is about to be deleted, and re-pointing would link it to itself). They are
  // deliberately NOT counted as relation moves above, so without this warning
  // the clearance would be invisible in the preview (#2437).
  const clearedMasterSelfRefs = MEMBER_MERGE_RELATION_SPECS.filter(
    (s) => s.selfRelation,
  )
    .filter(
      (s) => (masterFull as unknown as Record<string, unknown>)[s.column] === loserId,
    )
    .map((s) => s.field);
  if (clearedMasterSelfRefs.length > 0) {
    warnings.push(
      `The master's own ${clearedMasterSelfRefs.join(", ")} link(s) point at the duplicate and will be CLEARED by the merge — they are not moved (a member cannot be linked to itself).`,
    );
  }

  // Collision previews per resolve model (best-effort counts).
  const resolveSummaries = await summariseResolveCollisions(db, masterId, loserId);
  collisions.push(...resolveSummaries.collisions);
  warnings.push(...resolveSummaries.warnings);

  // Access roles the master will gain (privilege surface — surface explicitly).
  const gainedRoles = await loserAccessRolesGainedByMaster(db, masterId, loserId);
  if (gainedRoles.length > 0) {
    warnings.push(`Master will gain access role(s): ${gainedRoles.join(", ")}.`);
  }

  // Xero warnings.
  const loserXero = await db.xeroObjectLink.findMany({
    where: { localModel: "Member", localId: loserId, active: true },
    select: { role: true },
  });
  if (loserFull.xeroContactId || loserXero.length > 0) {
    warnings.push(
      "Loser's Xero contact remains in Xero — archive or merge it there manually.",
    );
  }
  const loserHasEntranceFee = loserXero.some((l) => l.role === "ENTRANCE_FEE_INVOICE");
  if (loserHasEntranceFee) {
    const masterHasEntranceFee =
      (await db.xeroObjectLink.count({
        where: {
          localModel: "Member",
          localId: masterId,
          active: true,
          role: "ENTRANCE_FEE_INVOICE",
        },
      })) > 0;
    warnings.push(
      masterHasEntranceFee
        ? "Both members have a joining-fee (entrance fee) invoice link; the loser's will be deactivated (master's is kept)."
        : "The loser's joining-fee (entrance fee) invoice link will be re-pointed to the master to preserve paid-fee evidence.",
    );
  }
  warnings.push("The loser will be signed out on their next request.");

  const core: MemberMergePreviewCore = {
    fieldMerge: diff,
    relationMoves,
    collisions,
    blockers,
    warnings,
  };

  const previewToken = buildMemberMergePreviewToken(
    masterId,
    loserId,
    masterFull.updatedAt,
    loserFull.updatedAt,
    core,
  );

  // The token covers the real values; the screen hides them while OFF.
  const showDietaryValues = await isDietaryFieldEnabled();
  return {
    ...core,
    fieldMerge: showDietaryValues
      ? core.fieldMerge
      : core.fieldMerge.map(redactDietaryMergeRow),
    masterId,
    loserId,
    masterName: memberDisplayName(masterFull),
    loserName: memberDisplayName(loserFull),
    confirmationPhrase: memberMergeConfirmationPhrase(memberDisplayName(loserFull)),
    previewToken,
  };
}

async function loadRoles(db: MergeDbClient, memberId: string) {
  return db.memberAccessRole.findMany({
    where: { memberId },
    select: { role: true },
  });
}

function toGuardMember(
  member: Member,
  accessRoles: { role: AccessRole | null }[],
): GuardMember {
  return {
    id: member.id,
    active: member.active,
    archivedAt: member.archivedAt,
    firstName: member.firstName,
    lastName: member.lastName,
    email: member.email,
    accessRoles,
  };
}

/**
 * Access roles the master gains from the loser, INCLUDING definition-backed
 * custom roles (rows with `role = null` and a `roleDefinitionId`), which can
 * grant finance/membership EDIT and must never be an invisible escalation.
 * Tokens mirror `accessRoleTokenFromAssignment` / the Full-Admin gate: the
 * enum value for system/seeded roles, the definition id for custom rows.
 * Returns human-readable labels for the preview warning.
 */
async function loserAccessRolesGainedByMaster(
  db: MergeDbClient,
  masterId: string,
  loserId: string,
): Promise<string[]> {
  const select = {
    role: true,
    roleDefinitionId: true,
    roleDefinition: { select: { label: true } },
  } as const;
  const [masterRoles, loserRoles] = await Promise.all([
    db.memberAccessRole.findMany({ where: { memberId: masterId }, select }),
    db.memberAccessRole.findMany({ where: { memberId: loserId }, select }),
  ]);
  const tokenOf = (r: {
    role: AccessRole | null;
    roleDefinitionId: string | null;
  }): string | null => r.role ?? r.roleDefinitionId;
  const masterTokens = new Set(
    masterRoles.map(tokenOf).filter((t): t is string => Boolean(t)),
  );
  const gained: string[] = [];
  const seen = new Set<string>();
  for (const r of loserRoles) {
    const token = tokenOf(r);
    if (!token || masterTokens.has(token) || seen.has(token)) continue;
    seen.add(token);
    gained.push(
      r.role ??
        `${r.roleDefinition?.label ?? r.roleDefinitionId} (custom role)`,
    );
  }
  return gained;
}

/**
 * Generic keep-master resolver table, shared by the execute-time resolvers and
 * the preview drop-note summariser so the two can never disagree on keys.
 */
/**
 * Rows in another table that belong to a keyed row and must be dropped WITH it
 * when the keep-master resolver drops the loser's colliding row. `matchColumn`
 * is the column both tables share; `memberColumn` is the dependent table's own
 * member id, still the loser's at resolve time because the generic moves run
 * after these resolvers (all but an `afterMoves` entry, which may have none).
 */
type DependentRows = {
  delegate: string;
  memberColumn: string;
  matchColumn: string;
};

const GENERIC_KEYED_RESOLVERS: readonly {
  spec: string;
  delegate: string;
  memberColumn: string;
  keys: string[][];
  dependents?: readonly DependentRows[];
  /** Resolve straight after `applyMoves`, so the merge locks `Booking` rows before the rows naming them. */
  afterMoves?: true;
}[] = [
  { spec: "MemberAccessRole.member", delegate: "memberAccessRole", memberColumn: "memberId", keys: [["role"], ["roleDefinitionId"]] },
  { spec: "MemberSubscription.member", delegate: "memberSubscription", memberColumn: "memberId", keys: [["seasonYear"]] },
  { spec: "SeasonalMembershipAssignment.member", delegate: "seasonalMembershipAssignment", memberColumn: "memberId", keys: [["seasonYear"]] },
  { spec: "MembershipCancellationRequestParticipant.member", delegate: "membershipCancellationRequestParticipant", memberColumn: "memberId", keys: [["requestId"]] },
  { spec: "GroupBookingJoin.joinerMember", delegate: "groupBookingJoin", memberColumn: "joinerMemberId", keys: [["groupBookingId"]] },
  {
    spec: "PromoRedemptionAllocation.member",
    delegate: "promoRedemptionAllocation",
    memberColumn: "memberId",
    keys: [["promoRedemptionId"], ["promoCodeId", "bookingId"]],
    // #3276 (INV-MONEY-029): a loser's per-night/per-guest adjustment rows
    // decompose that loser's allocation on the same redemption. When the
    // allocation is dropped because the master already holds one, its rows
    // go with it in this same step, so every surviving allocation still
    // matches its rows PER BENEFICIARY; the redemption total still carries
    // the dropped share, so that booking derives as not known until the next
    // engine run rewrites it. Otherwise the generic move re-points the rows to
    // the master alongside the allocation.
    dependents: [
      {
        delegate: "bookingGuestNightAdjustment",
        memberColumn: "beneficiaryMemberId",
        matchColumn: "promoRedemptionId",
      },
    ],
  },
  { spec: "PromoCodeAssignment.member", delegate: "promoCodeAssignment", memberColumn: "memberId", keys: [["promoCodeId"]] },
  { spec: "MemberLodgeAccess.member", delegate: "memberLodgeAccess", memberColumn: "memberId", keys: [["lodgeId", "kind"]] },
  { spec: "CommitteeAssignment.member", delegate: "committeeAssignment", memberColumn: "memberId", keys: [["committeeRoleId"]] },
  { spec: "MemberInductionAssignedSigner.member", delegate: "memberInductionAssignedSigner", memberColumn: "memberId", keys: [["inductionId"]] },
  { spec: "NotificationPreference.member", delegate: "notificationPreference", memberColumn: "memberId", keys: [[]] },
  { spec: "NoticeReadReceipt.member", delegate: "noticeReadReceipt", memberColumn: "memberId", keys: [["noticeId"]] },
  { spec: "ClubPostReport.reporter", delegate: "clubPostReport", memberColumn: "reporterMemberId", keys: [["postId"]] },
  // #3366: one association row per (organisation, person), so two people merged
  // into one keep the master's attachment to a school they were both listed on.
  { spec: "OrganisationContact.member", delegate: "organisationContact", memberColumn: "memberId", keys: [["organisationId"]] },
  // ALP-1093: a dropped row only stops answering the loser's old press; its booking stays. Deleting a
  // draft locks its booking, then its press through SET NULL, so the press comes second here too.
  { spec: "BookingCreateRequest.requestedBy", delegate: "bookingCreateRequest", memberColumn: "requestedById", keys: [["requestKey"]], afterMoves: true },
];

/** Fetch both members' partner links and plan the merge (read-only). */
async function loadPartnerLinkPlan(
  db: MergeDbClient,
  masterId: string,
  loserId: string,
): Promise<PartnerLinkPlan> {
  const [loserLinks, masterLinks] = await Promise.all([
    db.memberPartnerLink.findMany({
      where: { OR: [{ memberAId: loserId }, { memberBId: loserId }] },
    }),
    db.memberPartnerLink.findMany({
      where: { OR: [{ memberAId: masterId }, { memberBId: masterId }] },
    }),
  ]);
  return planPartnerLinkMerge(loserLinks, masterLinks, masterId, loserId);
}

/**
 * Read all incident links once, then project the exact link set that the
 * existing PartnerLinkPlan will leave behind. The unprojected set still feeds
 * the participant locks; only the projected set feeds the overlap check.
 */
async function loadPlannedMemberMergeExclusivityTopology(
  db: MergeDbClient,
  masterId: string,
  loserId: string,
) {
  const currentLinks = await db.memberPartnerLink.findMany({
    where: {
      OR: [
        { memberAId: { in: [masterId, loserId] } },
        { memberBId: { in: [masterId, loserId] } },
      ],
    },
    select: { id: true, memberAId: true, memberBId: true, status: true },
  });
  const plan = planPartnerLinkMerge(
    currentLinks.filter(
      (link) => link.memberAId === loserId || link.memberBId === loserId,
    ),
    currentLinks.filter(
      (link) => link.memberAId === masterId || link.memberBId === masterId,
    ),
    masterId,
    loserId,
  );
  const deletedIds = new Set(plan.deleteIds);
  const updatesById = new Map(
    plan.updates.map((update) => [update.id, update]),
  );
  const projectedLinks = currentLinks
    .filter((link) => !deletedIds.has(link.id))
    .map((link) => updatesById.get(link.id) ?? link);

  return loadMemberMergeExclusivityTopology(
    db,
    masterId,
    loserId,
    currentLinks,
    projectedLinks,
  );
}

async function summariseResolveCollisions(
  db: MergeDbClient,
  masterId: string,
  loserId: string,
): Promise<{ collisions: { model: string; resolution: string; count: number }[]; warnings: string[] }> {
  const collisions: { model: string; resolution: string; count: number }[] = [];
  const warnings: string[] = [];

  const specs = MEMBER_MERGE_RELATION_SPECS.filter(
    // Both partner-link sides are summarised together via the planner below.
    (s) => s.bucket === "resolve" && s.model !== "MemberPartnerLink",
  );
  const counted = await Promise.all(
    specs.map(async (s) => ({
      spec: s,
      count: await countLoserRows(db, s.delegate, s.column, loserId),
    })),
  );
  for (const { spec, count } of counted) {
    if (count > 0) {
      collisions.push({
        model: spec.key,
        resolution: spec.note ?? "dedupe on unique key",
        count,
      });
    }
  }

  // Specific drop notes for money/roster rows (actual collisions, not just
  // loser-row counts).
  for (const g of GENERIC_KEYED_RESOLVERS) {
    const note = MONEY_ROSTER_DROP_NOTES[g.spec];
    if (!note) continue;
    const delegate = mergeDelegate<FindManyDelegate<Record<string, unknown>>>(
      db,
      g.delegate,
    );
    const [loserRows, masterRows] = await Promise.all([
      delegate.findMany({ where: { [g.memberColumn]: loserId } }),
      delegate.findMany({ where: { [g.memberColumn]: masterId } }),
    ]);
    if (loserRows.length === 0) continue;
    const { dropIds } = partitionKeyedCollisions(loserRows, masterRows, g.keys);
    if (dropIds.length > 0) {
      warnings.push(`${dropIds.length} ${note}`);
    }
  }

  // Partner links: run the planner read-only so BOTH sides of the pair are
  // counted and CONFIRMED-drop warnings surface in the preview.
  const partnerPlan = await loadPartnerLinkPlan(db, masterId, loserId);
  const partnerTotal = partnerPlan.updates.length + partnerPlan.deleteIds.length;
  if (partnerTotal > 0) {
    collisions.push({
      model: "MemberPartnerLink.memberA/memberB",
      resolution: `re-point ${partnerPlan.updates.length}, drop ${partnerPlan.deleteIds.length} (self-pair/duplicate/confirmed)`,
      count: partnerTotal,
    });
  }
  warnings.push(...partnerPlan.warnings);

  return { collisions, warnings };
}

// ---------------------------------------------------------------------------
// Execute
// ---------------------------------------------------------------------------

const MOVED_ID_SAMPLE_CAP = 500;

export type MemberMergeResult = {
  masterId: string;
  loserId: string;
  relationMoves: { model: string; count: number }[];
  collisions: { model: string; resolution: string; count: number }[];
  fieldsChanged: string[];
};

/**
 * #2498 — the non-PII, STRUCTURAL slice of a refusal's `details` worth keeping
 * in the refusal audit: which member fields or family links drifted, and which
 * guard codes blocked. It carries field/column NAMES and guard CODES only —
 * never member values, names, emails or identifiers — so it is a strict subset
 * of what a successful merge already records (that audit stores the loser
 * snapshot AND the field VALUES that were merged). Unknown detail shapes yield
 * `undefined` rather than echoing arbitrary payloads into the audit.
 */
function extractRefusalContext(
  details: unknown,
): Record<string, unknown> | undefined {
  if (!details || typeof details !== "object") return undefined;
  const source = details as Record<string, unknown>;
  const context: Record<string, unknown> = {};

  if (Array.isArray(source.driftFields)) {
    context.driftFields = source.driftFields.filter(
      (field): field is string => typeof field === "string",
    );
  }
  if (Array.isArray(source.driftFamilyLinks)) {
    context.driftFamilyLinks = source.driftFamilyLinks
      .filter(
        (link): link is Record<string, unknown> =>
          Boolean(link) && typeof link === "object",
      )
      .map((link) => ({ column: link.column, where: link.where }));
  }
  if (Array.isArray(source.lodgeIds)) {
    // #2595 `partner_share_lodge_drift`: the lodges that appeared for one of
    // these members after the partner-share prefix derived its set. Lodge ids
    // are structural, never member data, so they fit the non-PII contract and
    // tell an operator which board changed under the merge.
    context.unlockedLodgeIds = source.lodgeIds.filter(
      (lodgeId): lodgeId is string => typeof lodgeId === "string",
    );
  }
  if (Array.isArray(source.blockers)) {
    context.blockerCodes = source.blockers
      .map((blocker) =>
        blocker && typeof blocker === "object"
          ? (blocker as Record<string, unknown>).code
          : undefined,
      )
      .filter((code): code is string => typeof code === "string");
  }

  return Object.keys(context).length > 0 ? context : undefined;
}

/**
 * #2498 — best-effort audit of a REFUSED member merge (owner decision, 2 Aug
 * 2026: record refused attempts too, not only completed merges, so an admin
 * repeatedly attempting a merge that keeps drifting or keeps hitting a guard
 * becomes visible in the audit trail).
 *
 * Every refusal throws a `MemberMergeError` from INSIDE the transaction, which
 * rolls the whole transaction back — so the success audit written there never
 * lands, and a refused attempt used to leave no audit row at all. This is
 * called from the single refusal path in `executeMemberMerge` on the BASE
 * client (never the rolled-back `tx`), so at most ONE row lands per refusal.
 *
 * BEST-EFFORT: any failure to write is logged and swallowed, so recording a
 * refusal can never turn a clean 4xx/409 refusal into a 500. Metadata is a
 * strict, non-PII subset of the success audit — actor, both member ids, the
 * refusal code/status, and the structural drift/guard context.
 */
async function auditRefusedMemberMerge(args: {
  db: MergeDbClient;
  masterId: string;
  loserId: string;
  actorMemberId: string;
  error: MemberMergeError;
  request?: Request;
}): Promise<void> {
  try {
    await args.db.auditLog.create(
      buildStructuredAuditLogCreateArgs({
        action: "MEMBER_MERGE_REFUSED",
        actor: { memberId: args.actorMemberId },
        subject: { memberId: args.masterId },
        entity: { type: "Member", id: args.masterId },
        category: "admin",
        severity: "important",
        outcome: "blocked",
        summary: `Member merge refused (${args.error.code ?? "unknown"})`,
        metadata: {
          masterId: args.masterId,
          loserId: args.loserId,
          reasonCode: args.error.code ?? null,
          statusCode: args.error.statusCode,
          refusal: extractRefusalContext(args.error.details),
        },
        request: args.request ? getAuditRequestContext(args.request) : undefined,
      }),
    );
  } catch (err) {
    logger.error({ err }, "Failed to write refused-member-merge audit");
  }
}

/**
 * #2498 — the single refusal boundary. On a `MemberMergeError` it writes one
 * best-effort refusal audit and re-throws the ORIGINAL error unchanged; any
 * other (unexpected) fault is a 500, not a refusal, so it is re-thrown
 * un-audited and left to the logs. Always rejects — the merge outcome is never
 * altered by auditing.
 */
async function refuseMergeOrRethrow(
  db: MergeDbClient,
  context: {
    masterId: string;
    loserId: string;
    actorMemberId: string;
    request?: Request;
  },
  error: unknown,
): Promise<never> {
  if (error instanceof MemberMergeError) {
    await auditRefusedMemberMerge({ db, ...context, error });
  }
  throw error;
}

/** The #2672 refusal: a lodge this merge does not hold the capacity key for. */
function partnerShareLodgeDrift(lodgeIds: readonly string[]): MemberMergeError {
  return new MemberMergeError(
    "A lodge booking for one of these members changed while the merge was running. Nothing was merged — please try again.",
    409,
    "partner_share_lodge_drift",
    { lodgeIds: [...lodgeIds] },
  );
}

export async function executeMemberMerge(params: {
  masterId: string;
  loserId: string;
  actorMemberId: string;
  previewToken: string;
  confirmationText: string;
  request?: Request;
  db?: typeof prisma;
}): Promise<MemberMergeResult> {
  const client = params.db ?? prisma;
  const { masterId, loserId, actorMemberId } = params;
  const refusalContext = {
    masterId,
    loserId,
    actorMemberId,
    request: params.request,
  };

  if (masterId === loserId) {
    // Refused before a transaction is opened, so it has no rollback to audit
    // outside of — audit it here directly, then throw the same error.
    await refuseMergeOrRethrow(
      client,
      refusalContext,
      new MemberMergeError("A member cannot be merged into itself.", 400, "same_member"),
    );
  }

  // #2595 — the future shared-double placements this merge invalidated, filled
  // in by step 3b inside the transaction and alerted on only AFTER it commits
  // (the alert sends email, which never belongs inside a transaction). Same
  // shape as the #1756 lifecycle callers.
  let sweptShares: SweptPartnerSharedAllocation[] = [];
  let sweptShareMasterName = "";

  // #3123 / INV-LOCK-004 — ONE club day for the whole merge, resolved before
  // the transaction opens. Merge runs on a 120s budget holding every affected
  // lodge capacity key and a `Member … FOR UPDATE`; resolving the club's
  // persisted timezone from inside it would be a `clubTimeSettings.findUnique`
  // taking a second pooled connection for that entire window. One value also
  // keeps the four consumers coherent: the lodge derivation that decides what
  // is LOCKED, the sweep that decides what is REMOVED, and the hosting plan
  // that is built and then rebuilt under the participant locks and compared
  // for equality — a plan and a re-plan on two different club days would 409 a
  // merge that nothing was wrong with.
  const clubTodayForMerge = await clubTodayDateOnlyInstant();
  // #4627 (D4): the journal's posting context, resolved before the transaction
  // for the same reason (`INV-LOCK-004`).
  const journal = await resolveBookingMoneyPostingContext({ db: client });
  if (isBookingJournalInactive(journal)) {
    // D4's transfer cannot be skipped and posted later, so a merge waits for an active journal.
    await refuseMergeOrRethrow(client, refusalContext, new MemberMergeError(
      "Members cannot be merged while the club's currency cannot be charged by card: the money journal is paused. Fix the club currency first.",
      409, "journal_inactive", { detail: journal.detail }));
  }

  const result = await client.$transaction(async (tx) => {
    // Policy reconciliation enumerates bookings and inserts required queue rows
    // under this key. Take it before lifecycle locks and hold it through every
    // relation move, merge-triggered queue write and loser deletion, so a policy
    // writer can only enqueue the complete pre-merge owner (which this merge
    // moves) or the surviving owner after commit. Without this first tier, a row
    // inserted after applyMoves could be cascade-dropped with the loser.
    await lockAdultMemberHostingPolicySet(tx);

    // #2595 — merge is a BED-ALLOCATION writer, because dropping the duplicate's
    // CONFIRMED partner link invalidates any future shared DOUBLE bed sitting
    // behind it, and step 3b below repairs that in this same transaction. So the
    // affected lodge capacity keys are taken HERE, in sorted order, before the
    // member-lifecycle pair and never at the point of use.
    //
    // That placement is the whole point, not a preference. The documented
    // acquisition order is global -> lodge -> member
    // (docs/CONCURRENCY_AND_LOCKING.md -> "The two-tier protocol"). Merge's own
    // lock set is member-scoped and took no lodge key before this change, so
    // reaching for the lodge tier down at the sweep — with both
    // `member-lifecycle:` keys already held — would acquire a lodge key AFTER a
    // member key and invert that order against every ordinary bed-allocation
    // writer, which takes global -> lodge and only then reaches a member tier.
    // Two such writers would then hold each other's next key: a deadlock, not a
    // style point.
    //
    // What merge deliberately does NOT take is the global cohort `lock(1)` that
    // the #1756 partner-share callers take (account-deletion approval, link
    // dissolve, deactivation, seasonal reassignment). An advisory xact lock is
    // released only at COMMIT and merge runs on a 120s budget, so holding the
    // global key for a whole merge excludes every cancel/capture/settle/refund
    // and every bed-allocation writer in the club — on their own default 5s
    // budgets, which means REJECTED with `P2028`, not merely queued. Merge is the
    // only partner-share caller long enough for that to matter, so it takes the
    // narrow lodge-only prefix and pays for it with a WIDER lodge derivation:
    // `acquireMemberMergePartnerSharedLodgeLocks` unions the lodges of the two
    // members' future allocations with the lodges of every booking they hold a
    // GUEST ROW on, so a lodge is covered even where no allocation exists there
    // yet. See docs/CONCURRENCY_AND_LOCKING.md -> "Merge joins the
    // bed-allocation cohort" for the deadlock analysis of the resulting edges.
    //
    // THAT SECOND READ CARRIES NO DATE FILTER, and #2672 is why. It used to ask
    // for FUTURE guest-nights only, which meant it filtered on
    // `BookingGuest.stayStart`/`stayEnd` and `BookingGuestNight` — all MUTABLE,
    // all rewritten by writers (the admin date override, and the in-progress
    // check-out extension that needs no override and no admin role) that hold
    // lock(1) plus their own lodge key and no member key merge holds. A lodge
    // with only PAST guest-nights at derivation time could therefore acquire
    // future ones mid-merge, in a lodge merge held no key for. Locking on the
    // guest row itself instead removes the class: no date write can make a
    // guest row stop being a guest row at that lodge.
    //
    // The one thing the derivation alone cannot promise is that its set does
    // not GROW. Every attempt try-locks lodges that appeared after the opening
    // prefix before it moves anything. A miss 409s and does not wait. The
    // first attempt does not adopt those ids, so a guest that committed while
    // the member-lifecycle keys were being taken stays
    // partner_share_lodge_drift (#2672). A retry after a rolled-back attempt
    // does adopt them (#4876). Step 3b re-derives under the Member rows and
    // 409s if a lodge appeared after the set that attempt hands it.
    //
    // Deriving the lodge set here also needs BOTH identities: the helper reads
    // the two members' own future allocations and guest-nights, so it must run
    // while the loser's guest rows still name the loser.
    //
    // Step 3b is handed the set the successful attempt holds, and refuses
    // rather than judge a bed-night in a lodge that set does not cover.
    let coveredPartnerShareLodgeIds = await acquireMemberMergePartnerSharedLodgeLocks(
      tx,
      [masterId, loserId],
      clubTodayForMerge,
    );

    // Dual advisory lock in sorted id order (deadlock-free) on the shared
    // member-lifecycle key space, so a merge serialises with any concurrent
    // delete/archive/merge touching either member.
    await acquireMemberLifecycleLocks(tx, [masterId, loserId]);

    const exclusivityTopologyBeforeLocks =
          await loadPlannedMemberMergeExclusivityTopology(
            tx,
            masterId,
            loserId,
          );

    // #2595 — merge is a partner-link WRITER (step 2 re-points the duplicate's
    // links onto the master) and, since this change, a partner-link READER whose
    // read decides a destructive bed write (step 3b asks `mayShareDoubleBedWith`
    // which future shared doubles to delete). Both need this key, and merge did
    // not take it.
    //
    // The database cannot supply the invariant on its own: the CONFIRMED partial
    // uniques are PER SIDE (`MemberPartnerLink_memberA_confirmed_unique` on
    // `memberAId`, `..._memberB_...` on `memberBId`, see
    // `prisma/partial-unique-indexes.tsv`), so one member may hold one CONFIRMED
    // link as A and another as B without violating either index. Only this
    // advisory key enforces "at most one confirmed partner". Without it a
    // concurrent confirm of a pending request (`member-partner-link.ts`, which
    // takes this key and nothing else) can commit alongside merge's re-point:
    // each transaction reads the other's link as absent, both pass their own
    // one-confirmed-partner check, and the master ends with two. Step 3b would
    // then KEEP a share the invariant forbids — or, on the mirror interleaving,
    // delete a bed-night for a couple who are confirmed at commit time.
    //
    // Taken here, LAST, exactly as the reviewed move takes it
    // (`bed-allocation-move.ts` -> `acquireMemberLifecycleLocks` then
    // `acquireMemberPartnerLinkLocks`), so this adds no new EDGE to the wait
    // graph — only a second holder of one that already exists. It cannot cycle: a
    // partner claim holding this key waits only for rows after it (the family, its
    // members, the token), and merge takes no row before this point. Sorted inside.
    await acquireMemberPartnerLinkLocks(
      tx,
      exclusivityTopologyBeforeLocks.participantIds,
    );
    await acquireMemberParentPartnerPairLocks(
      tx,
      exclusivityTopologyBeforeLocks.prospectivePairs,
    );
    const exclusivityTopologyUnderLocks =
      await loadPlannedMemberMergeExclusivityTopology(
        tx,
        masterId,
        loserId,
      );
    if (
      exclusivityTopologyUnderLocks.participantIds.join("\u0000") !==
        exclusivityTopologyBeforeLocks.participantIds.join("\u0000") ||
      exclusivityTopologyUnderLocks.prospectivePairs
        .map((pair) => pair.join("\u0000"))
        .join("\u0001") !==
        exclusivityTopologyBeforeLocks.prospectivePairs
          .map((pair) => pair.join("\u0000"))
          .join("\u0001")
    ) {
      throw new MemberMergeError(
        "Family relationship participants changed while the merge was running. Nothing was saved. Re-run the preview and try again.",
        409,
        "merge_drift_in_transaction",
        { driftFields: ["parentPartnerParticipants", "parentPartnerPairs"] },
      );
    }
    if (exclusivityTopologyUnderLocks.conflictingPairCount > 0) {
      throw new MemberMergeError(
        MEMBER_PARENT_PARTNER_CONFLICT_MESSAGE,
        409,
        "parent_partner_overlap",
        {
          conflictingPairCount:
            exclusivityTopologyUnderLocks.conflictingPairCount,
        },
      );
    }

    const [masterFull, loserFull] = await Promise.all([
      tx.member.findUnique({ where: { id: masterId } }),
      tx.member.findUnique({ where: { id: loserId } }),
    ]);
    if (!masterFull || !loserFull) {
      throw new MemberMergeError("Both members must exist to merge.", 404, "member_missing");
    }

    const guardMaster = toGuardMember(masterFull, await loadRoles(tx, masterId));
    const guardLoser = toGuardMember(loserFull, await loadRoles(tx, loserId));
    const blockers = await evaluateMemberMergeGuards({
      db: tx,
      actorMemberId,
      master: guardMaster,
      loser: guardLoser,
      masterId,
      loserId,
    });
    if (blockers.length > 0) {
      throw new MemberMergeError(
        "This merge is blocked.",
        409,
        "merge_blocked",
        { blockers },
      );
    }

    // Confirmation phrase (authoritative loser name from the reloaded record).
    const expectedPhrase = memberMergeConfirmationPhrase(memberDisplayName(loserFull));
    if (normalizeConfirmationText(params.confirmationText) !== expectedPhrase) {
      throw new MemberMergeError(
        `Type "${expectedPhrase}" to confirm the merge.`,
        422,
        "confirmation_mismatch",
      );
    }

    // Re-verify the preview token against the CURRENT state (updatedAt of both
    // records is baked in, so any concurrent edit invalidates the token: 409).
    // This derivation is the PREVIEW's — it must stay keyed to the snapshot the
    // token was built from. The derivation that is actually WRITTEN is taken
    // fresh at step 5; see the comment there (#2243).
    const [masterFullForMerge, loserFullForMerge] =
      await attachMergeDietaryRequirements(
        tx,
        actorMemberId,
        masterFull,
        loserFull,
      );
    const previewedFieldOutcome = mergeMemberFields(
      masterFullForMerge as unknown as Record<string, unknown>,
      loserFullForMerge as unknown as Record<string, unknown>,
    );
    const relationPreview = await previewRelationCountsForToken(tx, masterId, loserId);
    const relationMoveCountsPreview = relationPreview.counts;
    const collisionsPreview = (await summariseResolveCollisions(tx, masterId, loserId)).collisions;
    const core: MemberMergePreviewCore = {
      fieldMerge: previewedFieldOutcome.diff,
      relationMoves: relationMoveCountsPreview,
      collisions: collisionsPreview,
      blockers: [],
      warnings: [],
    };
    const expectedToken = buildMemberMergePreviewToken(
      masterId,
      loserId,
      masterFull.updatedAt,
      loserFull.updatedAt,
      core,
    );
    if (!verifyPreviewToken(expectedToken, params.previewToken)) {
      throw new MemberMergeError(
        "The member records changed since the preview. Re-run the preview and try again.",
        409,
        "preview_drift",
      );
    }

    // Collect a bounded moved-id sample BEFORE mutating.
    const movedIdSample = await collectMovedIdSample(tx, masterId, loserId);
    // Before the attempt loop. A retry re-runs the moves; only these ids may
    // be re-pointed. A row that starts naming the duplicate during the wait
    // stays, and the residual check refuses the merge (#4855, #4876).
    const capturedMoveRowIds = await captureMemberMergeMoveRowIds(tx, loserId);
    const loserOwnedBookingIds = (await tx.booking.findMany({
      where: { memberId: loserId },
      select: { id: true },
    })).map((booking) => booking.id);

    // #4876: nulls, collision resolvers, relation moves, the booking-owner check and the hosting plan run in the
    // same savepoint as the participant lock (`withMemberMergeParticipantRows`). They only write through `tx`.
    // If a Member row is busy, or one of the captured bookings is (#4860), the savepoint rolls back, so merge waits
    // for that one row holding none of the rows it just wrote, then tries the whole attempt again (a busy credit key,
    // #4517, likewise, without waiting on it). Counts and the plan below are the successful attempt's only.
    // 1) Null self-relation cycles value-conditionally (#2437). 2) Resolve collisions. 3) Moves, self-relations bounded to the
    // token's ids (#2437) and never the master's own row (#2445), then the `afterMoves` collisions. The plan's owners join the lock.
    let selfRelationNulls: Awaited<ReturnType<typeof nullSelfRelationCycles>>;
    let resolveResults: Awaited<ReturnType<typeof resolveAllCollisions>>;
    let relationMoves: Awaited<ReturnType<typeof applyMoves>>;
    let hostingPlan: Awaited<ReturnType<typeof buildMemberMergeHostingCoveragePlan>>;
    let lockedHostingParticipants: readonly string[];
    let refreshedHostingPlan: Awaited<ReturnType<typeof buildMemberMergeHostingCoveragePlan>>;
    let hostingParticipantProof: HostingCoverageQueueParticipantProof;
    try {
      // Try-lock on every attempt: the officer-race cases need that read on the first one. Only a retry after a
      // Member or booking wait (an attempt past the credit keys) adopts the new ids. Until then the attempt keeps the
      // opening prefix, so a guest committed while the lifecycle keys were taken is still drift at step 3b (#2672),
      // even when a busy credit key (#4517) retried it.
      let retryAdoptsWidenedLodges = false;
      const prepared = await withMemberMergeParticipantRows(tx, async () => {
        let lodgeIdsThisAttempt = coveredPartnerShareLodgeIds;
        try {
          const widened = await lockPartnerShareLodgesAppearedSincePrefix(tx, [masterId, loserId], clubTodayForMerge, coveredPartnerShareLodgeIds);
          if (retryAdoptsWidenedLodges) lodgeIdsThisAttempt = widened;
        } catch (error) {
          if (error instanceof UnlockedPartnerShareLodgeError) {
            throw partnerShareLodgeDrift(error.lodgeIds);
          }
          throw error;
        }
        await tryLockMemberCreditLedgers([masterId, loserId], tx); // #4517: after the lodge keys, before any move; busy retries
        retryAdoptsWidenedLodges = true;
        await lockFamilyGroupsOf(tx, [loserId]); // ALP-1253: before the first Member write below, as a cancellation does
        const nulled = await nullSelfRelationCycles(tx, masterFull, loserId);
        const resolved = await resolveAllCollisions(tx, masterId, loserId);
        const moves = await applyMoves(
          tx,
          masterId,
          loserId,
          relationPreview.selfRelationRefs,
          loserOwnedBookingIds,
          capturedMoveRowIds,
        );
        resolved.collisions.push(...(await resolveGenericCollisions(tx, masterId, loserId, true)));
        const bookingOwnerMove = moves.find((move) => move.model === "Booking.member");
        if ((bookingOwnerMove?.count ?? 0) !== loserOwnedBookingIds.length) {
          throw bookingOwnershipDrift();
        }
        const plan = await buildMemberMergeHostingCoveragePlan(
          {
            masterId,
            capturedLoserOwnedBookingIds: loserOwnedBookingIds,
            today: clubTodayForMerge,
          },
          tx,
        );
        return {
          participantIds: [
            masterId,
            loserId,
            ...plan.sources.map((source) => source.ownerMemberId),
          ],
          result: { nulled, resolved, moves, plan, lodgeIds: lodgeIdsThisAttempt },
        };
      });
      coveredPartnerShareLodgeIds = prepared.result.lodgeIds;
      selfRelationNulls = prepared.result.nulled;
      resolveResults = prepared.result.resolved;
      relationMoves = prepared.result.moves;
      hostingPlan = prepared.result.plan;
      lockedHostingParticipants = prepared.lockedMemberIds;
      refreshedHostingPlan = await buildMemberMergeHostingCoveragePlan(
        {
          masterId,
          capturedLoserOwnedBookingIds: loserOwnedBookingIds,
          // The SAME club day as the plan above; the two are compared by
          // fingerprint and a differing day would 409 a sound merge (#3123).
          today: clubTodayForMerge,
        },
        tx,
      );
      if (
        memberMergeHostingCoveragePlanFingerprint(hostingPlan) !==
        memberMergeHostingCoveragePlanFingerprint(refreshedHostingPlan)
      ) {
        throw new HostingCoverageParticipantRetryError();
      }
      hostingParticipantProof = proveMemberMergeHostingCoverageParticipants({
        lockedMemberIds: lockedHostingParticipants,
        plannedSources: hostingPlan.sources,
        refreshedSources: refreshedHostingPlan.sources,
      });
    } catch (error) {
      if (error instanceof MemberMergeBookingOwnershipDriftError) {
        throw bookingOwnershipDrift();
      }
      if (error instanceof MemberCreditLedgerBusyError) throw new MemberMergeError("A member's credit is being changed right now. Nothing was saved. Try again in a moment.", 409, "merge_credit_ledger_busy");
      if (error instanceof HostingCoverageParticipantRetryError) {
        throw new MemberMergeError(
          "Hosting coverage participants changed while the merge was running. Nothing was saved. Re-run the preview and try again.",
          409,
          "merge_drift_in_transaction",
          { driftFields: ["hostingCoverageParticipants"] },
        );
      }
      // ALP-1299: the kept member gained a row, a notice they opened say, under the same key as one of the
      // duplicate's, after the resolvers read both sides, so the move broke the unique key. A refusal, never a
      // second try: the preview counted the collisions, and trying again would drop a row the admin was not shown.
      if (isPrismaUniqueConstraintError(error)) {
        const model = (error as { meta?: { modelName?: unknown } }).meta?.modelName;
        throw new MemberMergeError(
          "The surviving member's records changed while the merge was running. Nothing was saved. Re-run the preview and try again.",
          409,
          "merge_drift_in_transaction",
          { driftFields: typeof model === "string" ? [model] : [] },
        );
      }
      throw error;
    }

    // #4855: under the Member rows, nothing may still name the duplicate. A
    // write naming it that was in flight when `applyMoves` and the resolvers ran
    // committed past them (a booking it came to own, a guest row linked to it,
    // an officer's reviewer or maker column), and the loser delete's `onDelete`
    // would then clear, drop or refuse it. Naming the duplicate needs `FOR KEY
    // SHARE` on its row, so from here the set cannot grow: one read per relation
    // (`member-merge-residual-references.ts`, from the relation table) and any
    // row refuses the whole merge. A refusal, never a late move: a late guest
    // row's booking may be outside the hosting proof planned above, and a late
    // move would lock rows after the Member rows (#4840). Before the D4
    // transfer, so a booking that came to name the duplicate late is never left
    // out of it.
    const residualReferences = await findMemberMergeResidualReferences(tx, loserId);
    if (residualReferences.driftFields.length > 0) {
      throw new MemberMergeError(
        "Records naming the duplicate changed while the merge was running. Nothing was saved. Re-run the preview and try again.",
        409,
        "merge_drift_in_transaction",
        residualReferences,
      );
    }

    // #4627 (D4, owner decision 28 Oct 2026): the explicit journal transfer of every receivable balance the duplicate
    // still carries, to the survivor. HERE, not earlier: after the owner move above, so any door that posted to the
    // duplicate before it committed is in the balances read now (its booking row lock made this move wait), and every
    // door after it reads the survivor as owner; and under the sorted `Member … FOR UPDATE` set, so nothing can re-point
    // a booking back. It posts no revenue, so it needs no `lock(1)`, which merge deliberately does not take (see the
    // lodge-key note above). #4517 (M5c): then each moved credit lot's journal remaining, under both credit keys.
    await postMemberMergeTransfer(tx, journal, { fromMemberId: loserId, toMemberId: masterId, actorMemberId });
    await postMemberCreditMergeTransfer(tx, journal, { fromMemberId: loserId, toMemberId: masterId, actorMemberId });

    // Member rows precede coverage-owner keys in the #2597 order. Blocking is
    // safe here: an ordinary producer that already owns one key also holds a
    // compatible Member KEY SHARE, so the one FOR UPDATE statement above could
    // not have completed until that transaction released both.
    await lockHostingCoverageOwners(
      tx,
      refreshedHostingPlan.coverageOwnerIds,
    );

    // `XeroSyncOperation.localId` is FK-less, so it is outside the generic
    // relation moves. Re-check the strict provider-created/local-link-failed
    // proof only after the complete merge participant set is locked and
    // immediately before the final sweeps, Xero teardown and loser deletion.
    // A proof that appeared after preview therefore rolls back the whole merge;
    // no provider call and no additional lock tier belongs in this transaction.
    const contactRecoveryBlockers =
      await evaluateContactCreateRecoveryBlockers(tx, masterId, loserId);
    if (contactRecoveryBlockers.length > 0) {
      throw new MemberMergeError(
        "This merge is blocked.",
        409,
        "merge_blocked",
        { blockers: contactRecoveryBlockers },
      );
    }

    // Rows inserted after the generic relation/FK-less sweeps but before the
    // one participant lock statement are still live obligations. Sweep BOTH
    // pointers under the locked set and fold the counts into the existing model
    // rows so audit/result never contains duplicate model entries.
    await applyLateHostingCoverageMoves(tx, masterId, loserId, relationMoves);
    // #4823: last, under the Member rows, never waiting for a Payment row (`member-merge-payment-attribution.ts`).
    foldRelationMoveCount(relationMoves, MEMBER_MERGE_PAYMENT_ATTRIBUTION_SPEC.key, await moveMergedPaymentAttributionLast(tx, { masterId, loserId }, () =>
      new MemberMergeError("A payment this merge must update is being changed right now. Nothing was saved. Try again in a moment.", 409, "merge_payment_row_busy")));

    // 3b) #2595 — reconcile the future shared DOUBLE beds this merge invalidated.
    //
    // `resolvePartnerLinks` (step 2) keeps at most one CONFIRMED partner for the
    // surviving master, so merging a duplicate that already had its own confirmed
    // partner DROPS that link; `applyMoves` (step 3) then re-points
    // `BookingGuest.memberId` onto the master and leaves every bed allocation
    // exactly where it was. Without this call the master and the duplicate's
    // ex-partner keep sharing a future double with no partnership behind it —
    // precisely what `mayShareDoubleBed` refuses to create in the first place.
    // No lifecycle sweep covers merge and no database trigger supplies the
    // invariant, so this is the only writer of it here.
    //
    // Placed after BOTH of those steps, so the guest rows name the master and the
    // surviving partnerships are final, and after every drift refusal above, so
    // no bed-night is judged against state this merge is about to 409 on. It
    // acquires nothing: the lodge prefix has been held since the top of the
    // transaction. Validity-driven rather than pair-driven, so it is idempotent
    // and writes nothing on a merge that broke no share (including the merge that
    // CARRIES the duplicate's link over to a master that had none).
    //
    // Because merge holds no global cohort key, the sweep is handed the exact
    // lodge set the prefix locked and refuses if it is not still complete — one
    // more drift refusal, in the same shape as the ones above, rather than a
    // bed-inventory write in an unserialised lodge. Two refusals, in fact
    // (#2672): the sweep first re-derives the members' whole guest-row lodge set
    // and refuses if the prefix does not cover it, which is meaningful HERE
    // precisely because the `Member … FOR UPDATE` above has already frozen that
    // set for the rest of the transaction; then it refuses on any candidate row
    // whose own room sits outside the prefix.
    try {
      sweptShares = await sweepUnbackedFutureSharedDoublesWithLocksHeld({
        memberIds: [masterId, loserId],
        lockedLodgeIds: coveredPartnerShareLodgeIds,
        reason: "members_merged",
        db: tx,
        // The same day the lodge prefix above was derived from, so the set
        // that was LOCKED and the rows that are JUDGED cannot disagree.
        today: clubTodayForMerge,
      });
    } catch (sweepError) {
      if (sweepError instanceof UnlockedPartnerShareLodgeError) {
        throw partnerShareLodgeDrift(sweepError.lodgeIds);
      }
      throw sweepError;
    }
    if (sweptShares.length > 0) {
      // The master's name for the post-commit alert. Read from the
      // transaction-opening row on purpose: the step-5 field patch never touches
      // firstName/lastName (neither is in `FILL_IF_BLANK_FIELDS` or
      // `GROUP_FILL_SPECS`), so this is the surviving member's name either way,
      // and capturing it here keeps the alert off a post-commit re-read of a row
      // the operator may already be editing.
      sweptShareMasterName = memberDisplayName(masterFull);
    }

    // 4) Loser Xero teardown (link-role aware; NO Xero API calls).
    const xeroTeardown = await teardownLoserXero(tx, masterId, loserId);

    // 5) Field merge.
    //
    // #2243 — the patch that is WRITTEN is derived from a read of both members
    // taken HERE, not from the `masterFull`/`loserFull` snapshot the transaction
    // opened with.
    //
    // The photo upload route deliberately does NOT take the member-lifecycle
    // advisory lock (docs/CONCURRENCY_AND_LOCKING.md → "Member photo writer"), so
    // between the snapshot read (top of tx) and this write an admin can POST a
    // photo ON BEHALF OF the loser: it creates a new blob L2, repoints the loser
    // to L2, DELETES the loser's old blob L1 and commits. A patch derived from
    // the snapshot still names L1, and `Member.photoImageId` is a real FK
    // (-> MediaImage), so writing it raises Postgres 23503 / Prisma P2003 and
    // rolls the WHOLE merge back as a bare 500 — with the preview token none the
    // wiser, because it verifies against that same stale snapshot.
    //
    // The hazard is not photo-specific: it belongs to every field the patch
    // carries, because every one of them is copied from the loser. Two of them
    // are real FKs and can therefore fail the write outright — `photoImageId`
    // (-> MediaImage) and `familyGroupId` (-> FamilyGroup, whose row a club
    // admin can delete without taking the lifecycle lock); the rest are plain
    // scalars, where a stale value is silently-wrong data rather than a
    // rollback. Deriving from a fresh read fixes all of them at once.
    //
    // Locking, per side:
    //   * LOSER — its row lock has been held since `teardownLoserXero` (step 4),
    //     which ends in an unconditional `member.update` on the loser.
    //   * MASTER — locked together with loser and every hosting queue owner by
    //     #2597's single sorted `FOR UPDATE` statement above. Without that lock a
    //     concurrent on-behalf upload FOR THE MASTER can commit a new blob M2
    //     between this read and the update; the merge would then overwrite the
    //     master's pointer with the loser's absorbed value and nothing would
    //     ever sweep M2 (`reconcileLoserMemberPhotos` only sweeps the LOSER's
    //     blobs), leaving an orphaned public asset. It would also produce
    //     avoidable drift refusals below. Both ids are locked in one id-ordered
    //     statement, matching the advisory locks at the top of the transaction,
    //     so this can never deadlock against the mirror merge.
    //     A stale MASTER is not harmless, which is why it is locked rather than
    //     merely re-read: its values decide whether a blank is filled from the
    //     loser AND which of two dates is earlier (`joinedDate` and
    //     `hutLeaderEligibleAt` are `Math.min` against the master's own value),
    //     so a stale master can change what is written, not just what is kept.
    //
    // What a row lock does NOT close: it protects these two `Member` ROWS, not
    // the rows their FKs POINT AT. A concurrent `FamilyGroup` delete (club
    // admin, `DELETE /api/admin/family-groups/[id]` behind `requireAdmin`) still
    // takes no member-lifecycle lock, so it can still abort the merge — now by
    // deadlocking against this lock (Postgres 40P01) rather than by writing a
    // stale value (23503). Genuinely closing that is out of scope here.
    //
    // DRIFT IS REFUSED, NOT APPLIED. If the fresh derivation disagrees with the
    // previewed one, some writer outside the `member-lifecycle` lock changed a
    // merged field mid-transaction, and the merge stops with a 409 naming the
    // fields instead of committing values the operator never saw. That matches
    // every other preview/confirm flow in the repo (config transfer's ADR-002
    // promise that "what was previewed is exactly what is applied", and this
    // merge's own pre-transaction token check, which already 409s on drift).
    // The ORIGINAL #2243 bug still stays fixed: the drift is detected from the
    // FRESH read BEFORE the write, so a stale FK value is never handed to
    // Postgres and the operator gets a plain 409 instead of a bare 500.
    const [masterAtWrite, loserAtWrite] = await Promise.all([
      tx.member.findUnique({ where: { id: masterId } }),
      tx.member.findUnique({ where: { id: loserId } }),
    ]);
    if (!masterAtWrite || !loserAtWrite) {
      throw new MemberMergeError("Both members must exist to merge.", 404, "member_missing");
    }
    const [masterAtWriteForMerge, loserAtWriteForMerge] =
      await attachMergeDietaryRequirements(
        tx,
        actorMemberId,
        masterAtWrite,
        loserAtWrite,
      );
    const fieldOutcome = mergeMemberFields(
      masterAtWriteForMerge as unknown as Record<string, unknown>,
      loserAtWriteForMerge as unknown as Record<string, unknown>,
    );
    const driftFields = diffFieldMergePatches(previewedFieldOutcome.patch, fieldOutcome.patch);
    if (driftFields.length > 0) {
      // `diffFieldMergePatches` compares PATCHES, so it can in rare cases flag a
      // field whose finally-stored value would have been identical. That is
      // deliberate: the message says the details changed, and claims nothing
      // about which value would have won.
      throw new MemberMergeError(
        `These member details changed while the merge was running: ${driftFields.join(", ")}. ` +
          "Nothing was saved. Re-run the preview and try again.",
        409,
        "merge_drift_in_transaction",
        { driftFields },
      );
    }

    // #2437 — the family links are re-checked under the SAME locks, in both
    // directions. The five Member self-relation columns are written by admin
    // paths outside the member-lifecycle lock (admin-members-service.ts, the
    // dependents link route), and #2445's exclusion of the master's own row
    // from the moves turned the mid-merge race from corruption into SILENT
    // LOSS: a link pointing at the duplicate that lands after the opening
    // snapshot survives the moves un-repointed and is then quietly nulled by
    // the hard-delete's `onDelete: SetNull` — no error, no audit. So: any
    // change to the four columns on either member row beyond the merge's own
    // step-1/step-3 rewrites, and any OTHER row still referencing the
    // duplicate after the moves, refuses here with the same 409 drift refusal
    // as the field check above (owner decision 1 Aug 2026: detect and refuse;
    // deliberately NOT a new advisory-lock participant and NOT a DB CHECK
    // constraint). Nothing is committed — the transaction rolls back whole —
    // and the operator's re-run previews the link from the start.
    //
    // The three checks compose with two write-side bounds to cover EVERY
    // interleaving: step 1's null is value-conditional (a master pointer that
    // moved since the snapshot 409s at step 1, and a successful null holds the
    // master's row lock to commit), and the step-3 sweeps are id-bounded to
    // the token re-derivation's capture (a link that lands later is never
    // absorbed unvetted — it stays pointing at the duplicate and the inbound
    // arm here refuses it). Interleavings after this point cannot reopen the
    // hole either: both member rows are FOR UPDATE-locked above, and an
    // inbound FK write referencing the duplicate from another row blocks (its
    // FK check takes KEY SHARE on the duplicate's row, which conflicts with
    // FOR UPDATE) and then fails loudly on the FK once the hard-delete
    // commits.
    const memberFindMany = mergeDelegate<
      FindManyDelegate<Record<string, unknown>>
    >(tx, "member");
    const inboundAtWrite = await memberFindMany.findMany({
      where: {
        id: { notIn: [masterId, loserId] },
        OR: MEMBER_SELF_RELATION_COLUMNS.map((column) => ({ [column]: loserId })),
      },
      select: {
        id: true,
        ...Object.fromEntries(MEMBER_SELF_RELATION_COLUMNS.map((c) => [c, true])),
      },
    });
    const driftLinks = diffSelfRelationLinkState({
      masterId,
      loserId,
      masterSnapshot: masterFull as unknown as Record<string, unknown>,
      loserSnapshot: loserFull as unknown as Record<string, unknown>,
      masterAtWrite: masterAtWrite as unknown as Record<string, unknown>,
      loserAtWrite: loserAtWrite as unknown as Record<string, unknown>,
      inboundAtWrite,
    });
    if (driftLinks.length > 0) {
      throw familyLinkDriftError(driftLinks);
    }

    const fieldsChanged = Object.keys(fieldOutcome.patch);
    if (fieldsChanged.length > 0) {
      await tx.member.update({ where: { id: masterId }, data: fieldOutcome.patch });
    }

    // #2716: the relation moves re-pointed every inheritance pointer AND choice
    // from the loser onto the master, and nothing tested whether the master can
    // actually BE an email source. A merge is the sharpest case of a member
    // crossing that line because it deletes one outright: if the master is a
    // minor, holds a walk-in placeholder address, or themselves inherits, the
    // loser's dependants are left resolving to a mailbox `sendEmail` drops until
    // the daily sweep notices.
    //
    // HERE, and not earlier, for two reasons. Every drift guard has passed, so a
    // merge that is going to refuse with a 409 writes nothing at all — the #2243
    // contract, which the suite asserts on the write CALLS and not merely on the
    // committed state. And the master's own fields are final as of the patch
    // above, so whether the master is a usable source is now settled: reconciling
    // before it could read an ageTier or address the merge was about to change.
    await reconcileEmailInheritanceForMemberChange(tx, [masterId], {
      trigger: "member-merge",
      actorMemberId,
    });

    // 5b) Member-photo reconciliation (MP1, #189). The master's final photo is
    // its own when it had one, else the loser's absorbed one (in the patch). Any
    // OTHER loser MEMBER_PHOTO blob — the loser's discarded photo and anything it
    // uploaded — is hard-deleted so it cannot linger as a dangling public asset.
    // Lock order (deadlock-freedom): the preceding merge steps (relation moves,
    // loser Xero teardown, field merge) have already taken the master/loser
    // `Member` row locks, so this MediaImage delete takes MediaImage AFTER
    // Member — matching the photo upload writer's order. Keep this after those
    // steps. See docs/CONCURRENCY_AND_LOCKING.md → "Member photo writer".
    //
    // Both pointers come from the fresh step-5 read, never the top-of-transaction
    // snapshot: a reconcile keyed on a stale loser pointer would match neither
    // the deleted L1 nor the admin-uploaded L2 (which carries the ADMIN's
    // `uploadedByMemberId`, not the loser's), and once the loser is hard-deleted
    // L2 would orphan as a dangling public asset. Mirrors the account-deletion
    // path (member-lifecycle-actions.ts), which reads photoImageId fresh from its
    // own locking `member.update`. These are plain reads of Member rows — they
    // introduce no new MediaImage-before-Member ordering.
    const keepPhotoImageId =
      ((fieldOutcome.patch.photoImageId as string | null | undefined) ??
        masterAtWrite.photoImageId) ??
      null;
    const photoReconcile = await reconcileLoserMemberPhotos(
      tx,
      loserId,
      loserAtWrite.photoImageId,
      keepPhotoImageId,
    );

    // 6) One critical audit. Vintages are deliberate and mixed: the snapshot is
    // built from the FRESH step-5 row — the values this merge actually consumed
    // and is about to hard-delete, so `googleSub` below is genuinely "recorded
    // in the loser snapshot audited above" even when the link landed after the
    // transaction opened — EXCEPT `xeroContactId`, which is taken from the
    // transaction-opening row because this merge itself nulled it at step 4 and
    // the audit must show the contact id that was torn down. `fieldOutcome` and
    // `fieldsChanged` are likewise the fresh derivation that was written; they
    // can no longer disagree with the previewed one, because a divergence 409s
    // at step 5.
    const loserSnapshot = buildLoserSnapshot(loserAtWrite, loserFull.xeroContactId);
    await tx.auditLog.create(
      buildStructuredAuditLogCreateArgs({
        action: "MEMBER_MERGED",
        actor: { memberId: actorMemberId },
        subject: { memberId: masterId },
        entity: { type: "Member", id: masterId },
        category: "admin",
        severity: "critical",
        outcome: "success",
        summary: "Member profiles merged (loser hard-deleted)",
        metadata: {
          masterId,
          loserId,
          loserSnapshot,
          // INV-PRIV-022: the dietary row's values are redacted.
          fieldOutcome: fieldOutcome.diff.map(redactDietaryMergeRow),
          fieldsChanged,
          relationMoves,
          collisions: resolveResults.collisions,
          resolutionWarnings: resolveResults.warnings,
          xeroTeardown,
          photoReconcile,
          // The master's own family links at the duplicate, CLEARED (not moved)
          // by step 1 — recorded explicitly so the audit never claims a cleared
          // link was carried over (#2437).
          selfRelationCyclesNulled: selfRelationNulls.nulledColumns,
          movedIdSample: movedIdSample.sample,
          movedIdSampleTruncated: movedIdSample.truncated,
        },
        request: params.request ? getAuditRequestContext(params.request) : undefined,
      }),
    );

    // 7) Google OAuth identity (#2035). `Member.googleSub` is a scalar @unique,
    // so it is deliberately NOT in FILL_IF_BLANK_FIELDS/GROUP_FILL_SPECS: the
    // master NEVER inherits the loser's Google identity, because silently
    // transferring a login identity to another member is an account-takeover
    // vector. Mirroring the xeroContactId teardown, null the loser's googleSub
    // before the hard-delete (the sub is recorded in the loser snapshot audited
    // above) so the delete cannot race any unique constraint. The loser's Google
    // account is simply unlinked; re-link to the master is a deliberate,
    // profile-initiated action, never an automatic merge side effect.
    //
    // Read from the FRESH step-5 row, not the transaction-opening snapshot: a
    // Google link that landed after the snapshot would otherwise be missed here
    // and left set on a row about to be hard-deleted. `loserAtWrite` is taken
    // under the loser's row lock, so it is the committed value, and it is also
    // the value the audit above snapshots — which is what makes the promise on
    // the line above ("recorded in the loser snapshot audited above") true.
    if (loserAtWrite.googleSub) {
      await tx.member.update({
        where: { id: loserId },
        data: { googleSub: null },
      });
    }

    // Booking ownership and member-guest attendance were both repointed by the
    // generic relation move. Record exactly the under-lock plan. Merge-generated
    // SYSTEM_CHANGE rows are actorless: the critical MEMBER_MERGED audit above is
    // the authoritative Full Admin attribution.
    await enqueueMemberMergeHostingCoveragePlan(
      refreshedHostingPlan,
      hostingParticipantProof,
      tx,
    );

    // 8) Hard-delete the loser (cascade drops its auth/token rows).
    await tx.member.delete({ where: { id: loserId } });

    return {
      masterId,
      loserId,
      relationMoves,
      collisions: resolveResults.collisions,
      fieldsChanged,
    };
  }, {
    // A merge does hundreds of sequential round-trips (per-relation counts,
    // collision resolvers, moves) over 70+ relations; the 5s default would
    // P2028 exactly on the heavy members most likely to need merging. The dual
    // advisory lock serialises concurrent lifecycle writers, so a long window
    // is safe here.
    //
    // INV-LOCK-005: Do NOT add an `isolationLevel` here. The step-5 fresh read depends on READ
    // COMMITTED's per-statement snapshots to see a writer that committed after
    // this transaction opened; under REPEATABLE READ it would re-read the same
    // stale values and the #2243 fix would silently stop working (#2243).
    timeout: 120_000,
    maxWait: 10_000,
  }).catch((error) =>
    refuseMergeOrRethrow(
      client,
      refusalContext,
      isMemberParentPartnerExclusionViolation(error)
        ? new MemberMergeError(
            MEMBER_PARENT_PARTNER_CONFLICT_MESSAGE,
            409,
            "parent_partner_overlap",
          )
        : error,
    ),
  );
  await settleHostingCoverageAfterCommit({ limit: 50 }, client);

  if (sweptShares.length > 0) {
    // #2595, post-commit and fire-and-forget — the same contract every #1756
    // caller uses. The removed second occupants are back in the
    // awaiting-allocation queue, so the board needs a human look; the audit rows
    // on both affected bookings are already committed inside the transaction, so
    // a failed alert loses a notification, never the evidence.
    sendAdminPartnerShareSweptAlert({
      memberName: sweptShareMasterName,
      partnerName: partnerShareSweepCounterpartNames(sweptShares, masterId),
      reason: describePartnerSharedSweepReason("members_merged"),
      nights: partnerShareSweepNights(sweptShares),
    }).catch((alertErr) => {
      logger.error(
        {
          err: alertErr,
          masterId,
          loserId,
          sweptCount: sweptShares.length,
        },
        "Failed to send partner share sweep alert after member merge",
      );
    });
  }

  return result;
}

/**
 * The audited loser snapshot. `loser` is the fresh pre-write row;
 * `xeroContactIdAtOpen` is passed separately because the merge nulls
 * `xeroContactId` itself during the Xero teardown, so the fresh row would report
 * `null` for a contact the audit needs to name (#2243).
 */
function buildLoserSnapshot(loser: Member, xeroContactIdAtOpen: string | null) {
  return {
    id: loser.id,
    firstName: loser.firstName,
    lastName: loser.lastName,
    email: loser.email,
    xeroContactId: xeroContactIdAtOpen,
    googleSub: loser.googleSub,
    joinedDate: loser.joinedDate?.toISOString() ?? null,
    createdAt: loser.createdAt.toISOString(),
  };
}

/**
 * The execute-time re-derivation the preview token is verified against, plus —
 * for the five Member self-relation columns — the ID CAPTURE the moves are
 * bounded to (#2437). Counts and captured ids come from the SAME read: the
 * self-relation counts are the length of the captured id list, so a row the
 * token check never saw can never be inside the capture. Anything that lands
 * after this read stays pointing at the duplicate (`applyMoves` sweeps only the
 * captured ids), and the step-5 inbound re-check refuses the merge — closing
 * the window where a family link written mid-transaction would be absorbed
 * onto the master without the guards or the operator ever seeing it.
 *
 * The master's own row is EXCLUDED from the self-relation counts here and in
 * `buildMemberMergePreview` together (the digest requires both derivations to
 * agree): the master's pointer at the duplicate is not moved but CLEARED by
 * step 1, so counting it as a move showed the operator a "History moved" row
 * for a link the merge in fact deletes. The preview surfaces the clearance as
 * an explicit warning instead, and master-side changes inside the transaction
 * are policed by step 1's value-conditional null and the step-5 master arm,
 * not by these counts.
 */
async function previewRelationCountsForToken(
  db: MergeDbClient,
  masterId: string,
  loserId: string,
): Promise<{
  counts: { model: string; count: number }[];
  selfRelationRefs: Record<string, string[]>;
}> {
  const out: { model: string; count: number }[] = [];
  const moveSpecs = MEMBER_MERGE_RELATION_SPECS.filter((s) => s.bucket === "move");
  const selfRelationRefs: Record<string, string[]> = {};
  const counted = await Promise.all(
    moveSpecs.map(async (s) => {
      if (!s.selfRelation) {
        return { key: s.key, count: await countLoserRows(db, s.delegate, s.column, loserId) };
      }
      const delegate = mergeDelegate<FindManyDelegate<{ id: string }>>(
        db,
        s.delegate,
      );
      const rows = await delegate.findMany({
        where: selfRelationMoveWhere(s.column, masterId, loserId),
        select: { id: true },
      });
      selfRelationRefs[s.column] = rows.map((r) => r.id);
      return { key: s.key, count: rows.length };
    }),
  );
  for (const { key, count } of counted) {
    if (count > 0) out.push({ model: key, count });
  }
  // Same order and same source as `buildMemberMergePreview`, so the digest the
  // token is verified against matches the one it was issued from (#2243).
  out.push(...(await countFkLessMoveRows(db, loserId)));
  return { counts: out, selfRelationRefs };
}

async function collectMovedIdSample(
  db: MergeDbClient,
  masterId: string,
  loserId: string,
): Promise<{ sample: { model: string; id: string }[]; truncated: boolean }> {
  const sample: { model: string; id: string }[] = [];
  let truncated = false;
  for (const s of MEMBER_MERGE_RELATION_SPECS) {
    if (s.bucket === "cascade") continue;
    if (sample.length >= MOVED_ID_SAMPLE_CAP) {
      truncated = true;
      break;
    }
    const delegate = mergeDelegate<FindManyDelegate<{ id: string }>>(
      db,
      s.delegate,
    );
    const remaining = MOVED_ID_SAMPLE_CAP - sample.length;
    const rows = await delegate.findMany({
      // Self-relation columns exclude the master's own row: its pointer at the
      // duplicate is CLEARED by step 1, never moved, so recording it in the
      // audit's movedIdSample was an affirmatively wrong account of an
      // irreversible change (#2437). The clearance is audited separately as
      // `selfRelationCyclesNulled`.
      where: s.selfRelation
        ? selfRelationMoveWhere(s.column, masterId, loserId)
        : { [s.column]: loserId },
      select: { id: true },
      take: remaining + 1,
    });
    for (const r of rows.slice(0, remaining)) {
      sample.push({ model: s.key, id: r.id });
    }
    if (rows.length > remaining) truncated = true;
  }
  return { sample, truncated };
}

/**
 * MP1 (#189) — member-photo cleanup on merge. `Member.photoImageId` is an
 * outbound scalar FK handled by the master-wins field merge; this deletes the
 * loser's own MEMBER_PHOTO `MediaImage` (its discarded photo) plus any blob it
 * uploaded that is now unreferenced, EXCEPT the one the master keeps — so no
 * member-photo blob survives unreferenced as a dangling public asset. It does
 * NOT delete a blob still referenced by another surviving member: an admin
 * (a possible loser) may have uploaded photos on behalf of others, which carry
 * the admin's `uploadedByMemberId` but are the *subject's* current photo. That
 * carve-out lives in the shared `deleteOwnedMemberPhotoBlobs` helper. Deleting a
 * blob the loser still points to is safe (`onDelete: SetNull`). Runs BEFORE the
 * loser hard-delete, while the loser still references its own blob.
 *
 * `loserPhotoImageId` is the loser's CURRENT photo pointer, read FRESH by the
 * caller under the loser's row lock (NOT the stale `loserFull` snapshot), so a
 * blob just repointed by a concurrent on-behalf upload is the one considered.
 */
async function reconcileLoserMemberPhotos(
  tx: Prisma.TransactionClient,
  loserId: string,
  loserPhotoImageId: string | null,
  keepPhotoImageId: string | null,
): Promise<{ deleted: number }> {
  // Delegate to the shared helper so the merge and account-deletion paths apply
  // the identical "spare blobs referenced by another surviving member" rule.
  // The loser is hard-deleted moments later (still present at this point), so
  // its own blob — referenced only by it — is still swept.
  return deleteOwnedMemberPhotoBlobs(tx, {
    memberId: loserId,
    photoImageId: loserPhotoImageId,
    keepImageId: keepPhotoImageId,
  });
}

/**
 * Step 1 — null the master's own pointers at the duplicate, VALUE-CONDITIONALLY
 * (#2437). The snapshot only decides which columns to LOOK at; each write
 * re-checks `column = loserId` in its own predicate, so under READ COMMITTED it
 * can only null the value it observed. A write that lands on the master between
 * the transaction-opening snapshot and this step (the guards, the token
 * re-derivation and the moved-id sample are dozens of round-trips) makes the
 * predicate miss — `count === 0` — and the merge refuses with the same 409 the
 * step-5 differ uses, instead of blindly overwriting the concurrent link with
 * null and then reading its own null back as "unchanged" at step 5. That
 * includes a concurrent UNLINK (loser -> null): the outcome would have been the
 * same null, but the operator previewed a different starting state, so it
 * refuses in the fail-closed direction like every other drift arm.
 *
 * A successful conditional null takes the master's exclusive row lock and holds
 * it to commit, which is what makes the step-5 master-arm expectation (`null`)
 * genuinely safe rather than tautological: nothing can re-set the column after
 * this step succeeds.
 *
 * Returns the columns actually nulled, so the audit can record the clearance
 * explicitly (they are deliberately NOT counted as relation moves).
 */
async function nullSelfRelationCycles(
  tx: Prisma.TransactionClient,
  master: Member,
  loserId: string,
): Promise<{ nulledColumns: string[] }> {
  const nulledColumns: string[] = [];
  const drifts: FamilyLinkDrift[] = [];
  for (const s of MEMBER_MERGE_RELATION_SPECS) {
    if (!s.selfRelation) continue;
    if ((master as unknown as Record<string, unknown>)[s.column] !== loserId) continue;
    const res = await tx.member.updateMany({
      where: { id: master.id, [s.column]: loserId },
      data: { [s.column]: null },
    });
    if (res.count === 0) {
      drifts.push({ column: s.column, where: "master" });
    } else {
      nulledColumns.push(s.column);
    }
  }
  if (drifts.length > 0) throw familyLinkDriftError(drifts);
  return { nulledColumns };
}

async function applyMoves(
  tx: Prisma.TransactionClient,
  masterId: string,
  loserId: string,
  selfRelationRefs: Record<string, readonly string[]>,
  loserOwnedBookingIds: readonly string[],
  capturedMoveRowIds: ReadonlyMap<string, readonly string[]>,
): Promise<{ model: string; count: number }[]> {
  const moves: { model: string; count: number }[] = [];
  for (const s of MEMBER_MERGE_RELATION_SPECS) {
    // #4823: the Payment attribution is moved later, under the Member rows.
    if (s.bucket !== "move" || s.movedLast) continue;
    const delegate = mergeDelegate<UpdateManyDelegate>(tx, s.delegate);
    // Member SELF-relations (`parentMemberId`, `secondaryParentId`,
    // `inheritEmailFromId`, `detailsConfirmedByMemberId`) sweep ONLY the rows
    // captured by the token re-derivation (`selfRelationRefs`), and never the
    // MASTER's own row:
    //
    //  - The id bound (#2437) is what stops a family link written mid-merge
    //    being ABSORBED unvetted. A `X.parentMemberId = loser` that commits
    //    after the token counts were captured but before this sweep would
    //    otherwise be silently re-pointed onto the master — a link the guards
    //    (`evaluateFamilyLinkGraphBlockers`) never evaluated and the operator
    //    never previewed, capable of committing the exact family cycle / depth
    //    breach the guards exist to refuse. Bounded to the captured ids, the
    //    late row keeps pointing at the loser and the step-5 inbound re-check
    //    refuses the merge with the family-link drift 409. The value predicate
    //    (`[column]: loserId`) still re-evaluates under READ COMMITTED, so a
    //    captured row whose link was concurrently REMOVED is respected, not
    //    re-pointed.
    //  - The master exclusion (#2445) stands even if a capture ever contained
    //    the master's id: rewriting the master's own pointer to `masterId`
    //    would make it its own parent (or its own email source / details
    //    confirmer). Step 1 nulls the snapshot-visible case value-conditionally;
    //    any residual divergence on the two locked rows is refused by the
    //    step-5 differ (`diffSelfRelationLinkState`), so neither a self-cycle
    //    nor a silent null can reach the commit.
    // #4860: the captured bookings, all at once or not at all, immediately
    // before this arm's update. Earlier moves in this function have already
    // run; later Booking column sweeps see the set held entirely, or not held
    // at all. A shortfall throws and the attempt wrapper waits for that one
    // booking while holding no rows.
    if (s.key === "Booking.member") {
      await lockCapturedLoserOwnedBookings(tx, loserOwnedBookingIds);
    }
    const res = await delegate.updateMany({
      where: s.selfRelation
        ? {
            [s.column]: loserId,
            id: { in: [...(selfRelationRefs[s.column] ?? [])], not: masterId },
          }
        : s.key === "Booking.member"
          ? { [s.column]: loserId, id: { in: [...loserOwnedBookingIds] } }
          : { [s.column]: loserId, id: { in: [...(capturedMoveRowIds.get(s.key) ?? [])] } },
      data: { [s.column]: masterId },
    });
    if (res.count > 0) moves.push({ model: s.key, count: res.count });
  }

  // FK-LESS member-id columns carried as MOVES rather than snapshots (#2243).
  // Both are live identities even though the schema cannot express them as
  // Member relations: one is replayed to conversion callers and the other is
  // promoted into a real incident FK by the hosting drain. The drain's shared
  // lifecycle handshake precedes this move. Merge follows it with an exact
  // post-move participant plan, one sorted Member row-lock set and a late sweep
  // before deleting the loser. Left on a hard-deleted loser, either pointer
  // would later name a member that no longer exists.
  for (const c of MEMBER_MERGE_FK_LESS_MOVE_COLUMNS) {
    const delegate = mergeDelegate<UpdateManyDelegate>(tx, c.delegate);
    const res = await delegate.updateMany({
      where: { [c.column]: loserId },
      data: { [c.column]: masterId },
    });
    if (res.count > 0) moves.push({ model: c.key, count: res.count });
  }

  return moves;
}

function foldRelationMoveCount(
  moves: { model: string; count: number }[],
  model: string,
  count: number,
): void {
  if (count === 0) return;
  const existing = moves.find((move) => move.model === model);
  if (existing) {
    existing.count += count;
  } else {
    moves.push({ model, count });
  }
}

/**
 * The relations swept again under merge's Member rows (#2597), read from the
 * table's `sweptLate` flag so the sweep and the residual check's exclusion are
 * one list (#4855, `INV-SSOT`). Refuses to load if a non-`move` relation
 * carries the flag.
 */
const MEMBER_MERGE_LATE_SWEPT_SPECS = MEMBER_MERGE_RELATION_SPECS.filter((spec) => spec.sweptLate);
for (const spec of MEMBER_MERGE_LATE_SWEPT_SPECS) {
  if (spec.bucket !== "move" || spec.movedLast || spec.selfRelation) {
    throw new Error(`#4855: only a plain "move" relation may be sweptLate; ${spec.key} is not.`);
  }
}

async function applyLateHostingCoverageMoves(
  tx: Prisma.TransactionClient,
  masterId: string,
  loserId: string,
  relationMoves: { model: string; count: number }[],
): Promise<void> {
  // #4855: exactly the relations the table marks `sweptLate`, which the
  // residual-reference check skips for that reason.
  for (const spec of MEMBER_MERGE_LATE_SWEPT_SPECS) {
    const swept = await mergeDelegate<UpdateManyDelegate>(tx, spec.delegate).updateMany({
      where: { [spec.column]: loserId },
      data: { [spec.column]: masterId },
    });
    foldRelationMoveCount(relationMoves, spec.key, swept.count);
  }

  const actor = await tx.hostingCoverageReevaluation.updateMany({
    where: { actorMemberId: loserId },
    data: { actorMemberId: masterId },
  });
  foldRelationMoveCount(
    relationMoves,
    "HostingCoverageReevaluation.actorMemberId",
    actor.count,
  );
}

// ---------------------------------------------------------------------------
// Collision resolvers (execute-time)
// ---------------------------------------------------------------------------

type ResolveOutcome = {
  collisions: { model: string; resolution: string; count: number }[];
  warnings: string[];
};

async function resolveGenericCollisions(
  tx: Prisma.TransactionClient, masterId: string, loserId: string, afterMoves: boolean,
): Promise<ResolveOutcome["collisions"]> {
  const collisions: ResolveOutcome["collisions"] = [];
  for (const g of GENERIC_KEYED_RESOLVERS) {
    if ((g.afterMoves ?? false) !== afterMoves) continue;
    const res = await resolveKeyedCollisions(tx, {
      delegate: g.delegate,
      memberColumn: g.memberColumn,
      keySpecs: g.keys,
      dependents: g.dependents,
      masterId,
      loserId,
    });
    if (res.moved + res.dropped > 0) {
      collisions.push({
        model: g.spec,
        resolution: `moved ${res.moved}, dropped ${res.dropped} duplicate(s)`,
        count: res.moved + res.dropped,
      });
    }
  }
  return collisions;
}

async function resolveAllCollisions(
  tx: Prisma.TransactionClient, masterId: string, loserId: string,
): Promise<ResolveOutcome> {
  const collisions = await resolveGenericCollisions(tx, masterId, loserId, false);
  const warnings: string[] = [];

  // FamilyGroupMember (billing membership re-point; #2520 removed the role MAX).
  const fgm = await resolveFamilyGroupMembers(tx, masterId, loserId);
  if (fgm.moved + fgm.dropped > 0) {
    collisions.push({
      model: "FamilyGroupMember.member",
      resolution: `moved ${fgm.moved}, merged ${fgm.dropped} duplicate group(s)`,
      count: fgm.moved + fgm.dropped,
    });
  }

  // MemberInductionSignOff (earliest-wins).
  const iso = await resolveInductionSignOffs(tx, masterId, loserId);
  if (iso.moved + iso.dropped > 0) {
    collisions.push({
      model: "MemberInductionSignOff.signer",
      resolution: `moved ${iso.moved}, dropped ${iso.dropped} (earliest sign-off kept)`,
      count: iso.moved + iso.dropped,
    });
  }

  // MemberPartnerLink (canonical pair, self-pair/dupe/confirmed handling).
  const partner = await resolvePartnerLinks(tx, masterId, loserId);
  if (partner.updated + partner.deleted > 0) {
    collisions.push({
      model: "MemberPartnerLink.memberA/memberB",
      resolution: `re-pointed ${partner.updated}, dropped ${partner.deleted} (self-pair/duplicate/confirmed)`,
      count: partner.updated + partner.deleted,
    });
  }
  warnings.push(...partner.warnings);

  return { collisions, warnings };
}

async function resolveKeyedCollisions(
  tx: Prisma.TransactionClient,
  args: {
    delegate: string;
    memberColumn: string;
    keySpecs: string[][];
    dependents?: readonly DependentRows[];
    masterId: string;
    loserId: string;
  },
): Promise<{ moved: number; dropped: number }> {
  const delegate = mergeDelegate<
    FindManyDelegate<Record<string, unknown>> &
      UpdateManyDelegate & { deleteMany: (a: unknown) => Promise<{ count: number }> }
  >(tx, args.delegate);

  const [loserRows, masterRows] = await Promise.all([
    delegate.findMany({ where: { [args.memberColumn]: args.loserId } }),
    delegate.findMany({ where: { [args.memberColumn]: args.masterId } }),
  ]);
  if (loserRows.length === 0) return { moved: 0, dropped: 0 };

  const { dropIds, moveIds } = partitionKeyedCollisions(
    loserRows,
    masterRows,
    args.keySpecs,
  );

  if (dropIds.length > 0) {
    // Dependents first, while their member column still names the loser: the
    // dropped parents' key values select exactly the loser's rows that
    // decomposed them, and the master's own rows on the same key are untouched.
    const droppedRows = loserRows.filter((row) => dropIds.includes(row.id as string));
    for (const dependent of args.dependents ?? []) {
      const matches = [...new Set(droppedRows.map((row) => row[dependent.matchColumn]))].filter(
        (value): value is string => typeof value === "string",
      );
      if (matches.length === 0) continue;
      // Routed through the same typed accessor as every other delegate read in
      // this file (#2800). #3276 wrote this against an inline
      // `Record<string, ...>` cast of the transaction, which is the shape the
      // type-safety stage removed from six other sites; taking it verbatim
      // would leave one untyped hole in a file that no longer has any.
      await mergeDelegate<{
        deleteMany: (a: unknown) => Promise<{ count: number }>;
      }>(tx, dependent.delegate).deleteMany({
        where: {
          [dependent.memberColumn]: args.loserId,
          [dependent.matchColumn]: { in: matches },
        },
      });
    }
    await delegate.deleteMany({ where: { id: { in: dropIds } } });
  }
  await delegate.updateMany({
    where: { [args.memberColumn]: args.loserId },
    data: { [args.memberColumn]: args.masterId },
  });

  return { moved: moveIds.length, dropped: dropIds.length };
}

/**
 * The composite key for one unique over `fields`, or `null` when any component
 * is null/undefined. A null component means SQL treats the row as distinct on
 * that unique (NULLs never collide), so such a row is never a duplicate on that
 * key - critical for `MemberAccessRole`, whose `role`/`roleDefinitionId` are
 * both nullable (two custom-role rows both carry `role = null` yet are distinct).
 */
function keyOf(row: Record<string, unknown>, fields: readonly string[]): string | null {
  const parts: string[] = [];
  for (const f of fields) {
    const v = row[f];
    if (v === null || v === undefined) return null;
    parts.push(String(v));
  }
  return parts.join("\u0000");
}

/**
 * Pure keep-master collision partition: a loser row is dropped when it collides
 * with a master row on ANY of the model unique keys (the member column is
 * excluded from the key because it becomes the master's after re-point). Every
 * with a null component never collides (SQL NULL-distinct semantics). Every
 * other loser row is moved. Covers the collision matrix: both-have (drop),
 * loser-only (move), neither (nothing to do).
 */
export function partitionKeyedCollisions(
  loserRows: readonly Record<string, unknown>[],
  masterRows: readonly Record<string, unknown>[],
  keySpecs: readonly (readonly string[])[],
): { dropIds: string[]; moveIds: string[] } {
  // Each unique key carries its own master-side set rather than a parallel
  // array read back by position, so the pairing is a fact of the value (#2800).
  const masterKeySets = keySpecs.map((fields) => {
    const set = new Set<string>();
    for (const r of masterRows) {
      const k = keyOf(r, fields);
      if (k !== null) set.add(k);
    }
    return { fields, set };
  });
  const dropIds: string[] = [];
  const moveIds: string[] = [];
  for (const row of loserRows) {
    const collides = masterKeySets.some(({ fields, set }) => {
      const k = keyOf(row, fields);
      return k !== null && set.has(k);
    });
    if (collides) dropIds.push(row.id as string);
    else moveIds.push(row.id as string);
  }
  return { dropIds, moveIds };
}

async function resolveFamilyGroupMembers(
  tx: Prisma.TransactionClient,
  masterId: string,
  loserId: string,
): Promise<{ moved: number; dropped: number }> {
  // #2520: both reads are narrowed to the two columns this resolver uses. That
  // was a blue/green precondition while the retired `role` column was still in
  // the database — Prisma names every scalar of the model in an unnarrowed find's
  // SELECT, so an unnarrowed read would have named it. The column is now dropped
  // (20260803030000) and the field is gone from the schema, so the narrowing is
  // ordinary hygiene rather than load-bearing; it stays because these two columns
  // are genuinely all this resolver reads.
  const membershipSelect = { id: true, familyGroupId: true } as const;
  const [loserRows, masterRows] = await Promise.all([
    tx.familyGroupMember.findMany({
      where: { memberId: loserId },
      select: membershipSelect,
    }),
    tx.familyGroupMember.findMany({
      where: { memberId: masterId },
      select: membershipSelect,
    }),
  ]);
  if (loserRows.length === 0) return { moved: 0, dropped: 0 };
  const masterByGroup = new Map(masterRows.map((r) => [r.familyGroupId, r]));

  const dropIds: string[] = [];
  for (const row of loserRows) {
    const masterRow = masterByGroup.get(row.familyGroupId);
    if (!masterRow) continue; // no collision -> will be moved
    // Re-point the family's billing membership if it pointed at the loser's
    // (about-to-be-dropped) row. That is the ONLY thing this collision branch
    // does now. #2520 removed the `maxFamilyRole` upgrade that also ran here —
    // it promoted the surviving row to "ADMIN" when either row held it — because
    // the column it wrote granted nothing after #2284, so the promotion changed
    // no behaviour anywhere; the column itself is now dropped (20260803030000).
    // Do not add a merge rule for a rank the join table no longer records.
    await tx.familyGroup.updateMany({
      where: { billingMembershipId: row.id },
      data: { billingMembershipId: masterRow.id },
    });
    dropIds.push(row.id);
  }

  if (dropIds.length > 0) {
    await tx.familyGroupMember.deleteMany({ where: { id: { in: dropIds } } });
  }
  const moved = await tx.familyGroupMember.updateMany({
    where: { memberId: loserId },
    data: { memberId: masterId },
  });
  return { moved: moved.count, dropped: dropIds.length };
}

async function resolveInductionSignOffs(
  tx: Prisma.TransactionClient,
  masterId: string,
  loserId: string,
): Promise<{ moved: number; dropped: number }> {
  const [loserRows, masterRows] = await Promise.all([
    tx.memberInductionSignOff.findMany({ where: { signerMemberId: loserId } }),
    tx.memberInductionSignOff.findMany({ where: { signerMemberId: masterId } }),
  ]);
  if (loserRows.length === 0) return { moved: 0, dropped: 0 };
  const masterByInduction = new Map(masterRows.map((r) => [r.inductionId, r]));

  let dropped = 0;
  for (const row of loserRows) {
    const masterRow = masterByInduction.get(row.inductionId);
    if (!masterRow) continue;
    // Earliest sign-off wins.
    if (row.signedAt.getTime() < masterRow.signedAt.getTime()) {
      // Loser's is earlier: drop master's, keep loser's (moved below).
      await tx.memberInductionSignOff.delete({ where: { id: masterRow.id } });
      masterByInduction.delete(row.inductionId);
    } else {
      await tx.memberInductionSignOff.delete({ where: { id: row.id } });
      dropped += 1;
    }
  }
  const moved = await tx.memberInductionSignOff.updateMany({
    where: { signerMemberId: loserId },
    data: { signerMemberId: masterId },
  });
  return { moved: moved.count, dropped };
}

async function resolvePartnerLinks(
  tx: Prisma.TransactionClient,
  masterId: string,
  loserId: string,
): Promise<{ updated: number; deleted: number; warnings: string[] }> {
  const plan = await loadPartnerLinkPlan(tx, masterId, loserId);
  if (plan.deleteIds.length > 0) {
    await tx.memberPartnerLink.deleteMany({ where: { id: { in: plan.deleteIds } } });
  }
  for (const u of plan.updates) {
    await tx.memberPartnerLink.update({
      where: { id: u.id },
      data: { memberAId: u.memberAId, memberBId: u.memberBId },
    });
  }
  return {
    updated: plan.updates.length,
    deleted: plan.deleteIds.length,
    warnings: plan.warnings,
  };
}

// ---------------------------------------------------------------------------
// Loser Xero teardown (link-role aware; NO Xero API calls)
// ---------------------------------------------------------------------------

async function teardownLoserXero(
  tx: Prisma.TransactionClient,
  masterId: string,
  loserId: string,
): Promise<{ entranceFee: "repointed" | "deactivated" | "none"; deactivatedOther: number }> {
  const loserLinks = await tx.xeroObjectLink.findMany({
    where: { localModel: "Member", localId: loserId, active: true },
  });

  let entranceFee: "repointed" | "deactivated" | "none" = "none";
  const entranceLink = loserLinks.find((l) => l.role === "ENTRANCE_FEE_INVOICE");

  if (entranceLink) {
    const masterHasEntrance =
      (await tx.xeroObjectLink.count({
        where: {
          localModel: "Member",
          localId: masterId,
          active: true,
          role: "ENTRANCE_FEE_INVOICE",
        },
      })) > 0;

    // The (localModel,localId,xeroObjectType,xeroObjectId,role) unique means a
    // re-point could collide if the master already holds the identical link; in
    // that case (or if the master already has any active entrance-fee link) we
    // deactivate the loser's instead of re-pointing.
    const masterHasIdentical =
      (await tx.xeroObjectLink.count({
        where: {
          localModel: "Member",
          localId: masterId,
          xeroObjectType: entranceLink.xeroObjectType,
          xeroObjectId: entranceLink.xeroObjectId,
          role: "ENTRANCE_FEE_INVOICE",
        },
      })) > 0;

    if (masterHasEntrance || masterHasIdentical) {
      await tx.xeroObjectLink.update({
        where: { id: entranceLink.id },
        data: { active: false },
      });
      entranceFee = "deactivated";
    } else {
      await tx.xeroObjectLink.update({
        where: { id: entranceLink.id },
        data: { localId: masterId },
      });
      entranceFee = "repointed";
    }
  }

  // Deactivate every OTHER active contact-identity link for the loser (mirror
  // of the delete path). The entrance-fee link was handled above.
  const deactivated = await tx.xeroObjectLink.updateMany({
    where: {
      localModel: "Member",
      localId: loserId,
      active: true,
      role: { not: "ENTRANCE_FEE_INVOICE" },
    },
    data: { active: false },
  });

  // Mirror the delete path: null the loser's Xero contact id (loser is deleted
  // straight after, but keep behaviour identical and defensive).
  await tx.member.update({ where: { id: loserId }, data: { xeroContactId: null } });

  return { entranceFee, deactivatedOther: deactivated.count };
}

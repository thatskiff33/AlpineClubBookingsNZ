/**
 * Which relations a member merge resolves by keeping the master's row on a key
 * collision, and what the preview says about the loser's dropped rows. Data only:
 * `member-merge.ts` reads both, under its own locks.
 */

/**
 * Rows in another table that belong to a keyed row and must be dropped WITH it
 * when the keep-master resolver drops the loser's colliding row. `matchColumn`
 * is the column both tables share; `memberColumn` is the dependent table's own
 * member id, still the loser's at resolve time because the generic moves run
 * after every resolver (`resolveAllCollisions` precedes `applyMoves`).
 */
export type DependentRows = {
  delegate: string;
  memberColumn: string;
  matchColumn: string;
};

/**
 * Generic keep-master resolver table, shared by the execute-time resolvers and
 * the preview drop-note summariser so the two can never disagree on keys.
 */
export const GENERIC_KEYED_RESOLVERS: readonly {
  spec: string;
  delegate: string;
  memberColumn: string;
  keys: string[][];
  dependents?: readonly DependentRows[];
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
  // ALP-1093: a dropped row only stops answering the loser's old press; its booking stays.
  { spec: "BookingCreateRequest.requestedBy", delegate: "bookingCreateRequest", memberColumn: "requestedById", keys: [["requestKey"]] },
];

/**
 * Money/roster resolvers whose dropped duplicates deserve a SPECIFIC preview
 * note: a dropped PromoRedemptionAllocation removes a promo money-allocation
 * row; a dropped GroupBookingJoin removes a group-roster row.
 */
export const MONEY_ROSTER_DROP_NOTES: Record<string, string> = {
  "PromoRedemptionAllocation.member":
    "duplicate promo redemption allocation row(s) will be dropped (the master already holds the same allocation) — the dropped rows' promo money history is removed, together with the per-night adjustment rows that decomposed them (INV-MONEY-029); the master's own allocation still matches its rows, and the booking's build-up reads as not known until its promotion is next recomputed.",
  "GroupBookingJoin.joinerMember":
    "duplicate group-booking join row(s) will be dropped (both members joined the same group booking) — the dropped rows leave that group's roster.",
};

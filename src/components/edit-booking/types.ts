import type { AgeTier, MemberGuestConsentStatus } from "@prisma/client";
import type { MinimumStayViolation } from "@/lib/booking-policies";
import type { AggregatedPolicyExceptions } from "@/lib/booking-policy-exceptions";
import type { MemberGuestConsentPreview } from "@/lib/member-guest-consent-preview";
import type { EditQuotedFigures } from "@/lib/edit-quoted-figures";
import type { RefusalAudience } from "@/hooks/refused-write";

/**
 * The wire shapes the edit-booking panel is handed and the ones it reads back.
 *
 * Moved here verbatim from `edit-booking-panel.tsx` (#2690). Nothing on this page
 * is derived or computed: every field is either serialised by the booking page or
 * returned by `POST /api/bookings/<id>/modify-quote`, and the comments explaining
 * why a field is optional, absent-rather-than-false, or read straight off the
 * quote are the load-bearing part.
 */

export interface Guest {
  id: string;
  firstName: string;
  lastName: string;
  ageTier: string;
  isMember: boolean;
  memberId?: string | null;
  stayStart?: string | null;
  stayEnd?: string | null;
  nights?: string[] | null;
  priceCents: number;
  /**
   * The row's stored member-guest consent (#3770): the edit panel's
   * adult-supervision check counts an outsider adult only once agreed, as the
   * server does. Null for family and non-member rows; optional for fixtures.
   */
  consentStatus?: MemberGuestConsentStatus | null;
  /**
   * Other Lodges epic: true when this NON-MEMBER guest is priced at the club's
   * own member rate as a recognised member of the booking's partner lodge.
   * Optional so pre-existing fixtures stay valid; absent reads as false.
   */
  otherLodgeMember?: boolean;
  /**
   * The member-guest consent badge, composed server-side (#2307) and threaded
   * through unchanged. MG4 (#2309) reads only its TONE, and only to name the
   * remove control honestly: taking a row off while its consent request is
   * still unanswered is cancelling a request, not removing a guest, and the
   * person on the other end gets a different email for each. Absent - not
   * null-valued - on family and non-member rows.
   */
  consent?: {
    tone: "pending" | "ok" | "blocked";
    label: string;
    /**
     * The classified sub-state (`member-guest-consent.ts`'s eight-shape table),
     * computed server-side from the persisted columns.
     *
     * The TONE cannot stand in for it: `"ok"` covers an ordinary consent, a
     * notify-only auto-confirm and an admin placement alike, and the helper
     * sentence under the row is different for the last of those. Absent on
     * every row that has no badge.
     */
    subState?: string | null;
  };
}

export interface FamilyMember {
  id: string;
  firstName: string;
  lastName: string;
  ageTier: AgeTier;
  relationship: "self" | "partner" | "dependent";
}

export interface PromoInfo {
  code: string;
  type: string;
  description: string | null;
  // Set when this discount came from a work party (working bee) event's
  // internal promo rather than a manually entered code.
  workPartyEventName?: string | null;
}

export interface BookingData {
  id: string;
  checkIn: string;
  checkOut: string;
  guests: Guest[];
  viewerRole: string;
  /**
   * #3451: whether the viewer IS the booking's owner, so the own-dependant
   * question is worded by ownership rather than role (an officer on their own
   * booking is the member). Optional so existing fixtures stay valid; absent
   * reads as "not the owner".
   */
  viewerIsBookingOwner?: boolean;
  /**
   * #5347: who a refused change request or price estimate is worded for, as the
   * page decided it. Optional so existing fixtures stay valid; absent reads as
   * the member, who is never told about an admin role.
   */
  refusalAudience?: RefusalAudience;
  finalPriceCents: number;
  totalPriceCents: number;
  discountCents: number;
  promoAdjustmentCents: number;
  promo: PromoInfo | null;
  /**
   * #3828: set (with `promo: null`) when the booking carries several codes,
   * each with its own adjustment, in the booker's order. #3492's list editor
   * starts from it where the club's `multiPromoCodes` switch is on; elsewhere
   * the panel shows the codes read-only, because the legacy one-code request
   * would release the other codes.
   */
  promoLines?: Array<PromoInfo & { amountCents: number }>;
  canEditNonMemberGuestNames: boolean;
  // Fully paid: only an identity-preserving spelling correction is allowed on a
  // free-text non-member guest (#1386). The server enforces the similarity guard.
  canFixNonMemberGuestNameTypos: boolean;
  editPolicy: {
    mode: "future" | "in-progress" | null;
    today: string;
    editableFrom: string | null;
    checkInEditable: boolean;
    // Issue #1668: an admin may override the date-window locks for this booking.
    // Optional so pre-existing fixtures stay valid; the booking page sets it.
    adminOverrideAvailable?: boolean;
    // #4533: an officer on a FINISHED stay, where Save cannot apply and a promo
    // code is sent as a correction request instead. Absent for everyone else.
    finishedStayPromoCorrection?: boolean;
  };
  // #2104: an already-flagged/reviewed booking (requiresAdminReview && a
  // non-null adminReviewStatus) must not re-prompt for a justification — the
  // server only demands a reason on the FIRST no-adult trip. Optional so
  // pre-existing fixtures/callers stay valid.
  requiresAdminReview?: boolean;
  adminReviewStatus?: string | null;
  // #2259 honesty rule: the booking's "No emails" switch. With it on, the
  // change-notification email is withheld by the mailer whatever the admin
  // picks, so the notify dialog stops offering the choice and states the
  // position instead. Optional so pre-existing fixtures/callers stay valid;
  // the booking page sets it. NEVER surfaced on a member-facing control — a
  // member must not learn the switch exists — and the panel only reads it on
  // the admin (`actingAsAdmin`) dialog path.
  noEmails?: boolean;
  // #2266: the account-credit card (owner-decided: its own card above the
  // Return-method radio). Null/absent when this booking cannot carry a credit
  // election — the card is then not rendered at all. `electionCents` is the
  // stored #2265 election; `appliedCents` is ledger credit already applied.
  credit?: {
    availableCents: number;
    electionCents: number | null;
    appliedCents: number;
  } | null;
  // #2266: booking OWNER's member id, for on-behalf promo validation.
  memberId?: string;
  // #2266: the booking's lodge, so promo lodge restrictions validate against
  // the right lodge in the shared PromoCodeInput.
  lodgeId?: string | null;
  /**
   * MG4 (#2309): the member-guest surface's server-computed shape.
   *
   * SERVER-PROVIDED, NOT A CLIENT GUESS, and threaded through the booking page
   * rather than fetched by the panel: the module flag and both policy values are
   * settings reads, and a client that decided for itself would show a finder
   * that 404s when used. Absent entirely — not false-valued — when the module is
   * off, so a club that never adopted the feature ships the same payload it did
   * before MG4.
   */
  memberGuest?: {
    /** The `memberGuests` module, effectively enabled for this club. */
    enabled: boolean;
    /**
     * Whether the name type-ahead is available to THIS reader: the club's
     * open-search setting for a member, `membership:view` for an officer (D-20).
     */
    openSearchEnabled: boolean;
    /** `MemberGuestSettings.approvalRequired` (D-3) — copy only. */
    approvalRequired: boolean;
  };
  /**
   * #2337: true when this booking is a MEMBER whole-lodge booking (not a SCHOOL
   * one) AND the viewer is an admin/officer — the exact audience and booking
   * class the placeholder→member link is fenced to. Server-computed
   * (`isMemberWholeLodgeBooking`), never guessed here, so the panel only offers
   * the "Link to member" control where the save path will honour it. Absent — not
   * false-valued — on every other booking, so their payload is unchanged.
   */
  memberWholeLodge?: boolean;
  /**
   * Other Lodges epic: the partner lodge this booking claims, or null/absent.
   */
  otherLodgeId?: string | null;
  /**
   * Other Lodges epic: the partner-lodge registry, in name order — ADMIN-ONLY
   * and absent for every other viewer (see the booking page's conditional
   * spread). Its presence is what offers the "Member of Other Lodge" control:
   * the panel never guesses the audience, exactly as with `memberWholeLodge`.
   */
  otherLodges?: Array<{ id: string; name: string; label: string }>;
  /**
   * #2978: the guests an officer may tick as an other-lodge member - resolved
   * server-side by `resolveOtherLodgeRateEligibleGuestIds`, which is also what
   * the save fences on, so the screen can never offer a tick the save refuses.
   *
   * ADMIN-ONLY, and a conditional spread for the same reason `otherLodges` is:
   * ineligibility can mean "this member's unpaid subscription has repriced
   * them", so shipping it to every viewer would leak subscription standing over
   * the RSC wire.
   */
  otherLodgeRateEligibleGuestIds?: string[];
}

// #2266: an eligible promo chip, as returned by GET /api/promo-codes/available
// (the same endpoint and shape the create wizard's review step consumes).
export interface AvailablePromoCode {
  code: string;
  description: string | null;
}

export interface NewGuest {
  key: string; // client-side key for React
  firstName: string;
  lastName: string;
  ageTier: AgeTier;
  isMember: boolean;
  memberId?: string;
  stayStart?: string;
  stayEnd?: string;
  // Explicit included nights (issue #713), set in the multi date range grid.
  nights?: string[];
  // #1746 (admin only): this guest is added as the second occupant of a
  // shared double with their confirmed partner (a member already on the
  // booking) — capacity runs through the reserved partner slots.
  partnerSharedWithMemberId?: string;
  /**
   * MG4 (#2309): what SAVING this edit will do to this person's consent, for
   * the badge and helper line shown before the booker saves.
   *
   * A PREDICTION, and undefined for every other kind of added guest — family
   * quick-adds (consent-free under D-6), partner adds and typed-in non-members
   * all stay byte-identical to before. Predicted rather than fetched because
   * nothing has been written yet: the row does not exist, so there is no
   * `consentRequestedAt` and no real expiry to show, and inventing one is how a
   * fake deadline ends up on screen. The server recomputes the family boundary
   * and is the only thing that decides what is persisted.
   */
  memberGuestConsentPreview?: MemberGuestConsentPreview;
}

// Server-computed partner-sharer quick-add candidate (#1746): a confirmed
// partner of a member already on the booking.
export interface PartnerSharingCandidate {
  id: string;
  firstName: string;
  lastName: string;
  partnerOfMemberId: string;
  partnerOfName: string;
}

export interface ItemizedChange {
  label: string;
  amountCents: number;
}

export interface SettlementOptions {
  basisAmountCents: number;
  cardRefundAmountCents: number;
  cardRefundPercentage: number;
  accountCreditAmountCents: number;
  accountCreditPercentage: number;
  daysUntilCheckIn: number;
  requiresSettlementMethod: boolean;
  /** #3653, #3949: paid for by the group organiser; the reduction goes back to them. */
  returnsToOrganiser: boolean;
  /** #3949: by bank transfer, the organiser having paid by Internet Banking; else to their card. */
  organiserRefundByBankTransfer: boolean;
  /**
   * #5303: the member's own refund is a bank transfer the treasurer sends (an
   * Internet Banking payment, or a card payment Stripe holds no record of), not
   * a refund to the card. Optional only because an older server omits it
   * during a blue-green cutover; absent reads as the card, as it did before.
   */
  refundByBankTransfer?: boolean;
  /** #5061 follow-up (`INV-PAY-154`): the card payment is disputed, so the treasurer hands the reduction back; no choice. */
  refundHeldForDispute: boolean;
}

export interface QuoteResult {
  /**
   * #4924 (`INV-MOD-062`): the figures sent back unchanged on Save. Optional
   * only because an older server omits it during a blue-green cutover.
   */
  quotedFigures?: EditQuotedFigures;
  /**
   * The child's nights this edit would leave with no agreed adult, and whether
   * the save needs a reason for them (`INV-HOST-056`). Absent on an edit that
   * moves nobody, and during a blue-green cutover, where the save still asks.
   */
  adultSupervision?: {
    needsReason: boolean;
    nights: string[];
    children: Array<{ name: string; nights: string[] }>;
    /** This officer's save is itself the approval; false when they are taking themselves off. */
    savingApproves?: boolean;
    /** What saving does to the other half of a split booking, in words (`INV-HOST-055`). */
    otherHalfNotice?: string | null;
  };
  newTotalPriceCents: number;
  newDiscountCents: number;
  newPromoAdjustmentCents: number;
  newFinalPriceCents: number;
  priceDiffCents: number;
  changeFeeCents: number;
  netChargeCents: number;
  settlementOptions: SettlementOptions | null;
  // #3809: applied credit saving would give back on a paid booking - all of a
  // credit-paid one's tiered reduction, or what a card refund leaves.
  appliedCreditGiveBackCents?: number;
  /** ALP-1230 (`INV-PAY-196`): what of the refund saving would put on hold while an officer checks a credit note, by where the refund goes. */
  heldRefundCents?: { card: number; credit: number };
  // #3954: the part of a reduction that comes off an unpaid additional payment
  // (cancelling or shrinking it) before anything is refunded or credited.
  unpaidAskOffsetCents?: number;
  // #3954 round 4: what is left of that additional payment afterwards - 0 when
  // the reduction cancels it, so the panel can say what the member still owes.
  askLeftCents?: number;
  /**
   * #3653: set when the save would refuse this increase because the group
   * organiser paid for the booking by card. The server's sentence, shown
   * verbatim; Save stays off while it is set.
   */
  chargeRefusal?: string | null;
  /**
   * #3949: set when the save would refuse ANY price change because the group organiser paid by Internet Banking and
   * is part-way through cancelling the group. The server's sentence, shown verbatim; no refund is offered and Save
   * stays off while it is set.
   */
  priceChangeRefusal?: string | null;
  /**
   * #4299 N4 (`INV-PAY-148`): the place is one the group organiser paid for by Internet Banking, so the organiser is
   * billed for it - its combined invoice, and on save an increase's own invoice. The ONE fact the panel reads to name
   * who is billed for an increase instead of an additional charge, and to show this member nothing remaining to pay.
   */
  billedToOrganiser?: boolean;
  // #2266: the member's live credit balance (create-flow quote parity).
  availableCreditCents?: number;
  capacityAvailable: boolean;
  // #1746: why a partner-shared admission was rejected (shown verbatim).
  partnerSharedReason?: string | null;
  promoStillValid: boolean;
  // #2390: present only when a promotion's usage cap stops it reaching somebody
  // this edit adds. The edit still saves and everyone already covered keeps
  // their discount — the member is simply told, before they save, who is
  // covered and who is at the normal rate.
  promoCoverage?: {
    promoCode: string;
    coveredNames: string[];
    excludedNames: string[];
    message: string;
  } | null;
  /**
   * #3179: present only when this edit cannot carry the promo-code change the
   * request is asking for — a stay already under way, which both the quote and
   * the save refuse outright today, so this is defence in depth. The sentence
   * is the SERVER's and is rendered verbatim.
   */
  promoChangeNotApplied?: {
    requested: "apply" | "remove";
    reason: "STAY_IN_PROGRESS";
    promoCode: string;
    message: string;
  } | null;
  promoValidation: {
    valid: boolean;
    error?: string;
    code?: string;
    discountCents?: number;
    promoAdjustmentCents?: number;
  } | null;
  itemizedChanges: ItemizedChange[];
  /**
   * Other Lodges epic: the per-person fees this edit would write, keyed by
   * existing guest id, so each name can show its recalculated fee before the
   * officer saves.
   *
   * The WHOLE remaining party, not only the re-rated rows — a party-wide reprice
   * moves numbers on rows nobody ticked, and showing stored fees beside a new
   * total is how a screen starts lying. Absent on an in-progress edit, which
   * prices through the range planner rather than this breakdown; the panel then
   * keeps showing the stored fees.
   */
  guestPrices?: { guestId: string; priceCents: number }[];
  /**
   * #2930 — the nights a capacity refusal names, for the MEMBER. Dates only,
   * built by `getCapacityFullNights`, which counts a whole-lodge-held night as
   * a full night so a hold-only refusal is indistinguishable from ordinary
   * fullness in this list as well as in the wording (`INV-CAP-021`, ADR-001
   * decision 6). Present whenever capacity refused, whoever is asking.
   */
  capacityFullNights?: string[];
  /**
   * The CONFIRMABLE over-capacity nights, present only under an admin override
   * (alongside `overCapacityConfirmRequired`). Held nights are excluded by
   * `overCapacityNights` because no override may admit anyone onto one
   * (decision 5), which is also why the bed numbers here are safe: they cannot
   * describe a hold, and they never reach a member.
   */
  nightDetails?: { date: string; availableBeds: number }[];
  // Issue #1668: set under an admin override when the target nights are over
  // capacity — the UI shows a warning and an explicit confirm rather than a
  // hard block.
  overCapacityConfirmRequired?: boolean;
  // #2124: whole-stay minimum-stay verdict. ADVISORY on this self-service path
  // — rendered as a warning, never gates Save (matching the pre-existing
  // future-edit semantics; the hard block lives on the create path).
  minimumStayValid?: boolean;
  minimumStayViolations?: MinimumStayViolation[];
  exceptionReview?: AggregatedPolicyExceptions;
  // #2543: the server's own member-facing sentence saying that a membership
  // subscription on this booking is unpaid, so member rates are not available
  // for those nights. Rendered VERBATIM beside the repriced totals — never
  // re-worded here. Null whenever nobody on the party is being repriced; absent
  // only on an old cached response predating the field, which renders as null.
  // Read straight off `quote`, never copied into its own state, so a fresh quote
  // that returns null cannot leave a stale notice on screen.
  //
  // There is deliberately no `paidUpAdultMemberMissing` counterpart here: this
  // path does not warn about the paid-up-adult rule, it is REFUSED by it —
  // modify-quote answers 409 `PAID_UP_ADULT_MEMBER_REQUIRED` instead of a quote,
  // so the refusal already lands in the quote-error slot via
  // `quoteRefusalMessage`, and there is no quote body to carry a flag on.
  subscriptionMemberRateNotice?: string | null;
  /**
   * #2770 D2. Non-null only when the club runs a group discount and has turned
   * it off for later edits (`GroupDiscountSetting.applyToEdits = false`,
   * INV-MOD-026), so the person looking at the price is told the nights this
   * edit adds are deliberately not discounted. Absent — not "false" — in every
   * other state: a club with no discount has nothing to explain, and a club
   * whose switch is on is getting the discount.
   */
  groupDiscountEditNotice?: string | null;
}

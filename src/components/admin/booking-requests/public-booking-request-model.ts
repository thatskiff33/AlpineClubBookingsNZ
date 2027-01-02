/** One request in the officers' queue, as `GET /api/admin/booking-requests` sends it. */
export interface PublicBookingRequestData {
  id: string;
  type: string;
  status:
    | "NEW"
    | "VERIFIED"
    | "PRICED"
    | "QUOTED"
    | "QUOTE_SENT"
    | "QUERY_PENDING"
    | "MODIFICATION_REQUESTED"
    | "ACCEPTED"
    | "APPROVED"
    | "DECLINED"
    | "CANCELLED"
    | "CONVERTED";
  schoolName: string | null;
  // #2263: the whole-lodge exclusivity ask, and — for a request that came from a
  // signed-in account — who made it. `requestedByMemberId` is the member-origin
  // discriminator; a member whole-lodge request is `type: "GENERAL"`, so the
  // type alone cannot identify one.
  exclusivityRequested: boolean;
  requestedByMemberId: string | null;
  requestedByMemberName: string | null;
  // The member's ask to put their account credit towards the booking at
  // approval (member whole-lodge requests only; always false otherwise).
  // Optional so a stale server payload without the field still renders.
  applyAccountCredit?: boolean;
  // Null lodgeId means the club's default lodge (pre-multi-lodge rows and
  // single-lodge submissions).
  lodgeId: string | null;
  lodgeName: string | null;
  // #2749: the other/partner lodge the requester said they belong to. Null
  // otherLodgeId means "No". When set, per-guest-night rates pre-fill at the
  // Full-member rate instead of the non-member rate.
  otherLodgeId: string | null;
  otherLodgeName: string | null;
  // #2749: suggested per-guest-night rates by age tier (non-member + Full-member
  // nightly cents), read from the fee config at the stay's check-in night.
  suggestedGuestNightRates: Record<
    string,
    { nonMemberCents: number | null; memberCents: number | null }
  >;
  // Effective school-group soft cap for this request's lodge, resolved
  // server-side through the same settings path enforcement uses so the queue
  // hint and the actual warning threshold cannot diverge per lodge (#1656).
  schoolGroupSoftCap: number;
  cateringPreference: "CATERED" | "NON_CATERED" | "QUOTE_BOTH" | null;
  pendingAdultCount: number;
  pendingAdultsWriteEnabled?: boolean;
  teachers: Array<{ firstName: string; lastName: string; email: string | null }>;
  linkedGuestMembers: Array<{ guestIndex: number; memberId: string }>;
  contactFirstName: string;
  contactLastName: string;
  contactEmail: string;
  contactPhone: string | null;
  checkIn: string;
  checkOut: string;
  guests: Array<{ firstName: string; lastName: string; ageTier: string }>;
  // #2342/#3485: one flag per stored JSON blob, each present (and always true)
  // only when THAT blob failed validation on the server; all are absent on a
  // well-formed request. Kept separate rather than OR'd into one, because the
  // panel has to be able to say which thing is wrong — telling an officer their
  // member links are hidden when the links parsed fine, or to distrust names
  // that validated, is worse than saying nothing.
  //
  // `guests` above is then the salvaged list (names as saved, bar collapsed
  // line breaks and a 100-character cap) rather than validated data.
  guestDataNeedsAttention?: boolean;
  // School-only: the entire stored teacher list failed its acting-path schema.
  teacherDataNeedsAttention?: boolean;
  // `linkedGuestMembers` above is then empty — no half-trusted links.
  linkedMemberDataNeedsAttention?: boolean;
  // `latestQuote.options` below is then empty.
  quoteDataNeedsAttention?: boolean;
  message: string | null;
  indicativePriceCents: number | null;
  priceCents: number | null;
  // #2338: the flat whole-lodge total for a member whole-lodge request (nights x
  // the covering season's flat rate), or null when no flat rate covers the stay.
  // Present only for member whole-lodge requests; the approve panel offers the
  // "price as whole lodge" toggle only when this is non-null.
  wholeLodgeFlatTotalCents?: number | null;
  verifiedAt: string | null;
  pricedAt: string | null;
  pricedByMemberId: string | null;
  pricedByMemberName: string | null;
  reviewedAt: string | null;
  reviewedByMemberId: string | null;
  reviewedByMemberName: string | null;
  declineReason: string | null;
  convertedBookingId: string | null;
  attendeesConfirmedAt: string | null;
  convertedMemberId: string | null;
  heldBookingId: string | null;
  // #2936: the row's optimistic-concurrency counter, sent back with a
  // correction so the server refuses one written over a request an accept or a
  // decline has moved underneath the officer.
  version: number;
  /**
   * The held booking's own status, or null when there is no hold (#3412 review,
   * F16). The pointer alone does not say whether beds are actually reserved: a
   * cancelled booking leaves a stale pointer that reserves nothing, and the
   * service deliberately lets the officer past it. This is that field, so panel
   * and service ask the same question of the same data.
   */
  heldBookingStatus: string | null;
  acceptedQuoteOptionId: string | null;
  acceptedPriceCents: number | null;
  acceptedAt: string | null;
  responseMessage: string | null;
  responseMessageAt: string | null;
  latestQuote: {
    id: string;
    version: number;
    status: "DRAFT" | "SENT" | "ACCEPTED" | "CANCELLED" | "SUPERSEDED";
    pricingMode: "OVERALL_TOTAL" | "PER_GUEST_NIGHT";
    sentAt: string | null;
    responseTokenExpiresAt: string | null;
    options: Array<{
      id: string;
      label: string;
      totalCents: number;
      cateringOption: "CATERED" | "NON_CATERED" | null;
    }>;
  } | null;
  createdAt: string;
}

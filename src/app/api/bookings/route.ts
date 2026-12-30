import { memberBookingReply, NextRequest, NextResponse } from "@/lib/member-booking-reply";
import { hostingCoverageParticipantRetryResponse } from "@/lib/adult-member-hosting-retry-response";
import { auth } from "@/lib/auth";
import { BOOKING_CREATE_CONTENDED_CODE } from "@/lib/booking-create-attempt";
import { BOOKING_LODGE_REQUIRED_CODE } from "@/lib/booking-lodge-scope";
import { refuseWhilePreviewing } from "@/lib/admin-preview-refusal";
import { requireActiveSessionUser } from "@/lib/session-guards";
import { prisma } from "@/lib/prisma";
import { getNonMemberHoldPolicy } from "@/lib/cancellation";
import {
  calculateBookingHoldDecision,
  decideBookingSplit,
  toGroupDiscountConfig,
} from "@/lib/policies/booking-route-decisions";
import { BookingStatus } from "@prisma/client";
import { getLodgeCapacity } from "@/lib/lodge-capacity";
import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import { ApiError } from "@/lib/api-error";
import { missingNightlyRateResponse } from "@/lib/missing-nightly-rate-response";
import { transactionContendedResponse } from "@/lib/transaction-contended-response";
import { getMemberCreditBalance } from "@/lib/member-credit";
import { findUnpaidMemberGuests } from "@/lib/booking-member-guest-subscriptions";
import logger from "@/lib/logger";
import { seasonYearOfStoredDate } from "@/lib/financial-year";
import { clubFinancialYearEndMonth } from "@/lib/financial-year-server";
import { seasonSlashLabel } from "@/lib/season-label";
import {
  assertMembershipTypeBookingAllowed,
  getMembershipTypeBookingPolicyErrorBody,
  MembershipTypeBookingPolicyError,
  requiresPaidSubscriptionForMemberForBooking,
} from "@/lib/membership-type-policy";
import { paidSeasonRowWhere } from "@/lib/subscription-lockout-facts";
import { resolveSubscriptionLockoutMode } from "@/lib/member-subscription-eligibility";
import {
  buildPaidUpAdultRefusalBody,
  evaluateNonMemberPricingRequirements,
  toSubscriptionLockoutParticipants,
  type NonMemberPricingRequirements,
} from "@/lib/subscription-lockout-enforcement";
import {
  checkOwnDependantIdentityForParty,
  claimedMemberPathIds,
} from "@/lib/booking-dependant-identity";
import {
  dependantIdentityRefusalBody,
  dependantIdentitySpeaksOnBehalf,
} from "@/lib/booking-dependant-identity-doors";
import {
  BookingGuestValidationError,
  getBookingGuestValidationErrorResponse,
  memberGuestCrossFamilyRefusal,
  normalizeBookingGuestInputs,
  type LinkedBookingMember,
} from "@/lib/booking-guests";
import { noticeFamilyMembersAdded, noticeMemberGuestsAdded } from "@/lib/booking-guest-notices";
import {
  loadMemberGuestAddPolicy,
  planMemberGuestConsentWrites,
  type MemberGuestConsentWritePlanEntry,
} from "@/lib/member-guest-add-policy";
import {
  handleMemberGuestAddRefusal,
  memberGuestAddThrottleHook,
  MemberGuestAddThrottledError,
  startMemberGuestRefusalClock,
} from "@/lib/member-guest-probe-guard";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";
import {
  checkInternetBankingLeadTime,
  loadInternetBankingPaymentSettings,
  type InternetBankingPaymentSettingsValues,
} from "@/lib/internet-banking-settings";
import {
  BookingLodgeError,
  BookingPromoError,
  BookingReviewJustificationRequiredError,
  createConfirmedBooking,
  createDraftBooking,
  createWaitlistedBooking,
  RETROACTIVE_BOOKING_MAX_LOOKBACK_DAYS,
  type BookingGuestInput,
} from "@/lib/booking-create";
import {
  getCapacityGuestRanges,
  resolveBookingDateEnvelope,
} from "@/lib/booking-create-guests";
import { checkCapacityForGuestRanges } from "@/lib/capacity";
import { getCapacityFullNights } from "@/lib/capacity-full-nights";
import {
  orderedPromoCodeRequests,
  promoCodeRequestRefusal,
  resolveEffectivePromoSources,
} from "@/lib/booking-create-promo";
import { resolveBookingGuestDietarySeeding } from "@/lib/member-dietary-booking-writes";
import { OverCapacityConfirmationRequiredError } from "@/lib/over-capacity-confirmation";
import {
  assertCheckInClearsXeroLockDate,
  getXeroLockGuardErrorResponse,
} from "@/lib/xero-period-lock-guard";
import {
  assertMemberMayBookLodge,
  LodgeBookingEligibilityError,
} from "@/lib/lodge-access";
import {
  resolveBeyondFamilyPhase,
  resolveFamilyPhase,
  type FamilyFirstOptions,
} from "@/lib/member-guest-family-first";
import { assessAdultSupervision, isSupervisedChild } from "@/lib/adult-supervision";
import { loadAdultSupervisionMode } from "@/lib/adult-supervision-party";
import { plannedSupervisionGuests } from "@/lib/booking-create-guests";
import { adultSupervisionQuestion } from "@/lib/adult-supervision-question";
import {
  type MemberGuestAddActor,
} from "@/lib/member-guest-consent";
import {
  BookingMemberNightConflictError,
  findBookingMemberNightConflicts,
  getBookingMemberNightConflictResponse,
} from "@/lib/booking-member-night-conflicts";
import {
  BookingGuestStayRangeValidationError, guestRequestSchemaError,
  normalizeGuestStayRanges,
} from "@/lib/booking-guest-stay-range-input";
import { answerRepeatPresses, BookingCreateReplayError, lookBeforeCreate } from "@/lib/booking-create-replay";
import { createBookingSchema } from "@/lib/booking-create-request-schema";
import { parseJsonRequestBody } from "@/lib/api-json";
import { addDaysDateOnly } from "@/lib/date-only";
import { dateOnlyInstantOf } from "@/lib/club-time";
import { clubTime } from "@/lib/club-time/server";
import { resolveOptionalActiveLodgeId } from "@/lib/lodges";
import { aggregatePolicyExceptionViolations } from "@/lib/booking-policy-exceptions";
import { evaluateProposedAdultMemberHosting } from "@/lib/adult-member-hosting-proposed";
import { AdultMemberHostingRequiredError, buildAdultMemberHostingRefusalBody } from "@/lib/adult-member-hosting-refusal";
import {
  hasAccessRole,
  hasAdminAccess,
} from "@/lib/access-roles";
import { bookingManagementAuthorizationRole } from "@/lib/admin-permissions";
import { refuseOnBehalfUnlessBookingOfficer } from "@/lib/on-behalf-booking";
import { arrivesAsMcpConnection, memberOnlySessionUser } from "@/lib/mcp-connection-request";
import { draftCreatedForConnection, refuseConnectionUnlessOwnDraft } from "@/lib/booking-create-connection";
import { clubFormatValues } from "@/lib/club-format-server";
import { resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { lodgeGuestLimitMessage } from "@/lib/lodge-booking-readiness";

/**
 * A create that rolled back with nothing committed - the booking, its guests,
 * payment rows and any credit go together and no provider call runs before
 * commit - for one of two reasons, else `null`:
 * - a night has no nightly rate: the 400 in `missing-nightly-rate-response.ts`;
 * - it ran out of its lock(1) budget (`INV-LOCK-006`) or lost a write conflict:
 *   the shared retryable 503 (`transaction-contended-response.ts`), whose default
 *   "Nothing was saved" wording holds; only the code stays create-specific.
 */
function bookingCreateRolledBackResponse(err: unknown, what: string, forOfficer: boolean): NextResponse | null {
  return (
    missingNightlyRateResponse(err, `${what} refused: no nightly rate; nothing was saved`, { forOfficer }) ??
    transactionContendedResponse(err, `${what} contended; nothing was saved`, { code: BOOKING_CREATE_CONTENDED_CODE })
  );
}

export const POST = answerRepeatPresses(async function POST(request: NextRequest, press) {
  // #2388: taken at the top so the collapsed-refusal timing floor covers the
  // whole request, not only the part after the refusal was detected.
  const startedAt = startMemberGuestRefusalClock();
  // Counted here and held: a repeat of a press already booked is answered even
  // over the limit (ALP-1093). `answerRepeatPresses` gives it to the rest.
  press.rateLimited = await applyRateLimit(rateLimiters.bookingCreate, request);

  const session = await auth();
  if (!session) {
    return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  }
  const inactiveResponse = (await requireActiveSessionUser(session.user.id)) ?? (await refuseWhilePreviewing(session.user.id));
  if (inactiveResponse) {
    return inactiveResponse;
  }
  const memberAuthority = memberOnlySessionUser(request, session.user);
  const isAdmin = hasAdminAccess(memberAuthority);
  // Dual-hat detection: a USER token alongside admin roles means this account
  // books for itself through the member flow under full member rules (#1442).
  const isMember = hasAccessRole(memberAuthority, "USER");
  const actorRole = bookingManagementAuthorizationRole(memberAuthority);

  const json = await parseJsonRequestBody(request);
  if (!json.ok) return json.response;

  const parsed = createBookingSchema.safeParse(json.body);

  if (!parsed.success) {
    return NextResponse.json(
      { error: guestRequestSchemaError(parsed.error, "Invalid input"), details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const connectionRefusal = refuseConnectionUnlessOwnDraft(request, isMember, parsed.data.draft);
  if (connectionRefusal) return connectionRefusal;

  // Retroactive-create + email-choice gating (issue #1695), mirroring the
  // #1668 modify-dates override gating: any of the three flags present (even a
  // `false` value) requires the booking-management ADMIN role, so a
  // caller-controlled boolean can never widen the standard path's authority.
  const {
    allowPastDates: allowPastDatesFlag,
    confirmOverCapacity: confirmOverCapacityFlag,
    notifyMember: notifyMemberFlag,
  } = parsed.data;
  const hasOverrideFlags =
    allowPastDatesFlag !== undefined ||
    confirmOverCapacityFlag !== undefined ||
    notifyMemberFlag !== undefined;
  if (hasOverrideFlags && actorRole !== "ADMIN") {
    return NextResponse.json(
      { error: "Admin override is not available for this account" },
      { status: 403 },
    );
  }
  if (
    (allowPastDatesFlag !== undefined ||
      notifyMemberFlag !== undefined ||
      confirmOverCapacityFlag !== undefined) &&
    !parsed.data.forMemberId
  ) {
    return NextResponse.json(
      {
        error:
          "allowPastDates, notifyMember and confirmOverCapacity are only available when booking on behalf of a member",
      },
      { status: 400 },
    );
  }
  // The over-capacity confirmation resolves a create that would otherwise be
  // admitted; a draft never runs the capacity check and a waitlist opt-in
  // needs the capacity-exceeded outcome to fall through (#1767).
  if (
    confirmOverCapacityFlag !== undefined &&
    (parsed.data.draft === true || parsed.data.waitlist === true)
  ) {
    return NextResponse.json(
      { error: "confirmOverCapacity cannot be combined with draft or waitlist" },
      { status: 400 },
    );
  }
  // Drafts do not invoice at create time, so the create-time Xero lock-date
  // guard would be skipped; block retroactive drafts/waitlists (relaxable).
  if (
    allowPastDatesFlag === true &&
    (parsed.data.draft === true || parsed.data.waitlist === true)
  ) {
    return NextResponse.json(
      { error: "Retroactive bookings cannot be saved as a draft or waitlisted" },
      { status: 400 },
    );
  }

  const xeroIntegrationEnabled = (await loadEffectiveModuleFlags()).xeroIntegration;
  // The club's format (#3565), resolved once, before any transaction or
  // lock below — never per amount and never inside a transaction.
  const format = await clubFormatValues();

  // Resolve effective member: authorized on-behalf booking for another member.
  let effectiveMemberId = session.user.id;
  let isAuthorizedOnBehalf = false;
  let paidUpAdultViolation: NonNullable<
    NonMemberPricingRequirements["violation"]
  > | null = null;

  // Only admin-only accounts (no USER token) are forced onto the on-behalf
  // page; dual-hat admins self-book here under full member rules (#1442).
  if (isAdmin && !isMember && !parsed.data.forMemberId) {
    return NextResponse.json(
      { error: "Admins must book on behalf of a member. Use the admin booking page.", code: "ADMIN_MUST_BOOK_ON_BEHALF" },
      { status: 403 }
    );
  }

  if (parsed.data.forMemberId) {
    const onBehalfRefusal = refuseOnBehalfUnlessBookingOfficer(memberAuthority, parsed.data.forMemberId);
    if (onBehalfRefusal) return onBehalfRefusal;
    // Separation of duties: no on-behalf actor may target themselves — their
    // own bookings go through the member flow and normal payment paths.
    if (parsed.data.forMemberId === session.user.id) {
      return NextResponse.json({ error: "Booking managers cannot book for themselves — book your own stay through the member booking page" }, { status: 400 });
    }
    const targetMember = await prisma.member.findUnique({
      where: { id: parsed.data.forMemberId },
      select: { active: true },
    });
    if (!targetMember?.active) {
      return NextResponse.json({ error: "Target member not found or inactive" }, { status: 400 });
    }
    effectiveMemberId = parsed.data.forMemberId;
    isAuthorizedOnBehalf = true;
  }

  // ALP-1093 look 1: before every refusal below, which would answer a repeat
  // with its own first booking ("already on another booking", lodge full). An
  // AI app's draft is not a press.
  const { attempt: sentAttempt, ...ask } = parsed.data;
  const earlier = await lookBeforeCreate(press, {
    requestedById: session.user.id,
    ask: arrivesAsMcpConnection(request) ? ask : { ...ask, attempt: sentAttempt },
    onBehalf: isAuthorizedOnBehalf,
    format,
  });
  if (earlier) return earlier;

  if (!isAuthorizedOnBehalf) {
    const member = await prisma.member.findUnique({
      where: { id: session.user.id },
      select: { emailVerified: true, xeroContactId: true },
    });

    if (!member?.emailVerified) {
      return NextResponse.json({ error: "Email not verified" }, { status: 403 });
    }

    // Self-bookings get no admin leniency: the Xero-link requirement applies
    // to every booking owner, dual-hat admins included (#1442).
    if (xeroIntegrationEnabled && !member?.xeroContactId) {
      return NextResponse.json(
        {
          error: "Your account is not yet linked to Xero. Please contact the club administrator to link your membership before booking.",
          code: "XERO_CONTACT_REQUIRED",
        },
        { status: 403 }
      );
    }
  }

  const {
    checkIn,
    checkOut,
    guests,
    notes,
    promoCode: promoCodeStr,
    promoGuestIndexes,
    promoCodes: requestedPromoCodes,
    workPartyEventId,
    draft,
    waitlist,
    expectedArrivalTime,
    requestedRoomId,
    cancelIfGuestsBumped,
    memberReviewJustification,
    adultMemberHostingReason,
    adultSupervisionReason,
    paymentMethod,
    dependantIdentityDeclarations,
  } = parsed.data;
  let guestInputs: BookingGuestInput[] = [];

  if (checkOut <= checkIn) {
    return NextResponse.json({ error: "Check-out must be after check-in" }, { status: 400 });
  }

  let requestedRoomLodgeId: string | null = null;
  if (requestedRoomId) {
    const modules = await loadEffectiveModuleFlags();
    if (!modules.bedAllocation) {
      return NextResponse.json({ error: "Room requests are not available." }, { status: 400 });
    }
    const requestedRoom = await prisma.lodgeRoom.findUnique({
      where: { id: requestedRoomId },
      select: { id: true, lodgeId: true },
    });
    if (!requestedRoom) {
      return NextResponse.json({ error: "Invalid requested room" }, { status: 400 });
    }
    requestedRoomLodgeId = requestedRoom.lodgeId;
  }

  /*
   * THE INPUT-ONLY REFUSALS RUN BEFORE THE MEMBER LOOKUP (#3770).
   *
   * Each refusal from here to the lookup depends on the request and the booker
   * alone, never on whether a member id in the party resolves. Below the lookup
   * each was reachable only once every claimed id had resolved, so meeting one,
   * rather than the lookup's collapsed refusal (#2388), told a caller probing a
   * beyond-family id that the member exists. Up here the answer is the same
   * either way. What each one says is unchanged; only the order moved, so a
   * party naming an id that does not resolve now meets one of these first when
   * both apply. A new refusal that reads nothing about the party's members
   * belongs here too, not below the lookup.
   *
   * The stay ranges are validated here on the request's own rows. The lookup
   * changes a row's name and tier, never its dates, so the normalisation below
   * cannot refuse what this one accepted — and the stay envelope the services
   * resolve (#713) is this one, which is why the retroactive and promo checks
   * below read it rather than the requested dates.
   */
  let requestEnvelope: { checkIn: Date; checkOut: Date };
  let stayRangedRequestRows: BookingGuestInput[];
  try {
    stayRangedRequestRows = normalizeGuestStayRanges(guests, { checkIn, checkOut });
    requestEnvelope = resolveBookingDateEnvelope(
      stayRangedRequestRows,
      checkIn,
      checkOut,
    );
  } catch (error) {
    if (error instanceof BookingGuestStayRangeValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }

  /**
   * OWN-DEPENDANT IDENTITY (#2721, `INV-GUEST-019`).
   *
   * BEFORE THE MEMBER LOOKUP, against the CLAIMED ids (`claimedMemberPathIds`,
   * #3770), exactly as the edit doors ask it (#3451). After the lookup, this 409
   * versus the lookup's collapsed refusal told a caller whether another claimed
   * id was a real member. A forged member link still cannot walk past it: a row
   * claiming an id that does not resolve is refused by the lookup below,
   * whatever this said. It is also before the person-night, hosting and capacity
   * pre-flights and before any create service, so a party that is about to put a
   * member on the bumpable non-member queue is stopped while it is still only a
   * proposal.
   *
   * IT RUNS ON THE AUTHORISED ON-BEHALF CREATE TOO, and unlike the member-guest
   * boundary check beside it there is no `isAuthorizedOnBehalf` arm here (owner
   * decision on #2721, 15 Sep 2026). The two are not the same class of check.
   * The boundary check gates the OFFICER'S OWN AUTHORITY, which the officer can
   * see in front of them. This one protects A THIRD PARTY'S BED — a real child
   * on a provisional, bumpable, separately invoiced guest row at non-member
   * prices — and the parent is not at the screen to notice. A silent path is
   * worst exactly where the affected person cannot see it, so do not restore the
   * skip; the admin booking screen carries the control to answer it with.
   *
   * WHOSE DEPENDANTS ARE READ IS `effectiveMemberId`, WHICH IS THE MEMBER THE
   * BOOKING IS FOR — `forMemberId` on an on-behalf create, the session user
   * otherwise. Never `session.user.id`, which on this path is the officer: that
   * would both miss every real collision and start answering questions about the
   * officer's own family on somebody else's booking, which is the disclosure
   * half of this rule (`INV-GUEST-019`).
   *
   * The dependant read is skipped entirely for a party that is all member-linked
   * and carries no declaration — the common family booking — so the ordinary
   * path pays nothing for this — the skip rule and the read are
   * `checkOwnDependantIdentityForParty`'s, the one entry point every door shares.
   */
  {
    const dependantIdentityRefusal = await checkOwnDependantIdentityForParty(
      prisma,
      {
        bookerMemberId: effectiveMemberId,
        party: guests,
        memberPathMemberIds: claimedMemberPathIds(guests),
        declarations: dependantIdentityDeclarations,
      },
    );
    if (dependantIdentityRefusal) {
      // The CODE is the same on both paths — each client keys on it to send
      // whoever is at the screen back to the guest step — but the SENTENCE is
      // not: "your dependant" is wrong in both halves when the reader is an
      // officer. Chosen here because this handler is the only place that knows
      // which of the two people is reading the response; the body is the shared
      // one, which deliberately does not echo the collisions (#2721 review).
      return NextResponse.json(
        dependantIdentityRefusalBody(dependantIdentityRefusal, {
          onBehalf: dependantIdentitySpeaksOnBehalf({
            actorIsAdmin: isAuthorizedOnBehalf,
            actorId: session.user.id,
            ownerMemberId: effectiveMemberId,
          }),
          surface: "create",
        }),
        { status: dependantIdentityRefusal.status },
      );
    }
  }

  // CT-4 (#2870): the club's day, from the persisted ClubTimeSettings zone and
  // not the container's TZ (INV-CONFIG-002, INV-DATE-019), encoded at UTC
  // midnight so it shares a frame with the parsed dates and addDaysDateOnly.
  //
  // #3123 review — resolved HERE, above the person-night pre-flight, and used by
  // everything on this route that needs a day: the retroactive gate below, the
  // conflict scan's self-removal window, and `createConfirmedBooking`, which is
  // transaction-aware and so cannot resolve one for itself (`INV-LOCK-004`).
  // `clubTime()` is request-memoised, but ONE binding is what makes "one club
  // day per request" a property of the code rather than of the cache.
  const todayAtClub = (await clubTime()).today();
  const today = dateOnlyInstantOf(todayAtClub);

  // Retroactive booking (#1695): a past check-in is allowed only for an admin
  // on-behalf create that opted into allowPastDates, and only within the
  // rolling lookback (checked below the member lookup, on the resolved stay
  // envelope). Everything else keeps the original today-or-future rule.
  const retroactiveCreate =
    parsed.data.allowPastDates === true && isAuthorizedOnBehalf;
  // The flag is strictly retroactive: a today-or-future check-in carrying it is
  // rejected rather than silently widening normal-create behaviour (lead-time
  // skip, capacity warn-and-confirm belong to past stays only).
  if (retroactiveCreate && checkIn >= today) {
    return NextResponse.json(
      { error: "allowPastDates requires a check-in in the past" },
      { status: 400 },
    );
  }
  if (checkIn < today && !retroactiveCreate) {
    return NextResponse.json({ error: "Cannot book in the past" }, { status: 400 });
  }
  // A guest's own range can start before the requested check-in (#713), and the
  // confirmed create refuses that envelope in the same words; a draft never did.
  if (!draft && !retroactiveCreate && requestEnvelope.checkIn < today) {
    return NextResponse.json({ error: "Cannot book in the past" }, { status: 400 });
  }
  // Retroactive booking (#1695), the rolling lookback and the Xero lock date.
  // Both read the stay envelope, which the request alone decides, so they run
  // before the member lookup too (#3770). Only a retroactive create reaches the
  // block with a past check-in: the plain past-date refusal returned above.
  const envelopeCheckIn = retroactiveCreate ? requestEnvelope.checkIn : checkIn;
  if (checkIn < today) {
    if (envelopeCheckIn < addDaysDateOnly(today, -RETROACTIVE_BOOKING_MAX_LOOKBACK_DAYS)) {
      return NextResponse.json(
        {
          error: `Retroactive bookings can go back at most ${RETROACTIVE_BOOKING_MAX_LOOKBACK_DAYS} days.`,
        },
        { status: 400 },
      );
    }
    // Xero lock-date guard (#1695; shared with the admin override modify paths
    // via #1697): the booking's invoice issue date is its check-in, so a past
    // check-in must not fall on or before a locked accounting period. Skipped
    // when Xero is not connected; fails closed (retryable 503) when the lock
    // dates cannot be read. The Xero call stays outside any DB transaction.
    try {
      await assertCheckInClearsXeroLockDate(envelopeCheckIn, {
        xeroIntegrationEnabled,
      });
    } catch (error) {
      const guardResponse = getXeroLockGuardErrorResponse(error);
      if (guardResponse) {
        return NextResponse.json(guardResponse.body, {
          status: guardResponse.status,
        });
      }
      throw error;
    }
  }


  /*
   * A BOOKING MUST NAME ITS LODGE. THE SERVER NO LONGER FILLS THE BLANK (#2701).
   *
   * `resolveOptionalActiveLodgeId` answers a missing id with the club's DEFAULT
   * lodge. On a read that is a reasonable convenience; on a CREATE it is how a
   * guest ends up booked — and paid up — at a lodge nobody ever showed them.
   * The reachable path was not a hand-made request: when `/api/admin/lodges` or
   * `/api/lodges` fails, `useLodgeOptions` returns an empty list, `LodgeSelect`
   * normalises the selection to `null` and renders nothing at all (ADR-002),
   * and both booking wizards then posted `lodgeId: undefined`. In a multi-lodge
   * club that silently stamped the default lodge on a real booking, and the
   * member's own review step suppressed its "Lodge:" line in exactly that
   * state, so nothing on screen contradicted it.
   *
   * Ten client surfaces are fixed alongside this, but the refusal is what closes
   * the class: one gate instead of ten, so the eleventh screen somebody writes
   * next year fails loudly here rather than writing quietly to the wrong lodge.
   *
   * Deliberately NOT done by making the shared helper strict. That helper also
   * serves reads where an omitted lodge legitimately means "the whole club", and
   * `INV-INT-016` retains exactly such a mode on `GET /api/bookings/rooms` for
   * consumers outside this repository. The two are consistent rather than in
   * tension: an unscoped DISCOVERY read is a real question ("where could I
   * book?"), an unscoped CREATE is not — you cannot book "somewhere". So the
   * strictness lives here, on the write, and the read contract is untouched.
   */
  if (!parsed.data.lodgeId) {
    return NextResponse.json(
      {
        error:
          "This booking did not say which lodge it is for. Choose a lodge and try again.",
        code: BOOKING_LODGE_REQUIRED_CODE,
      },
      { status: 400 },
    );
  }
  const bookingLodgeId = await resolveOptionalActiveLodgeId(
    prisma,
    parsed.data.lodgeId,
  );
  if (!bookingLodgeId) {
    return NextResponse.json(
      { error: "Unknown or inactive lodgeId" },
      { status: 400 },
    );
  }
  // The two lodge refusals the create services make that read only the request
  // and the booker. The services keep both, as the arbiters under their locks.
  if (requestedRoomLodgeId && requestedRoomLodgeId !== bookingLodgeId) {
    return NextResponse.json(
      { error: "Requested room belongs to a different lodge" },
      { status: 400 },
    );
  }
  try {
    await assertMemberMayBookLodge(prisma, {
      memberId: effectiveMemberId,
      lodgeId: bookingLodgeId,
      isOnBehalf: isAuthorizedOnBehalf,
    });
  } catch (err) {
    if (err instanceof LodgeBookingEligibilityError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }

  const lodgeCapacity = await getLodgeCapacity(bookingLodgeId);
  if (guests.length > lodgeCapacity) {
    return NextResponse.json(
      { error: lodgeGuestLimitMessage(lodgeCapacity, (limit) => `A booking cannot exceed ${limit} guests`) },
      { status: 400 },
    );
  }

  // #2543 — the lockout policy and (#5259) the stay's season under the club's RESOLVED
  // year-end, each read ONCE so no gate below can branch on a different answer.
  const subscriptionLockoutMode = await resolveSubscriptionLockoutMode();
  const yearEndMonth = await clubFinancialYearEndMonth();
  const seasonYear = seasonYearOfStoredDate(checkIn, yearEndMonth);

  // Subscription gate for the booking owner. Bypassed when the Xero module
  // is effectively off, because subscriptions are invoiced through Xero, and
  // (#2543) when the club has chosen NON_MEMBER_PRICING — there the unpaid owner
  // books and is repriced by `resolveGuestRateMembershipTypes` instead.
  if (
    subscriptionLockoutMode === "HARD_BLOCK" &&
    !isAuthorizedOnBehalf &&
    await requiresPaidSubscriptionForMemberForBooking(prisma, {
      memberId: effectiveMemberId,
      seasonYear, yearEndMonth,
    })
  ) {
    const paidSub = await prisma.memberSubscription.findFirst({ where: paidSeasonRowWhere(effectiveMemberId, seasonYear) });
    if (!paidSub) {
      const subscription = await prisma.memberSubscription.findFirst({
        where: { memberId: effectiveMemberId, seasonYear },
        orderBy: { updatedAt: "desc" },
      });
      return NextResponse.json(
        {
          error: `Your membership subscription for the ${seasonSlashLabel(seasonYear, yearEndMonth)} season is not paid. Please contact the club to arrange payment before booking.`,
          code: "SUBSCRIPTION_REQUIRED",
          invoiceUrl: subscription?.xeroOnlineInvoiceUrl ?? null,
          invoiceNumber: subscription?.xeroInvoiceNumber ?? null,
        },
        { status: 403 }
      );
    }
  }

  // Minimum stay policy (skipped only for authorized on-behalf bookings —
  // self-bookings always enforce it, #1442).
  if (!isAuthorizedOnBehalf) {
    const { validateMinimumStay, formatViolationsDetail } = await import("@/lib/booking-policies");
    const stayResult = await validateMinimumStay(checkIn, checkOut, bookingLodgeId);
    if (!stayResult.valid) {
      const exceptionReview = aggregatePolicyExceptionViolations(
        stayResult.violations,
      );
      return NextResponse.json(
        {
          error: "Booking does not meet minimum stay requirement",
          details: formatViolationsDetail(stayResult.violations),
          code: "MINIMUM_STAY_VIOLATION",
          violations: exceptionReview.violations,
          exceptionReview,
        },
        { status: 400 }
      );
    }
  }

  let internetBankingSettings: InternetBankingPaymentSettingsValues | undefined;
  // Drafts never reach payment, so a draft skips this as it always has: the
  // draft branch used to return before it.
  if (!draft && paymentMethod === "internet_banking") {
    const modules = await loadEffectiveModuleFlags();
    if (!modules.xeroIntegration || !modules.internetBankingPayments) {
      return NextResponse.json(
        { error: "Internet Banking payments are not available." },
        { status: 400 }
      );
    }

    internetBankingSettings = await loadInternetBankingPaymentSettings();
    // The lead-time cutoff exists to collect payment before the stay; for a
    // retroactive booking the stay already happened, so skip the rejection
    // (the module-enabled check above still applies). (#1695)
    if (!retroactiveCreate) {
      const leadTime = checkInternetBankingLeadTime({
        checkIn,
        settings: internetBankingSettings,
        // #3123 — the SAME club day this route already resolved above for the
        // retroactive-create gate, not a second answer from the environment.
        today,
      });
      if (!leadTime.allowed) {
        return NextResponse.json(
          {
            error: leadTime.unavailableReason ?? "Internet Banking is not available for this check-in date.",
            code: "INTERNET_BANKING_CUTOFF",
            minimumDaysBeforeCheckIn: leadTime.minimumDaysBeforeCheckIn,
            checkIn: leadTime.checkIn,
          },
          { status: 400 }
        );
      }
    }
  }

  // #3827: the codes this request carries, in the booker's order.
  if (requestedPromoCodes && promoCodeStr) {
    return NextResponse.json(
      { error: "Send promoCode or promoCodes, not both" },
      { status: 400 },
    );
  }
  const promoCodes = orderedPromoCodeRequests({
    promoCodes: requestedPromoCodes,
    promoCodeStr,
    promoGuestIndexes,
  });

  // A working-bee id or promo code that cannot apply to this request (#3770).
  // The create services re-run all of this authoritatively, under their lock;
  // this only answers the refusals that read the request and the booker, so
  // none of them waits for the member lookup. Usage caps and the guest-selection
  // refusals read the priced party and stay in the services.
  try {
    const promoSources = await resolveEffectivePromoSources(prisma, {
      promoCodes,
      workPartyEventId,
      checkIn: requestEnvelope.checkIn,
      checkOut: requestEnvelope.checkOut,
      lodgeId: bookingLodgeId,
    });
    // Every code, in order, answers the same request-and-booker refusals the
    // single code always did — still before the member lookup (#3770).
    for (const promoSource of promoSources) {
      const promoRefusal = await promoCodeRequestRefusal({
        promoCodeStr: promoSource.promoCodeStr,
        allowInternal: promoSource.allowInternal,
        memberId: effectiveMemberId,
        checkIn: requestEnvelope.checkIn,
        lodgeId: bookingLodgeId,
        promoGuestIndexes: promoSource.promoGuestIndexes,
        todayAtClub,
      });
      if (promoRefusal) throw new BookingPromoError(promoRefusal);
    }
  } catch (error) {
    if (error instanceof BookingPromoError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }

  // "+ Add Member Guest" (epic #2305, MG2 #2307). Read the module flag and the
  // policy singleton HERE — one read each, before any transaction is opened —
  // then pass the answers down. The create service opens the booking transaction
  // and takes the per-lodge capacity lock; a settings read in there would hold
  // that lock across an extra query for nothing.
  const memberGuestPolicy = await loadMemberGuestAddPolicy();
  // MG4-D-a, brought forward into MG2: an on-behalf create is an ADMIN add, so a
  // cross-family guest is consent-free and always-notify, stamped with the acting
  // admin rather than left PENDING. `isAuthorizedOnBehalf` is exactly the flag
  // that passes `skipAuthorization` below, so the two can never disagree.
  const memberGuestActor: MemberGuestAddActor = isAuthorizedOnBehalf
    ? { kind: "ADMIN", adminMemberId: session.user.id }
    : { kind: "MEMBER" };
  let memberGuestEntries = new Map<string, MemberGuestConsentWritePlanEntry>();

  /*
   * THE FAMILY IS RESOLVED AND JUDGED BEFORE ANY BEYOND-FAMILY MEMBER (#3770,
   * `INV-GUEST-020`).
   *
   * Owner decision, 2 Oct 2026 (#3770, comment 5946598639). A refusal that can
   * only be reached once a named member resolved tells the caller that member is
   * real. So the boundary is computed first (it reads only the booker's family
   * groups), the throttle is spent on it as before, and then:
   *   1. the booker's own family is resolved and every refusal about it runs;
   *   2. only then are the beyond-family ids resolved, where an id with nobody
   *      behind it meets the lookup's collapsed refusal, and the guards run again
   *      over the whole party, refusing only about that member, neutrally.
   * A rule that can count a beyond-family adult (paid-up adult, hosting) cannot
   * be answered from the family alone; with such a member named it is judged
   * after step 2 and, if it still fails, answers with the same collapsed
   * refusal. An admin acting on a member's behalf is entitled to detail, so that
   * collapse is a member-path rule only.
   */
  const lookupRefusal = async (error: unknown): Promise<Response> => {
    if (error instanceof MemberGuestAddThrottledError) return error.response;
    if (error instanceof BookingGuestValidationError) {
      await handleMemberGuestAddRefusal({
        request,
        actorMemberId: session.user.id,
        error: error,
        route: "bookings/create",
        startedAt,
        throttle: "ALREADY_CHARGED",
        skipAuthorization: isAuthorizedOnBehalf,
      });
      return NextResponse.json(
        getBookingGuestValidationErrorResponse(error),
        { status: error.status }
      );
    }
    if (error instanceof BookingGuestStayRangeValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  };
  const profileGateContext = {
    actorRole,
    onBehalfOfMemberId: isAuthorizedOnBehalf ? effectiveMemberId : null,
  };

  const familyFirstOptions: FamilyFirstOptions = {
    bookerMemberId: effectiveMemberId,
    actorMemberId: session.user.id,
    skipAuthorization: isAuthorizedOnBehalf,
    memberGuestWideningEnabled: memberGuestPolicy.wideningEnabled,
    profileGate: profileGateContext,
    // #2388: the per-acting-member throttle, counted only on an attempt that
    // actually names a beyond-family member, and spent the moment the family
    // boundary is known — before any member row is read (H1), so a real member
    // and an id with nobody behind it answer identically once the budget is
    // gone.
    onBoundaryResolved: memberGuestAddThrottleHook({
      request,
      actorMemberId: session.user.id,
      skipAuthorization: isAuthorizedOnBehalf,
    }),
  };
  let family: Awaited<ReturnType<typeof resolveFamilyPhase>>;
  let familyParty: BookingGuestInput[] = [];
  let familyEntries = new Map<string, MemberGuestConsentWritePlanEntry>();
  const planParty = (
    rows: typeof guests,
    linked: Map<string, LinkedBookingMember>,
  ) =>
    planMemberGuestConsentWrites({
      guests: normalizeGuestStayRanges(
        normalizeBookingGuestInputs(rows, linked),
        { checkIn, checkOut },
      ),
      boundary: family.boundary,
      actor: memberGuestActor,
      now: new Date(),
      bookingCheckIn: checkIn,
      policy: memberGuestPolicy,
    });
  try {
    family = await resolveFamilyPhase(
      prisma,
      guests.map((guest) => guest.memberId),
      familyFirstOptions,
    );
    const beyond = new Set(family.beyondFamilyMemberIds);
    const familyPlan = planParty(
      guests.filter((guest) => {
        const id = guest.memberId?.trim();
        return !id || !beyond.has(id);
      }),
      family.familyMembers,
    );
    familyParty = familyPlan.guests;
    familyEntries = familyPlan.entriesByMemberId;
  } catch (error) {
    return lookupRefusal(error);
  }
  const beyondFamilyIds = new Set(family.beyondFamilyMemberIds);

  /**
   * Tell the cross-family guests this create just added, AFTER it committed.
   * `memberGuestEntries` is read when called: it is planned further down.
   */
  const notifyMemberGuestAdds = (
    booking: Parameters<typeof noticeMemberGuestsAdded>[0]["booking"],
  ) =>
    noticeMemberGuestsAdded({
      booking,
      entriesByMemberId: memberGuestEntries,
      actor: memberGuestActor,
    });

  /** The family half of the same notice (#2284 S2), also after the commit. */
  const notifyFamilyAdds = (
    created: Parameters<typeof noticeMemberGuestsAdded>[0]["booking"],
  ) =>
    noticeFamilyMembersAdded({
      bookingId: created.id,
      bookerMemberId: effectiveMemberId,
      actorMemberId: session.user.id,
      addedGuests: created.guests,
    });

  /**
   * The refusals that judge each member of a party on their own: an existing
   * booking on the same nights, a membership type that blocks booking, and an
   * unpaid subscription (#3770).
   *
   * RUN TWICE, AND THE ORDER IS THE PRIVACY RULE. First over the booker's own
   * family, before any member from beyond it is resolved, so a refusal about the
   * family reads the same whether a named beyond-family id is a real member or
   * nobody. Then over the whole party once that member is known, where each guard
   * keeps its own D-8 collapse. The family half already passed, so the second
   * run can only refuse about the beyond-family member, neutrally. This reverses
   * the "cross-family refusal wins" order these guards keep on other doors, on
   * this door, by owner decision (#3770, comment 5946598639).
   */
  const partyGuardRefusal = async (
    party: BookingGuestInput[],
  ): Promise<NextResponse | null> => {
    // D-8: with a cross-family guest in the party this refuses NEUTRALLY rather
    // than returning the conflict body, because that body would name the nights a
    // member the caller may never have met is already booked for.
    let memberNightConflicts;
    try {
      memberNightConflicts = await findBookingMemberNightConflicts(prisma, {
        actorMemberId: session.user.id,
        actorRole,
        checkIn,
        checkOut,
        guests: party,
        today,
      });
    } catch (error) {
      if (error instanceof BookingGuestValidationError) {
        await handleMemberGuestAddRefusal({
          request,
          actorMemberId: session.user.id,
          error: error,
          route: "bookings/create",
          startedAt,
          throttle: "ALREADY_CHARGED",
          skipAuthorization: isAuthorizedOnBehalf,
        });
        return NextResponse.json(
          getBookingGuestValidationErrorResponse(error),
          { status: error.status },
        );
      }
      throw error;
    }
    if (memberNightConflicts.length > 0) {
      return NextResponse.json(
        getBookingMemberNightConflictResponse(memberNightConflicts, format),
        { status: 409 },
      );
    }

    try {
      await assertMembershipTypeBookingAllowed(prisma, {
        ownerMemberId: effectiveMemberId,
        guests: party,
        seasonYear,
        // Finding 2 (privacy re-review of MG3 #2308).
        skipAuthorization: isAuthorizedOnBehalf,
      });
    } catch (err) {
      if (err instanceof MembershipTypeBookingPolicyError) {
        // Finding 2 (privacy re-review of MG3 #2308). The membership-type refusal
        // is D-8's FOURTH collapsing refusal, so when it collapsed it owes the
        // same three mitigations as its siblings — the throttle unit, the audit
        // row naming actor and target, and the timing floor. A no-op for every
        // other membership-type block: the handler returns immediately unless the
        // error carries `crossFamilyMemberIds`, which only a collapsed one does.
        await handleMemberGuestAddRefusal({
          request,
          actorMemberId: session.user.id,
          error: err,
          route: "bookings/create",
          startedAt,
          throttle: "ALREADY_CHARGED",
          skipAuthorization: isAuthorizedOnBehalf,
        });
        return NextResponse.json(
          getMembershipTypeBookingPolicyErrorBody(err),
          { status: err.status },
        );
      }
      throw err;
    }

    // Subscription gate for member guests (skipped only for authorized
    // on-behalf bookings — self-bookings always enforce it, #1442).
    if (!isAuthorizedOnBehalf) {
      // D-8: for a cross-family guest this throws the one neutral refusal instead
      // of returning the member's name, subscription status, invoice number and a
      // link to their invoice.
      let unpaidMemberGuests;
      try {
        unpaidMemberGuests = await findUnpaidMemberGuests(prisma, {
          bookingMemberId: effectiveMemberId,
          checkIn, yearEndMonth,
          guests: party,
        });
      } catch (error) {
        if (error instanceof BookingGuestValidationError) {
          await handleMemberGuestAddRefusal({
            request,
            actorMemberId: session.user.id,
            error: error,
            route: "bookings/create",
            startedAt,
            throttle: "ALREADY_CHARGED",
            skipAuthorization: isAuthorizedOnBehalf,
          });
          return NextResponse.json(
            getBookingGuestValidationErrorResponse(error),
            { status: error.status },
          );
        }
        throw error;
      }

      // #2543: under NON_MEMBER_PRICING an unpaid member guest is repriced, not
      // refused. `findUnpaidMemberGuests` above still RUNS in that mode, and
      // deliberately: it is what raises the D-8 neutral refusal for an unpaid
      // member guest from beyond the booker's family, and that privacy boundary is
      // not the lockout policy's to relax. Only the refusal below is mode-gated.
      if (subscriptionLockoutMode === "HARD_BLOCK" && unpaidMemberGuests.length > 0) {
        const unpaidMemberNames = unpaidMemberGuests.map((member) => member.name);
        return NextResponse.json(
          {
            error: `The following member guests have unpaid subscriptions: ${unpaidMemberNames.join(", ")}. All member guests must have a paid subscription before booking.`,
            code: "GUEST_SUBSCRIPTION_REQUIRED",
            unpaidMembers: unpaidMemberNames,
            unpaidMemberInvoices: unpaidMemberGuests.map((member) => ({
              memberId: member.memberId,
              name: member.name,
              status: member.status,
              invoiceUrl: member.invoiceUrl,
              invoiceNumber: member.invoiceNumber,
            })),
          },
          { status: 403 }
        );
      }
    }

    return null;
  };

  {
    const familyRefusal = await partyGuardRefusal(familyParty);
    if (familyRefusal) return familyRefusal;
  }

  /**
   * The non-member hold decision the route hands the create service, from a
   * party's member flags: asked of the request before the outsider lookup (the
   * full-lodge pre-flight) and of the resolved party for the service. A row
   * naming a member id is a member either way, so the two answers agree.
   */
  const holdDecisionFor = async (party: ReadonlyArray<{ isMember: boolean }>) => {
    const hasNonMembers = party.some((g) => !g.isMember);
    const holdPolicy = hasNonMembers
      ? await getNonMemberHoldPolicy(checkIn, parsed.data.lodgeId ?? null)
      : { enabled: false, holdDays: 0, source: "default" as const };
    return {
      holdPolicy,
      ...calculateBookingHoldDecision({
        hasNonMembers,
        checkIn,
        holdDays: holdPolicy.holdDays,
        holdEnabled: holdPolicy.enabled,
      }),
    };
  };

  /** The route's one answer for a full lodge (the pre-flight and the service). */
  const capacityExceededResponse = (fullNights: unknown) =>
    NextResponse.json(
      {
        error: "The lodge is fully booked on some of your requested dates.",
        code: "CAPACITY_EXCEEDED",
        fullNights,
        canWaitlist: true,
      },
      { status: 409 }
    );

  if (beyondFamilyIds.size === 0) {
    guestInputs = familyParty;
    memberGuestEntries = familyEntries;
  } else {
    /*
     * A FULL LODGE IS ANSWERED BEFORE THE OUTSIDER IS LOOKED UP (#3770, owner
     * decision on R4: "Check 'full' first"). Otherwise the 409 below was reachable
     * only once the outsider resolved. For a member's own booking that will be
     * capacity-checked (not a draft, not a waitlist join), this asks the services'
     * own capacity question of the rows the service will COUNT: the whole party,
     * or only the member half when the booking will split (`decideBookingSplit`,
     * the service's own definition). A row naming a member id is a member row —
     * an id that does not resolve is refused by the lookup — and the hold
     * decision is the one the route hands the service. Whether the booking is held
     * for review (never split) can depend on the outsider's age and consent, so
     * a supplied justification is taken as held, counting the whole party —
     * unless the adults the service will count, known without the outsider (a
     * family member or a non-member guest), cover every night the rest stay: then
     * the adult-supervision rule cannot trip and the justification is discarded,
     * as the service discards it. What remains is an over-count that depends on the
     * outsider (a justification sent for a party whose only adult is an agreed
     * outsider); the member UI sends one only when the server's rule asks for it.
     * Read outside the lodge lock, so a booking or cancellation in the same
     * instant can rarely make it disagree; the service still decides.
     */
    if (!isAuthorizedOnBehalf && !draft && !waitlist) {
      const requestParty = stayRangedRequestRows.map((guest) => ({
        ...guest,
        isMember: Boolean(guest.memberId?.trim()),
      }));
      const { shouldBePending: requestWouldHold } = await holdDecisionFor(requestParty);
      // Every outsider is taken as a child: whatever they turn out to be, the rule
      // cannot trip when the adults known without them cover every one of those nights.
      const coveredWithoutOutsider =
        assessAdultSupervision(
          [
            ...plannedSupervisionGuests(familyParty),
            ...plannedSupervisionGuests(
              stayRangedRequestRows.filter((guest) => beyondFamilyIds.has(guest.memberId?.trim() ?? "")),
            ).map((guest) => ({ ...guest, ageTier: "CHILD" })),
          ],
          requestEnvelope,
          await loadAdultSupervisionMode(bookingLodgeId, prisma),
        ).nights.length === 0;
      const { primaryGuests: countedRows } = decideBookingSplit(requestParty, {
        shouldBePending: requestWouldHold,
        cancelIfGuestsBumped,
        blockForReview:
          Boolean(memberReviewJustification?.trim()) && !coveredWithoutOutsider,
      });
      const preflight = await checkCapacityForGuestRanges(
        bookingLodgeId,
        requestEnvelope.checkIn,
        requestEnvelope.checkOut,
        getCapacityGuestRanges(
          countedRows,
          requestEnvelope.checkIn,
          requestEnvelope.checkOut,
        ),
      );
      if (!preflight.available) {
        const fullNights = getCapacityFullNights(preflight.nightDetails);
        return capacityExceededResponse(fullNights);
      }
    }
    try {
      const beyondMembers = await resolveBeyondFamilyPhase(
        prisma,
        family,
        familyFirstOptions,
      );
      const wholeParty = planParty(
        guests,
        new Map([...family.familyMembers, ...beyondMembers]),
      );
      guestInputs = wholeParty.guests;
      memberGuestEntries = wholeParty.entriesByMemberId;
    } catch (error) {
      return lookupRefusal(error);
    }
    const partyRefusal = await partyGuardRefusal(guestInputs);
    if (partyRefusal) return partyRefusal;
  }

  /*
   * The paid-up-adult, hosting and adult-supervision rules can be satisfied by
   * a beyond-family adult, so with one named they are judged on the whole party
   * and, if they still fail, answer with the lookup's collapsed refusal rather
   * than their own message: their own message would say the member is real
   * (#3770, owner decision, `INV-GUEST-020`). A member-path rule; an officer
   * acting on a member's behalf keeps the detailed answers.
   */
  const deferredPolicyRefusal =
    beyondFamilyIds.size > 0 && !isAuthorizedOnBehalf
      ? async (): Promise<NextResponse> => {
          const error = memberGuestCrossFamilyRefusal(
            family.beyondFamilyMemberIds,
          );
          await handleMemberGuestAddRefusal({
            request,
            actorMemberId: session.user.id,
            error,
            route: "bookings/create",
            startedAt,
            throttle: "ALREADY_CHARGED",
            skipAuthorization: isAuthorizedOnBehalf,
          });
          return NextResponse.json(
            getBookingGuestValidationErrorResponse(error),
            { status: error.status },
          );
        }
      : null;

  // A child's night with no adult must be justified (#1422, `INV-HOST-054`). The
  // create services ask this of the same whole party; with an outsider named, a
  // failure here would say whether that outsider is a real adult, so it is the
  // neutral refusal.
  const supervision =
    (deferredPolicyRefusal || isAuthorizedOnBehalf) && guestInputs.some(isSupervisedChild)
      ? assessAdultSupervision(
          plannedSupervisionGuests(guestInputs),
          { checkIn, checkOut },
          await loadAdultSupervisionMode(bookingLodgeId, prisma),
        )
      : null;
  if (deferredPolicyRefusal && supervision?.nights.length && !memberReviewJustification?.trim()) {
    return deferredPolicyRefusal();
  }
  /** A service refusal of a rule the outsider could have satisfied (race-safe). */
  const deferredServiceRefusal = (err: unknown) =>
    deferredPolicyRefusal &&
    (err instanceof AdultMemberHostingRequiredError ||
      err instanceof BookingReviewJustificationRequiredError)
      ? deferredPolicyRefusal()
      : null;

  // #3029 (`INV-MOD-059`) — whether the new guest rows are seeded from the
  // members' dietary/allergy profiles: the toggle, read ONCE here, before any
  // create service opens its transaction (`INV-LOCK-004`).
  const guestDietarySeeding = await resolveBookingGuestDietarySeeding();

  // #2543 — under NON_MEMBER_PRICING the booking must contain at least one
  // paid-up adult member. Refused when it does not, but refused with a door: the
  // response carries the frozen, exception-eligible violation, so the member can
  // ask a Booking Officer to allow it through the #2365 request workflow, and
  // the HOLD capacity mode keeps their beds while that decision is pending.
  //
  // Skipped for an authorized on-behalf booking, exactly like the two gates
  // above (#1442) and for the same reason as the hosting rule's D-R4: the person
  // who would approve the override is the person making the booking.
  if (!isAuthorizedOnBehalf) {
    const nonMemberPricing = await evaluateNonMemberPricingRequirements(prisma, {
      mode: subscriptionLockoutMode,
      lodgeId: bookingLodgeId,
      seasonYear, yearEndMonth,
      checkIn,
      checkOut,
      // Owner decision, 3 Aug 2026: the requirement follows the unfinancial
      // member, not only their bed. The HARD_BLOCK gate above refuses this same
      // person outright, as a person, whether or not they are staying; keyed only
      // on the guest rows, the relaxed mode let an unfinancial member book a party
      // of non-members with no reprice, no requirement and no notice — the one
      // case the strict mode most reliably closes.
      bookingOwnerMemberId: effectiveMemberId,
      // D-12 on a PRE-PERSIST party. `guestInputs` is `consentPlan.guests`, so
      // every cross-family member guest already carries the `memberGuestConsent`
      // columns this request is about to write — including the PENDING status.
      // Passing the raw list read `operationallyPresent` as absent, i.e. present,
      // and made the requirement trivially satisfiable: name any paid-up adult
      // member from beyond your family, and the invite need never be accepted.
      // The D-4 sweep then removes the row and the booking stands with no
      // paid-up adult member on it, with nothing to re-evaluate it. This
      // evaluation is the only enforcement on the create path, so unlike #2364 —
      // whose create-time answer is later re-derived by a reconciler that does
      // apply consent — nothing would ever correct it.
      participants: toSubscriptionLockoutParticipants(guestInputs),
    });
    paidUpAdultViolation = nonMemberPricing?.violation ?? null;
  }

  // Adult-member hosting policy (#2364, epic decisions D-R3/D-R4).
  //
  // Unlike minimum stay this is NOT a refusal for a member: the club chose
  // "admin review required", so the booking is made and an admin decides
  // afterwards. The check here exists for the one case where silence would be
  // wrong — an ADMIN booking on somebody's behalf. D-R4 says hosting is always
  // administratively overridable through an explicit reason, and the mirror of
  // that is that an admin must not override it by accident. So an on-behalf
  // booking that trips the rule is refused until the admin states a reason, and
  // that reason is then persisted against the approval.
  //
  // Deliberately pre-transaction, like every other booking check here, and
  // deliberately NOT the source of the stored snapshot: the snapshot the
  // reconciler writes inside the transaction is derived from the persisted guest
  // rows, so it references real BookingGuest ids and stays comparable with every
  // later evaluation.
  //
  // #2569 — evaluated for EVERY booker now, not only for an on-behalf admin,
  // because the ENFORCED consequence refuses the ordinary member's booking too.
  // One evaluation serves both outcomes: the violation carries the club's
  // `consequence`, so the branch below reads the club's setting rather than
  // re-resolving it. A club on DISABLED pays one narrow policy read and no member
  // read, and a club on ADMIN_REVIEW_REQUIRED behaves exactly as it did before —
  // the answer is used for the on-behalf gate and otherwise discarded, with the
  // stored snapshot still coming from the reconciler inside the transaction.
  // The reason is an officer's answer (D-R4); from a member it means nothing to
  // the services, so it must not skip this check either (#3770 F1).
  // An officer is asked about a child's nights with no adult the same way, and in
  // the same answer when both rules ask, so they give one reason once.
  const askSupervision =
    isAuthorizedOnBehalf && !adultSupervisionReason && supervision?.nights.length ? supervision : null;
  if (!adultMemberHostingReason || !isAuthorizedOnBehalf) {
    const hostingViolation = await evaluateProposedAdultMemberHosting(prisma, {
      bookingOwnerMemberId: effectiveMemberId,
      // #3038. `null`, and stated rather than omitted, because the field is
      // required: this route creates ordinary bookings and has no join path, so
      // there is no Group Trip to resolve. A party only acquires group identity
      // before its booking exists by redeeming a join code, which happens in
      // `group-booking.ts`; the ORGANISER's own booking has none either, since
      // the container is opened on a booking that already exists
      // (`INV-HOST-043`). A split pair created here inherits nothing because
      // there is nothing to inherit.
      groupBookingId: null,
      lodgeId: bookingLodgeId,
      checkIn,
      checkOut, seasonYear, yearEndMonth,
      guests: guestInputs,
    });
    if (hostingViolation && isAuthorizedOnBehalf) {
      const exceptionReview = aggregatePolicyExceptionViolations([
        hostingViolation,
      ]);
      if (askSupervision) {
        return NextResponse.json(
          {
            ...adultSupervisionQuestion(askSupervision, format),
            adultMemberHosting: { details: hostingViolation.message, violations: exceptionReview.violations },
          },
          { status: 409 },
        );
      }
      return NextResponse.json(
        {
          error:
            "This booking has non-member guests on nights when no adult member is staying. Give a reason to record with the booking, then submit again.",
          details: hostingViolation.message,
          code: "ADULT_MEMBER_HOSTING_CONFIRM_REQUIRED",
          violations: exceptionReview.violations,
          exceptionReview,
        },
        { status: 409 },
      );
    }
    // The ENFORCED refusal (#2569 §1), pre-transaction like every other booking
    // check here. The reconciler would refuse this booking anyway from inside the
    // creating transaction, but refusing before it opens means the member is not
    // charged for a capacity lock and a full write that is about to roll back —
    // and it is the only place the member can be handed the exception door with
    // the party they actually submitted.
    if (hostingViolation?.consequence === "ENFORCED") {
      if (deferredPolicyRefusal) return deferredPolicyRefusal();
      if (paidUpAdultViolation) {
        const hostingRefusal = buildAdultMemberHostingRefusalBody(hostingViolation);
        const exceptionReview = aggregatePolicyExceptionViolations([
          paidUpAdultViolation,
          ...hostingRefusal.violations,
        ]);
        return NextResponse.json(
          {
            error:
              "This booking needs both a paid-up adult member and adult member cover for every required night.",
            details: exceptionReview.violations
              .map((violation) => violation.message)
              .join(" "),
            code: "BOOKING_POLICY_REQUIREMENTS_NOT_MET",
            reasonCodes: exceptionReview.violations.map(
              (violation) => violation.reasonCode,
            ),
            violations: exceptionReview.violations,
            exceptionReview,
            exceptionRequestPath: hostingRefusal.exceptionRequestPath,
          },
          { status: 409 },
        );
      }
      return NextResponse.json(
        buildAdultMemberHostingRefusalBody(hostingViolation),
        { status: 409 },
      );
    }
  }

  if (askSupervision) {
    return NextResponse.json(adultSupervisionQuestion(askSupervision, format), { status: 409 });
  }

  if (paidUpAdultViolation) {
    if (deferredPolicyRefusal) return deferredPolicyRefusal();
    return NextResponse.json(
      buildPaidUpAdultRefusalBody(paidUpAdultViolation),
      { status: 409 },
    );
  }

  const gds = await prisma.groupDiscountSetting.findUnique({ where: { id: "default" } });
  const groupDiscount = toGroupDiscountConfig(gds);

  if (draft) {
    try {
      const newBooking = await createDraftBooking({
        format,
        effectiveMemberId,
        isOnBehalf: isAuthorizedOnBehalf,
        sessionUserId: session.user.id,
        attempt: press.keyed?.attempt,
        checkIn,
        checkOut,
        guests: guestInputs,
        notes,
        promoCodes,
        workPartyEventId,
        expectedArrivalTime,
        requestedRoomId,
        cancelIfGuestsBumped,
        // #2265 — the draft branch used to omit this field entirely, so a
        // member who ticked "use my credit" and then saved a draft had their
        // election silently discarded. The draft service does NOT consume the
        // credit; it stores the election on the booking and the pay path
        // applies it when the booking reaches PAYMENT_PENDING. Keep this key
        // in step with the createConfirmedBooking call below —
        // issue-2265-booking-create-money-parity.test.ts fails if the two argument
        // objects diverge on a money-bearing field again.
        applyCreditCents: parsed.data.applyCreditCents,
        groupDiscount,
        // #2543 — the mode resolved once above, handed to pricing so no path in
        // this request can price under a regime the gates did not branch on.
        subscriptionLockoutMode, yearEndMonth,
        guestDietarySeeding,
        memberReviewJustification,
        adultMemberHostingReason,
        adultSupervisionReason,
        lodgeId: parsed.data.lodgeId,
      });
      await notifyMemberGuestAdds(newBooking);
      await notifyFamilyAdds(newBooking);
      return arrivesAsMcpConnection(request) ? draftCreatedForConnection(request, effectiveMemberId, newBooking.id) : NextResponse.json(memberBookingReply(newBooking), { status: 201 });
    } catch (err) {
      if (err instanceof BookingCreateReplayError) throw err;
      const deferred = deferredServiceRefusal(err);
      if (deferred) return deferred;
      if (err instanceof BookingGuestValidationError) {
        // The in-transaction person-night guard's D-8 refusal (the pre-flight
        // check above ran before the lock, so a race lands here). The
        // transaction has already rolled back, so the #2388 handling below runs
        // outside it and holds no lock while it waits.
      await handleMemberGuestAddRefusal({
          request,
          actorMemberId: session.user.id,
          error: err,
          route: "bookings/create",
          startedAt,
          throttle: "ALREADY_CHARGED",
          skipAuthorization: isAuthorizedOnBehalf,
        });
        return NextResponse.json(
          getBookingGuestValidationErrorResponse(err),
          { status: err.status },
        );
      }
      if (err instanceof MembershipTypeBookingPolicyError) {
      // Finding 2 (privacy re-review of MG3 #2308). The membership-type refusal
      // is D-8's FOURTH collapsing refusal, so when it collapsed it owes the
      // same three mitigations as its siblings — the throttle unit, the audit
      // row naming actor and target, and the timing floor. A no-op for every
      // other membership-type block: the handler returns immediately unless the
      // error carries `crossFamilyMemberIds`, which only a collapsed one does.
        await handleMemberGuestAddRefusal({
          request,
          actorMemberId: session.user.id,
          error: err,
          route: "bookings/create",
          startedAt,
          throttle: "ALREADY_CHARGED",
          skipAuthorization: isAuthorizedOnBehalf,
        });
        return NextResponse.json(
          getMembershipTypeBookingPolicyErrorBody(err),
          { status: err.status },
        );
      }
      if (err instanceof BookingReviewJustificationRequiredError) {
        return NextResponse.json(
          { error: err.message, code: "REVIEW_JUSTIFICATION_REQUIRED" },
          { status: 400 }
        );
      }
      if (err instanceof BookingMemberNightConflictError) {
        return NextResponse.json(
          getBookingMemberNightConflictResponse(err.conflicts, format),
          { status: 409 },
        );
      }
      if (err instanceof BookingPromoError) {
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
      if (err instanceof BookingLodgeError) {
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
      if (err instanceof LodgeBookingEligibilityError) {
        return NextResponse.json(
          { error: err.message },
          { status: err.status },
        );
      }
      if (err instanceof ApiError) {
        return NextResponse.json(
          { error: err.message },
          { status: err.status },
        );
      }
      const rolledBack = bookingCreateRolledBackResponse(err, "Draft booking create", isAuthorizedOnBehalf);
      if (rolledBack) return rolledBack;
      // #1888 — unexpected (non-typed) errors must not leak their message to
      // the client; the raw error stays in the log only.
      // 500, not 400: the fault can follow the commit or be a connection lost at it.
      logger.error({ err }, "Failed to create draft booking");
      return NextResponse.json({ error: "Failed to create draft booking" }, { status: 500 });
    }
  }

  const { holdPolicy, shouldBePending, status } = await holdDecisionFor(guestInputs);

  // Pre-warm the credit balance only if requested; the service will load
  // it again inside the transaction. This call is kept here to preserve
  // the previous behaviour of issuing a credit lookup before the lock.
  if ((parsed.data.applyCreditCents ?? 0) > 0 && status === BookingStatus.PAYMENT_PENDING) {
    await getMemberCreditBalance(effectiveMemberId, prisma);
  }

  // #4628, #4660: an internet-banking create posts its charge, and a $0 or
  // credit-covered create its confirmation, to the journal; the context is
  // read here, before the create's transaction (`INV-LOCK-004`).
  const journal = await resolveBookingMoneyPostingContext();

  try {
    const outcome = await createConfirmedBooking({
      format,
      // #3123 review — the SAME club day this route already gated the
      // retroactive envelope on, so the service's defence-in-depth re-check
      // cannot land on a different day (`INV-LOCK-004`).
      todayAtClub,
      journal,
      effectiveMemberId,
      isOnBehalf: isAuthorizedOnBehalf,
      sessionUserId: session.user.id,
      attempt: press.keyed?.attempt,
      checkIn,
      checkOut,
      guests: guestInputs,
      notes,
      promoCodes,
      workPartyEventId,
      expectedArrivalTime,
      requestedRoomId,
      cancelIfGuestsBumped,
      applyCreditCents: parsed.data.applyCreditCents,
      groupDiscount,
      // #2543 — see the draft branch above.
      subscriptionLockoutMode, yearEndMonth,
      guestDietarySeeding,
      status,
      shouldBePending,
      holdDays: holdPolicy.holdDays,
      paymentMethod,
      internetBankingSettings,
      memberReviewJustification,
      adultMemberHostingReason,
      adultSupervisionReason,
      lodgeId: parsed.data.lodgeId,
      allowPastDates: retroactiveCreate,
      confirmOverCapacity: parsed.data.confirmOverCapacity,
      notifyMember: parsed.data.notifyMember,
      waitlistIntent: waitlist === true,
    });

    if (outcome.type === "created") {
      await notifyMemberGuestAdds(outcome.booking);
      await notifyFamilyAdds(outcome.booking);
      return NextResponse.json(memberBookingReply(outcome.booking), { status: 201 });
    }

    // Capacity exceeded path: 409 unless the caller already opted into
    // the waitlist, in which case we create the WAITLISTED booking.
    if (!waitlist) {
      return capacityExceededResponse(outcome.fullNights);
    }

    try {
      const waitlisted = await createWaitlistedBooking({
        format,
        effectiveMemberId,
        isOnBehalf: isAuthorizedOnBehalf,
        sessionUserId: session.user.id,
        attempt: press.keyed?.attempt,
        checkIn,
        checkOut,
        guests: guestInputs,
        notes,
        promoCodes,
        workPartyEventId,
        expectedArrivalTime,
        requestedRoomId,
        groupDiscount,
        // #2543 — see the draft branch above.
        subscriptionLockoutMode, yearEndMonth,
        guestDietarySeeding,
        memberReviewJustification,
        adultMemberHostingReason,
        adultSupervisionReason,
        lodgeId: parsed.data.lodgeId,
        alternateLodgeIds: parsed.data.alternateLodgeIds,
        notifyMember: parsed.data.notifyMember,
      });
      await notifyMemberGuestAdds(waitlisted.booking);
      await notifyFamilyAdds(waitlisted.booking);
      return NextResponse.json(memberBookingReply(waitlisted.booking), { status: 201 });
    } catch (waitlistErr) {
      if (waitlistErr instanceof BookingCreateReplayError) throw waitlistErr;
      const deferred = deferredServiceRefusal(waitlistErr);
      if (deferred) return deferred;
      if (waitlistErr instanceof BookingGuestValidationError) {
      await handleMemberGuestAddRefusal({
          request,
          actorMemberId: session.user.id,
          error: waitlistErr,
          route: "bookings/create",
          startedAt,
          throttle: "ALREADY_CHARGED",
          skipAuthorization: isAuthorizedOnBehalf,
        });
        return NextResponse.json(
          getBookingGuestValidationErrorResponse(waitlistErr),
          { status: waitlistErr.status },
        );
      }
      if (waitlistErr instanceof MembershipTypeBookingPolicyError) {
        // Race-only (the pre-flight passed); a collapsed one owes the same
        // audit, floor and throttle accounting as the draft branch's.
        await handleMemberGuestAddRefusal({
          request,
          actorMemberId: session.user.id,
          error: waitlistErr,
          route: "bookings/create",
          startedAt,
          throttle: "ALREADY_CHARGED",
          skipAuthorization: isAuthorizedOnBehalf,
        });
        return NextResponse.json(
          getMembershipTypeBookingPolicyErrorBody(waitlistErr),
          { status: waitlistErr.status },
        );
      }
      if (waitlistErr instanceof BookingReviewJustificationRequiredError) {
        return NextResponse.json(
          { error: waitlistErr.message, code: "REVIEW_JUSTIFICATION_REQUIRED" },
          { status: 400 }
        );
      }
      if (waitlistErr instanceof BookingMemberNightConflictError) {
        return NextResponse.json(
          getBookingMemberNightConflictResponse(waitlistErr.conflicts, format),
          { status: 409 },
        );
      }
      if (waitlistErr instanceof BookingPromoError) {
        return NextResponse.json({ error: waitlistErr.message }, { status: 400 });
      }
      if (waitlistErr instanceof BookingLodgeError) {
        return NextResponse.json({ error: waitlistErr.message }, { status: 400 });
      }
      if (waitlistErr instanceof LodgeBookingEligibilityError) {
        return NextResponse.json(
          { error: waitlistErr.message },
          { status: waitlistErr.status },
        );
      }
      const rolledBack = bookingCreateRolledBackResponse(waitlistErr, "Waitlisted booking create", isAuthorizedOnBehalf);
      if (rolledBack) return rolledBack;
      logger.error({ err: waitlistErr }, "Failed to create waitlisted booking");
      return NextResponse.json({ error: "Failed to create waitlisted booking" }, { status: 500 });
    }
  } catch (err) {
    if (err instanceof BookingCreateReplayError) throw err;
    const hostingRetry = hostingCoverageParticipantRetryResponse(err);
    if (hostingRetry) return hostingRetry;
    const deferred = deferredServiceRefusal(err);
    if (deferred) return deferred;
    if (err instanceof BookingGuestValidationError) {
      // The in-transaction person-night guard's D-8 refusal, reached on a race
      // with the pre-flight check above.
      await handleMemberGuestAddRefusal({
        request,
        actorMemberId: session.user.id,
        error: err,
        route: "bookings/create",
        startedAt,
        throttle: "ALREADY_CHARGED",
        skipAuthorization: isAuthorizedOnBehalf,
      });
      return NextResponse.json(
        getBookingGuestValidationErrorResponse(err),
        { status: err.status },
      );
    }
    if (err instanceof MembershipTypeBookingPolicyError) {
      // Race-only (the pre-flight passed); a collapsed one owes the same audit,
      // floor and throttle accounting as the draft branch's.
      await handleMemberGuestAddRefusal({
        request,
        actorMemberId: session.user.id,
        error: err,
        route: "bookings/create",
        startedAt,
        throttle: "ALREADY_CHARGED",
        skipAuthorization: isAuthorizedOnBehalf,
      });
      return NextResponse.json(
        getMembershipTypeBookingPolicyErrorBody(err),
        { status: err.status },
      );
    }
    if (err instanceof BookingReviewJustificationRequiredError) {
      return NextResponse.json(
        { error: err.message, code: "REVIEW_JUSTIFICATION_REQUIRED" },
        { status: 400 }
      );
    }
    if (err instanceof BookingMemberNightConflictError) {
      return NextResponse.json(
        getBookingMemberNightConflictResponse(err.conflicts, format),
        { status: 409 },
      );
    }
    // Retroactive over-capacity warn-and-confirm (#1695): surface the code and
    // the over-capacity nights so the admin can confirm and resubmit. Imported
    // from its own module so blanket @/lib/capacity mocks don't break instanceof.
    if (err instanceof OverCapacityConfirmationRequiredError) {
      return NextResponse.json(
        { error: err.message, code: err.code, nightDetails: err.nightDetails },
        { status: 409 },
      );
    }
    if (err instanceof BookingPromoError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    if (err instanceof BookingLodgeError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    if (err instanceof LodgeBookingEligibilityError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.status },
      );
    }
    if (err instanceof ApiError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.status },
      );
    }
    const rolledBack = bookingCreateRolledBackResponse(err, "Booking create", isAuthorizedOnBehalf);
    if (rolledBack) return rolledBack;
    // #1888 — unexpected (non-typed) errors must not leak their message to
    // the client; the raw error stays in the log only.
    // 500, not 400: the fault can follow the commit or be a connection lost at it.
    logger.error({ err }, "Failed to create booking");
    return NextResponse.json({ error: "Failed to create booking" }, { status: 500 });
  }
});

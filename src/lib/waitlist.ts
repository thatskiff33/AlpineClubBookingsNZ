import { prisma } from "./prisma";
import { BookingStatus, type Booking, type Prisma } from "@prisma/client";
import { acquireLodgeCapacityLock, checkCapacityForGuestRanges } from "./capacity";
import { getAgeTierSettingsStrict } from "@/lib/age-tier";
import { bookingOwner } from "@/lib/booking-owner";
import { alertAdminsOfWaitlistAcceptToReview } from "@/lib/booking-create-notices";
import { loadAdultSupervisionMode } from "@/lib/adult-supervision-party";
import { waitlistConfirmReviewPark, waitlistOfferAsksMembersAgain, waitlistOfferWaitsForReview } from "@/lib/booking-review";
import { loadMemberGuestReplacementPolicy } from "@/lib/member-guest-add-policy";
import { losesAgreementAtAnotherLodge } from "@/lib/member-guest-consent-replace";
import { nonMemberHoldEnd } from "@/lib/non-member-hold-end";
import { getDefaultLodgeId } from "@/lib/lodges";
import { isMemberEligibleToBookLodge } from "@/lib/lodge-access";
import {
  confirmCrossLodgeWaitlistOffer,
  quoteWaitlistEntryAtLodge,
} from "@/lib/waitlist-cross-lodge";
import {
  deliverWaitlistRefusalNotices,
  recordWaitlistRefusalNotices,
  type WaitlistRefusal,
} from "@/lib/waitlist-refusal-notices";
import type { WaitlistRefusalCode } from "@/lib/waitlist-refusal-wording";
import type { OwedNoticeMarker } from "@/lib/owed-notice/store";
import { waitlistRuleReads, waitlistStayRefusal } from "@/lib/waitlist-stay-refusal";
import {
  WAITLIST_QUEUE_ORDER_BY,
  compareWaitlistJoinOrder,
  getWaitlistCrossLodgeOrder,
  getWaitlistPositionOf,
  getWaitlistPositions,
  openWaitlistAlternates,
  orderWaitlistOffers,
  splitWaitlistOpportunities,
  waitlistCandidateWhere,
  waitlistOfferLodgeId,
  waitlistOffersNeedCrossLodgeOrder,
  type FreedNightRange,
  type WaitlistLapse,
  type WaitlistLapseKey,
} from "@/lib/waitlist-queue";
import { getNonMemberHoldPolicy } from "./cancellation";
import {
  deliverWaitlistOfferNotices,
  findNeverToldWaitlistOffers,
  recordWaitlistOfferNoticesOwed,
  type OwedWaitlistOffer,
  type WaitlistOfferNotice,
} from "@/lib/waitlist-offer-notices";
import {
  deliverWaitlistLapseNotice,
  recordWaitlistLapseNoticesOwed,
} from "@/lib/waitlist-offer-expired-notice";
import { claimWaitlistDayPass, waitlistDayPassOpportunities } from "@/lib/waitlist-day-pass";
import { waitlistOfferExpiresAt } from "@/lib/waitlist-offer-window";
import { CLEARED_WAITLIST_OFFER } from "@/lib/waitlist-offer-fields";
import {
  WAITLIST_REPRICE_INCLUDE,
  dropPastNightsAtStoredPrices,
  freedNightsLeft,
  repriceWaitlistCandidate,
  waitlistStayLeft,
} from "@/lib/waitlist-nights-left";
import {
  WAITLIST_REVIEW_DECLINED_REFUSAL,
  WAITLIST_STAY_FINISHED_REFUSAL,
  auditOfferNightsChanged,
  guestNames,
  offerMinimumStayRefusal,
  offerNightsChanged,
  removedGuestsAuditField,
  shownNightsAreStale,
} from "@/lib/waitlist-offer-checks";
import { clubTodayAsStoredDate } from "@/lib/waitlist-stay-ended";
import { retireReplayableOfferEmails } from "@/lib/waitlist-offer-email-state";
import { logAudit } from "./audit";
import logger from "@/lib/logger";
import { isTransactionContention } from "@/lib/prisma-errors";
import { reconcileBedAllocationsForBookingWithGlobalLockHeld } from "@/lib/bed-allocation-lifecycle";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import {
  HOSTING_COVERAGE_RETRY_CODE,
  HOSTING_COVERAGE_RETRY_MESSAGE,
  isHostingCoverageParticipantRetry,
} from "@/lib/adult-member-hosting-queue-participants";
import {
  reconcileAdultMemberHostingReviewWithSiblings,
} from "@/lib/adult-member-hosting-review";
import { AdultMemberHostingRequiredError, buildAdultMemberHostingRefusalBody } from "@/lib/adult-member-hosting-refusal";
import { calculateBookingHoldDecision } from "@/lib/policies/booking-route-decisions";
import { refreshFinancialYearConfig } from "@/lib/financial-year-server";
import { resolveSubscriptionLockoutMode } from "@/lib/member-subscription-eligibility";
import { clubToday, dateOnlyInstantOf } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import {
  buildPaidUpAdultRefusalBody,
} from "@/lib/subscription-lockout-enforcement";
import { formatMissingPaidUpAdultWaitlistRefusal } from "@/lib/policies/subscription-lockout-pricing";
import { formatAdultMemberHostingWaitlistRefusal } from "@/lib/policies/adult-member-hosting";
import type { ClubFormat } from "@/lib/club-format";
import { WAITLIST_CROSS_LODGE_WEBSITE_ONLY_CODE } from "@/lib/waitlist-confirm-recovery-contract";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";

export { WAITLIST_OFFER_HOURS } from "@/lib/waitlist-offer-window";

/**
 * Main orchestrator: when capacity is freed, find the top FIFO candidate
 * whose full date range has capacity and offer them the spot. Once a night of
 * that range has passed, only the nights left are looked at, offered and priced,
 * and the entry keeps its place (`INV-CAP-044`).
 *
 * Cross-lodge pass (ADR-004): pass the lodge where capacity actually freed
 * via `freedDates.lodgeId` and candidates from other lodges who opted into
 * that lodge become eligible for a cross-lodge offer there — after that
 * lodge's own queue under OWN_LODGE_FIRST, or purely by join order under
 * MERGED. Same-lodge offers behave exactly as before; callers that omit
 * lodgeId get the pre-ADR-004 behaviour against the default lodge.
 *
 * `lapse` (#5410, `INV-CAP-042`): passed only by `expireStaleOffers` and the day
 * pass; others walk the plain order. `failed`: the transaction failed and was
 * logged (#5410).
 *
 * `dayPass` (`INV-CAP-045`): passed only by the waitlist cron. The pass runs once
 * per lodge per club day, for places at that lodge, trying a visitor's own first.
 */
export async function processWaitlistForDates(
  freedDates: FreedNightRange & { lodgeId?: string | null; dayPass?: true },
  format: ClubFormat,
  lapse?: WaitlistLapse,
): Promise<{ offeredBookingId: string | null; failed?: true }> {
  let offeredBookingId: string | null = null;
  // #5433: what the offer's owed notices say, and their markers' descriptor.
  let offered = null as { notice: WaitlistOfferNotice; owed: OwedWaitlistOffer; removedGuests: string[] } | null;

  // ALP-1447: the members this pass is the first to skip for a rule.
  let blocked: OwedNoticeMarker[] = [];

  // #2543 — resolved ONCE, before the transaction below takes the per-lodge
  // capacity lock. `resolveSubscriptionLockoutMode` can refresh the
  // financial-year cache from Xero, which must never happen inside it.
  const yearEndMonth = await refreshFinancialYearConfig();
  const subscriptionLockoutMode = await resolveSubscriptionLockoutMode();
  // #3123 — and the club's own day, resolved here for the same reason: the
  // offer-time reprice inside the transaction below judges the booking's
  // promotion against it, and the club's persisted timezone must not be read
  // while every active lodge's capacity key is held (`INV-LOCK-004`). The
  // runtime reader, not `club-time/server`: this module is reachable from
  // `src/instrumentation.node.ts` through `cron-waitlist.ts`. The day itself is
  // worked out under the global lock: a pass can wait for it across midnight.
  const clubZone = await readClubTimeZoneOutsideRequest();
  const memberGuestPolicy = await loadMemberGuestReplacementPolicy();

  try {
    // Only this mode asks who is paid up. Read strictly and before the
    // transaction: the cached reader would take a second connection under the
    // locks, and would judge people on the built-in tiers if its read failed. A
    // failure here fails the pass, so nobody is passed over by mistake.
    const ageTierSettings = subscriptionLockoutMode === "NON_MEMBER_PRICING" ? await getAgeTierSettingsStrict() : null;
    const readAgeTierSettings = ageTierSettings ? async () => ageTierSettings : undefined;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      const todayAtClub = clubToday(clubZone);
      const today = dateOnlyInstantOf(todayAtClub);
      const freedNights = freedNightsLeft(freedDates, today);
      if (!freedNights) return;
      const defaultLodgeId = await getDefaultLodgeId(tx);
      const freedLodgeId = freedDates.lodgeId ?? defaultLodgeId;
      // Include closed candidate homes before any booking row (ALP-1197).
      //
      // Accepted trade-off (#1565, owner-decided 2026-07-08): this
      // serializes the whole waitlist path club-wide, partly negating the
      // per-lodge lock isolation the booking path gained in the multi-lodge
      // work. Keep it — correctness (stable candidate statuses, no
      // cross-call double-offers) beats throughput at club scale. Narrow
      // the lock set to {freed lodge} ∪ {candidates' own and alternate
      // lodges} only if real-world contention is ever observed, and only
      // with careful re-validation under lock to stay double-offer-safe.
      const lodgesToLock = await tx.lodge.findMany({
        where: { OR: [{ active: true }, { bookings: { some: waitlistCandidateWhere(freedNights) } }] },
        select: { id: true },
        orderBy: { id: "asc" },
      });
      const lockLodgeIds = Array.from(
        new Set([...lodgesToLock.map((lodge) => lodge.id), defaultLodgeId, freedLodgeId]),
      ).sort();
      for (const lockLodgeId of lockLodgeIds) {
        await acquireLodgeCapacityLock(tx, lockLodgeId);
      }
      if (freedDates.dayPass && !(await claimWaitlistDayPass(tx, freedLodgeId, today))) return;

      const candidates = await tx.booking.findMany({
        // The queue's candidate filter and join order live in
        // `waitlist-queue.ts` (#5402), so the position members are shown is
        // read from the same queue this pass walks. #2258: it leaves out entries
        // with "No emails" on. Only at a lodge locked above: one can join meanwhile.
        where: { ...waitlistCandidateWhere(freedNights), lodgeId: { in: lockLodgeIds } },
        include: {
          // The guests, and the full promo shape for the offer-time reprice
          // (upstream #1035); the cross-lodge quote only needs its existence.
          ...WAITLIST_REPRICE_INCLUDE,
          member: { select: { id: true, email: true, firstName: true, lastName: true } },
          // #3369: the owner may be an Organisation; bookingOwner() reads both.
          organisation: { select: { name: true, email: true } },
          lodge: { select: { active: true } },
          waitlistAlternateLodges: openWaitlistAlternates,
        },
        orderBy: WAITLIST_QUEUE_ORDER_BY,
      });

      // One "opportunity" is a candidate considered at one lodge, walked in
      // `waitlist-queue.ts`'s order (#5402, rotated after a lapse by #5410);
      // the cross-lodge order is read only when one is waiting or lapsed (ALP-1211).
      const split = splitWaitlistOpportunities(candidates, {
        freedLodgeId,
        defaultLodgeId,
      });
      const crossOrder = waitlistOffersNeedCrossLodgeOrder(split, lapse) ? await getWaitlistCrossLodgeOrder(tx) : null;
      const ordered = orderWaitlistOffers(split, crossOrder, lapse);
      const opportunities = freedDates.dayPass ? waitlistDayPassOpportunities(ordered, freedLodgeId) : ordered;
      // Under the locks, each once for the whole pass (`INV-CAP-046`).
      const reads = waitlistRuleReads(
        tx,
        candidates.map((candidate) => ({ ownerMemberId: bookingOwner(candidate).memberId, guests: candidate.guests })),
        { yearEndMonth, readAgeTierSettings },
      );

      const refused: WaitlistRefusal[] = [];
      for (const { candidate, offerLodgeId, cross } of opportunities) {
        const stay = waitlistStayLeft(candidate, today);
        if (!stay) continue;
        // Before the beds: the rules are already read, and a bed check is several
        // queries for each person, under the global lock.
        const minimumStayBasis = await reads.basisAt(offerLodgeId);
        const decision = await waitlistStayRefusal(tx, {
          mode: subscriptionLockoutMode, lodgeId: offerLodgeId, yearEndMonth, stay,
          ownerMemberId: bookingOwner(candidate).memberId, memberGuestPolicy,
          basis: minimumStayBasis, cross, createdById: candidate.createdById, reads,
        });
        if (decision.kind !== "OK") {
          // Not a lodge the party could be offered whatever the rule said.
          if (!cross || !losesAgreementAtAnotherLodge(stay.guests, memberGuestPolicy)) {
            refused.push({ bookingId: candidate.id, offeredLodgeId: offerLodgeId, refusalCode: decision.kind });
          }
          continue;
        }
        // Check if ALL the nights left in the candidate's range have capacity
        const { available } = await checkCapacityForGuestRanges(
          offerLodgeId,
          stay.checkIn,
          stay.checkOut,
          stay.guests,
          undefined,
          tx
        );
        if (!available) continue;

        let offeredLodgeId: string | null = null;
        let offeredLodgeName: string | null = null;
        let offeredPriceCents: number | null = null;
        let offerPriceCents: number | null;
        if (cross) {
          // Cross-lodge gates (ADR-004): the member must still be eligible
          // for the offered lodge and its seasons must price the dates. The
          // entry itself is NOT repriced — the quote is what a fresh
          // booking at the offered lodge costs, re-checked at confirm. It only
          // loses its past nights, at the prices they were stored at.
          const eligible = await isMemberEligibleToBookLodge(
            tx,
            bookingOwner(candidate).memberId,
            offerLodgeId,
          );
          if (!eligible) continue;
          const quote = await quoteWaitlistEntryAtLodge(
            tx,
            {
              memberId: bookingOwner(candidate).memberId,
              checkIn: stay.checkIn,
              checkOut: stay.checkOut,
              guests: stay.guests,
              promoRedemptions: candidate.promoRedemptions,
            },
            offerLodgeId,
            yearEndMonth,
            { subscriptionLockoutMode, readAgeTierSettings },
          );
          if (!quote.offerable || losesAgreementAtAnotherLodge(stay.guests, memberGuestPolicy)) continue;
          if (!(await dropPastNightsAtStoredPrices(tx, candidate, stay, format))) continue;
          const offeredLodge = await tx.lodge.findUnique({
            where: { id: offerLodgeId },
            select: { name: true },
          });
          offeredLodgeId = offerLodgeId;
          offeredLodgeName = offeredLodge?.name ?? null;
          offeredPriceCents = quote.finalPriceCents;
          offerPriceCents = quote.finalPriceCents;
        } else {
          // Reprice at current rates when the offer is issued (upstream
          // #1035): the creation-time snapshot is not a price lock. Season
          // rates, membership types, or the promo's validity may have
          // changed while it waited; the offer email shows the price the
          // member will actually pay. A repricing failure falls back to
          // the stored snapshot rather than blocking the offer, except for a
          // shortened stay: null, and the next candidate is tried.
          offerPriceCents = await repriceWaitlistCandidate(
            tx,
            candidate,
            stay,
            offerLodgeId,
            todayAtClub,
            format,
            yearEndMonth,
            subscriptionLockoutMode,
            readAgeTierSettings,
          );
          if (offerPriceCents === null) continue;
        }

        // One instant: the offer's identity, its owed markers' event time and
        // the start of its window (#5433).
        const offeredAt = new Date();
        const expiresAt = waitlistOfferExpiresAt(offeredAt);

        // The place the officer's alert and the audit row quote: the entry's
        // own lodge's queue, read before it leaves it, under this pass's locks
        // (#5402, `INV-CAP-041`).
        const position = await getWaitlistPositionOf(tx, {
          id: candidate.id,
          lodgeId: candidate.lodgeId ?? defaultLodgeId,
          checkIn: stay.checkIn,
          checkOut: stay.checkOut,
          createdAt: candidate.createdAt,
        });

        await tx.booking.update({
          where: { id: candidate.id },
          data: {
            status: BookingStatus.WAITLIST_OFFERED,
            waitlistOfferedAt: offeredAt,
            waitlistOfferExpiresAt: expiresAt,
            waitlistOfferedLodgeId: offeredLodgeId,
            waitlistOfferedPriceCents: offeredPriceCents,
            waitlistOfferMinimumStayBasis: minimumStayBasis,
          },
        });
        await reconcileBedAllocationsForBookingWithGlobalLockHeld({
          bookingId: candidate.id,
          db: tx,
          previousRange: {
            checkIn: candidate.checkIn,
            checkOut: candidate.checkOut,
          },
        });

        offeredBookingId = candidate.id;
        const owner = bookingOwner(candidate);
        offered = {
          // #5433 (WL-1): owed from this commit; delivered after it, and swept if never sent.
          removedGuests: guestNames(stay.departed),
          owed: await recordWaitlistOfferNoticesOwed(tx, { bookingId: candidate.id, offeredAt, position, removedGuestCount: stay.departed.length }),
          notice: {
            bookingId: candidate.id,
            status: BookingStatus.WAITLIST_OFFERED,
            offeredAt,
            expiresAt,
            checkIn: stay.checkIn,
            checkOut: stay.checkOut,
            requestedCheckIn: stay.requestedCheckIn,
            guestCount: stay.guests.length,
            reviewBeforePayment: waitlistOfferWaitsForReview({ ...candidate, waitlistOfferedLodgeId: offeredLodgeId, checkIn: stay.checkIn, checkOut: stay.checkOut, guests: stay.guests }, offerPriceCents, memberGuestPolicy, await loadAdultSupervisionMode(offerLodgeId, tx)),
            membersAskedAgain: waitlistOfferAsksMembersAgain({ waitlistOfferedLodgeId: offeredLodgeId, guests: stay.guests }, memberGuestPolicy),
            recipientMemberId: owner.memberId ?? "",
            email: owner.member.email,
            firstName: owner.member.firstName,
            memberName: `${owner.member.firstName} ${owner.member.lastName}`,
            // The offer-time reprice (upstream #1035), or the offered lodge's
            // quote for a cross-lodge offer (ADR-004).
            priceCents: offerPriceCents,
            lodgeId: candidate.lodgeId,
            offeredLodgeId,
            offeredLodgeName,
            zone: clubZone,
            format,
            lockoutMode: subscriptionLockoutMode,
          },
        };

        break; // Only offer to the top candidate
      }
      // `INV-CAP-047`. One skipped at a lodge and then offered another is no longer waiting.
      blocked = await recordWaitlistRefusalNotices(tx, refused.filter(({ bookingId }) => bookingId !== offeredBookingId));
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  } catch (err) {
    logger.error({ err, ...freedDates, lapsedBookingId: lapse?.key?.id }, "Failed to process waitlist for dates");
    return { offeredBookingId: null, failed: true };
  }

  // #5433: the owed notices, sent after the commit and awaited, so a stop
  // before them is the sweep's to recover (`waitlist-offer-notices.ts`).
  if (offered) {
    const { notice, owed } = offered;
    await deliverWaitlistOfferNotices(notice, owed);

    logAudit({
      action: "waitlist.offer_sent",
      memberId: null,
      targetId: notice.bookingId,
      subjectMemberId: notice.recipientMemberId,
      entityType: "Booking",
      entityId: notice.bookingId,
      category: "booking",
      outcome: "success",
      summary: "Waitlist offer sent",
      details: `Waitlist offer sent to ${notice.memberName}`,
      metadata: {
        checkIn: notice.checkIn.toISOString(),
        checkOut: notice.checkOut.toISOString(),
        ...(notice.requestedCheckIn ? { requestedCheckIn: notice.requestedCheckIn.toISOString() } : {}),
        guestCount: notice.guestCount,
        ...removedGuestsAuditField(offered.removedGuests),
        position: owed.position,
        expiresAt: notice.expiresAt!.toISOString(),
        ...(notice.offeredLodgeId
          ? {
              offeredLodgeId: notice.offeredLodgeId,
              offeredPriceCents: notice.priceCents,
            }
          : {}),
      },
    });
  }

  // Last, so nobody's offer waits for these.
  await deliverWaitlistRefusalNotices(blocked);

  return { offeredBookingId };
}

/**
 * An offer back to the waitlist under the caller's locks, status-guarded, so an
 * offer something else has already moved on is left alone: false then.
 */
async function returnOfferUnderLocks(
  tx: Prisma.TransactionClient,
  offer: { id: string; checkIn: Date; checkOut: Date },
): Promise<boolean> {
  const restored = await tx.booking.updateMany({
    where: { id: offer.id, status: BookingStatus.WAITLIST_OFFERED },
    data: {
      status: BookingStatus.WAITLISTED,
      ...CLEARED_WAITLIST_OFFER,
    },
  });
  if (restored.count !== 1) return false;
  await reconcileBedAllocationsForBookingWithGlobalLockHeld({
    bookingId: offer.id,
    db: tx,
    previousRange: { checkIn: offer.checkIn, checkOut: offer.checkOut },
  });
  return true;
}

/** Whether two reads of an offer agree on what its minimum-stay check counted. */
function sameOfferTerms(read: OfferTerms, now: OfferTerms): boolean {
  return (
    read.checkIn.getTime() === now.checkIn.getTime() &&
    read.checkOut.getTime() === now.checkOut.getTime() &&
    read.waitlistRequestedCheckIn?.getTime() === now.waitlistRequestedCheckIn?.getTime() &&
    read.waitlistOfferMinimumStayBasis === now.waitlistOfferMinimumStayBasis
  );
}
type OfferTerms = Pick<
  Booking,
  "checkIn" | "checkOut" | "waitlistRequestedCheckIn" | "waitlistOfferMinimumStayBasis"
>;

/**
 * Put a same-lodge offer back on the waitlist, in its own short transaction
 * under the lodge's capacity lock. Same writes as the capacity-lost branch
 * inside `confirmWaitlistOffer`, status-guarded so it can never resurrect an
 * offer a concurrent expiry or cancel has already moved on. Only an offer it
 * really put back owes the member the email saying why (`INV-CAP-047`).
 */
async function revertSameLodgeOfferToWaitlisted(
  bookingId: string,
  lodgeId: string,
  previousRange: { checkIn: Date; checkOut: Date },
  refusalCode: WaitlistRefusalCode,
): Promise<void> {
  const owed = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await acquireLodgeCapacityLock(tx, lodgeId);
    const returned = await returnOfferUnderLocks(tx, { id: bookingId, ...previousRange });
    return returned ? recordWaitlistRefusalNotices(tx, [{ bookingId, offeredLodgeId: lodgeId, refusalCode }]) : [];
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  await deliverWaitlistRefusalNotices(owed);
}

/**
 * The member-facing sentence for a same-lodge offer the minimum-stay policy no
 * longer allows (#2363). It names the situation and the remedy without naming
 * the rule, its night counts or its trigger days: this is the same discretion
 * the public group-join surfaces keep, and the member cannot act on the detail
 * anyway — a waitlist entry's dates are fixed. The frozen review snapshot stays
 * server-side in the log line beside it.
 */
const WAITLIST_MINIMUM_STAY_ERROR =
  "The minimum stay for these nights has changed since you joined the waitlist, " +
  "so this offer can no longer be confirmed. You've been returned to the waitlist.";

/**
 * The answer when the offer moved between the UNLOCKED pre-read that decides
 * which checks to run and the locked transaction that claims it (#2363).
 *
 * This is not a refusal of the offer and it is not a policy verdict: nothing has
 * been written, no offer consumed and no status changed, so the member simply
 * confirms again and that attempt re-reads the row from scratch — with the
 * minimum-stay guard evaluating for real this time.
 */
const WAITLIST_CONFIRM_RETRY_ERROR =
  "This offer was updated a moment ago. Please try confirming it again.";

/** The nights left have no price, so nothing is booked at one that covers a past night. */
const WAITLIST_NIGHTS_LEFT_UNPRICED_ERROR =
  "The lodge can no longer price the nights left of your stay. You've been returned to the waitlist.";

/** A connection's cross-lodge accept (`WAITLIST_CROSS_LODGE_WEBSITE_ONLY_CODE`). */
const WAITLIST_CROSS_LODGE_WEBSITE_ONLY_REFUSAL = Object.freeze({
  success: false,
  error: "Accept this offer at another lodge on the club website.",
  code: WAITLIST_CROSS_LODGE_WEBSITE_ONLY_CODE,
});

/**
 * Confirm a waitlist offer. Re-checks capacity and transitions to
 * PAYMENT_PENDING or PENDING based on member/non-member rules.
 *
 * A cross-lodge offer (ADR-004, waitlistOfferedLodgeId set) takes the
 * create-and-cancel path instead: a fresh booking at the offered lodge and
 * the entry cancelled, with `newBookingId` pointing at the replacement.
 *
 * ALP-794: an AI app connection (`crossLodgeOnWebsiteOnly`) is refused a
 * cross-lodge offer with nothing written, since the app cannot show the
 * offered lodge or price. Only the offer's own member is told so; anyone else
 * gets the cross-lodge path's own refusal. An offer that turns cross-lodge
 * after the dispatch read is sent back to it by the CONFIRM_RETRY backstop.
 *
 * #2363: both paths re-check the CURRENT minimum-stay policy set before the
 * offer is turned into held capacity. An offer lives 48 hours, and an admin or
 * a config import can tighten or add a rule inside that window, so a confirm is
 * a fresh commitment to those nights and is held to the same rule as every
 * other one. There is no admin branch here BY CONSTRUCTION: the transaction
 * below refuses any actor other than the booking's own member with "Forbidden",
 * so the only actor that ever reaches the check is a non-admin confirming their
 * own offer. The same-lodge check runs on an unlocked pre-read, so the claiming
 * transaction carries a backstop: an offer it finds live but that the pre-read
 * did not classify the same way is refused with "CONFIRM_RETRY" and no write,
 * rather than claimed with the policy unevaluated.
 */
export async function confirmWaitlistOffer(
  bookingId: string,
  memberId: string,
  /** The club's format (#3565), resolved once by the request, before any transaction. */
  format: ClubFormat,
  options: {
    crossLodgeOnWebsiteOnly?: boolean;
    /** The check-in the member was looking at; a different one is asked again. */
    shownCheckIn?: Date;
  } = {},
): Promise<{
  success: boolean;
  newStatus?: BookingStatus;
  error?: string;
  newBookingId?: string;
  updatedPriceCents?: number;
  /** The nights and price to confirm again at, with "OFFER_NIGHTS_CHANGED" (`INV-CAP-044`). */
  nightsChanged?: ReturnType<typeof offerNightsChanged>["nightsChanged"];
  // Machine-readable rejection code the API route surfaces to the client:
  // "DUPLICATE_STAY" forwarded from the cross-lodge path,
  // "MINIMUM_STAY_VIOLATION" from the policy re-check below, or
  // "CONFIRM_RETRY" when the offer changed under the pre-read and the claim
  // refused without writing anything (the route answers 409 — retry), or
  // "PAID_UP_ADULT_MEMBER_REQUIRED" from the #2543 re-check below, or
  // "ADULT_MEMBER_HOSTING_REQUIRED" from the #2569 ENFORCED consequence, raised
  // by the in-transaction reconciler and translated in the catch below.
  code?: string;
  /**
   * The shared #2543 refusal body — frozen violation, HOLD promise and the path
   * to ask a Booking Officer — present ONLY on the paid-up-adult refusal, so this
   * path answers with the same shape as the five booking write paths instead of a
   * bare message the member cannot act on.
   */
  paidUpAdultRefusal?: ReturnType<typeof buildPaidUpAdultRefusalBody>;
  /**
   * The shared #2569 refusal body — frozen violation, redacted host identities,
   * capacity mode and the path to ask a Booking Officer — present ONLY on the
   * ENFORCED hosting refusal. Named identically on the cross-lodge result so the
   * route spreads whichever one it gets, exactly as `paidUpAdultRefusal` is.
   */
  adultMemberHostingRefusal?: ReturnType<
    typeof buildAdultMemberHostingRefusalBody
  >;
  /**
   * #2543 "tell them why": non-null when this offer prices somebody at non-member
   * rates for an unpaid season subscription. Returned so the confirming member
   * sees the reason alongside the figure they just accepted, matching the offer
   * email.
   */
  subscriptionMemberRateNotice?: string | null;
}> {
  const offerKind = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      waitlistOfferedLodgeId: true,
      createdById: true,
      memberId: true,
      status: true,
      lodgeId: true,
      checkIn: true,
      checkOut: true,
      waitlistOfferExpiresAt: true,
      waitlistRequestedCheckIn: true,
      waitlistOfferMinimumStayBasis: true,
    },
  });
  if (offerKind?.waitlistOfferedLodgeId) {
    if (options.crossLodgeOnWebsiteOnly && bookingOwner(offerKind).memberId === memberId) {
      return { ...WAITLIST_CROSS_LODGE_WEBSITE_ONLY_REFUSAL };
    }
    return confirmCrossLodgeWaitlistOffer(bookingId, memberId, format, options.shownCheckIn);
  }

  // Did the same-lodge minimum-stay check below ACTUALLY run against this offer?
  // The check is conditional (the pre-read has to have seen a live same-lodge
  // offer this member owns), and its inputs come from an unlocked read, so this flag,
  // not the check's presence in the source, is the claim's evidence it was evaluated.
  let minimumStayCheckedOffer = false;
  const [clubZone, memberGuestPolicy] = await Promise.all([readClubTimeZoneOutsideRequest(), loadMemberGuestReplacementPolicy()]);
  const yearEndMonth = await refreshFinancialYearConfig(); // #5604: once, outside the transaction
  // #2543 — set by the pre-transaction check below and returned on success.
  let subscriptionMemberRateNotice: string | null = null;
  const subscriptionLockoutMode = await resolveSubscriptionLockoutMode();

  // #2363, same-lodge offer: evaluate the booking's own lodge against the
  // current policy set. Deliberately OUTSIDE the transaction below, like every
  // other pre-write policy check in this repo — that transaction holds the
  // per-lodge capacity lock, and a policy read on a second pool connection
  // underneath it is the shape `member-guest-add-policy.ts` forbids. Only an
  // offer this member actually owns is evaluated, so the check cannot answer
  // anything about somebody else's booking; the transaction re-derives
  // ownership, status and expiry regardless.
  if (
    offerKind &&
    bookingOwner(offerKind).memberId === memberId &&
    offerKind.status === BookingStatus.WAITLIST_OFFERED &&
    // An already-expired offer keeps its existing "offer has expired" answer
    // from the transaction below rather than being re-explained as a refusal.
    !(
      offerKind.waitlistOfferExpiresAt &&
      offerKind.waitlistOfferExpiresAt < new Date()
    )
  ) {
    const offerLodgeId = offerKind.lodgeId ?? (await getDefaultLodgeId(prisma));
    const offerGuests = await prisma.bookingGuest.findMany({ where: { bookingId }, include: { nights: true } });
    // The nights left, as the transaction will find them (`INV-CAP-044`).
    const stay = waitlistStayLeft({ ...offerKind, guests: offerGuests }, clubTodayAsStoredDate(clubZone));
    if (!stay) return { ...WAITLIST_STAY_FINISHED_REFUSAL };
    const decision = await waitlistStayRefusal(prisma, {
      mode: subscriptionLockoutMode, lodgeId: offerLodgeId, yearEndMonth, stay,
      ownerMemberId: bookingOwner(offerKind).memberId, memberGuestPolicy,
      basis: offerKind.waitlistOfferMinimumStayBasis, cross: false, createdById: offerKind.createdById,
    });
    if (decision.kind === "MINIMUM_STAY") {
      const minimumStayRefusal = await offerMinimumStayRefusal({
        violations: decision.violations,
        bookingId,
        offer: offerKind,
        stay,
        lodgeId: offerLodgeId,
        ruleError: WAITLIST_MINIMUM_STAY_ERROR,
        logMessage: "Waitlist confirm refused: minimum-stay policy no longer satisfied",
      });
      // Fail closed WITHOUT consuming the offer: put the entry back on the
      // waitlist exactly as the capacity-lost branch below does, so the member
      // keeps their place and the next sweep can re-offer these nights (or the
      // admin can relax the rule) instead of the offer being burnt.
      await revertSameLodgeOfferToWaitlisted(bookingId, offerLodgeId, {
        checkIn: offerKind.checkIn,
        checkOut: offerKind.checkOut,
      }, decision.kind).catch((err) =>
        logger.error(
          { err, bookingId },
          "Failed to revert waitlist offer after minimum-stay refusal"
        )
      );
      return minimumStayRefusal;
    }
    if (decision.kind === "PAID_UP_ADULT") {
      logger.warn(
        { bookingId, offerLodgeId },
        "Waitlist confirm refused: no paid-up adult member on the booking (#2543)",
      );
      await revertSameLodgeOfferToWaitlisted(bookingId, offerLodgeId, {
        checkIn: offerKind.checkIn,
        checkOut: offerKind.checkOut,
      }, decision.kind).catch((err) =>
        logger.error(
          { err, bookingId },
          "Failed to revert waitlist offer after a paid-up-adult refusal",
        ),
      );
      return {
        success: false,
        // The waitlist flavour of the shared refusal: identical to the cross-lodge
        // promotion's, and distinct from the booking-time paths' because this one
        // rejected the offer WITHOUT consuming it, and the member needs telling.
        error: formatMissingPaidUpAdultWaitlistRefusal(),
        code: "PAID_UP_ADULT_MEMBER_REQUIRED",
        paidUpAdultRefusal: buildPaidUpAdultRefusalBody(
          decision.violation,
        ),
      };
    }
    subscriptionMemberRateNotice = decision.memberRateNotice;

    minimumStayCheckedOffer = true;
  }

  let result: Awaited<ReturnType<typeof confirmWaitlistOffer>>;
  let reviewPark: ReturnType<typeof waitlistConfirmReviewPark> = null;
  try {
    result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      const lockTarget = await tx.booking.findUnique({
        where: { id: bookingId },
        select: { lodgeId: true },
      });
      if (!lockTarget) {
        return { success: false, error: "Booking not found" };
      }
      const bookingLodgeId = lockTarget.lodgeId ?? (await getDefaultLodgeId(tx));
      await acquireLodgeCapacityLock(tx, bookingLodgeId);

      // Expiry takes the same lodge lock. Re-read all transition inputs only
      // after the lock so a completed expiry cannot be resurrected from a stale
      // WAITLIST_OFFERED snapshot.
      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        include: WAITLIST_REPRICE_INCLUDE,
      });

      if (!booking) {
        return { success: false, error: "Booking not found" };
      }

      if (bookingOwner(booking).memberId !== memberId) {
        return { success: false, error: "Forbidden" };
      }

      if (booking.status !== BookingStatus.WAITLIST_OFFERED) {
        return { success: false, error: "Booking is not in WAITLIST_OFFERED status" };
      }

      const confirmedAt = new Date();
      if (booking.waitlistOfferExpiresAt && booking.waitlistOfferExpiresAt < confirmedAt) {
        return { success: false, error: "Waitlist offer has expired" };
      }

      // #2363 policy backstop for the check above, which ran on an UNLOCKED
      // pre-read and only when that read saw a live same-lodge offer this member
      // owns. `processWaitlistForDates` performs exactly the transition that
      // invalidates it — WAITLISTED -> WAITLIST_OFFERED — and this route carries
      // no rate limit, so an entry read as WAITLISTED (or as expired, or as
      // somebody else's) can be a live same-lodge offer by the time this locked
      // read happens. Without this gate the claim below would spend that offer
      // with the current minimum-stay policy never evaluated.
      //
      // `waitlistOfferedLodgeId` is re-read here for the mirror image: an offer
      // that became a CROSS-lodge one after the dispatch decision at the top of
      // this function must go back through that dispatch, not be claimed as a
      // same-lodge offer whose policy was checked at the wrong lodge.
      //
      // The dates and the stamp are compared too: an accept beside this one can
      // have shortened the stay, or a new offer been stamped with the other basis,
      // since they decided what was checked (`INV-CAP-044`).
      //
      // Refusing is retry-safe BY CONSTRUCTION: nothing is written, no status
      // moves, no allocation is touched and the offer is not consumed, so the
      // caller re-enters with a fresh pre-read and the guard evaluates for real.
      if (!minimumStayCheckedOffer || booking.waitlistOfferedLodgeId || !sameOfferTerms(offerKind!, booking)) {
        return {
          success: false,
          error: WAITLIST_CONFIRM_RETRY_ERROR,
          code: "CONFIRM_RETRY",
        };
      }

      // The day is worked out here, with the locks held (`INV-CAP-044`).
      const todayAtClub = clubToday(clubZone);
      const stay = waitlistStayLeft(booking, dateOnlyInstantOf(todayAtClub));
      if (!stay) return { ...WAITLIST_STAY_FINISHED_REFUSAL };
      if (booking.adminReviewStatus === "REJECTED") return { ...WAITLIST_REVIEW_DECLINED_REFUSAL };

      // Re-check capacity
      const { available } = await checkCapacityForGuestRanges(
        bookingLodgeId,
        stay.checkIn,
        stay.checkOut,
        stay.guests,
        undefined,
        tx
      );

      if (!available) {
        await returnOfferUnderLocks(tx, booking);
        return { success: false, error: "Capacity is no longer available. You've been returned to the waitlist." };
      }

      // A night has passed since the offer, or since the page was opened: nothing
      // is booked, and the member is asked again. Returning commits the shorter
      // stay, so their next confirm finds it and books it at the price shown.
      if (stay.nightsGone) {
        const priceCents = await repriceWaitlistCandidate(
          tx, booking, stay, bookingLodgeId, todayAtClub, format, yearEndMonth, subscriptionLockoutMode,
        );
        if (priceCents === null) {
          await returnOfferUnderLocks(tx, booking);
          return { success: false, error: WAITLIST_NIGHTS_LEFT_UNPRICED_ERROR };
        }
        await reconcileBedAllocationsForBookingWithGlobalLockHeld({ bookingId, db: tx, previousRange: { checkIn: booking.checkIn, checkOut: booking.checkOut } });
        return offerNightsChanged(stay, priceCents, format, booking, memberGuestPolicy, await loadAdultSupervisionMode(bookingLodgeId, tx));
      }
      if (shownNightsAreStale(options.shownCheckIn, stay)) {
        return offerNightsChanged(stay, booking.finalPriceCents, format, booking, memberGuestPolicy, await loadAdultSupervisionMode(bookingLodgeId, tx));
      }

      // Determine new status using the same logic as booking creation.
      // Math.ceil mirrors bookings/route.ts: fractional days over threshold → PENDING.
      const hasNonMembers = booking.guests.some((g) => !g.isMember);
      const holdPolicy = hasNonMembers
        ? await getNonMemberHoldPolicy(booking.checkIn, booking.lodgeId, tx)
        : { enabled: false, holdDays: 0, source: "default" as const };
      const { shouldBePending } = calculateBookingHoldDecision({
        hasNonMembers,
        checkIn: booking.checkIn,
        holdDays: holdPolicy.holdDays,
        holdEnabled: holdPolicy.enabled,
      });
      // A child's night with no adult, or a review still open, waits for an officer before it can pay. With
      // nothing to pay it books, and lodge check-in waits for the officer instead (F27).
      const supervisionMode = await loadAdultSupervisionMode(bookingLodgeId, tx);
      reviewPark = waitlistConfirmReviewPark(booking, supervisionMode, format);
      const newStatus = waitlistOfferWaitsForReview(booking, booking.finalPriceCents, memberGuestPolicy, supervisionMode)
        ? BookingStatus.AWAITING_REVIEW
        : shouldBePending ? BookingStatus.PENDING : BookingStatus.PAYMENT_PENDING;

      const updateData: Record<string, unknown> = {
        status: newStatus,
        ...(newStatus === BookingStatus.AWAITING_REVIEW && { waitlistRequestedCheckIn: stay.requestedCheckIn ?? stay.checkIn }),
        waitlistPosition: null,
        ...CLEARED_WAITLIST_OFFER,
        // INV-DATE-014: whole 24-hour (UTC-day) spans, never the host's clock face.
        nonMemberHoldUntil: newStatus === BookingStatus.PENDING ? nonMemberHoldEnd(booking.checkIn, holdPolicy.holdDays) : null,
        ...reviewPark,
      };

      const claimed = await tx.booking.updateMany({
        where: {
          id: bookingId,
          status: BookingStatus.WAITLIST_OFFERED,
          OR: [
            { waitlistOfferExpiresAt: null },
            { waitlistOfferExpiresAt: { gte: confirmedAt } },
          ],
        },
        data: updateData,
      });
      if (claimed.count === 0) {
        return { success: false, error: "Waitlist offer has expired or is no longer available" };
      }
      await reconcileBedAllocationsForBookingWithGlobalLockHeld({
        bookingId,
        db: tx,
        previousRange: { checkIn: booking.checkIn, checkOut: booking.checkOut },
      });

      // #2364, for the same reason the minimum-stay check above re-runs here: an
      // offer lives 48 hours, and the club's hosting policy — or a participant's
      // membership, age tier or active/cancelled/archived state — can move under
      // it. Confirming turns a queue placeholder into a capacity-holding
      // booking, so the hazard is re-derived against TODAY's facts rather than
      // the ones that applied when the booking joined the queue.
      //
      // Under the REVIEW consequence this cannot refuse the confirmation: the
      // member gets their booking and the club gets the review. Under #2569's
      // ENFORCED consequence it throws, which rolls this whole claim back — the
      // status flip, the bed allocations and the price rebase — and the catch
      // below turns it into the member's exception door.
      await reconcileAdultMemberHostingReviewWithSiblings(bookingId, tx, { yearEndMonth });

      return { success: true, newStatus };
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  } catch (err) {
    // The claim rolled back (INV-LOCK-006): the route answers its retryable 503.
    if (isTransactionContention(err)) throw err;
    if (isHostingCoverageParticipantRetry(err)) {
      return {
        success: false,
        error: HOSTING_COVERAGE_RETRY_MESSAGE,
        code: HOSTING_COVERAGE_RETRY_CODE,
      };
    }
    // #2569 — the ENFORCED hosting refusal, BEFORE the generic handler below,
    // which reported it as "an error occurred" and answered 400. That was the
    // worst of the available answers: the member was refused for a rule they
    // could act on, told nothing about it, and given no exception door.
    //
    // The offer is deliberately NOT reverted to WAITLISTED. The transaction rolled
    // back, so the booking is still WAITLIST_OFFERED on its original expiry, and
    // the member keeps the chance to fix the party (or to be approved) and confirm
    // again inside their window. Same reasoning as the cross-lodge duplicate-stay
    // rejection, and the opposite of the #2543 refusal, which reverts because an
    // unpaid subscription is not something a member can clear inside 48 hours.
    if (err instanceof AdultMemberHostingRequiredError) {
      logger.warn(
        { bookingId },
        "Waitlist confirm refused: non-member guest nights are not covered by an adult member (#2569)",
      );
      const refusal = buildAdultMemberHostingRefusalBody(err.violation);
      return {
        success: false,
        error: formatAdultMemberHostingWaitlistRefusal(refusal.error),
        code: refusal.code,
        adultMemberHostingRefusal: refusal,
      };
    }
    logger.error({ err, bookingId }, "Failed to confirm waitlist offer");
    return { success: false, error: "An error occurred while confirming your booking" };
  }

  // #2576 §7. Every path that can ENQUEUE bounded re-evaluation work must also
  // drain it: a queue row with nobody draining it turns the owner's "immediate
  // re-evaluation" into "within three hours", which is how long an officer-created
  // booking that has just RESTORED cover would leave a critical incident standing,
  // or one that removed it would leave the owner un-notified. Best-effort, for this
  // booking and its Group Trip siblings (#3039); the cron sweep is the authority.
  if (result.success) {
    await settleHostingCoverageAfterCommit({ bookingId });
  }

  auditOfferNightsChanged(bookingId, memberId, result.nightsChanged);

  if (result.success) {
    if (reviewPark) void alertAdminsOfWaitlistAcceptToReview(bookingId, format);
    logAudit({
      action: "waitlist.offer_confirmed",
      memberId,
      targetId: bookingId,
      subjectMemberId: memberId,
      entityType: "Booking",
      entityId: bookingId,
      category: "booking",
      outcome: "success",
      summary: "Waitlist offer confirmed",
      details: `Waitlist offer confirmed, new status: ${result.newStatus}`,
      metadata: {
        newStatus: result.newStatus,
      },
    });
  }

  // #2543 — carry the "why" onto the confirm response too, so the member who has
  // just accepted a repriced offer sees the same explanation the offer email gave
  // them rather than only a higher number. Spread conditionally: every other
  // outcome keeps its exact previous shape, so a caller (or a test) comparing the
  // whole object sees no new key on a refusal or a paid-up party.
  return subscriptionMemberRateNotice
    ? { ...result, subscriptionMemberRateNotice }
    : result;
}

/** Of these bookings, the ones still WAITLISTED: one read, outside any transaction; none when it fails. */
async function stillWaitlistedIds(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  try {
    const rows = await prisma.booking.findMany({
      where: { id: { in: ids }, status: BookingStatus.WAITLISTED },
      select: { id: true },
    });
    return new Set(rows.map((row) => row.id));
  } catch (err) {
    logger.error({ err, count: ids.length }, "Failed to re-read lapsed waitlist entries; their notices are left for the sweep");
    return new Set();
  }
}

/**
 * Expire stale WAITLIST_OFFERED bookings and re-offer to next candidates.
 * `failedReofferCount`: re-offer passes that failed (#5410); the cron surfaces it.
 */
export async function expireStaleOffers(format: ClubFormat): Promise<{
  expiredCount: number;
  reofferedCount: number;
  failedReofferCount: number;
  /** Every lapse of this run, for the daily passes that follow (`INV-CAP-045`). */
  lapsed: WaitlistLapseKey[];
}> {
  const { staleOffers } = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const candidates = await tx.booking.findMany({
      where: {
        status: BookingStatus.WAITLIST_OFFERED,
        waitlistOfferExpiresAt: { lt: new Date() },
      },
      include: {
        member: { select: { email: true, firstName: true, lastName: true } },
        // #3369: the owner may be an Organisation; bookingOwner() reads both.
        organisation: { select: { name: true, email: true } },
      },
    });

    // #1881 — the revert (WAITLIST_OFFERED -> WAITLISTED) must serialise against
    // the member's own confirm of the same offer, which locks the offer's OWN
    // lodge (confirmWaitlistOffer: acquireLodgeCapacityLock(booking.lodgeId)).
    // The pre-#1881 code locked only the DEFAULT lodge, so for a non-default-
    // lodge offer it held a DIFFERENT key than that offer's confirm and could
    // clobber a just-confirmed offer back to WAITLISTED. Lock EACH offer's own
    // lodge, acquired in sorted lodgeId order so composing multiple per-lodge
    // locks in one transaction can never deadlock (the same discipline the
    // reconcile processor uses). lodgeId is immutable, so keying from this read
    // is safe.
    const defaultLodgeId = await getDefaultLodgeId(tx);
    const lockLodgeIds = Array.from(
      new Set(candidates.map((c) => c.lodgeId ?? defaultLodgeId))
    ).sort();
    for (const lodgeId of lockLodgeIds) {
      await acquireLodgeCapacityLock(tx, lodgeId);
    }

    // Status-guarded revert under the locks: skip any offer a concurrent confirm
    // already moved out of WAITLIST_OFFERED while we waited on its lodge lock.
    const offers: typeof candidates = [];
    for (const candidate of candidates) {
      const releasedRows = await tx.booking.updateMany({
        where: { id: candidate.id, status: BookingStatus.WAITLIST_OFFERED },
        data: {
          status: BookingStatus.WAITLISTED,
          ...CLEARED_WAITLIST_OFFER,
        },
      });
      if (releasedRows.count === 0) continue;
      await reconcileBedAllocationsForBookingWithGlobalLockHeld({
        bookingId: candidate.id,
        db: tx,
        previousRange: {
          checkIn: candidate.checkIn,
          checkOut: candidate.checkOut,
        },
      });
      offers.push(candidate);
    }

    // The place each expiry email quotes, read after every revert, so it
    // counts the entries already waiting ahead as well as the other lapsed
    // offers (#5402, `INV-CAP-041`). The revert keeps `createdAt`, so each
    // entry takes its original place back.
    const newPositions = await getWaitlistPositions(
      tx,
      offers.map((offer) => ({
        id: offer.id,
        lodgeId: offer.lodgeId ?? defaultLodgeId,
        checkIn: offer.checkIn,
        checkOut: offer.checkOut,
        createdAt: offer.createdAt,
      })),
    );

    // #5433 (WL-2): each lapse's notice is owed from this commit: the member's
    // "offer expired" email, or, for an offer the member was never told about,
    // no email (owner decision D2) and one officers' alert instead (D5). Read
    // and written under this transaction's locks; the lapse is unchanged. A
    // lapsed offer is over, so an offer email the retry cron could still replay
    // is retired first, in this transaction, so the decision below and the
    // retirement agree (round 3, item 2): a database-only write by primary key.
    const lapsedOffers = offers.map((offer) => ({ bookingId: offer.id, offeredAt: offer.waitlistOfferedAt }));
    await retireReplayableOfferEmails(tx, lapsedOffers, "the offer lapsed");
    const neverTold = await findNeverToldWaitlistOffers(tx, lapsedOffers);
    const expiredAt = new Date();
    const lapses = offers.map((offer) => ({
      bookingId: offer.id,
      expiredAt,
      untoldOfferedAt: neverTold.has(offer.id) ? offer.waitlistOfferedAt : null,
    }));
    await recordWaitlistLapseNoticesOwed(tx, lapses);

    return {
      staleOffers: offers.map((offer, index) => ({
        ...offer,
        newPosition: newPositions.get(offer.id)!,
        lapse: lapses[index]!,
      })),
    };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);

  let reofferedCount = 0;

  for (const offer of staleOffers) {
    logAudit({
      action: "waitlist.offer_expired",
      memberId: null,
      targetId: offer.id,
      subjectMemberId: bookingOwner(offer).memberId,
      entityType: "Booking",
      entityId: offer.id,
      category: "booking",
      outcome: "success",
      summary: "Waitlist offer expired",
      details: `Waitlist offer expired, reverted to WAITLISTED`,
      metadata: {
        checkIn: offer.checkIn.toISOString(),
        checkOut: offer.checkOut.toISOString(),
        newPosition: offer.newPosition,
      },
    });
  }

  // #5410 (`INV-CAP-042`): one offer pass per lapsed offer, in join order, each
  // told whose place lapsed and what else lapsed in this run. Its lodge is read
  // from the pre-revert snapshot (the revert nulled it in the database only).
  // A pass that fails (it throws, or its transaction failed: `failed`) is logged
  // and counted, and the rest still run; the reverts are already committed.
  const lapses = staleOffers
    .map((offer) => ({ offer, key: { id: offer.id, createdAt: offer.createdAt, lodgeId: offer.lodgeId, offeredLodgeId: waitlistOfferLodgeId(offer) } }))
    .sort((a, b) => compareWaitlistJoinOrder(a.key, b.key));
  const run = lapses.map(({ key }) => key);
  let failedReofferCount = 0;
  for (const { offer, key } of lapses) {
    const freed = { checkIn: offer.checkIn, checkOut: offer.checkOut, lodgeId: key.offeredLodgeId };
    try {
      const pass = await processWaitlistForDates(freed, format, { key, run });
      if (pass.offeredBookingId) reofferedCount++;
      if (pass.failed) failedReofferCount++;
    } catch (err) {
      failedReofferCount++;
      logger.error({ err, bookingId: offer.id, lodgeId: key.offeredLodgeId }, "Failed to re-offer a lapsed waitlist place; continuing with the next");
    }
  }

  // #5433: each lapse's owed notice, after the re-offer passes (review F): a
  // stop during these sends loses nothing (the markers stand for the sweep),
  // and a stop before them no longer costs the re-offers. Only to a booking
  // still WAITLISTED, read once here outside any transaction (round 2, item
  // 8): these passes, another caller's offer pass or the member's own cancel
  // may have moved it on since the revert, and the sweep clears that notice
  // as moved on. A failed read sends nothing here; the sweep sends what is owed.
  const stillWaitlisted = await stillWaitlistedIds(staleOffers.map((offer) => offer.id));
  for (const offer of staleOffers) {
    if (!stillWaitlisted.has(offer.id)) continue;
    const owner = bookingOwner(offer);
    await deliverWaitlistLapseNotice(
      {
        bookingId: offer.id,
        status: BookingStatus.WAITLISTED,
        checkIn: offer.checkIn,
        checkOut: offer.checkOut,
        recipientMemberId: owner.memberId,
        email: owner.member.email,
        firstName: owner.member.firstName,
        memberName: `${owner.member.firstName} ${owner.member.lastName}`,
        lodgeId: offer.lodgeId,
        position: offer.newPosition,
      },
      offer.lapse,
    );
  }
  return { expiredCount: staleOffers.length, reofferedCount, failedReofferCount, lapsed: run };
}

/**
 * #5433 PR 4: THE NOTICES OF A RETIRED SAVED CARD ARE OWED UNTIL SENT.
 *
 * When the confirm-pending job finds a saved card permanently unusable
 * (#3268, `retireAndEscalateUnusableSavedCard`), it clears the card from every
 * row that carries it, then emails the owner (`saved-card-charge-failed`,
 * asking for a new card) and alerts the officers (`admin-payment-failure`,
 * with the account below). Before #5433 a stop between the clear and the two
 * sends lost both for good: with the card cleared, the next run takes the
 * missing-payment-method path, which only logs. So the clear and the two
 * markers commit together, the markers as that transaction's last write
 * (`recordSavedCardUnusableNoticesOwed`); after the commit
 * `deliverSavedCardUnusableNotices` claims, sends and clears each, the
 * owner's first as before, and the sweep (`drainOwedNotices`) sends what that
 * attempt never did.
 *
 * The kinds:
 * - the wait: 30 minutes after the clear or the last attempt; an officers'
 *   alert that reached nobody waits a day;
 * - the owner's email carries the event key `<bookingId>:<retiredAtMs>`, so
 *   the owner can never be sent it twice for one clear; what became of it is
 *   read from its row (`owed-notice/member-email.ts`): not told (it failed
 *   for good, bounced, or the owner has no address that can be emailed at
 *   all: owner decision D9), the officers are alerted once ("Booking email not
 *   sent"); one the retry cron still holds is kept for it;
 * - "moved on": the booking is gone, deleted, or neither PENDING nor
 *   CONFIRMED (paid, cancelled or ended since); for the owner's email also a
 *   card the job can charge saved on the booking or its parent since. Right
 *   after the clear the same rule reads the status the claim release found
 *   (#5727): a booking paid, cancelled or gone during the charge gets no
 *   owner's email, its marker cleared, and an officers' alert without the
 *   sentence about that email;
 * - the cut-off (owner decision D10): the owner's email until the end of the
 *   check-in day in the club's time zone (a card is no use after it), or
 *   seven days after the clear, whichever comes first; past it the officers
 *   are alerted once. The officers' alert: seven days, then cleared with an
 *   error log. The attempt right after the clear always sends, as before
 *   #5433;
 * - the officers' alert's facts travel in its payload (the reason, whether the
 *   claim was handed back, the amount, and the provider's id-shaped codes).
 *   Stripe's own message is free text, which a payload never holds, so only
 *   the attempt right after the clear quotes it; a recovered alert says it
 *   was not kept, and words whether the booking is pending from its status
 *   when it is sent;
 * - notices whose markers cannot be keyed (unreachable with today's ids) are
 *   sent once, unkeyed, as before #5433.
 *
 * Locks (`INV-LOCK-001`): the clear has always taken no advisory lock
 * (`retireUnusableSavedCard` says why); the markers join its transaction, one
 * insert of two rows on primary keys, with no read, provider call or settings
 * query (`INV-INT-003`). Everything else here runs after the commit on the
 * base client.
 */
import { BookingStatus, Prisma } from "@prisma/client";

import { ALERT_NOBODY_ELIGIBLE_RETRY_MS } from "@/lib/alert-cooldown";
import { alertOfficersBookingNoticeUnsent, OWED_BOOKING_NOTICE_SELECT, owedNoticeOwnerName } from "@/lib/booking-notice-unsent-alert";
import { bookingOwner } from "@/lib/booking-owner";
import type { ClubFormat } from "@/lib/club-format";
import { clubFormatValues } from "@/lib/club-format-server";
import { endOfStoredClubDay, type ClubTimeZone } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { sendAdminPaymentFailureAlert, sendSavedCardChargeFailedEmail } from "@/lib/email";
import { durableEmailLogId } from "@/lib/email/attempt-log";
import { SAVED_CARD_CHARGE_FAILED_TEMPLATE } from "@/lib/email/owed-notice-templates";
import logger from "@/lib/logger";
import {
  deliverOwedNotice,
  OWED_OFFICER_ALERT_MAX_AGE_MS,
  owedOfficerAlertSendBy,
  type OwedNoticeDeliverer,
  type OwedNoticeImmediateDeliverer,
  type OwedNoticeOutcome,
  type OwedNoticeRun,
} from "@/lib/owed-notice/deliver";
import type { OwedNoticeKind } from "@/lib/owed-notice/kinds";
import {
  OWED_MEMBER_NOTICE_MAX_AGE_MS,
  OWED_MEMBER_NOTICE_SWEEP_AFTER_MS,
  owedMemberEmailOutcome,
  owedMemberEmailPastCutoff,
  type OwedMemberEmail,
} from "@/lib/owed-notice/member-email";
import { owedOfficerAlertOutcome } from "@/lib/owed-notice/officer-alert";
import {
  OWED_NOTICE_PAYLOAD_ID,
  owedNoticeEventKey,
  owedNoticeMarker,
  recordOwedNoticesIfKeyable,
  type OwedNoticeInput,
  type OwedNoticeMarker,
  type OwedNoticePayload,
} from "@/lib/owed-notice/store";
import { prisma } from "@/lib/prisma";
import { describeUnreleasedClaim, type SavedCardReleaseOutcome } from "@/lib/saved-card-charge-claim";
import type { SavedCardChargeFailureReason } from "@/lib/saved-card-charge-failure";
import { savedPaymentMethodForBooking } from "@/lib/saved-payment-method";

const MEMBER_KIND: OwedNoticeKind = "saved-card-unusable-member";
const OFFICERS_KIND: OwedNoticeKind = "saved-card-unusable-officers";

/** What the officers' alert says about the failure: the classification's reason and codes, and Stripe's message when it is still in memory. */
export interface UnusableSavedCardFacts {
  reason: SavedCardChargeFailureReason;
  stripeCode: string | null;
  declineCode: string | null;
  /** Stripe's own words: free text, so never stored; null in a recovered alert. */
  message: string | null;
}

/**
 * Plain-English admin alert body for a terminal failure (#3268). Says what
 * happened, what the system did about it, what the owner is asked to do, and
 * quotes Stripe's own words, when they are still known, so the operator can
 * look them up.
 *
 * `release` is what the job's claim release did (`savedCardReleaseOutcome`,
 * #5704). It normally hands the booking back to PENDING with its beds unheld.
 * A release that committed but found the booking no longer the charge's to
 * release (paid by the webhook, cancelled) is worded as the officer routes
 * word it (`describeUnreleasedClaim`), so the alert never calls a paid or
 * cancelled booking pending. A deferred release leaves the booking CONFIRMED
 * and unpaid with no card: the routes' deferred notice promises a charge the
 * removed card cannot make, so the alert says that instead. The marker stays,
 * so the next run's `recoverStaleSavedCardClaims` hands it back and its pending
 * pass takes the no-card path. The one exception is a payment aggregate an
 * earlier committed release left PROCESSING, which recovery skips
 * (`INV-PAY-158`); only then is an administrator needed, and the alert says so
 * conditionally rather than reading the aggregate (wording only, #5704).
 *
 * #5433 PR 4: the owner's email is an owed notice of its own, so this alert
 * can go before it, or without it reaching the owner. It says what is true in
 * each case: the email is sent separately, the "No emails" switch holds it
 * back, and an email that does not reach the owner raises its own alert.
 *
 * #5727: when the release found the booking moved on (paid, cancelled, gone:
 * `savedCardUnusableReleaseMovedOn`) the owner is not asked for a card, so the
 * alert leaves that sentence out.
 */
export function describeTerminalSavedCardChargeFailure(facts: UnusableSavedCardFacts, release: SavedCardReleaseOutcome): string {
  const why =
    facts.reason === "payment_method_unusable"
      ? "Stripe reported the saved card can no longer be charged"
      : facts.reason === "card_permanently_declined"
        ? "the card issuer declined it for a reason a retry cannot fix"
        : "the card has kept declining for two days after the charge first became due";
  const stripeDetail = [facts.stripeCode ? `code ${facts.stripeCode}` : null, facts.declineCode ? `decline ${facts.declineCode}` : null]
    .filter((part): part is string => part !== null)
    .join(", ");
  const ownerEmail =
    savedCardUnusableReleaseMovedOn(release) === null
      ? "A separate email asks the owner to save a new card, unless this booking's emails are turned off; if that email does not reach them, officers are sent a \"Booking email not sent\" alert. "
      : "";
  return (
    `The saved card for this booking was found unusable: ${why}. ` +
    "It has been removed from the booking. " +
    ownerEmail +
    (release.kind === "released"
      ? "The booking stays pending; no further automatic charge will be attempted until a card is saved. "
      : release.kind === "deferred"
        ? "The booking could NOT be returned to pending after the failed charge and is still marked confirmed but unpaid, with no card on file. The next scheduled run should return it to pending; it will not be charged again until a card is saved. If it is still confirmed and unpaid after that run, it needs an administrator to correct it. "
        : `${describeUnreleasedClaim(release)} `) +
    (facts.message !== null
      ? `Stripe said: "${facts.message}"${stripeDetail ? ` (${stripeDetail})` : ""}.`
      : `Stripe's own message was not kept for this delayed alert${stripeDetail ? ` (${stripeDetail})` : ""}.`)
  );
}

/**
 * One clear's notices: the booking, the instant that keys and stamps them, the
 * officers' alert's facts, and whether they were recorded as owed (false only
 * for an input that could not be keyed, which is then sent the way it was
 * before #5433, unkeyed and with no marker).
 */
export interface OwedSavedCardUnusableNotices {
  bookingId: string;
  retiredAt: Date;
  facts: UnusableSavedCardFacts;
  release: SavedCardReleaseOutcome;
  amountCents: number;
  paymentIntentId: string;
  recorded: boolean;
}

/** A provider value kept in the payload only when it is id-shaped (`"N/A"` is not); a recovered alert then shows what the immediate one would have had to guess. */
const idShaped = (value: string | null): value is string => value !== null && OWED_NOTICE_PAYLOAD_ID.test(value);

function officersPayload(owed: OwedSavedCardUnusableNotices): OwedNoticePayload {
  return {
    reason: owed.facts.reason,
    // Whether the release committed, as before #5704. No alert reads it now: the
    // immediate one has the outcome in memory and the sweep reads the booking.
    claimReleased: owed.release.kind === "deferred" ? 0 : 1,
    amountCents: owed.amountCents,
    ...(idShaped(owed.paymentIntentId) ? { paymentIntentId: owed.paymentIntentId } : {}),
    ...(idShaped(owed.facts.stripeCode) ? { stripeCode: owed.facts.stripeCode } : {}),
    ...(idShaped(owed.facts.declineCode) ? { declineCode: owed.facts.declineCode } : {}),
  };
}

function savedCardInputs(owed: OwedSavedCardUnusableNotices): [OwedNoticeInput, OwedNoticeInput] {
  return [
    { kind: MEMBER_KIND, subjectId: owed.bookingId, eventAt: owed.retiredAt },
    { kind: OFFICERS_KIND, subjectId: owed.bookingId, eventAt: owed.retiredAt, payload: officersPayload(owed) },
  ];
}

/**
 * Inside the card clear's transaction, as its last write: record both notices
 * as owed and return the descriptor the delivery claims with
 * (`INV-SSOT-002`). Inputs that cannot be keyed are an error log and nothing
 * written (`recordOwedNoticesIfKeyable`), so the marker can never roll the
 * clear back for a reason of shape; the descriptor then says `recorded: false`.
 */
export async function recordSavedCardUnusableNoticesOwed(
  tx: Pick<Prisma.TransactionClient, "owedNotice">,
  notice: Omit<OwedSavedCardUnusableNotices, "retiredAt" | "recorded">,
): Promise<OwedSavedCardUnusableNotices> {
  const owed: OwedSavedCardUnusableNotices = { ...notice, retiredAt: new Date(), recorded: false };
  const markers = await recordOwedNoticesIfKeyable(tx, savedCardInputs(owed), {
    message: "A retired saved card cannot key its owed notices; the clear commits and they are sent unkeyed, as before #5433",
    context: { bookingId: notice.bookingId },
  });
  return { ...owed, recorded: markers !== null };
}

/** The booking fields the notices read: ids and dates, no more. */
export interface SavedCardUnusableBooking {
  id: string;
  /** The booking OWNER, null when it is owned by an Organisation (#3369). */
  memberId: string | null;
  lodgeId: string | null;
  checkIn: Date;
  checkOut: Date;
  finalPriceCents: number;
  member: { email: string; firstName: string; lastName: string } | null;
  organisation: { name: string; email: string | null } | null;
}

/**
 * What a send reads: the booking, the club's format, Stripe's message while it
 * is still in memory, and what became of the claim: right after the clear, the
 * release's own outcome, still true; in the sweep, read from the booking's
 * status as it stands (`releaseOutcomeFromStatus`).
 */
interface SavedCardUnusableSubject {
  booking: SavedCardUnusableBooking;
  format: ClubFormat;
  stripeMessage: string | null;
  release: SavedCardReleaseOutcome;
}

/** The owner's email as the shared reading takes it, and the alert it raises. */
function savedCardMemberEmail(booking: SavedCardUnusableBooking, marker: OwedNoticeMarker, job: string): OwedMemberEmail {
  return {
    emailLogId: durableEmailLogId(SAVED_CARD_CHARGE_FAILED_TEMPLATE, owedNoticeEventKey(marker.subjectId, marker.eventAt)),
    label: "saved-card-charge-failed email",
    log: { bookingId: marker.subjectId, key: marker.id, job },
    alertOfficers: () => alertOfficersBookingNoticeUnsent(marker, "saved-card-unusable", booking),
  };
}

/** The owner's email, with the clear's event key (none for an unrecorded notice); true when it returned. Never throws. */
async function trySendSavedCardMemberEmail(booking: SavedCardUnusableBooking, idempotencyKey: string | undefined, job: string): Promise<boolean> {
  const owner = bookingOwner(booking);
  try {
    await sendSavedCardChargeFailedEmail({
      bookingId: booking.id,
      recipientMemberId: owner.memberId,
      email: owner.member.email,
      firstName: owner.member.firstName,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      lodgeId: booking.lodgeId,
      idempotencyKey,
    });
    return true;
  } catch (emailErr) {
    logger.error({ err: emailErr, bookingId: booking.id, job }, "Failed to send the saved-card-charge-failed email to the member (#3268)");
    return false;
  }
}

/**
 * #5727: true when the release found the booking moved on, so the owner is not
 * asked for a card (logged). Right after the clear this is the release's own
 * finding; in the sweep `stillOwed` has already cleared a moved-on booking, so
 * it is never true there.
 */
function ownerEmailNoLongerOwed({ booking, release }: SavedCardUnusableSubject, job: string): boolean {
  const movedOn = savedCardUnusableReleaseMovedOn(release);
  if (movedOn === null) return false;
  logger.info({ bookingId: booking.id, why: movedOn, job }, "Not asking the owner to save a new card: the booking moved on during the charge (#5727)");
  return true;
}

/**
 * The owner's email, with the clear's event key, then what became of it; for
 * a booking the release found moved on, nothing sent and the marker cleared
 * (`settled`: nobody is meant to get it). Never throws.
 */
async function deliverSavedCardMemberEmail(
  subject: SavedCardUnusableSubject,
  marker: OwedNoticeMarker,
  { idempotencyKey, job }: OwedNoticeRun & { idempotencyKey: string },
): Promise<OwedNoticeOutcome> {
  if (ownerEmailNoLongerOwed(subject, job)) return "settled";
  const { booking } = subject;
  if (!(await trySendSavedCardMemberEmail(booking, idempotencyKey, job))) return "threw";
  return owedMemberEmailOutcome(savedCardMemberEmail(booking, marker, job));
}

type PayloadRecord = Readonly<Record<string, unknown>>;

function payloadOf(marker: OwedNoticeMarker): PayloadRecord {
  const payload = marker.payload;
  return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
}

const textOf = (payload: PayloadRecord, field: string): string | null => (typeof payload[field] === "string" ? (payload[field] as string) : null);

const REASONS: readonly SavedCardChargeFailureReason[] = ["payment_method_unusable", "card_permanently_declined", "soft_decline_exhausted"];

/**
 * The officers' alert, from its payload and the booking as it stands, with
 * Stripe's message when still known. Whether the booking is pending is read
 * at send time when the sweep sends it (round 1, item 9): a late copy must not
 * say the booking is stuck after an officer has put it right, nor that it is
 * pending when it is not. Never throws.
 */
function deliverSavedCardOfficersAlert(
  { booking, format, stripeMessage, release }: SavedCardUnusableSubject,
  marker: OwedNoticeMarker,
  { job }: OwedNoticeRun,
): Promise<OwedNoticeOutcome> {
  const payload = payloadOf(marker);
  const storedReason = textOf(payload, "reason");
  const reason = REASONS.find((known) => known === storedReason) ?? "payment_method_unusable";
  const facts: UnusableSavedCardFacts = { reason, stripeCode: textOf(payload, "stripeCode"), declineCode: textOf(payload, "declineCode"), message: stripeMessage };
  return owedOfficerAlertOutcome("admin payment failure alert", { bookingId: booking.id, job }, () =>
    sendAdminPaymentFailureAlert({
      memberName: owedNoticeOwnerName(booking),
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      amountCents: typeof payload.amountCents === "number" ? payload.amountCents : booking.finalPriceCents,
      errorMessage: describeTerminalSavedCardChargeFailure(facts, release),
      paymentIntentId: textOf(payload, "paymentIntentId") ?? "N/A",
    }, format),
  );
}

// ---------------------------------------------------------------------------
// The sweep.
// ---------------------------------------------------------------------------

const SAVED_CARD_SWEEP_SELECT = Prisma.validator<Prisma.BookingSelect>()({
  ...OWED_BOOKING_NOTICE_SELECT,
  payment: { select: { stripeCustomerId: true, stripePaymentMethodId: true, stripeSetupIntentId: true } },
  parentBooking: { select: { payment: { select: { stripeCustomerId: true, stripePaymentMethodId: true, stripeSetupIntentId: true } } } },
});

type SavedCardSweepBooking = Prisma.BookingGetPayload<{ select: typeof SAVED_CARD_SWEEP_SELECT }>;

interface SavedCardUnusableSweepSubject extends SavedCardUnusableSubject {
  booking: SavedCardSweepBooking;
  zone: ClubTimeZone;
}

async function loadSavedCardUnusableSweepSubject(marker: OwedNoticeMarker): Promise<SavedCardUnusableSweepSubject | null> {
  const booking = await prisma.booking.findUnique({ where: { id: marker.subjectId }, select: SAVED_CARD_SWEEP_SELECT });
  if (!booking) return null;
  return { booking, format: await clubFormatValues(), zone: await readClubTimeZoneOutsideRequest(), stripeMessage: null, release: releaseOutcomeFromStatus(booking.status) };
}

/**
 * The sweep's reading of the claim from the booking as it stands: PENDING was
 * handed back (or put right since); CONFIRMED is still stuck, as a deferred
 * release leaves it; anything else is no longer the charge's. `stillOwed` sends
 * only for PENDING or CONFIRMED, so the last is the routes' wording if it ever
 * does.
 */
function releaseOutcomeFromStatus(status: BookingStatus): SavedCardReleaseOutcome {
  if (status === BookingStatus.PENDING) return { kind: "released" };
  if (status === BookingStatus.CONFIRMED) return { kind: "deferred" };
  return { kind: "not-ours", statusFound: status };
}

/**
 * The one rule for whether a booking's status still wants the retired card's
 * notices: null while PENDING or CONFIRMED; otherwise why it moved on (paid,
 * cancelled or ended since). The sweep and the delivery right after the clear
 * both read it (#5727, `INV-SSOT`).
 */
function savedCardUnusableStatusMovedOn(status: BookingStatus): string | null {
  return status === BookingStatus.PENDING || status === BookingStatus.CONFIRMED ? null : `the booking is ${status}`;
}

/** Null when the booking still stands where the clear left it; otherwise why it moved on. */
export function savedCardUnusableBookingMovedOn(booking: Pick<SavedCardSweepBooking, "status" | "deletedAt">): string | null {
  if (booking.deletedAt) return "the booking was deleted";
  return savedCardUnusableStatusMovedOn(booking.status);
}

/**
 * Right after the clear (#5727): the same rule, fed by what the claim release
 * found under its locks rather than a fresh read. `released` left the booking
 * PENDING and `deferred` left it CONFIRMED, so both still want the notices;
 * `not-ours` carries the status the release read, or null for a booking it
 * could not find. It does not see `deletedAt` or a card saved since, which only
 * the sweep reads.
 */
export function savedCardUnusableReleaseMovedOn(release: SavedCardReleaseOutcome): string | null {
  if (release.kind !== "not-ours") return null;
  return release.statusFound === null ? "the booking could not be found" : savedCardUnusableStatusMovedOn(release.statusFound);
}

/** For the owner's email also: a card the job can charge has been saved since. */
export function savedCardUnusableMemberMovedOn(booking: Pick<SavedCardSweepBooking, "status" | "deletedAt" | "payment" | "parentBooking">): string | null {
  return savedCardUnusableBookingMovedOn(booking) ?? (savedPaymentMethodForBooking(booking) ? "a card the job can charge has been saved since" : null);
}

/** The owner's cut-off (owner decision D10): the last instant of the check-in day in the club's time zone. */
export function savedCardUnusableMemberSendBy(checkIn: Date, zone: ClubTimeZone): Date {
  return endOfStoredClubDay(checkIn, zone);
}

const MEMBER_DELIVERY = {
  kind: MEMBER_KIND,
  job: "confirmPendingBookings",
  audience: "member" as const,
  sweepAfterMs: OWED_MEMBER_NOTICE_SWEEP_AFTER_MS,
  unreachedRetryAfterMs: ALERT_NOBODY_ELIGIBLE_RETRY_MS,
  idempotencyKey: (marker: OwedNoticeMarker) => owedNoticeEventKey(marker.subjectId, marker.eventAt),
  deliver: deliverSavedCardMemberEmail,
};

const OFFICERS_DELIVERY = {
  kind: OFFICERS_KIND,
  job: "confirmPendingBookings",
  audience: "officers" as const,
  sweepAfterMs: OWED_MEMBER_NOTICE_SWEEP_AFTER_MS,
  unreachedRetryAfterMs: ALERT_NOBODY_ELIGIBLE_RETRY_MS,
  deliver: deliverSavedCardOfficersAlert,
};

const SAVED_CARD_MEMBER: OwedNoticeDeliverer<SavedCardUnusableSweepSubject> = {
  ...MEMBER_DELIVERY,
  maxAgeMs: OWED_MEMBER_NOTICE_MAX_AGE_MS,
  load: loadSavedCardUnusableSweepSubject,
  stillOwed: async ({ booking }) => savedCardUnusableMemberMovedOn(booking) ?? true,
  sendBy: ({ booking, zone }) => savedCardUnusableMemberSendBy(booking.checkIn, zone),
  pastCutoff: ({ booking }, marker, run) => owedMemberEmailPastCutoff(savedCardMemberEmail(booking, marker, run.job)),
};

const SAVED_CARD_OFFICERS: OwedNoticeDeliverer<SavedCardUnusableSweepSubject> = {
  ...OFFICERS_DELIVERY,
  maxAgeMs: OWED_OFFICER_ALERT_MAX_AGE_MS,
  load: loadSavedCardUnusableSweepSubject,
  stillOwed: async ({ booking }) => savedCardUnusableBookingMovedOn(booking) ?? true,
  sendBy: (_subject, marker) => owedOfficerAlertSendBy(marker),
};

/** The two kinds, the owner's first, as the registry lists them. */
export const SAVED_CARD_UNUSABLE_NOTICE_DELIVERERS: readonly OwedNoticeDeliverer<SavedCardUnusableSweepSubject>[] = [SAVED_CARD_MEMBER, SAVED_CARD_OFFICERS];

/**
 * After the clear commits: deliver both notices, the owner's first, from the
 * descriptor `recordSavedCardUnusableNoticesOwed` returned inside the
 * transaction, with Stripe's message for the officers' alert. Each claim is
 * taken on the stamp the transaction wrote, so a sweep that already holds a
 * marker wins and this sends nothing. Notices that were not recorded (an input
 * that could not be keyed) are sent as before #5433: once, unkeyed, with
 * nothing left for a later run. When the release found the booking moved on
 * (#5727) the owner's email is not sent and its marker is cleared under the
 * claim, so no sweep sends it later; the officers' alert still goes. Never
 * throws.
 */
export async function deliverSavedCardUnusableNotices(
  booking: SavedCardUnusableBooking,
  owed: OwedSavedCardUnusableNotices,
  format: ClubFormat,
): Promise<void> {
  const subject: SavedCardUnusableSubject = { booking, format, stripeMessage: owed.facts.message, release: owed.release };
  const [memberInput, officersInput] = savedCardInputs(owed);
  if (!owed.recorded) {
    if (!ownerEmailNoLongerOwed(subject, MEMBER_DELIVERY.job)) await trySendSavedCardMemberEmail(booking, undefined, MEMBER_DELIVERY.job);
    await deliverSavedCardOfficersAlert(subject, owedNoticeMarker(officersInput), { job: OFFICERS_DELIVERY.job, now: new Date() });
    return;
  }
  await deliverOwedNotice<SavedCardUnusableSubject>(MEMBER_DELIVERY satisfies OwedNoticeImmediateDeliverer<SavedCardUnusableSubject>, owedNoticeMarker(memberInput), subject);
  await deliverOwedNotice<SavedCardUnusableSubject>(OFFICERS_DELIVERY satisfies OwedNoticeImmediateDeliverer<SavedCardUnusableSubject>, owedNoticeMarker(officersInput), subject);
}

/**
 * ALP-1447 (`INV-CAP-047`): THE ONE EMAIL SAYING WHY A LODGE CANNOT OFFER A PLACE.
 *
 * A waiting member is told once for each lodge and rule (`waitlistStayRefusal`)
 * that stops an offer: when an offer pass first skips them for it, or when their
 * accept is refused for it and really puts them back on the waitlist. Only the
 * booking's owner is emailed (owner decision, 1 January 2027, #4480).
 *
 * `recordWaitlistRefusalNotices` runs in that transaction. It inserts a
 * `WaitlistRefusalReceipt` for each refusal and skips one already there, so only a
 * new receipt owes a notice (`owed-notice/`). The receipt outlives the notice and
 * the rule, so a rule lifted and brought back is not told twice. It is recorded
 * before any bed check, so the member is told whether or not a bed is free there.
 *
 * After the commit `deliverWaitlistRefusalNotices` sends the first few and the
 * sweep sends the rest. Every send, and the email retry job's replay of one that
 * failed, first asks the same rule again (`waitlistBlockedLodges`): a booking that
 * moved on, a lodge that closed or is no longer one of theirs, or a reason that
 * cleared sends nothing.
 *
 * A receipt stands for an email sent, still owed, or failed for good. One that
 * ended unsent because it was out of date goes with its notice, or with the failed
 * copy the retry job retires; one that "No emails" withheld is replaced by the
 * next refusal. So the next pass to skip the member tells them, in words true
 * then. An email that failed for good (a dead address, every try used, seven days
 * gone) keeps its receipt, so no pass can email in a loop. Officers are
 * not alerted: their Waitlist page shows the same reason.
 *
 * Locks (`INV-LOCK-001`): the writes of `recordWaitlistRefusalNotices` join the caller's transaction, under the
 * global and lodge keys it already holds. Everything else runs after the commit,
 * with no advisory key; dropping a receipt with its notice or its failed copy is a
 * short transaction of its own, by primary key.
 */
import { EmailLogStatus, Prisma } from "@prisma/client";

import { ALERT_NOBODY_ELIGIBLE_RETRY_MS } from "@/lib/alert-cooldown";
import { bookingOwner } from "@/lib/booking-owner";
import { clubFormatValues } from "@/lib/club-format-server";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { sendWaitlistOfferBlockedEmail } from "@/lib/email";
import { durableEmailLogId } from "@/lib/email/attempt-log";
import { WAITLIST_OFFER_BLOCKED_TEMPLATE } from "@/lib/email/owed-notice-templates";
import { emailHtmlSays } from "@/lib/email/plain-text";
import { firstCopyMayHaveArrived } from "@/lib/email/retry-selection";
import type { EmailStillWantedCheck } from "@/lib/email/retry-still-wanted";
import logger from "@/lib/logger";
import { deliverOwedNotice, type OwedNoticeDeliverer, type OwedNoticeOutcome } from "@/lib/owed-notice/deliver";
import type { OwedNoticeKind } from "@/lib/owed-notice/kinds";
import { recordOwedNotices, type OwedNoticeMarker } from "@/lib/owed-notice/store";
import { prisma } from "@/lib/prisma";
import { waitlistBlockedLodges } from "@/lib/waitlist-offer-blocked";
import { WAITLIST_MEMBER_NOTICE_MAX_AGE_MS } from "@/lib/waitlist-offer-notices";
import { WAITLIST_NOTICE_SWEEP_AFTER_MS } from "@/lib/waitlist-offer-window";
import { waitlistRefusalNote, type WaitlistRefusalCode } from "@/lib/waitlist-refusal-wording";
import { clubTodayAsStoredDate } from "@/lib/waitlist-stay-ended";

const KIND: OwedNoticeKind = "waitlist-offer-blocked";

/** How many one offer pass sends itself. The waitlist job waits for its passes, so a long queue is left to the sweep. */
export const WAITLIST_REFUSAL_NOTICES_SENT_AT_ONCE = 20;

export interface WaitlistRefusal {
  bookingId: string;
  offeredLodgeId: string;
  refusalCode: WaitlistRefusalCode;
}

/**
 * Inside the transaction that found each refusal, for an entry that is
 * `WAITLISTED` under its locks: a receipt for each, and an owed notice for each
 * receipt that is new. Both inserts skip a row already there, so neither can
 * abort the transaction on a unique key. A receipt whose email "No emails"
 * withheld told nobody, so it is replaced. Returns the new notices' markers.
 */
export async function recordWaitlistRefusalNotices(
  tx: Pick<Prisma.TransactionClient, "waitlistRefusalReceipt" | "owedNotice" | "emailLog">,
  refusals: readonly WaitlistRefusal[],
): Promise<OwedNoticeMarker[]> {
  if (refusals.length === 0) return [];
  await dropWithheldReceipts(tx, refusals);
  const recorded = await tx.waitlistRefusalReceipt.createManyAndReturn({
    data: refusals.map(({ bookingId, offeredLodgeId, refusalCode }) => ({ bookingId, offeredLodgeId, refusalCode })),
    skipDuplicates: true,
    select: { id: true, bookingId: true },
  });
  const eventAt = new Date();
  return recordOwedNotices(tx, recorded.map(({ id, bookingId }) => ({ kind: KIND, subjectId: bookingId, eventAt, variant: id })));
}

/** One email per receipt, whenever and however often it is sent. */
const emailKey = (bookingId: string, receiptId: string) => `${bookingId}:${receiptId}`;

const emailLogId = (bookingId: string, receiptId: string) =>
  durableEmailLogId(WAITLIST_OFFER_BLOCKED_TEMPLATE, emailKey(bookingId, receiptId));

/** Two reads at most, however many refusals, and the first finds nothing for members never told. */
async function dropWithheldReceipts(
  tx: Pick<Prisma.TransactionClient, "waitlistRefusalReceipt" | "emailLog">,
  refusals: readonly WaitlistRefusal[],
): Promise<void> {
  const told = await tx.waitlistRefusalReceipt.findMany({
    where: { bookingId: { in: refusals.map(({ bookingId }) => bookingId) } },
    select: { id: true, bookingId: true },
  });
  if (told.length === 0) return;
  const receiptOf = new Map(told.map(({ id, bookingId }) => [emailLogId(bookingId, id), id]));
  const withheld = await tx.emailLog.findMany({
    where: { id: { in: [...receiptOf.keys()] }, status: EmailLogStatus.SKIPPED_NO_EMAILS },
    select: { id: true, handoverState: true },
  });
  const unsent = withheld.filter((row) => !firstCopyMayHaveArrived(row)).map((row) => receiptOf.get(row.id)!);
  if (unsent.length > 0) await tx.waitlistRefusalReceipt.deleteMany({ where: { id: { in: unsent } } });
}

const NOTICE_SELECT = Prisma.validator<Prisma.WaitlistRefusalReceiptSelect>()({
  offeredLodgeId: true,
  refusalCode: true,
  booking: {
    select: {
      id: true,
      status: true,
      lodgeId: true,
      checkIn: true,
      checkOut: true,
      waitlistRequestedCheckIn: true,
      createdById: true,
      memberId: true,
      member: { select: { id: true, email: true, firstName: true, lastName: true } },
      organisation: { select: { name: true, email: true } },
      guests: {
        select: {
          stayStart: true, stayEnd: true, isMember: true, memberId: true, consentStatus: true,
          nights: { select: { stayDate: true } },
        },
      },
    },
  },
});

/** The booking as it stands, and what is still true of the refusal: `blocked` is null once the rule no longer refuses it there. */
async function loadNotice(receiptId: string) {
  const receipt = await prisma.waitlistRefusalReceipt.findUnique({ where: { id: receiptId }, select: NOTICE_SELECT });
  if (!receipt) return null;
  const { booking, offeredLodgeId, refusalCode } = receipt;
  const today = clubTodayAsStoredDate(await readClubTimeZoneOutsideRequest());
  const blocks = await waitlistBlockedLodges([booking], today, { strict: true });
  const blocked = blocks.get(booking.id)?.lodges.find(({ lodgeId, rule }) => lodgeId === offeredLodgeId && rule.code === refusalCode);
  return {
    booking,
    blocked: blocked ? { ...blocked, note: waitlistRefusalNote(blocked, await clubFormatValues()) } : null,
  };
}
type Notice = NonNullable<Awaited<ReturnType<typeof loadNotice>>>;

/**
 * THE "is it still true?" rule, for the first send, the sweep and the email retry
 * job alike. A booking that is not `WAITLISTED` has no blocked lodge.
 */
const stillOwed = ({ blocked }: Notice): true | string =>
  blocked ? true : "the booking no longer waits for that lodge, or the lodge no longer refuses it for that reason";

/**
 * The sweep's answer. A notice out of date before any email was recorded takes its
 * receipt with it. With an email recorded the receipt is that email's: sent, or the
 * retry job's to retire.
 */
async function sweepStillOwed(notice: Notice, marker: OwedNoticeMarker): Promise<true | string> {
  const owed = stillOwed(notice);
  if (owed === true || !marker.variant) return owed;
  const receiptId = marker.variant;
  await prisma.$transaction(async (tx) => {
    const email = await tx.emailLog.findUnique({ where: { id: emailLogId(marker.subjectId, receiptId) }, select: { id: true } });
    if (email) return;
    await tx.waitlistRefusalReceipt.deleteMany({ where: { id: receiptId } });
    await tx.owedNotice.deleteMany({ where: { id: marker.id } });
  });
  return owed;
}

async function sendNotice({ booking, blocked }: Notice, idempotencyKey: string, job: string): Promise<OwedNoticeOutcome> {
  if (!blocked) return "settled";
  const owner = bookingOwner(booking);
  try {
    // A failed copy keeps its row, which is the email retry job's.
    await sendWaitlistOfferBlockedEmail(
      { bookingId: booking.id, recipientMemberId: owner.memberId, idempotencyKey },
      {
        email: owner.member.email,
        firstName: owner.member.firstName,
        lodgeName: blocked.lodgeName,
        lodgeRefusalNote: blocked.note,
        checkIn: blocked.checkIn,
        checkOut: blocked.checkOut,
        lodgeId: booking.lodgeId,
      },
    );
    return "settled";
  } catch (err) {
    logger.error({ err, bookingId: booking.id, job }, "Failed to send waitlist offer blocked email");
    return "threw";
  }
}

const DELIVERER: OwedNoticeDeliverer<Notice> = {
  kind: KIND,
  job: "waitlist-offer",
  audience: "member",
  sweepAfterMs: WAITLIST_NOTICE_SWEEP_AFTER_MS,
  unreachedRetryAfterMs: ALERT_NOBODY_ELIGIBLE_RETRY_MS,
  maxAgeMs: WAITLIST_MEMBER_NOTICE_MAX_AGE_MS,
  load: async ({ variant }) => (variant ? loadNotice(variant) : null),
  stillOwed: sweepStillOwed,
  sendBy: (_notice, { eventAt }) => new Date(eventAt.getTime() + WAITLIST_MEMBER_NOTICE_MAX_AGE_MS),
  idempotencyKey: ({ subjectId, variant }) => emailKey(subjectId, variant ?? ""),
  deliver: (notice, _marker, { idempotencyKey, job }) => sendNotice(notice, idempotencyKey, job),
};

export const WAITLIST_REFUSAL_NOTICE_DELIVERERS: readonly OwedNoticeDeliverer<Notice>[] = [DELIVERER];

/**
 * After the commit: send the first of these notices, from the booking as it
 * stands now. One that is no longer true, or cannot be read, is left for the
 * sweep, which clears or sends it. Never throws.
 */
export async function deliverWaitlistRefusalNotices(markers: readonly OwedNoticeMarker[]): Promise<void> {
  for (const marker of markers.slice(0, WAITLIST_REFUSAL_NOTICES_SENT_AT_ONCE)) {
    try {
      const notice = await DELIVERER.load(marker);
      if (notice && stillOwed(notice) === true) await deliverOwedNotice(DELIVERER, marker, notice);
    } catch (err) {
      logger.error({ err, key: marker.id }, "Failed to read a waitlist refusal notice's booking; the sweep sends what is still owed");
    }
  }
}

/**
 * The email retry job's question before it replays a failed copy
 * (`email/retry-still-wanted.ts`): no, once the notice is no longer owed, or once
 * the copy does not say what this module would say now. The sentence is required
 * in an edited body and rendered whole, so the club's own wording is compared the
 * same way. The retired copy takes its receipt with it, unless an earlier one may
 * have arrived. Throws on a failed read; the job then leaves the row as found.
 */
export const waitlistRefusalEmailStillWanted: EmailStillWantedCheck = async ({ id, bookingId }) => {
  if (!bookingId) return "the email names no booking";
  const receipts = await prisma.waitlistRefusalReceipt.findMany({ where: { bookingId }, select: { id: true } });
  const receipt = receipts.find((each) => emailLogId(bookingId, each.id) === id);
  const notice = receipt ? await loadNotice(receipt.id) : null;
  if (!receipt || !notice) return "the booking or its lodge no longer exists";
  const copy = await prisma.emailLog.findUnique({ where: { id }, select: { htmlBody: true, bookingRetryHtmlBody: true, handoverState: true } });
  const html = copy?.bookingRetryHtmlBody ?? copy?.htmlBody;
  const why = !notice.blocked ? stillOwed(notice)
    : !html || emailHtmlSays(html, notice.blocked.note) || "what it says of the lodge, the dates or the rule is no longer so";
  // An earlier copy may have arrived: the member counts as told.
  if (why === true || !copy || firstCopyMayHaveArrived(copy)) return why;
  return { why, retireWith: (tx) => tx.waitlistRefusalReceipt.deleteMany({ where: { id: receipt.id } }) };
};

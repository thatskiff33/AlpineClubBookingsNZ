import { prisma } from "./prisma";
import { BookingStatus } from "@prisma/client";
import { expireStaleOffers, processWaitlistForDates } from "./waitlist";
import { ensureWaitlistOfferNotifications, pruneWaitlistOfferNotifications } from "@/lib/member-notifications";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import logger from "@/lib/logger";
import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";
import { acquireLodgeCapacityLock } from "@/lib/capacity";
import { releaseBookingPromoRedemptions } from "@/lib/promo";
import { clubFormatValues } from "@/lib/club-format-server";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { clubTodayAsStoredDate, waitlistStayEndedWhere, waitlistStayHasEnded } from "@/lib/waitlist-stay-ended";
import { CLEARED_WAITLIST_OFFER } from "@/lib/waitlist-offer-fields";
import { openWaitlistAlternates, waitlistCandidateWhere, type WaitlistLapseKey } from "@/lib/waitlist-queue";
import type { ClubFormat } from "@/lib/club-format";

const DEFAULT_WAITLIST_TRANSACTION_RETRY_ATTEMPTS = 3;
const DEFAULT_WAITLIST_TRANSACTION_RETRY_DELAY_MS = 500;

function getWaitlistTransactionRetryAttempts() {
  const configured = Number.parseInt(
    process.env.WAITLIST_TRANSACTION_RETRY_ATTEMPTS ?? "",
    10
  );

  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_WAITLIST_TRANSACTION_RETRY_ATTEMPTS;
}

function getWaitlistTransactionRetryDelayMs() {
  const configured = Number.parseInt(
    process.env.WAITLIST_TRANSACTION_RETRY_DELAY_MS ?? "",
    10
  );

  return Number.isFinite(configured) && configured >= 0
    ? configured
    : DEFAULT_WAITLIST_TRANSACTION_RETRY_DELAY_MS;
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface WaitlistProcessorCronDependencies {
  isModuleEnabled?: () => boolean | Promise<boolean>;
}

export type WaitlistProcessorCronResult =
  | {
      cronStatus: "SUCCESS";
      expiredOffers: number;
      newOffers: number;
      autoCancelled: number;
    }
  | {
      cronStatus: "SKIPPED";
      expiredOffers: 0;
      newOffers: 0;
      autoCancelled: 0;
      reason: string;
    };

/** What the offer passes of every attempt in one cron run did (#5410, `INV-CAP-045`). */
type ReofferTally = {
  failedReoffers: number;
  failedDayPasses: number;
  expiredOffers: number;
  newOffers: number;
  /** Whose offers lapsed: the daily passes consider them last. */
  lapsed: WaitlistLapseKey[];
};

/**
 * #5410: some lapsed places could not be re-offered (each failure is logged
 * with its booking and lodge). Thrown by `processWaitlistCron` after its retry
 * loop, so it is never retried: a retry would find nothing left to re-offer, and
 * those places wait for the next offer pass that covers their nights. A failed
 * day pass (`INV-CAP-045`) is reported here too, but left no claim behind, so
 * the next run tries that lodge again.
 */
class WaitlistReofferFailedError extends Error {
  constructor(tally: ReofferTally, autoCancelled: number) {
    super(
      (tally.failedReoffers > 0
        ? `${tally.failedReoffers} waitlist re-offer pass(es) failed after their offers lapsed; ` +
          "those places were not offered on. "
        : "") +
        (tally.failedDayPasses > 0
          ? `${tally.failedDayPasses} daily waitlist pass(es) for nights left failed; ` +
            "the next run tries those lodges again. "
          : "") +
        "The rest of the run completed: " +
        `${tally.expiredOffers} offer(s) expired, ${tally.newOffers} new offer(s), ` +
        `${autoCancelled} past-date booking(s) cancelled.`,
    );
    this.name = "WaitlistReofferFailedError";
  }
}

function isTransactionStartFailure(error: unknown) {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";

  return /unable to start a transaction|transaction api error|pool_timeout|timed out fetching a new connection/i.test(
    message
  );
}

/**
 * One offer pass per lodge per club day, for the entries a passed night may have
 * made offerable (`INV-CAP-045`). A night passing frees no bed, so nothing else
 * starts a pass for them.
 *
 * The reads here only choose which lodges to try. `claimWaitlistDayPass` decides,
 * under the pass's locks. A pass that fails is logged and counted, and the rest
 * still run; it recorded nothing, so the next run tries it again. Returns the
 * number of offers made.
 */
async function runWaitlistDayPasses(format: ClubFormat, tally: ReofferTally): Promise<number> {
  const today = clubTodayAsStoredDate(await readClubTimeZoneOutsideRequest());
  const entries = await prisma.booking.findMany({
    // Started before today, with a night still to come.
    where: waitlistCandidateWhere({ checkIn: today, checkOut: today }),
    select: {
      lodgeId: true,
      checkOut: true,
      lodge: { select: { active: true } },
      waitlistAlternateLodges: openWaitlistAlternates,
    },
  });
  if (entries.length === 0) return 0;

  // Each open lodge one of them could be offered, with the last night wanted there.
  const lastCheckOutAt = new Map<string, Date>();
  for (const entry of entries) {
    const lodgeIds = entry.waitlistAlternateLodges.map((alternate) => alternate.lodgeId);
    if (entry.lodge.active) lodgeIds.push(entry.lodgeId);
    for (const lodgeId of lodgeIds) {
      const latest = lastCheckOutAt.get(lodgeId);
      if (!latest || latest < entry.checkOut) lastCheckOutAt.set(lodgeId, entry.checkOut);
    }
  }
  const done = await prisma.waitlistDayPass.findMany({
    where: { lodgeId: { in: [...lastCheckOutAt.keys()] }, clubDay: { gte: today } },
    select: { lodgeId: true },
  });
  for (const { lodgeId } of done) lastCheckOutAt.delete(lodgeId);

  let offers = 0;
  let failed = 0;
  for (const lodgeId of [...lastCheckOutAt.keys()].sort()) {
    try {
      const pass = await processWaitlistForDates(
        { checkIn: today, checkOut: lastCheckOutAt.get(lodgeId)!, lodgeId, dayPass: true },
        format,
        { run: tally.lapsed },
      );
      if (pass.offeredBookingId) offers += 1;
      if (pass.failed) failed += 1;
    } catch (err) {
      failed += 1;
      logger.error({ err, lodgeId, job: "processWaitlistCron" }, "Daily waitlist pass failed; continuing with the next lodge");
    }
  }
  tally.failedDayPasses += failed;
  tally.newOffers += offers;
  if (lastCheckOutAt.size > 0) {
    logger.info(
      { passes: lastCheckOutAt.size, offers, failed, job: "processWaitlistCron" },
      "Ran the daily waitlist passes for nights left",
    );
  }
  return offers;
}

async function processWaitlistCronOnce(tally: ReofferTally): Promise<{
  expiredOffers: number;
  newOffers: number;
  autoCancelled: number;
}> {
  // The club's format (#3565), resolved once per run, before the first
  // transaction; the re-offer emails render with it.
  const format = await clubFormatValues();

  // 1. Expire stale offers and re-offer
  const { expiredCount, reofferedCount, failedReofferCount, lapsed } = await expireStaleOffers(format);
  // Recorded before step 2, so a retryable failure later in this attempt cannot
  // lose it (#5410).
  tally.failedReoffers += failedReofferCount;
  tally.expiredOffers += expiredCount;
  tally.newOffers += reofferedCount;
  tally.lapsed.push(...lapsed);

  // 2. Auto-cancel waitlisted bookings where all dates are in the past.
  // checkOut is @db.Date (the NZ calendar date stored at UTC midnight), so
  // compare it against the date-only "today" rather than a local-midnight
  // instant. A raw new Date() + setHours(0,0,0,0) resolves to NZ-local midnight
  // (D-1)T12:00Z under the TZ=Pacific/Auckland server pin, which excludes a stay
  // checking out today until tomorrow — a day late. The stay whose dates are all
  // in the past includes one checking out today, so it must cancel today
  // (F32, #1888).
  const today = clubTodayAsStoredDate(await readClubTimeZoneOutsideRequest());

  const candidates = await prisma.booking.findMany({
    where: {
      status: { in: [BookingStatus.WAITLISTED, BookingStatus.WAITLIST_OFFERED] },
      ...waitlistStayEndedWhere(today),
    },
    select: { id: true },
  });
  const pastWaitlisted: Array<{
    id: string;
    checkIn: Date;
    checkOut: Date;
    lodgeId: string;
  }> = [];
  for (const candidate of candidates) {
    const cancelled = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      const key = await tx.booking.findUnique({
        where: { id: candidate.id },
        select: { lodgeId: true },
      });
      if (!key) return null;
      await acquireLodgeCapacityLock(tx, key.lodgeId);
      const booking = await tx.booking.findUnique({
        where: { id: candidate.id },
        select: { id: true, checkIn: true, checkOut: true, lodgeId: true, status: true },
      });
      if (
        !booking ||
        (booking.status !== BookingStatus.WAITLISTED &&
          booking.status !== BookingStatus.WAITLIST_OFFERED) ||
        !waitlistStayHasEnded(booking.checkOut, today)
      ) {
        return null;
      }
      const claimed = await tx.booking.updateMany({
        where: {
          id: booking.id,
          status: { in: [BookingStatus.WAITLISTED, BookingStatus.WAITLIST_OFFERED] },
          ...waitlistStayEndedWhere(today),
        },
        data: {
          status: BookingStatus.CANCELLED,
          waitlistPosition: null,
          ...CLEARED_WAITLIST_OFFER,
        },
      });
      if (claimed.count === 0) return null;
      await reconcileBedAllocationsForBookingWithLodgeLockHeld({
        bookingId: booking.id,
        db: tx,
        previousRange: {
          checkIn: booking.checkIn,
          checkOut: booking.checkOut,
        },
      });
      await releaseBookingPromoRedemptions(tx, booking.id);
      return booking;
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
    if (cancelled) pastWaitlisted.push(cancelled);
  }

  if (pastWaitlisted.length > 0) {

    logger.info(
      { count: pastWaitlisted.length, job: "processWaitlistCron" },
      "Auto-cancelled past-date waitlisted bookings"
    );
  }

  // 3. Offer the nights left to entries whose first night has passed
  // (`INV-CAP-045`). Last, so nothing after it can fail and re-run the attempt.
  const dayPassOffers = await runWaitlistDayPasses(format, tally);

  return {
    expiredOffers: expiredCount,
    newOffers: reofferedCount + dayPassOffers,
    autoCancelled: pastWaitlisted.length,
  };
}

// test seam
/**
 * Waitlist processor cron job.
 * - Expires stale WAITLIST_OFFERED bookings and re-offers to next candidates
 * - Auto-cancels WAITLISTED and WAITLIST_OFFERED bookings whose dates passed
 * - Once per lodge per club day, offers the nights left to entries whose first
 *   night has passed (`INV-CAP-045`)
 * - Retries transient Prisma transaction-start failures; each attempt is safe
 *   because waitlist mutations are guarded by statuses and advisory locks.
 */
export async function processWaitlistCron(): Promise<{
  expiredOffers: number;
  newOffers: number;
  autoCancelled: number;
}> {
  const maxAttempts = getWaitlistTransactionRetryAttempts();
  const delayMs = getWaitlistTransactionRetryDelayMs();
  // #5410: summed across attempts, and judged only after the loop, so a failed
  // re-offer in an attempt that is later retried still fails the run, and that
  // failure is never itself retried.
  const tally: ReofferTally = { failedReoffers: 0, failedDayPasses: 0, expiredOffers: 0, newOffers: 0, lapsed: [] };
  let result: Awaited<ReturnType<typeof processWaitlistCronOnce>> | undefined;

  for (let attempt = 1; attempt <= maxAttempts && result === undefined; attempt += 1) {
    try {
      result = await processWaitlistCronOnce(tally);
    } catch (error) {
      if (!isTransactionStartFailure(error) || attempt >= maxAttempts) {
        throw error;
      }

      logger.warn(
        { err: error, attempt, maxAttempts, delayMs, job: "processWaitlistCron" },
        "Waitlist cron transaction start failed; retrying"
      );

      if (delayMs > 0) {
        await wait(delayMs);
      }
    }
  }

  result ??= await processWaitlistCronOnce(tally);
  if (tally.failedReoffers > 0 || tally.failedDayPasses > 0) {
    throw new WaitlistReofferFailedError(tally, result.autoCancelled);
  }
  return result;
}

/**
 * The notification feed's upkeep (#5467, `INV-CAP-048`). Before the waitlist's own
 * work, which can throw once it is done (`WaitlistReofferFailedError`), and each
 * step apart, so a failure here is logged and stops nothing.
 */
async function maintainOfferNotifications(): Promise<void> {
  for (const [step, run] of [
    ["reconcile", () => ensureWaitlistOfferNotifications()],
    ["prune", () => pruneWaitlistOfferNotifications()],
  ] as const) {
    try {
      const rows = await run();
      if (rows > 0) logger.info({ step, rows, job: "waitlist-processor" }, "Waitlist offer notifications updated");
    } catch (err) {
      logger.error({ err, step, job: "waitlist-processor" }, "Waitlist offer notification upkeep failed; the waitlist run continues");
    }
  }
}

export async function runWaitlistProcessorCron(
  dependencies: WaitlistProcessorCronDependencies = {}
): Promise<WaitlistProcessorCronResult> {
  if (dependencies.isModuleEnabled && !(await dependencies.isModuleEnabled())) {
    const reason = "Waitlist effective module state is disabled";

    logger.info({ job: "waitlist-processor", reason }, "Waitlist cron skipped");
    return {
      cronStatus: "SKIPPED",
      expiredOffers: 0,
      newOffers: 0,
      autoCancelled: 0,
      reason,
    };
  }

  await maintainOfferNotifications();
  const result = await processWaitlistCron();
  return {
    cronStatus: "SUCCESS",
    ...result,
  };
}

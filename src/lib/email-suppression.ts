import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";

/**
 * One address's bounce or complaint, as the suppression writer takes it from
 * the feedback rule (`email/delivery-feedback.ts`, #5469), whichever mail
 * service reported it.
 */
export type EmailFeedbackSuppressionEvent = {
  email: string;
  /** The id the mail service gave the message (stored in `lastProviderMessageId`). */
  providerMessageId?: string | null;
  /** The provider's labels, for display only. */
  bounceType?: string | null;
  bounceSubType?: string | null;
  complaintFeedbackType?: string | null;
} & (
  | { reason: "COMPLAINT"; eventType: "complaint" }
  /**
   * A bounce says whether it is permanent, which suppresses at once like a
   * complaint: decided by the report's kind, once, never by a label.
   */
  | { reason: "BOUNCE"; eventType: "bounce"; permanentBounce: boolean }
);

const TRANSIENT_BOUNCE_SUPPRESSION_THRESHOLD = 2;

export function normalizeEmailAddress(email: string) {
  return email.trim().toLowerCase();
}

function shouldSuppressFeedbackEvent(
  event: EmailFeedbackSuppressionEvent,
  nextEventCount: number
) {
  if (event.reason === "COMPLAINT") {
    return true;
  }

  if (event.permanentBounce) {
    return true;
  }

  return nextEventCount >= TRANSIENT_BOUNCE_SUPPRESSION_THRESHOLD;
}

/**
 * True when the address's last recorded event is this same report: one
 * message's bounce (or complaint) for one recipient is one event, however
 * often the service delivers it. Without the service's message id the event
 * cannot be told apart from a new one, so it is counted.
 */
function isSameFeedbackEvent(
  existing: { lastProviderMessageId: string | null; lastEventType: string | null },
  event: EmailFeedbackSuppressionEvent
) {
  return (
    Boolean(event.providerMessageId) &&
    existing.lastProviderMessageId === event.providerMessageId &&
    existing.lastEventType === event.eventType
  );
}

/** An address that is blocked now: the one spelling of it, for every reader. */
export const ACTIVE_BLOCK_WHERE = {
  suppressedAt: { not: null },
  clearedAt: null,
} satisfies Prisma.EmailSuppressionWhereInput;

export async function getActiveEmailSuppression(email: string) {
  const normalizedEmail = normalizeEmailAddress(email);
  if (!normalizedEmail) {
    return null;
  }

  return prisma.emailSuppression.findFirst({
    where: {
      email: normalizedEmail,
      ...ACTIVE_BLOCK_WHERE,
    },
  });
}

/** The block an alert reports: the address's row, and how many lifts it had seen when it was read. */
export type ReportedEmailBlock = { suppressionId: string; liftCount: number };

/**
 * THE ONE ANSWER TO "DOES THE BLOCK THIS ALERT REPORTS STILL STAND?" (#5568),
 * for the alert's sender and for the email retry job: the block, or null when
 * it is lifted, gone, or was lifted at any time since `liftCount` was read
 * with it. A later block of the same address reuses the row, so without the
 * count an alert about the earlier block would read as true again; null is an
 * alert the previous release stored, which carries no count.
 */
export async function findStandingEmailBlock({ id, liftCount }: { id: string; liftCount: number | null }) {
  return prisma.emailSuppression.findFirst({
    where: { id, ...ACTIVE_BLOCK_WHERE, ...(liftCount === null ? {} : { liftCount }) },
  });
}

/** The suppression table, on the shared client or inside a caller's transaction. */
type EmailSuppressionStore = Pick<Prisma.TransactionClient, "emailSuppression">;

/**
 * Record each address's bounce or complaint. `db` is the caller's transaction
 * when the record must commit or roll back with another write (the bounce
 * mailbox's mark, #5517); otherwise each write commits on its own.
 */
export async function recordEmailFeedbackSuppression(
  events: EmailFeedbackSuppressionEvent[],
  db: EmailSuppressionStore = prisma,
) {
  const now = new Date();
  const uniqueEvents = new Map<string, EmailFeedbackSuppressionEvent>();

  for (const event of events) {
    const email = normalizeEmailAddress(event.email);
    if (!email) {
      continue;
    }
    uniqueEvents.set(email, { ...event, email });
  }

  let suppressed = 0;

  for (const event of uniqueEvents.values()) {
    const existing = await db.emailSuppression.findUnique({
      where: { email: event.email },
    });
    if (existing && isSameFeedbackEvent(existing, event)) {
      // A replay of feedback already recorded (`INV-INT-039`: SNS redelivers a
      // notification whose attempt died after writing but before its claim was
      // completed). Counting it again would turn one transient bounce into the
      // two that suppress the address.
      if (existing.suppressedAt && !existing.clearedAt) {
        suppressed++;
      }
      continue;
    }
    const nextEventCount = (existing?.eventCount ?? 0) + 1;
    const suppressNow = shouldSuppressFeedbackEvent(event, nextEventCount);
    const suppressedAt = suppressNow
      ? existing?.suppressedAt ?? now
      : existing?.suppressedAt ?? null;

    if (suppressNow) {
      suppressed++;
    }

    const data = {
      reason: event.reason,
      eventCount: nextEventCount,
      suppressedAt,
      lastEventAt: now,
      lastEventType: event.eventType,
      lastBounceType: event.bounceType ?? null,
      lastBounceSubType: event.bounceSubType ?? null,
      lastComplaintFeedbackType: event.complaintFeedbackType ?? null,
      lastProviderMessageId: event.providerMessageId ?? null,
      clearedAt: suppressNow ? null : existing?.clearedAt ?? null,
      clearedById: suppressNow ? null : existing?.clearedById ?? null,
      clearReason: suppressNow ? null : existing?.clearReason ?? null,
    };

    if (existing) {
      await db.emailSuppression.update({
        where: { email: event.email },
        data,
      });
    } else {
      await db.emailSuppression.create({
        data: {
          email: event.email,
          ...data,
        },
      });
    }
  }

  return {
    processed: uniqueEvents.size,
    suppressed,
  };
}

export async function getEmailDeliverabilityTelemetry() {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const [
    activeCount,
    bounceCount,
    complaintCount,
    eventsLast24h,
    suppressions,
  ] = await Promise.all([
    prisma.emailSuppression.count({ where: ACTIVE_BLOCK_WHERE }),
    prisma.emailSuppression.count({
      where: { ...ACTIVE_BLOCK_WHERE, reason: "BOUNCE" },
    }),
    prisma.emailSuppression.count({
      where: { ...ACTIVE_BLOCK_WHERE, reason: "COMPLAINT" },
    }),
    prisma.emailSuppression.count({
      where: { lastEventAt: { gte: since } },
    }),
    prisma.emailSuppression.findMany({
      where: ACTIVE_BLOCK_WHERE,
      orderBy: [{ lastEventAt: "desc" }, { email: "asc" }],
      take: 50,
    }),
  ]);

  return {
    summary: {
      activeCount,
      bounceCount,
      complaintCount,
      eventsLast24h,
    },
    suppressions: suppressions.map((suppression) => ({
      id: suppression.id,
      email: suppression.email,
      reason: suppression.reason,
      eventCount: suppression.eventCount,
      suppressedAt: suppression.suppressedAt?.toISOString() ?? null,
      lastEventAt: suppression.lastEventAt.toISOString(),
      lastEventType: suppression.lastEventType,
      lastBounceType: suppression.lastBounceType,
      lastBounceSubType: suppression.lastBounceSubType,
      lastComplaintFeedbackType: suppression.lastComplaintFeedbackType,
      lastProviderMessageId: suppression.lastProviderMessageId,
    })),
  };
}

export async function clearEmailSuppression({
  id,
  clearedById,
  clearReason,
}: {
  id: string;
  clearedById: string;
  clearReason?: string | null;
}) {
  const suppression = await prisma.emailSuppression.update({
    where: { id },
    data: {
      clearedAt: new Date(),
      liftCount: { increment: 1 },
      clearedById,
      clearReason: clearReason?.trim() || null,
    },
  });

  logger.info(
    {
      emailSuppressionId: suppression.id,
      email: suppression.email,
      clearedById,
    },
    "Cleared email suppression"
  );

  return suppression;
}

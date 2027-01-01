import { BookingEventType, Prisma } from "@prisma/client";
import { BOOKING_OWNER_NAME_SELECT, bookingOwnerName } from "@/lib/booking-owner-name";
import type { ClubFormat } from "@/lib/club-format";
import {
  asIbSettlementFigureCheckSnapshot,
  CASH_SETTLEMENT_ALERT_MAX_UNDELIVERED,
  BANK_REFUND_HELD_EVENT_KIND,
  IB_LATE_CASH_UNPROVED_EVENT_KIND,
  IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND,
  IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON,
} from "@/lib/manual-settlement-reversal-event";
import { prisma } from "@/lib/prisma";
import {
  CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS,
  raiseCashSettlementAlert,
} from "./settle-from-cash-notice";
import { sendOwedKeptFloorAlerts } from "./kept-settle-floor-alert";
import { sendOwedLateCashNotices } from "./late-cash-notice";
import { sendOwedBankRefundHeldAlerts } from "./unproved-note-refund";
import { sendNeverArrivedRereadAlerts } from "./never-arrived-reread-alert";

const pendingMarkerWhere = {
  type: BookingEventType.CANCELLED,
  snapshot: { path: ["kind"], equals: IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND },
  // An uncounted note's ask the recheck closed is owed no email (#5561).
  reason: { not: IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON },
  AND: [{ snapshot: { path: ["alertSentAt"], equals: Prisma.JsonNull } }],
} satisfies Prisma.BookingEventWhereInput;

/**
 * A settlement-figure marker (#4446), late-cash notice (ALP-1131) or held refund's notice (ALP-1230) whose alert
 * email ran out of retries. The count and the stuck-states rows both read it
 * (#4959, `INV-SSOT`).
 */
const exhaustedMarkerWhere = {
  type: pendingMarkerWhere.type,
  reason: pendingMarkerWhere.reason,
  OR: [{ snapshot: pendingMarkerWhere.snapshot }, { snapshot: { path: ["kind"], equals: IB_LATE_CASH_UNPROVED_EVENT_KIND } }, { snapshot: { path: ["kind"], equals: BANK_REFUND_HELD_EVENT_KIND } }],
  AND: [
    ...pendingMarkerWhere.AND,
    { snapshot: { path: ["alertUndeliveredCount"], gte: CASH_SETTLEMENT_ALERT_MAX_UNDELIVERED } },
  ],
} satisfies Prisma.BookingEventWhereInput;

/** Durable counterpart to the email-delivery escalation, which ages out. */
export async function countExhaustedCashSettlementAlerts(): Promise<number> {
  return prisma.bookingEvent.count({ where: exhaustedMarkerWhere });
}

/** The booking whose settlement-figure alert or late-cash notice was never delivered (#4959). */
export interface ExhaustedCashSettlementAlert {
  id: string;
  createdAt: Date;
  booking: Prisma.BookingGetPayload<{ select: typeof EXHAUSTED_ALERT_BOOKING_SELECT }>;
}

const EXHAUSTED_ALERT_BOOKING_SELECT = {
  id: true,
  checkIn: true,
  checkOut: true,
  ...BOOKING_OWNER_NAME_SELECT,
} satisfies Prisma.BookingSelect;

/**
 * The oldest `take` of {@link countExhaustedCashSettlementAlerts}'s markers, each
 * with its booking and owner, for the stuck-states rows. Never its snapshot: the
 * figures are Xero's and the screen sends the officer to the booking for them.
 */
export async function listExhaustedCashSettlementAlerts(take: number): Promise<ExhaustedCashSettlementAlert[]> {
  return prisma.bookingEvent.findMany({
    where: exhaustedMarkerWhere,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take,
    select: { id: true, createdAt: true, booking: { select: EXHAUSTED_ALERT_BOOKING_SELECT } },
  });
}

/**
 * Backstop for an invoice that is never delivered again (#4446, INV-INT-001),
 * and the only sender of an uncounted note's marker (#5561, INV-PAY-180), whose
 * figures it rechecks under the Payment row alone (recheckUncountedNoteExcess).
 * No money or booking transition and no advisory lock (INV-LOCK-001–003): the
 * sender's existing cooldown arbitrates against deliveries and other runs.
 * Recent markers belong to their after-commit sender for ten minutes. A failed
 * row fails the recorded cron run, leaving its durable marker for another run.
 */
export async function retryCashSettlementAlerts(format: ClubFormat): Promise<number> {
  const writtenBefore = new Date(new Date().getTime() - CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS);
  // #5289 F (D4): a kept settle's floor alert still owed, claimed before it is sent, so this run and a
  // retried delivery never both send it. Its failures are logged by the sender and left for the next run.
  const keptFloorAlertsSent = await sendOwedKeptFloorAlerts({ writtenBefore }, format);
  // ALP-1131: the late-cash notice, by the same sender and on the same terms.
  const lateCashNoticesSent = await sendOwedLateCashNotices({ writtenBefore }, format);
  // ALP-1230: a held refund's notice, likewise.
  const heldRefundNoticesSent = await sendOwedBankRefundHeldAlerts({ writtenBefore }, format);
  const rows = await prisma.bookingEvent.findMany({
    where: {
      ...pendingMarkerWhere,
      createdAt: { lt: writtenBefore },
    },
    select: {
      id: true,
      bookingId: true,
      snapshot: true,
      booking: {
        select: {
          checkIn: true,
          checkOut: true,
          ...BOOKING_OWNER_NAME_SELECT,
        },
      },
    },
  });
  let candidates = 0;
  for (const row of rows) {
    const snapshot = asIbSettlementFigureCheckSnapshot(row.snapshot);
    // Only an uncounted note's marker may name no invoice (#5561).
    if (!snapshot || (!snapshot.invoiceId && !snapshot.uncountedNote) || snapshot.alertSentAt || (snapshot.alertUndeliveredCount ?? 0) >= CASH_SETTLEMENT_ALERT_MAX_UNDELIVERED) continue;
    candidates += 1;
    await raiseCashSettlementAlert({
      marker: { id: row.id, snapshot },
      invoiceId: snapshot.invoiceId,
      memberName: bookingOwnerName(row.booking),
      payment: { bookingId: row.bookingId, booking: row.booking },
      format,
    });
  }
  // ALP-1223: an invoice a later run read only in part, on its own once-ever claim. The ten minutes are the door's.
  // Last, and it logs its own failures, so it can cost neither the alerts above nor this run's inbound cycle.
  const partReadAlertsSent = await sendNeverArrivedRereadAlerts({ finishedBefore: writtenBefore });
  return candidates + keptFloorAlertsSent + lateCashNoticesSent + heldRefundNoticesSent + partReadAlertsSent;
}

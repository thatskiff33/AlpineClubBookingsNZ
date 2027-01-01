/**
 * ONE SENDER FOR AN ALERT A SETTLEMENT MARKER OWES (#5289 F, ALP-1131,
 * `INV-SSOT`): the kept settle's floor alert and the late-cash notice both go
 * out by it.
 *
 * The marker is a durable admin-only `BookingEvent` (`SETTLEMENT_MARKERS`)
 * written in the settle's own transaction, so the alert it owes commits with
 * what it explains. After the commit a sender claims it with one conditional
 * write on the marker as read (unsent, and not claimed within
 * `CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS`), sends only on a won claim, and records
 * it sent. A lost claim sends nothing, so the settle's own send, a retried
 * delivery and the inbound cron (`retryCashSettlementAlerts`) never both send.
 * No lock is taken.
 *
 * It is recorded sent only on what the send reports (`reachedNobody`): an admin
 * has it, the email retry cron holds a copy, or, for an alert the club may
 * mute, its delivery rules send it to nobody (a final answer; the booking's
 * staff timeline still shows the marker). A send that threw, or that reached
 * nobody and left nothing to replay, gives the claim back for the next sender,
 * unless the alert is capped (below).
 *
 * An alert that sets `maxUndelivered` counts those failures and stops at that
 * many: an unmuteable send writes a new email row each time, so without a stop
 * a club whose every address is refused would gain one on every cron run. It
 * keeps its claim after a failure, so its tries are at least one in-flight
 * window apart: a burst of deliveries in a short mail outage uses one, not all.
 * The marker then shows on Stuck states (`countExhaustedCashSettlementAlerts`).
 */
import { BookingEventType, Prisma } from "@prisma/client";
import { type AdminAlertRecipientsResult, adminAlertNeedsResend, type UnmuteableAdminAlertOutcome } from "@/lib/email/admin-alert-send-result";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS } from "./settle-from-cash-notice";

/** What every marker with an owed alert keeps in its snapshot. */
type OwedAlertSnapshot = {
  kind: string;
  paymentId: string;
  /** When a sender claimed the alert (ISO), or null; a claim older than the in-flight window is free again. */
  alertClaimedAt: string | null;
  /** When the alert was sent, queued, or found to go to nobody (ISO); null while it is owed. */
  alertSentAt: string | null;
  /** Failed sends, kept only for an alert with a `maxUndelivered`. */
  alertUndeliveredCount?: number;
};

/** One payment's owed alerts (after its settle commits, a replay included), or every marker written before a time (the inbound cron, leaving recent ones to their after-commit sender). */
export type OwedAlertScope = { paymentId: string } | { writtenBefore: Date };

export type OwedMarkerAlert<Snapshot extends OwedAlertSnapshot> = {
  kind: Snapshot["kind"];
  /** What the alert is, for the log lines. */
  name: string;
  asSnapshot: (value: unknown) => Snapshot | null;
  /** `no-longer-needed` closes the alert unsent: what it asks has been answered. */
  send: (marker: { bookingId: string; snapshot: Snapshot; now: Date }) => Promise<AdminAlertRecipientsResult | UnmuteableAdminAlertOutcome | "no-longer-needed">;
  /** Failed sends after which no more are tried. */
  maxUndelivered?: number;
};

/** Whether the send left the alert owed, for either sender's report: an ordinary admin alert's counts, or an unmuteable one's outcome. */
function reachedNobody(result: AdminAlertRecipientsResult | UnmuteableAdminAlertOutcome | "no-longer-needed"): boolean {
  return typeof result === "string" ? result === "undelivered" : adminAlertNeedsResend(result);
}

function claimedInFlight(snapshot: OwedAlertSnapshot, now: Date): boolean {
  return snapshot.alertClaimedAt !== null && now.getTime() - new Date(snapshot.alertClaimedAt).getTime() < CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS;
}

/** Rewrite the marker only if it is still exactly as this sender last saw it. */
function rewriteIfUnchanged(id: string, seen: OwedAlertSnapshot, next: OwedAlertSnapshot) {
  return prisma.bookingEvent.updateMany({
    where: { id, snapshot: { equals: seen as unknown as Prisma.InputJsonValue } },
    data: { snapshot: next as unknown as Prisma.InputJsonValue },
  });
}

const RECORD_SENT_TRIES = 3;

/**
 * Record the alert sent on the claim that sent it. A writer may have changed the rest of the marker while it went (a held
 * refund raised by a later cancel, ALP-1230), so what is there now is kept, as long as the claim is still this sender's.
 */
async function recordSent<Snapshot extends OwedAlertSnapshot>(id: string, claimed: Snapshot, asSnapshot: (value: unknown) => Snapshot | null): Promise<void> {
  let seen: Snapshot | null = claimed;
  for (let tries = 0; tries < RECORD_SENT_TRIES && seen && seen.alertClaimedAt === claimed.alertClaimedAt; tries += 1) {
    if ((await rewriteIfUnchanged(id, seen, { ...seen, alertSentAt: new Date().toISOString() })).count === 1) return;
    seen = asSnapshot((await prisma.bookingEvent.findUnique({ where: { id }, select: { snapshot: true } }))?.snapshot);
  }
  logger.warn({ markerId: id }, "An owed alert went out but its marker had moved on; it may be sent once more after its claim expires");
}

/**
 * Send every alert of this kind still owed in `scope`, each claimed first and
 * sent only on a won claim. Returns how many it recorded sent. Never throws for
 * a failed send: it is logged, and the claim given back or, for a capped alert,
 * left to age out.
 */
export async function sendOwedMarkerAlerts<Snapshot extends OwedAlertSnapshot>(alert: OwedMarkerAlert<Snapshot>, scope: OwedAlertScope): Promise<number> {
  const rows = await prisma.bookingEvent.findMany({
    where: {
      type: BookingEventType.CANCELLED,
      snapshot: { path: ["kind"], equals: alert.kind },
      AND: [
        { snapshot: { path: ["alertSentAt"], equals: Prisma.JsonNull } },
        ...("paymentId" in scope ? [{ snapshot: { path: ["paymentId"], equals: scope.paymentId } }] : []),
      ],
      ...("writtenBefore" in scope ? { createdAt: { lt: scope.writtenBefore } } : {}),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, bookingId: true, snapshot: true },
  });
  let sent = 0;
  for (const row of rows) {
    const seen = alert.asSnapshot(row.snapshot);
    const now = new Date();
    if (!seen || seen.alertSentAt || claimedInFlight(seen, now)) continue;
    const undelivered = seen.alertUndeliveredCount ?? 0;
    if (alert.maxUndelivered !== undefined && undelivered >= alert.maxUndelivered) continue;
    const claimed = { ...seen, alertClaimedAt: now.toISOString() };
    if ((await rewriteIfUnchanged(row.id, seen, claimed)).count !== 1) continue;
    try {
      const result = await alert.send({ bookingId: row.bookingId, snapshot: seen, now });
      if (reachedNobody(result)) throw new Error("The alert reached no admin and no copy waits for the email retry cron");
    } catch (err) {
      logger.error({ err, markerId: row.id, paymentId: seen.paymentId }, `Failed to send ${alert.name}; the next delivery or the inbound cron sends it`);
      await rewriteIfUnchanged(row.id, claimed, {
        ...claimed,
        ...(alert.maxUndelivered === undefined ? { alertClaimedAt: null } : { alertUndeliveredCount: undelivered + 1 }),
      }).catch(() => undefined);
      continue;
    }
    sent += 1;
    await recordSent(row.id, claimed, alert.asSnapshot).catch((err: unknown) =>
      logger.error({ err, markerId: row.id }, `Sent ${alert.name} but could not record it; it may be sent once more after its claim expires`),
    );
  }
  return sent;
}

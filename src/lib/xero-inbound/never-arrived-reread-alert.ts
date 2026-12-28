/**
 * ALP-1223 (`INV-PAY-188`): THE OFFICER IS TOLD WHEN A LATER RUN FINISHES A READING
 * AND XERO'S ANSWER DID NOT GIVE THE INVOICE'S CASH IN FULL.
 *
 * A close as "The money never arrived" stores a reading of the invoice
 * (`late-cash-reread.ts`). When the door cannot finish it, the officer is told the app
 * will try again by itself. If that later answer is incomplete the settle decides
 * nothing, the event is finished and nothing reads the invoice again, so somebody has to
 * sync the booking by hand.
 *
 * Worked out from the finished events, not sent by the run that finishes one: that run
 * can stop between the two, and cannot know what the door is about to say. So the inbound
 * cron asks, for `NEVER_ARRIVED_REREAD_ALERT_WINDOW_MS` after a reading finished, and a
 * stopped run costs one interval. Each event has one once-ever claim, which the door
 * takes too when it tells the officer to sync: either way they are told once.
 *
 * No money, no Xero call, no transaction and no advisory lock (`INV-LOCK-001`).
 */
import type { Prisma } from "@prisma/client";
import { findHeldOnceEverAlertKeys, sendAdminAlertOnceEver } from "@/lib/admin-alert-once";
import { getAppBaseUrl } from "@/lib/app-url";
import { sendAdminXeroSyncErrorAlert } from "@/lib/email";
import { NEVER_ARRIVED_REREAD_SOURCE, neverArrivedRereadToldKey } from "@/lib/late-cash-reread";
import { prisma } from "@/lib/prisma";
import { finishedInboundInvoiceAnswer } from "./reconcile-operation";

/** How long after it finished a reading's alert is still offered, when nobody can receive it: a week, as a replayable alert's (`INV-INT-042`). */
export const NEVER_ARRIVED_REREAD_ALERT_WINDOW_MS = 7 * 86_400_000;

/**
 * Tell the finance admins of every stored reading that finished in part and nobody was
 * told of. `finishedBefore` leaves a reading finished just now to the door, whose
 * officer may still be waiting on it. Answers how many alerts it sent.
 */
export async function sendNeverArrivedRereadAlerts({ finishedBefore }: { finishedBefore: Date }): Promise<number> {
  const now = new Date();
  const events = await prisma.xeroInboundEvent.findMany({
    where: {
      source: NEVER_ARRIVED_REREAD_SOURCE,
      status: "PROCESSED",
      processedAt: { gte: new Date(now.getTime() - NEVER_ARRIVED_REREAD_ALERT_WINDOW_MS), lt: finishedBefore },
    },
    orderBy: [{ processedAt: "asc" }, { id: "asc" }],
    select: { id: true, correlationKey: true, resourceId: true, payload: true, processedAt: true },
  });
  const told = await findHeldOnceEverAlertKeys(events.map((event) => neverArrivedRereadToldKey(event.id)), now);
  let sent = 0;
  for (const event of events) {
    const key = neverArrivedRereadToldKey(event.id);
    if (told.has(key)) continue;
    const answer = await finishedInboundInvoiceAnswer(event.correlationKey);
    // Only an answer that says so: an older server's, without the field, says nothing either way.
    if (answer?.internetBankingPaymentSync?.invoiceCashIncomplete !== true) continue;
    const invoice = answer.invoiceNumber ?? event.resourceId;
    const booking = await bookingOfReading(event.payload);
    const kept = await sendAdminAlertOnceEver({
      key,
      label: "alert for a late transfer's invoice read only in part (ALP-1223)",
      context: { inboundEventId: event.id, invoiceId: event.resourceId },
      send: () =>
        sendAdminXeroSyncErrorAlert({
          errorType: "LATE_TRANSFER_INVOICE_READ_IN_PART",
          operation: `Read invoice ${invoice} again after its refund task was closed as "The money never arrived"`,
          errorMessage: `Xero answered, but not with all the money on invoice ${invoice}, so the app could not tell whether a real payment has arrived since the task was closed. It will not check again by itself. Check the invoice in Xero, then open ${booking} and choose "Sync from Xero now". If a real payment is there, the app raises a new refund task for it.`,
          timestamp: event.processedAt ?? now,
        }),
    });
    if (kept) sent += 1;
  }
  return sent;
}

/** The booking to sync, by its address: the event names the payment (`queueNeverArrivedReread`). */
async function bookingOfReading(payload: Prisma.JsonValue): Promise<string> {
  const paymentId = payload && typeof payload === "object" && !Array.isArray(payload) ? payload.paymentId : null;
  const payment = typeof paymentId === "string" ? await prisma.payment.findUnique({ where: { id: paymentId }, select: { bookingId: true } }) : null;
  return payment ? `the booking (${getAppBaseUrl()}/bookings/${payment.bookingId})` : "the booking it is for";
}

/**
 * ALP-1223 (`INV-PAY-188`): THE FINANCE ADMINS ARE TOLD WHEN A LATER RUN FINISHES A
 * READING AND XERO'S ANSWER DID NOT GIVE THE INVOICE'S CASH IN FULL.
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
 * takes too when it tells the officer to sync, so no email follows that.
 *
 * No money, no Xero call, no transaction and no advisory lock (`INV-LOCK-001`).
 */
import { findHeldOnceEverAlertKeys, sendAdminAlertOnceEver } from "@/lib/admin-alert-once";
import { ONCE_EVER_OWED_GIVE_UP_MS } from "@/lib/admin-alert-once-sweep";
import { getAppBaseUrl } from "@/lib/app-url";
import { sendAdminXeroSyncErrorAlert } from "@/lib/email";
import { NEVER_ARRIVED_REREAD_SOURCE, neverArrivedRereadToldKey, paymentIdOfReread } from "@/lib/late-cash-reread";
import { prisma } from "@/lib/prisma";
import { finishedInboundInvoiceAnswer } from "./reconcile-operation";

/** How long after it finished a reading's alert is still offered, when nobody can receive it: as long as a replayable alert is. */
const NEVER_ARRIVED_REREAD_ALERT_WINDOW_MS = ONCE_EVER_OWED_GIVE_UP_MS;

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
    // An answer that does not say so, an older server's, says nothing either way. No answer at all is an event finished
    // unread: a run that stopped between marking it failed and releasing it, so the next took it for done.
    if (answer && answer.internetBankingPaymentSync?.invoiceCashIncomplete !== true) continue;
    const invoice = answer?.invoiceNumber ?? event.resourceId;
    const booking = await bookingOfReading(paymentIdOfReread(event.payload));
    const kept = await sendAdminAlertOnceEver({
      key,
      label: "alert for a late transfer's invoice read only in part (ALP-1223)",
      context: { inboundEventId: event.id, invoiceId: event.resourceId },
      send: () =>
        sendAdminXeroSyncErrorAlert({
          errorType: "LATE_TRANSFER_INVOICE_READ_IN_PART",
          operation: `Read invoice ${invoice} again after its refund task was closed as "The money never arrived"`,
          errorMessage: `The app's last check of invoice ${invoice} did not get all the money on it from Xero, so it could not tell whether a real payment has arrived since the task was closed. It will not check again by itself. Check the invoice in Xero, then open ${booking} and choose "Sync from Xero now". If a real payment is there, the app raises a new refund task once it can read it. If no task appears for a payment you can see in Xero, the app still could not read it, so sync again later.`,
          timestamp: event.processedAt ?? now,
        }),
    });
    if (kept) sent += 1;
  }
  return sent;
}

/** The booking to sync, by its address. */
async function bookingOfReading(paymentId: string | null): Promise<string> {
  const payment = paymentId ? await prisma.payment.findUnique({ where: { id: paymentId }, select: { bookingId: true } }) : null;
  return payment ? `the booking (${getAppBaseUrl()}/bookings/${payment.bookingId})` : "the booking it is for";
}

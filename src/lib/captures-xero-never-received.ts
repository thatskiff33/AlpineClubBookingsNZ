/**
 * #4322 (`INV-SSOT`, `INV-PAY-110`): WHICH CARD CAPTURES OF A PAYMENT THE
 * BOOKING'S XERO INVOICE NEVER RECEIVED.
 *
 * A refund credit note's Stripe-account refund payment takes out of Xero the
 * money the booking invoice's payment put in. A capture that invoice never
 * received put nothing in, so its refund gets no note: the note would take the
 * money out a second time. The one classifier of those captures. The refund's
 * own note routing asks it before it queues anything
 * (`queueRecordedCardRefundNotes`), and the note-eligible cash leaves their
 * refunds out (`resolveRefundNoteEligibleCash`), so the caps, the gap reader
 * and the nightly self-heal agree with the routing.
 *
 * POSITIVE EVIDENCE FIRST. A capture is a candidate only where stored state
 * says the invoice did not receive it:
 *
 *  - `duplicate-refund`: a duplicate-capture refund owns it
 *    (`listDuplicateCaptureRefundIntentIds`, at any status): it was going back
 *    to the member from the moment it landed.
 *  - `superseded-on-bank-transfer`: the payment is by bank transfer and a
 *    superseded-intent refund names it (`REFUND_SUPERSEDED_PAYMENT`, at any
 *    status): the invoice is paid by the bank, never by this card capture.
 *  - `not-on-invoice`: a `PRIMARY` card capture absent from the list of captures
 *    the invoice's payment recorded (`paymentIntentIdsRecordedAtLink`,
 *    `INV-PAY-139`): a second tab's capture kept on the booking, or one the app
 *    never recorded as paid.
 *
 * For `not-on-invoice`, an invoice linked with no stored list, no invoice at
 * all, and a change payment (`ADDITIONAL`) are no evidence, and read as
 * before. The other two need no invoice. The
 * duplicate-capture alert's cooldown row is never evidence: it says an alert
 * was sent, not what the capture paid.
 *
 * THE RECORDER'S VETO LAST. A candidate is dropped where Xero holds, or is
 * about to hold, a record of it: {@link readCaptureRecorder} names a recorder
 * other than a receipt still to write, the capture's receipt is linked or
 * planned (`findAdditionalCaptureReceiptInvoiceId`), or the credit-release
 * sweep recorded it (`readCreditReleaseReceiptInvoiceId`). A capture another
 * writer recorded only part of is dropped too and logged: the split is never
 * guessed.
 *
 * REFUNDED BEFORE THE BUILD. A duplicate refunded before the invoice was built
 * is on the invoice's list at nothing (the list holds no cents), so the
 * recorder names the primary invoice. That answer is not a veto where the
 * invoice's payment received none of the capture: the link stored it as
 * refunded in full at the build (`paymentIntentIdsRefundedAtBuild`, written on
 * every new link, empty too, and then the only answer), or, on an older link
 * without that list, every refund of the capture was recorded before the
 * invoice's create was queued. Stated limit: on such an older link, a refund
 * recorded between the queue and the build reads as before.
 *
 * Reads only, on the caller's client. No read at all where no intent is asked
 * about, and no recorder read where there is no candidate.
 */
import { PaymentRecoveryOperationType, type Prisma } from "@prisma/client";
import { captureChangeId, findAdditionalCaptureReceiptInvoiceId } from "@/lib/additional-capture-receipt-link";
import { readCaptureRecorder } from "@/lib/additional-capture-recorder";
import { readCreditReleaseReceiptInvoiceId } from "@/lib/credit-release-xero-payment";
import { listDuplicateCaptureRefundIntentIds } from "@/lib/duplicate-capture-ownership";
import logger from "@/lib/logger";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { prisma } from "@/lib/prisma";
import { readPrimaryInvoiceFeeAtLink } from "@/lib/xero-primary-invoice-gap-anchors";

/** Why a capture is one the booking's invoice never received. */
export type CaptureXeroNeverReceived = "duplicate-refund" | "superseded-on-bank-transfer" | "not-on-invoice";

/** A payment with no Xero invoice: the recorder then finds no figures stored with one. */
const NO_PRIMARY_INVOICE = "";

export async function findCapturesXeroNeverReceived(
  payment: { id: string; bookingId: string },
  paymentIntentIds: readonly string[],
  db: Prisma.TransactionClient = prisma,
): Promise<Map<string, CaptureXeroNeverReceived>> {
  const asked = [...new Set(paymentIntentIds)];
  const neverReceived = new Map<string, CaptureXeroNeverReceived>();
  if (asked.length === 0) return neverReceived;

  const [stored, duplicates, captures] = await Promise.all([
    db.payment.findUnique({ where: { id: payment.id }, select: { source: true, xeroInvoiceId: true } }),
    listDuplicateCaptureRefundIntentIds({ bookingId: payment.bookingId, store: db }),
    db.paymentTransaction.findMany({
      where: { paymentId: payment.id, stripePaymentIntentId: { in: asked } },
      // Ordered: the recorder read below takes an intent's first row (its capture) for the change id.
      orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
      select: { stripePaymentIntentId: true, kind: true, source: true, bookingModificationId: true, reason: true },
    }),
  ]);
  const invoiceId = stored?.xeroInvoiceId ?? null;

  const candidates = new Map<string, CaptureXeroNeverReceived>();
  for (const intent of duplicates) if (asked.includes(intent)) candidates.set(intent, "duplicate-refund");
  if (stored?.source === "INTERNET_BANKING") {
    const superseded = await db.paymentRecoveryOperation.findMany({
      where: {
        bookingId: payment.bookingId,
        type: PaymentRecoveryOperationType.REFUND_SUPERSEDED_PAYMENT,
        paymentIntentId: { in: asked },
      },
      select: { paymentIntentId: true },
    });
    for (const { paymentIntentId } of superseded) {
      if (!candidates.has(paymentIntentId)) candidates.set(paymentIntentId, "superseded-on-bank-transfer");
    }
  }
  const primaryCardCaptures = captures.filter((row) => row.kind === "PRIMARY" && row.source === "STRIPE");
  // The figures stored with the invoice's link: read at most once, and only when a capture needs them.
  let linkFigures: Promise<Awaited<ReturnType<typeof readPrimaryInvoiceFeeAtLink>>> | null = null;
  const readLinkFigures = () => (linkFigures ??= invoiceId ? readPrimaryInvoiceFeeAtLink(payment.bookingId, invoiceId, db) : Promise.resolve(null));
  if (invoiceId && primaryCardCaptures.some((row) => !candidates.has(row.stripePaymentIntentId ?? ""))) {
    const recordedAtLink = (await readLinkFigures())?.atLink.paymentIntentIdsRecordedAtLink;
    for (const { stripePaymentIntentId: intent } of primaryCardCaptures) {
      if (!intent || !recordedAtLink || candidates.has(intent) || recordedAtLink.includes(intent)) continue;
      candidates.set(intent, "not-on-invoice");
    }
  }
  if (candidates.size === 0) return neverReceived;

  for (const [paymentIntentId, reason] of candidates) {
    const capture = captures.find((row) => row.stripePaymentIntentId === paymentIntentId);
    const recorder = await readCaptureRecorder(
      {
        bookingId: payment.bookingId,
        primaryInvoiceId: invoiceId ?? NO_PRIMARY_INVOICE,
        paymentIntentId,
        bookingModificationId: capture ? captureChangeId(capture) : null,
      },
      db,
    );
    if (recorder.kind === "primary-invoice") {
      if (!(await refundedBeforeBuild(paymentIntentId, payment.id, await readLinkFigures(), db))) continue;
    } else if (recorder.kind !== "receipt") {
      continue;
    } else if (recorder.alreadyRecordedCents > 0 || recorder.namingUnreadable) {
      logger.warn(
        { bookingId: payment.bookingId, paymentId: payment.id, paymentIntentId, reason, alreadyRecordedCents: recorder.alreadyRecordedCents },
        "Xero holds part of a card capture its invoice otherwise never received: its refund is read as an ordinary one, and the split is not guessed (#4322)",
      );
      continue;
    }
    if (await findAdditionalCaptureReceiptInvoiceId(paymentIntentId, db)) continue;
    if (await readCreditReleaseReceiptInvoiceId(paymentIntentId, db)) continue;
    neverReceived.set(paymentIntentId, reason);
  }
  return neverReceived;
}

/**
 * Whether the primary invoice's payment received none of this capture's refunded
 * money although its link lists it: the link stored it as refunded in full at
 * the build (a stored list, empty too, is the whole answer), or, on an older
 * link without the list, every refund of it was recorded before the invoice's
 * create was queued. No link figures, or no refund: false.
 */
async function refundedBeforeBuild(
  paymentIntentId: string,
  paymentId: string,
  figures: Awaited<ReturnType<typeof readPrimaryInvoiceFeeAtLink>>,
  db: Prisma.TransactionClient,
): Promise<boolean> {
  if (!figures) return false;
  // A link that stored the list answers alone, empty too: insert times are not commit times.
  const refundedAtBuild = figures.atLink.paymentIntentIdsRefundedAtBuild;
  if (refundedAtBuild) return refundedAtBuild.includes(paymentIntentId);
  const [create, refunds] = await Promise.all([
    db.xeroSyncOperation.findUnique({ where: { id: figures.operationId }, select: { createdAt: true } }),
    db.paymentRefund.findMany({ where: { paymentId, stripePaymentIntentId: paymentIntentId }, select: { createdAt: true } }),
  ]);
  return Boolean(create) && refunds.length > 0 && refunds.every((refund) => refund.createdAt < create!.createdAt);
}

import { PaymentSource } from "@prisma/client";

import {
  attributeGapCash,
  readCapturedStripeCash,
  readReceiptClaimedIntents,
  readSupplementaryRecordedIntents,
} from "@/lib/additional-capture-recorder";
import { hasCapturedPayment } from "@/lib/booking-payment-state";
import { prisma } from "@/lib/prisma";
import type { PrimaryInvoiceFeeAtLink } from "@/lib/xero-primary-invoice-fee-at-link";

/**
 * Whether a captured Stripe payment already holds a shortfall on the primary
 * invoice, and which captures: the cash that invoice's payment did not take is
 * the gap's (#3955 finding 3). The gap's own invoice is then recorded paid, and
 * a task for the gap says the card was charged (ALP-1257). What the primary took
 * is the figure the create sized its payment at and stored with the link
 * (`primaryInvoiceCashCents`, round 5 finding 4), never recomputed here.
 * #3953 (`INV-PAY-139`): one recorder per capture. Cash a receipt row claimed is
 * that receipt's, never the gap's, and the captures the gap's own payment takes
 * are named on its payload so their receipts stand down. #4494: nor the
 * credit-release sweep's share of a capture (`sweptCents`), nor a capture the
 * club has not kept (`notKept`, `queueReceiptsForUnrecordedCaptures`).
 */
export async function readPrimaryInvoiceGapCash(
  bookingId: string,
  atLink: PrimaryInvoiceFeeAtLink,
  gapCents: number,
  notKept: readonly string[],
) {
  const payment = await prisma.payment.findUnique({
    where: { bookingId },
    select: { source: true, status: true, amountCents: true, refundedAmountCents: true },
  });
  const captures = payment ? await readCapturedStripeCash(bookingId) : [];
  const claimed = new Set([
    ...notKept,
    ...(await readReceiptClaimedIntents(bookingId)),
    ...(await readSupplementaryRecordedIntents(bookingId, captures)),
  ]);
  const recorded = atLink.paymentIntentIdsRecordedAtLink;
  const { leftoverCents, covered } = attributeGapCash({
    captures,
    claimed,
    primaryCashCents: atLink.primaryInvoiceCashCents,
    ...(recorded ? { recordedAtLink: { recorded, partial: atLink.partiallyRecordedCaptureAtLink ?? null } } : {}),
    gapCents,
  });
  const recordPayment = payment?.source === PaymentSource.STRIPE && hasCapturedPayment(payment) && leftoverCents >= gapCents;
  return { recordPayment, coveredCaptures: recordPayment ? covered : [] };
}

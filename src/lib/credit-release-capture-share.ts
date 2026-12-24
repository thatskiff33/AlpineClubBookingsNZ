import "server-only";

import type { Prisma } from "@prisma/client";
import { PaymentStatus, PaymentTransactionKind } from "@prisma/client";

import {
  creditReleaseShareFromPlan,
  ledgerRowsAsCaptured,
  planCreditReleasePayments,
  type AskLedgerRow,
} from "@/lib/credit-release-payment-plan";
import { creditReleaseLinkedCents, readCreditReleasePaymentLinks } from "@/lib/credit-release-payment-link";
import { lateCaptureInvoiceClearedAtCancel } from "@/lib/late-capture-cleared-invoice";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { prisma } from "@/lib/prisma";

/**
 * HOW MUCH OF ONE CARD CAPTURE THE CREDIT-RELEASE SWEEP RECORDS (#4253,
 * `INV-ADDPAY-046`), so the capture's receipt writer records only the rest.
 *
 * Three writers could otherwise record the same card payment: the sweep
 * (`credit-release-xero-payment.ts`), the additional-capture receipt and the
 * #3980 gap invoice, which pays itself from spare captured cash
 * (`additional-capture-recorder.ts`, #4494). All derive the share from the same
 * ledger chain, so they cannot disagree about it and none depends on another
 * having run. `held` means the sweep will not record this capture and an
 * officer has been told: the receipt stands down too, and the gap invoice treats
 * all of it as taken, rather than record a payment that may include money
 * nobody has worked out.
 */
export type CreditReleaseCaptureShare = { ownCents: number; held: boolean };

export async function readCreditReleaseCaptureShare(
  paymentIntentId: string,
  store: Pick<Prisma.TransactionClient, "paymentTransaction"> = prisma,
): Promise<CreditReleaseCaptureShare> {
  return creditReleaseShareFromPlan(planCreditReleasePayments(await readAskLedger(paymentIntentId, store)), paymentIntentId);
}

/**
 * #4380 (`INV-PAY-110`): the share AS THE CAPTURE LANDED, whatever was refunded
 * since. A refund turns the capture's row REFUNDED or PARTIALLY_REFUNDED, and
 * the plan above then drops or holds it; the capture's own receipt was planned
 * net of the share before that. So the reader sizing that receipt for a refund
 * note asks this, never the live share, which reads nothing once the refund it
 * is sizing has landed.
 */
export async function readCreditReleaseCaptureShareAsCaptured(
  paymentIntentId: string,
  store: Pick<Prisma.TransactionClient, "paymentTransaction"> = prisma,
): Promise<CreditReleaseCaptureShare> {
  const rows = await readAskLedger(paymentIntentId, store);
  return creditReleaseShareFromPlan(planCreditReleasePayments(ledgerRowsAsCaptured(rows, new Set([paymentIntentId]))), paymentIntentId);
}

/** What the late-capture reading below reads: the ledger, the approval task, its clearing note and its refund's close. */
export type CreditReleaseSweptShareStore = Pick<
  Prisma.TransactionClient,
  "paymentTransaction" | "manualRefundTask" | "xeroSyncOperation" | "paymentRecoveryOperation" | "cardRefundDashboardAnswer"
>;

/** The share as swept also reads the sweep's links for a capture on a cleared invoice. */
export type CreditReleaseAsSweptStore = CreditReleaseSweptShareStore & Pick<Prisma.TransactionClient, "xeroObjectLink">;

/**
 * #4380 (`INV-ADDPAY-046`, `INV-PAY-110`; `INV-SSOT`): HOW THE SWEEP READS A
 * LATE CAPTURE'S SHARE. The one rule the sweep's plan
 * (`recordCreditReleasePayments`) and the keep's readers
 * (`readCreditReleaseCaptureShareAsSwept`) both apply, so they never disagree
 * about who records it:
 *
 * - `cleared-at-cancel`: the cancel's clearing note took the booking invoice
 *   to nothing owed (`lateCaptureInvoiceClearedAtCancel`). The sweep records
 *   nothing more; the capture's own kept-capture invoice
 *   (`KEPT_LATE_CAPTURE_INVOICE`, which `keptChangeCaptureRoute` gives a
 *   released-credit capture there) records the rest of it, beyond what the
 *   sweep's links already record.
 * - `as-captured`: refunded since it landed, in part or whole, but Xero
 *   still owes its receipt (`lateCaptureReceiptOwed`: kept, or its approved
 *   refund closed as paid another way). The share is read as the capture
 *   landed (`ledgerRowsAsCaptured`), so the refund never drops it.
 * - `live`: anything else, the ledger as it stands.
 *
 * `captureStatus` is the capture row's status, as the caller already read it.
 */
export type CreditReleaseLateCaptureReading = "cleared-at-cancel" | "as-captured" | "live";

export async function readCreditReleaseLateCaptureReading(
  paymentIntentId: string,
  captureStatus: PaymentStatus | null,
  store: CreditReleaseSweptShareStore = prisma,
): Promise<CreditReleaseLateCaptureReading> {
  if (await lateCaptureInvoiceClearedAtCancel(paymentIntentId, store)) return "cleared-at-cancel";
  if (captureStatus !== PaymentStatus.REFUNDED && captureStatus !== PaymentStatus.PARTIALLY_REFUNDED) return "live";
  // Imported here: that module reaches the outbox through the paid-another-way reads.
  const { lateCaptureReceiptOwed } = await import("@/lib/kept-late-capture-change-receipt");
  return (await lateCaptureReceiptOwed(store, paymentIntentId)) ? "as-captured" : "live";
}

/**
 * #4380: the capture's share AS THE SWEEP RECORDS IT
 * ({@link readCreditReleaseLateCaptureReading}): where the cancel cleared the
 * booking invoice, only what the sweep's active links already record (an
 * older release, or a sweep that ran before the clearing note reached Xero),
 * a link with no figure read as all of the capture so nothing is billed twice
 * (as `gapPaymentOverlapsCreditRelease` reads it), never more than the
 * capture; as captured where a refund since still owes the receipt; else the
 * live share. Read by the recorder
 * (`readCaptureRecorder`) and the keep's figure for a booking with no primary
 * id (`readKeptCaptureRecordedElsewhere`). The #3980 gap invoice's cash keeps
 * the live share: no gap invoice is raised on a cancelled booking
 * (`INV-PAY-144`).
 */
export async function readCreditReleaseCaptureShareAsSwept(
  paymentIntentId: string,
  store: CreditReleaseAsSweptStore = prisma,
): Promise<CreditReleaseCaptureShare> {
  const capture = await store.paymentTransaction.findUnique({
    where: { stripePaymentIntentId: paymentIntentId },
    select: { status: true, amountCents: true },
  });
  const reading = await readCreditReleaseLateCaptureReading(paymentIntentId, capture?.status ?? null, store);
  if (reading === "cleared-at-cancel") {
    const grossCents = Math.max(0, capture?.amountCents ?? 0);
    const linkedCents = creditReleaseLinkedCents(await readCreditReleasePaymentLinks(paymentIntentId, store), grossCents);
    return { ownCents: Math.min(grossCents, linkedCents), held: false };
  }
  if (reading === "as-captured") return readCreditReleaseCaptureShareAsCaptured(paymentIntentId, store);
  return readCreditReleaseCaptureShare(paymentIntentId, store);
}

/** The payment's ADDITIONAL rows, oldest first: the chain both shares fold. None for an unknown intent. */
async function readAskLedger(
  paymentIntentId: string,
  store: Pick<Prisma.TransactionClient, "paymentTransaction">,
): Promise<AskLedgerRow[]> {
  const capture = await store.paymentTransaction.findUnique({
    where: { stripePaymentIntentId: paymentIntentId },
    select: { paymentId: true },
  });
  if (!capture) return [];
  const rows = await store.paymentTransaction.findMany({
    where: { paymentId: capture.paymentId, kind: PaymentTransactionKind.ADDITIONAL },
    orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
    select: {
      id: true,
      source: true,
      status: true,
      reason: true,
      amountCents: true,
      carriedAskCents: true,
      withdrawnAt: true,
      stripePaymentIntentId: true,
    },
  });
  return rows as AskLedgerRow[];
}

/**
 * #4494 (`INV-SSOT`): the cents of a capture's NET cash that are the sweep's, so
 * the gap invoice never pays itself from them: all of it where the sweep holds
 * the capture, else its own share, never more than the capture holds.
 */
export function creditReleaseSweptCents(share: CreditReleaseCaptureShare, netCents: number): number {
  const net = Math.max(0, netCents);
  return share.held ? net : Math.min(Math.max(0, share.ownCents), net);
}

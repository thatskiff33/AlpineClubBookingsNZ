import type { Prisma } from "@prisma/client";

import { paymentShowsCaptureEvidence } from "@/lib/booking-payment-state";
import { paidByOrganiserCard } from "@/lib/group-organiser-paid";
import { CAPTURED_TRANSACTION_STATUS_LIST } from "@/lib/payment-transaction-status";
import { prisma } from "@/lib/prisma";

// The capture-evidence gates the cancellation door and the cancel preview
// share, so the preview can never contradict the executed outcome. #4927 moved
// them out of `booking-cancel.ts` unchanged; the preview no longer imports the
// whole cancellation door to ask them.

// #1491: paid-cancel-path eligibility, shared with the cancel-preview route
// so the preview can never contradict the executed money outcome. A
// PARTIALLY_REFUNDED payment is eligible only on LEDGER evidence (a captured
// transaction row) — never the mirror fallback below — because the paid
// path's refund executors allocate against ledger rows, and a part-refunded
// mirror-only payment has none to plan from (card method). Mirror-only rows
// stay in the preserve branch (#1473), which gives nothing back; the credit
// method could now record a missing row first (`INV-PAY-171`), but this gate
// is unchanged by #5661.
//
// #3653 (`INV-PAY-114`): it takes the BOOKING, not the payment, because one
// population's captured value lives in no transaction row. A joiner's booking
// the organiser paid for by card has a mirror the settle path wrote from the
// group's combined payment, and the organiser child refund executor writes its
// refunds straight onto that mirror. After a reduction it is
// PARTIALLY_REFUNDED with no ledger row at all, and the remaining money is
// real: it sits in the organiser's payment. Such a child is captured for this
// gate; the paid path then refunds through `organiserChildCancelBasis`, which
// sizes from the organiser's payment and plans nothing when it holds nothing.
export async function paymentEligibleForPaidCancelPath(
  booking: {
    organiserSettled: boolean;
    parentBookingId: string | null;
    payment: { id: string; status: string; source: string; refundedAmountCents: number } | null | undefined;
  },
  db: Prisma.TransactionClient | typeof prisma = prisma
) {
  const payment = booking.payment;
  if (!payment) {
    return false;
  }
  if (payment.status === "SUCCEEDED") {
    return true;
  }
  if (payment.status !== "PARTIALLY_REFUNDED") {
    return false;
  }
  if (paidByOrganiserCard({ ...booking, payment })) {
    return true;
  }
  const capturedTransaction = await db.paymentTransaction.findFirst({
    where: {
      paymentId: payment.id,
      status: {
        in: [...CAPTURED_TRANSACTION_STATUS_LIST],
      },
    },
    select: { id: true },
  });
  // The one capture-evidence entry point, less the pre-ledger STRIPE mirror this gate never trusts. #3949 H1: it reads an
  // IB organiser child's mirror (PARTIALLY_REFUNDED by a paid-back hand-back, no ledger row) as captured, never FAILED.
  return paymentShowsCaptureEvidence(payment, Boolean(capturedTransaction), booking, { preLedgerStripeMirror: false });
}

// #1473/#1491: capture evidence for cancel-time decisions, QUERIED from the
// ledger on `db` (`paymentHasCaptureEvidence` in payment-capture-evidence.ts
// answers synchronously from loaded rows). Ledger truth first, because the
// aggregate mirror lies both ways (the invoice-side fold on never-captured IB
// payments; the pre-#1473 cancel flow flattening captured statuses to FAILED),
// then the pre-ledger STRIPE mirror; the combination is `paymentShowsCaptureEvidence`.
export async function queryPaymentCaptureEvidence(
  booking: {
    organiserSettled: boolean;
    parentBookingId: string | null;
    payment: { id: string; source: string; status: string; refundedAmountCents: number };
  },
  db: Prisma.TransactionClient | typeof prisma = prisma
) {
  const { payment } = booking;
  const capturedTransaction = await db.paymentTransaction.findFirst({
    where: {
      paymentId: payment.id,
      status: {
        in: [...CAPTURED_TRANSACTION_STATUS_LIST],
      },
    },
    select: { id: true },
  });
  return paymentShowsCaptureEvidence(payment, Boolean(capturedTransaction), booking); // #3949: an IB organiser child's mirror counts
}

/**
 * The cancel's rule for the payment of a booking it has just claimed: one that captured
 * nothing reads FAILED from then on, and one that captured money keeps its status, which is
 * money truth (#1473). Shared by the ordinary cancel (`booking-cancel.ts`) and the full-lodge
 * one (`hold-lodge-full-cancel.ts`, ALP-1442). `captured` is what the caller read with
 * `queryPaymentCaptureEvidence` while it holds the Payment row.
 */
export async function failNeverCapturedPayment(
  tx: Prisma.TransactionClient,
  paymentId: string,
  captured: boolean,
): Promise<void> {
  if (captured) return;
  await tx.payment.update({ where: { id: paymentId }, data: { status: "FAILED" } });
}

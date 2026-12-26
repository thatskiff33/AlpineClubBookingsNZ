/**
 * The Xero invoice of a card request the recovery worker had to mint again
 * (`payment-recovery.ts`), moved out of that file for its size (ALP-1154): the
 * raise, unchanged, and the officer's record where it was not queued.
 */
import type { PaymentStatus } from "@prisma/client";

import logger from "@/lib/logger";
import { recordReissuedAskInvoiceNotQueued } from "@/lib/reissued-ask-invoice-shortfall";
import type { XeroSupplementaryInvoiceEnqueueOutcome } from "@/lib/xero-supplementary-invoice-statuses";

/**
 * WHAT THE DEFERRED SUPPLEMENTARY INVOICE ATTEMPT DID (#3181).
 *
 * Three answers rather than a nullable outcome, because the caller has to tell
 * "the enqueue answered" from "there was nothing to ask" from "the ask failed" -
 * and on the review fork those three lead to three different records.
 */
type DeferredSupplementaryInvoiceAttempt =
  | { status: "queued"; outcome: XeroSupplementaryInvoiceEnqueueOutcome }
  | { status: "not-recorded" }
  | { status: "failed" };

interface RecoveredIntentInvoice {
  operationId: string;
  bookingId: string;
  bookingModificationId: string;
  paymentIntentId: string;
  priceDiffCents: number;
  changeFeeCents: number;
  hadIssuedXeroInvoice: boolean | null;
  originalPaymentStatus: PaymentStatus | string | null;
}

/**
 * RAISE THE SUPPLEMENTARY INVOICE THE EDIT PATH DEFERRED, now that the intent it
 * was waiting for exists (#3181, epic #2797).
 *
 * The defect this closes is one assumption held in two halves. The inline edit
 * path SKIPS the supplementary invoice when an additional Stripe payment is
 * required and its intent could not be minted - correctly, because there is
 * nothing to invoice against - and defers to "the intent's recovery replay". The
 * replay, until now, only ever ATTACHED a recovered intent to an operation
 * already waiting for one, and there was no such operation precisely because the
 * inline attempt had skipped it. The member got a collectable payment request and
 * the club's accounts got no record of the charge.
 *
 * BOTH FORKS OF THE REPLAY NEED THIS, which is why it is a function rather than
 * two spellings. The processor below splits on the recovery key: an ordinary
 * booking edit bills the `BookingModification`'s own signed components, and a
 * completed edit-financial-review charge bills the combined total re-derived from
 * its settled shares. Everything after "which figure" is identical.
 *
 * `hadIssuedXeroInvoice` IS THE EDIT'S ANSWER, READ BACK - NEVER THIS MOMENT'S.
 * The two differ, and the difference double-bills. A booking whose primary Xero
 * invoice had not been minted when the edit committed has NOTHING to supplement,
 * so the edit queued nothing; the primary invoice, minted later by its own
 * outbox operation from the booking's CURRENT state, then bills the edit itself.
 * A replay re-reading `payment.xeroInvoiceId` hours later would find it set,
 * classify a supplementary invoice, and raise a second ask for money the primary
 * invoice already carries. So the value is frozen on the recovery row at enqueue
 * time and read back here - which is also what makes the convergence claim below
 * true rather than merely asserted.
 *
 * `null` means the row predates that column: not recorded, therefore not
 * answerable, therefore NOT RAISED. The asymmetry is the argument - an invoice
 * this pass fails to raise is surfaced by the booking-vs-Xero repair pass as a
 * `MISSING_SUPPLEMENTARY_INVOICE`, while a duplicate invoice it raises in error
 * is surfaced by nobody and lands on the member. Since #3199 that finding is the
 * critical, one-click kind only where that pass can establish from the Xero
 * operation history that the primary invoice went out FIRST; where it cannot, it
 * still names the booking, at `manual_review` and without an action. Surfaced
 * either way, which is all this asymmetry rests on.
 *
 * BEST-EFFORT, AND NOT A RETRY, which is the one thing here that is not obvious.
 * Throwing would hand the row to `failPaymentRecoveryOperation` and buy a retry -
 * except that on the ordinary fork the retry used not to work: the replay has
 * by then written this edit's `ADDITIONAL` PaymentTransaction, and before #4442
 * a second pass read that row as a later edit's supersession and completed
 * having done nothing at all. A retry now recognises its own row and resumes
 * these steps (`findOwnRecoveryRow`, #4015), but a throw would still mark the
 * recovery FAILED for a failure this function already records and alerts, so
 * it stays best-effort.
 *
 * The failure is therefore recorded rather than retried, and it is recoverable
 * where it lands: the booking-vs-Xero repair pass classifies a positive-net
 * modification with a primary invoice and no supplementary invoice as a finding
 * and offers `QUEUE_SUPPLEMENTARY_INVOICE`, built from the same two components
 * this function passes. The log line names the anchor an operator needs to run
 * it. THAT ARGUMENT COVERS THE ORDINARY FORK ONLY - a parked review charge's
 * `BookingModification` can carry a zero net, which the repair pass's
 * `netAmountCents > 0` gate never looks at - so the review fork writes its own
 * durable record and does not rely on this one.
 */
export async function raiseDeferredSupplementaryInvoiceForRecoveredIntent(params: RecoveredIntentInvoice): Promise<DeferredSupplementaryInvoiceAttempt> {
  if (params.hadIssuedXeroInvoice === null) {
    logger.warn(
      {
        operationId: params.operationId,
        bookingId: params.bookingId,
        bookingModificationId: params.bookingModificationId,
        paymentIntentId: params.paymentIntentId,
      },
      "Recovered additional payment carries no record of whether its edit had an issued Xero invoice - no supplementary invoice was raised, and the booking-vs-Xero repair pass can queue it for this booking modification",
    );
    return { status: "not-recorded" };
  }
  try {
    // Dynamic import: keeps the Xero outbox's provider-client import graph out of
    // every module that imports this worker, exactly as the two dynamic imports
    // below it do for their own modules.
    //
    // INSIDE the try, and that is load-bearing rather than tidy (#3181 fix
    // round). A module that fails to load throws exactly like a call that fails,
    // and this function's whole contract is that it does not throw - the docblock
    // above argues at length that a throw from here cannot retry, because the
    // ordinary fork's replay has already written its ADDITIONAL transaction (a
    // retry now resumes from it rather than reading it as a supersession, #4442,
    // but a throw still marks the recovery FAILED for a failure recorded here).
    // An `await import` sitting outside the catch is precisely the throw that
    // argument does not cover.
    const { completeDeferredXeroSupplementaryInvoice } = await import(
      "@/lib/xero-booking-edit-settlement"
    );
    const outcome = await completeDeferredXeroSupplementaryInvoice({
      bookingId: params.bookingId,
      bookingModificationId: params.bookingModificationId,
      paymentIntentId: params.paymentIntentId,
      priceDiffCents: params.priceDiffCents,
      changeFeeCents: params.changeFeeCents,
      hasIssuedXeroInvoice: params.hadIssuedXeroInvoice,
      originalPaymentStatus: params.originalPaymentStatus,
    });
    return { status: "queued", outcome };
  } catch (err) {
    logger.error(
      {
        err,
        operationId: params.operationId,
        bookingId: params.bookingId,
        bookingModificationId: params.bookingModificationId,
        paymentIntentId: params.paymentIntentId,
        priceDiffCents: params.priceDiffCents,
        changeFeeCents: params.changeFeeCents,
      },
      "Failed to queue the Xero supplementary invoice a recovered additional payment was deferring - the booking-vs-Xero repair pass can queue it for this booking modification",
    );
    return { status: "failed" };
  }
}

/**
 * The ordinary booking edit's fork: raises it, and tells an officer where another
 * invoice for the same change stands in the way, because nothing else lists that
 * money (ALP-1154). Never throws, as the raise does not. The review charge's fork
 * keeps its own record.
 */
export async function raiseRecoveredBookingChangeInvoice(params: RecoveredIntentInvoice): Promise<void> {
  const attempt = await raiseDeferredSupplementaryInvoiceForRecoveredIntent(params);
  if (attempt.status !== "queued") return;
  const { operationId, bookingId, bookingModificationId, paymentIntentId, priceDiffCents, changeFeeCents } = params;
  try {
    await recordReissuedAskInvoiceNotQueued({
      kind: "booking-change-added",
      outcome: attempt.outcome,
      bookingId,
      bookingModificationId,
      paymentIntentId,
      invoiceCents: priceDiffCents + changeFeeCents,
    });
  } catch (err) {
    logger.error({ err, operationId, bookingModificationId }, "Failed to record that a recovered additional payment's Xero invoice was not queued (ALP-1154)");
  }
}

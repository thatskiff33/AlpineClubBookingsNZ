import type { GroupCardRefundXeroQueued } from "@/lib/card-refund-group-paid-another-way-xero";
import type { PaidAnotherWayXeroPromise, PaidAnotherWayXeroQueued } from "@/lib/card-refund-paid-another-way-xero";
import { paidAnotherWayReceiptRetryInstruction } from "@/lib/paid-another-way-receipt-retry-wording";

/**
 * #3372 / #3924: the Xero words of the stuck-states "Paid another way" dialog
 * (`DeadCardRefundsPanel`) - its promise before the close, and the message
 * after it. Pure and client-safe; the panel's tests pin every sentence.
 */

/**
 * What the dialog says, before the close, about Xero (#3924 rounds 5 to 7).
 * `bankNoteWording` is the bank-transfer note's own wording, from the one home
 * of refund-note words (`describeRefundMethod("internet-banking")`, passed by
 * the server page so this client file does not bundle that module).
 */
export function xeroRefundNotePromise(
  xeroRefundNote: PaidAnotherWayXeroPromise,
  bankNoteWording: string,
  /** #4369: what a card refund note still covers, formatted (`cardNoteCoversCents`). */
  cardNoteCovers = "",
): string {
  if (xeroRefundNote === "all-joiners" || xeroRefundNote === "some-joiners") {
    const share = `Each joiner with a Xero invoice gets a refund credit note for their share, worded "${bankNoteWording}".`;
    return xeroRefundNote === "all-joiners" ? share : `${share} Some joiners have no Xero invoice; no note is queued for them.`;
  }
  if (xeroRefundNote === "now") {
    return `Closing this queues a Xero refund credit note for the amount, worded "${bankNoteWording}". If an invoice already records the payment, the note credits that invoice.`;
  }
  // #4104: a refund Stripe failed later - its card note, raised while it counted, is in Xero.
  // Delta review (D4): said for a close of any amount, in full or in part.
  if (xeroRefundNote === "covered-by-card-note") {
    return `Closing this queues two Xero documents: an invoice for ${cardNoteCovers} recording the failed card refund's money back in the Stripe account, and a Xero refund credit note for the full amount you pay back, worded "${bankNoteWording}". If you pay back less than ${cardNoteCovers}, Xero's note credits more than went back: the Xero reconciliation report lists the difference as refund coverage above the refunded total, for you to correct in Xero.`;
  }
  if (xeroRefundNote === "after-receipt") {
    return `Xero has no record of this late card charge yet. Closing it records the charge in Xero as a payment received into the Stripe account, then queues a Xero refund credit note for the amount, worded "${bankNoteWording}", against it.`;
  }
  if (xeroRefundNote === "after-receipt-on-its-way") {
    return `This late card charge's invoice is on its way to Xero but is not there yet. Once it is, a Xero refund credit note for the amount, worded "${bankNoteWording}", is queued against it.`;
  }
  // Round 9: nothing sends these until an officer retries them, so the dialog
  // never says they are on their way.
  if (xeroRefundNote === "after-receipt-failed" || xeroRefundNote === "after-receipt-held-for-officer") {
    const instruction = paidAnotherWayReceiptRetryInstruction(
      xeroRefundNote === "after-receipt-failed" ? "failed" : "held-for-officer",
      `once it is in Xero a Xero refund credit note for the amount, worded "${bankNoteWording}", is queued against it`,
    );
    return `Closing this does not send the late card charge's Xero record. ${instruction}`;
  }
  // #4381 (owner, 28 Nov 2026): the close keeps its waiting key, so a refund
  // recorded by hand would be credited a second time when the note follows.
  if (xeroRefundNote === "after-credit-release") return CREDIT_RELEASE_WAIT_WORDS;
  // Round 7 (UX): an invoice may still be on its way to Xero, so this never
  // says there is none.
  return "No Xero refund credit note is queued: the app has no Xero invoice it can credit for this money yet. Check Xero, and record the refund there by hand if it needs one.";
}

/**
 * #4381: the late card charge paid for released credit, which the
 * credit-release sweep records on the booking's invoice. #4380: the sweep
 * records it once the refund is closed, and the waiting note is queued then,
 * so the treasurer must not record the refund by hand.
 */
const CREDIT_RELEASE_WAIT_WORDS =
  "No Xero refund credit note yet: this late card charge paid for released credit, which the app first records as a payment on the booking's Xero invoice. The note is queued automatically once it has. Do not record this refund by hand in Xero, or it would be credited twice.";

/** What the message after the close says it queued in Xero (`CardRefundPaidAnotherWayResult.xeroQueued`). */
export function xeroQueuedMessage(xeroQueued: PaidAnotherWayXeroQueued | undefined, bankNoteWording: string): string {
  if (xeroQueued === "refund-note") return `Its Xero refund credit note, worded "${bankNoteWording}", is queued.`;
  if (xeroQueued === "receipt-then-refund-note") {
    return `The late card charge is queued to be recorded in Xero as a payment received into the Stripe account; its refund credit note, worded "${bankNoteWording}", follows once it is.`;
  }
  if (xeroQueued === "refund-note-after-receipt") {
    return `Its Xero refund credit note, worded "${bankNoteWording}", follows once the late card charge's invoice reaches Xero.`;
  }
  // Round 9: an officer's retry is still needed; the note follows it.
  if (xeroQueued === "refund-note-after-failed-receipt" || xeroQueued === "receipt-held-for-officer") {
    return paidAnotherWayReceiptRetryInstruction(
      xeroQueued === "refund-note-after-failed-receipt" ? "failed" : "held-for-officer",
      `its refund credit note, worded "${bankNoteWording}", follows`,
    );
  }
  if (xeroQueued === "refund-note-after-credit-release") return CREDIT_RELEASE_WAIT_WORDS;
  if (xeroQueued === "stripe-reversal-and-bank-note") {
    return `An invoice recording the failed card refund's money back in the Stripe account, for the amount its card note covered, is queued, and a Xero refund credit note worded "${bankNoteWording}" is queued for the full amount paid back.`;
  }
  return "No Xero refund credit note was queued: check the refund is recorded in Xero.";
}

/**
 * #5267: what the message after a group card refund's bank close says it
 * queued in Xero - each joiner's own note, worded as any close's - and, for an
 * old whole-group refund where only some joiners got a note, that the rest
 * need checking in Xero.
 */
export function groupXeroQueuedMessage(xeroQueued: GroupCardRefundXeroQueued | undefined, bankNoteWording: string): string {
  if (xeroQueued === "some-refund-notes") {
    return `A Xero refund credit note, worded "${bankNoteWording}", is queued on some joiners' invoices. None was queued for the others, for example because their booking has no Xero invoice: check their refunds are recorded in Xero.`;
  }
  return xeroQueuedMessage(xeroQueued, bankNoteWording);
}

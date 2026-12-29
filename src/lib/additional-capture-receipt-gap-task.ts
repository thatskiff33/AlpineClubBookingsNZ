/**
 * ALP-1257 (`INV-PAY-139`): WHAT A CARD RECEIPT DOES BESIDE A SHORTFALL THAT IS
 * A TREASURER'S TASK, asked by its worker (`additional-capture-xero-receipt.ts`)
 * where the invoices in Xero would leave some of the payment over.
 *
 * HELD WHOLE when, and only when, the app may still bill the shortfall and the
 * payment's change is one its invoice would bill, whichever invoice comes first:
 * a receipt that ends after recording a part is never brought back, so nothing
 * would record its rest. Any other payment is recorded as far as it fits, and
 * is refused only where nothing fits.
 *
 * A refusal here that an officer may answer by hand says how much of the payment
 * other writers count for ({@link recordedElsewhereNote}).
 */
import { clubFormatValues } from "@/lib/club-format-server";
import { formatCents } from "@/lib/utils";
import { appMayStillBillShortfall } from "@/lib/xero-primary-invoice-review-task";

/** "gap-review-task" in the officer's words, for a payment held for the shortfall's invoice. */
export const GAP_TASK_HELD_TEXT =
  "the booking's Xero invoice bills less than the booking is worth, and a Xero Operations task has that shortfall with the treasurer; this payment is for a change in it. This operation recorded nothing, even if part of the payment would fit an invoice in Xero now. If the app queues the shortfall's invoice later, this payment is tried again then, and you are told of any part no invoice can take. Once a person has resolved that task, the app sends no invoice for it: retry this operation, and any part that fits is recorded and you are told of the rest. If you record this payment by hand instead, mark this operation resolved first";
/** The same reason in the words for a task the app sends no invoice for, where nothing fits. The row keeps that reason, so it goes back if the app ever does queue one. */
const GAP_TASK_APP_SENDS_NOTHING_TEXT =
  "no invoice the app knows of has room for it, and the app sends none for the Xero Operations task on this booking's invoice: a person has resolved that task, or the app never sends one for it. Retrying this operation does not help until one of those has room. If an invoice raised by hand should take this payment, mark this operation resolved first, then record the payment on that invoice in Xero";
/** The same reason in the words for a payment that shortfall's invoice would never take, where nothing fits. */
const GAP_TASK_NOT_THIS_CHANGE_TEXT =
  "no invoice the app knows of has room for it. A Xero Operations task has a shortfall on this booking's invoice with the treasurer, but this payment is not known to be for a change in that shortfall, so the app never records it on the shortfall's invoice. Retrying this operation does not help until another invoice has room. If an invoice raised by hand should take this payment, mark this operation resolved first, then record the payment on that invoice in Xero";

/** What other writers count for of a payment, and what is left. */
export type CountedElsewhere = {
  alreadyRecordedCents: number;
  /** Of `alreadyRecordedCents`, the credit-release sweep's share. */
  creditReleaseCents: number;
  /** What no other writer records: all this receipt could ever record. */
  restCents: number;
};

/**
 * For a refusal for want of the shortfall's invoice, whose words let an officer
 * record the payment by hand: what other writers (the primary's payment, a
 * paying invoice, the credit-release sweep) count for of it, so nobody records
 * that part twice. A count is not proof it is in Xero: one may be the failed
 * invoice this very refusal names, so the officer is told to look. The sweep's
 * share is said apart: it has no operation to look for before its first try. The
 * sweep emails an officer about any it cannot record, within about a week, save
 * one whose request is past its 90-day window: hence the two weeks. Nothing where
 * no other writer counts any.
 */
export async function recordedElsewhereNote(input: CountedElsewhere): Promise<{ recordedNote?: string }> {
  if (input.alreadyRecordedCents <= 0) return {};
  const format = await clubFormatValues();
  const rest = formatCents(input.restCents, format);
  const notes: string[] = [];
  if (input.creditReleaseCents > 0) {
    const share = formatCents(input.creditReleaseCents, format);
    notes.push(
      `The app records ${share} of this payment itself, in a scheduled run, and normally emails you separately if it cannot. Do not record that ${share} by hand unless that email asks you to, or two weeks have passed and it is still not in Xero.`,
    );
  }
  const otherCents = input.alreadyRecordedCents - input.creditReleaseCents;
  if (otherCents > 0) {
    const counted = formatCents(otherCents, format);
    notes.push(
      `The app leaves ${counted} of this payment to another Xero invoice, payment or operation, so this is about the other ${rest}. Before you record any of it by hand, look for that ${counted} in Xero: if it is there, or its own operation is still to run or be retried, record no more than ${rest}; if neither, record that ${counted} too.`,
    );
  } else {
    notes.push(`This is about the other ${rest}: record no more than that by hand.`);
  }
  return { recordedNote: notes.join(" ") };
}

/** Why the receipt is refused beside the task, in the officer's words, or null where what fits is recorded. */
export async function gapTaskRefusal(input: {
  reviewOperationId: string | null;
  gapBillsChange: boolean;
  /** The booking's own invoice comes first, and no invoice has room for any of it. */
  nothingFits: boolean;
  counted: CountedElsewhere;
}): Promise<{ text: string; details: Record<string, unknown> } | null> {
  const { reviewOperationId } = input;
  if (!reviewOperationId) return null;
  const mayBill = await appMayStillBillShortfall(reviewOperationId);
  const held = mayBill && input.gapBillsChange;
  if (!held && !input.nothingFits) return null;
  const details = { reviewOperationId, ...(await recordedElsewhereNote(input.counted)) };
  return { text: held ? GAP_TASK_HELD_TEXT : mayBill ? GAP_TASK_NOT_THIS_CHANGE_TEXT : GAP_TASK_APP_SENDS_NOTHING_TEXT, details };
}

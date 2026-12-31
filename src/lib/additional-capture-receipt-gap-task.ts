/**
 * ALP-1257 (`INV-PAY-139`): WHAT A CARD RECEIPT DOES BESIDE A SHORTFALL THAT IS
 * A TREASURER'S TASK, asked by its worker (`additional-capture-xero-receipt.ts`)
 * where the invoices in Xero would leave some of the payment over.
 *
 * HELD WHOLE when, and only when, the app may still bill the shortfall and the
 * payment is for a change its invoice would bill, or carried such a change's
 * unpaid balance (ALP-1328, `INV-PAY-191`), whichever invoice comes first:
 * a receipt that ends after recording a part is never brought back, so nothing
 * would record its rest. Any other payment is recorded as far as it fits, and
 * is refused only where nothing fits.
 *
 * A refusal here that an officer may answer by hand says how much of the payment
 * other writers count for ({@link recordedElsewhereNote}).
 */
import type { AdditionalCaptureReceiptPlan } from "@/lib/additional-capture-receipt-payload";
import { billedCentsOf } from "@/lib/additional-capture-gap-share";
import { clubFormatValues } from "@/lib/club-format-server";
import { prisma } from "@/lib/prisma";
import { supplementaryInvoicesTakenBackFromWhere } from "@/lib/supplementary-invoice-parked-from";
import { formatCents } from "@/lib/utils";
import { readQueuedGapInvoiceCovering } from "@/lib/xero-primary-invoice-gap-anchors";
import { appMayStillBillShortfall } from "@/lib/xero-primary-invoice-review-task";

/** "gap-review-task" in the officer's words, for a payment held for the shortfall's invoice. */
export const GAP_TASK_HELD_TEXT =
  "the booking's Xero invoice bills less than the booking is worth, and a Xero Operations task has that shortfall with the treasurer; this payment is for a change in it, or carries the unpaid balance of one. This operation recorded nothing, even if part of the payment would fit an invoice in Xero now. If the app queues the shortfall's invoice later, this payment is tried again then, and you are told of any part no invoice can take. Once a person has resolved that task, the app sends no invoice for it: retry this operation, and any part that fits is recorded and you are told of the rest. If you record this payment by hand instead, mark this operation resolved first";
/** The same reason in the words for a task the app sends no invoice for, where nothing fits. The row keeps that reason, so it goes back if the app ever does queue one. */
const GAP_TASK_APP_SENDS_NOTHING_TEXT =
  "no invoice the app knows of has room for it, and the app sends none for the Xero Operations task on this booking's invoice: a person has resolved that task, or the app never sends one for it. Retrying this operation does not help until one of those has room. If an invoice raised by hand should take this payment, mark this operation resolved first, then record the payment on that invoice in Xero";
/** The same reason in the words for a payment naming no change, which that shortfall's invoice may take, where nothing fits now. */
const GAP_TASK_UNNAMED_TEXT =
  "no invoice the app knows of has room for it. A Xero Operations task has a shortfall on this booking's invoice with the treasurer, and this payment names no booking change, so it may be for that shortfall. If the app queues the shortfall's invoice later, this payment is tried again then, and you are told of any part no invoice can take. If you record this payment by hand instead, mark this operation resolved first";
/** The same reason in the words for a payment that shortfall's invoice would never take, where nothing fits. */
const GAP_TASK_NOT_THIS_CHANGE_TEXT =
  "no invoice the app knows of has room for it. A Xero Operations task has a shortfall on this booking's invoice with the treasurer, but this payment is not known to be for a change in that shortfall, so the app never records it on the shortfall's invoice. Retrying this operation does not help until another invoice has room. If an invoice raised by hand should take this payment, mark this operation resolved first, then record the payment on that invoice in Xero";

/** ALP-1328 (`INV-PAY-191`): where whose money it is cannot be told. */
export const DISPUTED_MONEY_NOTE =
  "Another change's Xero invoice on this booking, not linked to this payment, is unpaid or still to be sent, or was withdrawn before it was sent, and some of this payment may be for it. To avoid recording it twice, check the other invoice before you record anything by hand.";

/**
 * ALP-1328 (`INV-PAY-191`): MAY THE SHORTFALL'S MISSING INVOICE STILL REACH XERO
 * by itself or its Retry? Not one voided there (its link is inactive), and not
 * one an officer answered, on its own row or its Retry's: a payment held for
 * either would be refused on every Retry.
 */
export async function gapInvoiceMayStillCome(gap: { anchorIds: readonly string[]; link: { active: boolean } | null } | null): Promise<boolean> {
  return gap !== null && !gap.link && (await readQueuedGapInvoiceCovering(gap.anchorIds, 0)) !== null;
}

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

/**
 * ALP-1370: of `restCents` an officer is asked to answer, what the separate
 * "paid twice" email (`alertTakenBackInvoicesPaidAgain`) already asks about, so
 * nobody refunds or records it a second time. An invoice whose amount cannot be
 * read names no figure, only the doubt. Null where that email has none of it.
 */
export async function paidTwiceNote(paymentIntentId: string, restCents: number): Promise<string | null> {
  if (restCents <= 0) return null;
  const takenBack = await prisma.xeroSyncOperation.findMany({ where: supplementaryInvoicesTakenBackFromWhere(paymentIntentId), select: { requestPayload: true } });
  if (takenBack.length === 0) return null;
  const format = await clubFormatValues();
  const rest = formatCents(restCents, format);
  const billed = takenBack.map((row) => billedCentsOf(row.requestPayload));
  const email = "as in the separate email saying a booking change was paid twice by card. Refund, credit or record it once, not once for each email.";
  if (billed.some((cents) => cents == null)) return `Some of the ${rest} still to record may be the same money ${email}`;
  const sameCents = Math.min(billed.reduce<number>((sum, cents) => sum + (cents ?? 0), 0), restCents);
  if (sameCents <= 0) return null;
  return `Of the ${rest} still to record, ${formatCents(sameCents, format)} is the same money ${email}`;
}

/** ALP-1370: the payment's own figures, for a refusal that could not read what another invoice records of it. */
export async function captureFiguresNote(capture: { amountCents: number; carriedAskCents: number }): Promise<{ recordedNote: string }> {
  const format = await clubFormatValues();
  return { recordedNote: `The card payment was ${formatCents(capture.amountCents, format)}, including ${formatCents(capture.carriedAskCents, format)} carried from earlier requests.` };
}

/** ALP-1328: a stored plan refused with "record it by hand" also says how much of the capture it left to other writers. */
export async function withStoredPlanNote(paymentTransactionId: string, plan: AdditionalCaptureReceiptPlan, details: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const capture = await prisma.paymentTransaction.findUnique({ where: { id: paymentTransactionId }, select: { amountCents: true, stripePaymentIntentId: true } });
  const recordedLegCents = typeof details.recordedLegCents === "number" ? details.recordedLegCents : 0;
  const restCents = plan.capturedCents - recordedLegCents;
  const { recordedNote } = await recordedElsewhereNote({
    alreadyRecordedCents: (capture?.amountCents ?? plan.capturedCents) - plan.capturedCents,
    creditReleaseCents: plan.creditReleaseCents ?? 0,
    restCents,
  });
  const paidTwice = capture?.stripePaymentIntentId ? await paidTwiceNote(capture.stripePaymentIntentId, restCents) : null;
  return { ...details, recordedNote: [details.recordedNote, recordedNote, paidTwice].filter(Boolean).join(" ") };
}

/** Why the receipt is refused beside the task, in the officer's words, or null where what fits is recorded. */
export async function gapTaskRefusal(input: {
  reviewOperationId: string | null;
  /** The payment is for one of the shortfall's changes, or carried their money. */
  heldForGap: boolean;
  /** The shortfall's invoice could take some of it, once queued. */
  gapMayTake: boolean;
  /** The booking's own invoice comes first, and no invoice has room for any of it. */
  nothingFits: boolean;
}): Promise<{ text: string; details: Record<string, unknown> } | null> {
  const { reviewOperationId } = input;
  if (!reviewOperationId) return null;
  const mayBill = await appMayStillBillShortfall(reviewOperationId);
  const held = mayBill && input.heldForGap;
  if (!held && !input.nothingFits) return null;
  const details = { reviewOperationId };
  if (held) return { text: GAP_TASK_HELD_TEXT, details };
  if (!mayBill) return { text: GAP_TASK_APP_SENDS_NOTHING_TEXT, details };
  return { text: input.gapMayTake ? GAP_TASK_UNNAMED_TEXT : GAP_TASK_NOT_THIS_CHANGE_TEXT, details };
}

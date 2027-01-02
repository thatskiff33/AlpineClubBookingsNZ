/**
 * ALP-1198 (`INV-INT-058`): HOW AN OFFICER SETTLES A CREATE XERO NEVER ANSWERED,
 * for each kind of row. The Xero screens say it, and the resolve and retry routes
 * hold to it, so nobody is told to press what the app then refuses. Pure, and safe
 * in the browser: it reads only what an operation row on screen already shows.
 */

import { XERO_REQUEUE_OPERATION_TYPE } from "@/lib/xero-hardening-shared";
import type { ResolveInvoiceAsk } from "@/lib/xero-resolve-invoice-copy";

/** The fields of an operation row the steps depend on. */
export interface UnansweredCreateRow {
  entityType: string;
  operationType: string;
  localModel: string | null;
  /** False once an officer marked the row non-replayable: nothing sends it again. Always false on a Retry's own row (REQUEUE). */
  replayable?: boolean;
  /** Retry is offered on the row (`getXeroOperationRetryMeta`). */
  supported?: boolean;
  /** Resolve asks for the credit note's number (`resolveCreditNotePrompt`). */
  resolveAsksCreditNoteNumber?: boolean;
  /** Which invoice Resolve asks about (`resolveInvoicePrompt`). */
  resolveInvoiceAsk?: ResolveInvoiceAsk | null;
  /** Xero may have what an earlier send of this row made, whatever its latest error says (`createMayBeInXero`, asked by the server). */
  mayBeInXero?: boolean;
  /** Why Resolve would be refused, which says what to do instead. */
  resolveRefusal?: string | null;
}

/** A card capture's own payment row: its receipt, which has a Retry, or the credit-release sweep's, which has none. */
const CARD_CAPTURE_LOCAL_MODEL = "PaymentTransaction";

/** Rows whose Retry looks in Xero for what the earlier send made, and makes nothing twice. */
const RETRY_LOOKS_FIRST_LOCAL_MODELS: readonly (string | null)[] = [
  "MembershipSubscriptionCharge",
  "MemberSubscriptionAgeUpAdjustment",
  CARD_CAPTURE_LOCAL_MODEL,
  "StripeXeroPosting",
];

/** Xero answers a repeated request with its first answer for about 6 minutes. A group's invoice voided inside that time would be handed back, so its Retry waits this long. */
export const GROUP_INVOICE_RETRY_AFTER_MINUTES = 10;

/** Why nobody retries without looking first. The one place that tells an officer how long Xero remembers. */
export const KEY_LASTS = "Xero ignores a repeat of a request for only about 6 minutes, so do not retry without checking.";

/** The words that open what the app itself says of a booking's invoice on an unanswered row, so the screens show that message whole. */
export const BOOKING_INVOICE_OWN_WORDS = {
  notRecorded: "is in Xero for this booking, but the app could not record it",
  cancelled: "Nothing is owed on this cancelled booking, but its invoice may be in Xero",
} as const;

/** After an invoice the app was told of was voided or deleted in Xero. */
export const VOIDED_INVOICE_RETRY_STEP = `Press Retry in background at least ${GROUP_INVOICE_RETRY_AFTER_MINUTES} minutes after it failed: the app then makes a new one, if one is still needed.`;

/** What settles a group's combined invoice: one that is there is voided, never kept, because the app holds no record to match a payment to. */
export const GROUP_INVOICE_EXIT =
  `If the invoice is there, void it: the app has no record of it and never sent it to the organiser. If it carries a payment, move that payment first. Then, whether it was there or not, press Retry in background, at least ${GROUP_INVOICE_RETRY_AFTER_MINUTES} minutes after it failed. The app then raises the invoice the group needs now, if it still needs one.`;

export const GROUP_INVOICE_RESOLVE_REFUSAL = `Xero never answered for this group invoice, so it cannot be marked resolved: the app could not match the organiser's payment to it, and a newer invoice for the group could be asked for as well. Check Xero. ${GROUP_INVOICE_EXIT}`;

/** An entrance fee's or subscription's invoice, whose exit is never Resolve: its Retry finds what Xero made. */
export const isMemberInvoiceCreate = (row: UnansweredCreateRow): boolean =>
  row.entityType === "INVOICE" && row.operationType === "CREATE" && (row.localModel === "Member" || row.localModel === "MembershipSubscriptionCharge");

export const MEMBER_INVOICE_RESOLVE_REFUSAL =
  "Xero never answered for this invoice, so it cannot be marked resolved: the app would not know which invoice is the member's, and could not match their payment to it. Press Retry in background instead. The app looks in Xero first, and makes nothing twice.";

/** An age-group change's credit is finished only by its worker: a mark would leave the member's credit unsettled for good. */
export const AGE_UP_CREDIT_RESOLVE_REFUSAL =
  "Xero never answered for this age-group change credit, so it cannot be marked resolved: the member's credit would never be finished. Press Retry in background instead. The app looks in Xero first, and makes nothing twice.";

/** A group's combined invoice, whose exit is never Resolve. */
export function isGroupInvoiceCreate(row: UnansweredCreateRow): boolean {
  return row.entityType === "INVOICE" && row.operationType === "CREATE" && row.localModel === "GroupBookingSettlement";
}

/** Operations that make something new in Xero. Repeating an update, a void or a removal makes nothing. */
export const CREATING_OPERATION_TYPES: readonly string[] = ["CREATE", "ALLOCATE"];

const REPEAT_IS_SAFE = "Press Retry in background. This changes something already in Xero, so doing it again makes nothing twice.";
const RETRY_ROW = "Nothing to do on this row: it only records a Retry. Find the latest operation for the same record that says Xero did not answer, or that the app lost track of, and follow the steps on that one. If there is none, follow the steps on the operation it was retrying.";
/** ALP-1270: the credit-release sweep's payment is no part of a larger job, and is never sent again. Its daily alert says the same. */
const CREDIT_RELEASE_PAYMENT_STEPS = "The app never sends this card payment again. Check the booking's invoice in Xero, and record the payment there by hand if it is missing. Then use “Resolve (fixed in Xero)” on this row.";
const NOT_SENT_AGAIN = "This operation is marked non-replayable, so the app never sends it again. Check Xero for what it was to make, and finish it there by hand if it is still needed. Then use “Resolve (fixed in Xero)”.";

/** What to do about a write Xero never answered, or null where the general steps hold. */
export function unansweredCreateSteps(row: UnansweredCreateRow): string | null {
  // Before the non-replayable steps: what a Retry sent is still its original's to settle, never to be made by hand as well.
  if (row.operationType === XERO_REQUEUE_OPERATION_TYPE) return RETRY_ROW;
  if (row.replayable === false) return NOT_SENT_AGAIN;
  if (!CREATING_OPERATION_TYPES.includes(row.operationType)) return row.supported === false ? null : REPEAT_IS_SAFE;
  if (isGroupInvoiceCreate(row)) return `Check Xero for the invoice. ${GROUP_INVOICE_EXIT} Do not use “Resolve (fixed in Xero)”.`;
  if (row.entityType === "PAYMENT" && row.supported === false) {
    if (row.localModel === CARD_CAPTURE_LOCAL_MODEL) return CREDIT_RELEASE_PAYMENT_STEPS;
    return `This is one part of a larger job. Check the invoice in Xero for the payment. If it is there, use “Resolve (fixed in Xero)” on this row and on that job; if not, press Retry in background on that job. ${KEY_LASTS}`;
  }
  if (row.entityType === "ALLOCATION") {
    return row.supported === false
      ? "Nothing to do on this row: it is one part of a larger job. Press Retry in background on that job, which looks in Xero first and does not apply the credit twice."
      : "Press Retry in background. The app looks in Xero first, and does not apply the credit again if it is already there.";
  }
  if (row.entityType === "BANK_TRANSACTION" || isMemberInvoiceCreate(row) || RETRY_LOOKS_FIRST_LOCAL_MODELS.includes(row.localModel)) {
    return "Press Retry in background. The app looks for it in Xero first, and does not make it again if it is already there.";
  }
  if (row.entityType === "INVOICE") {
    if (row.resolveRefusal) return row.resolveRefusal;
    return row.resolveInvoiceAsk === "booking"
      ? `Check Xero for the invoice first. If it is there, use “Resolve (fixed in Xero)” and give its number: the app then links it to the booking, and picks up any payment on it. If it is not there, press Retry in background. ${KEY_LASTS}`
      : `Check Xero for the invoice first. If it is there, use “Resolve (fixed in Xero)”${row.resolveInvoiceAsk === undefined ? " on the Xero operations screen" : ""}, with its number where that is asked. Where none is asked, the app records nothing on that invoice, so first record on it in Xero any money already taken, such as a card payment. If it is not there, press Retry in background. ${KEY_LASTS}`;
  }
  if (row.entityType !== "CREDIT_NOTE") return null;
  if (row.resolveRefusal) return row.resolveRefusal;
  if (row.resolveAsksCreditNoteNumber === undefined) {
    return `Check Xero for the credit note first. If it is there, use “Resolve (fixed in Xero)” on the Xero operations screen, with its number where that is asked; if not, press Retry in background. ${KEY_LASTS}`;
  }
  return row.resolveAsksCreditNoteNumber
    ? `Check Xero for the credit note first. If it is there, use “Resolve (fixed in Xero)” and give its number; if not, press Retry in background. ${KEY_LASTS}`
    : `Check Xero for the credit note first. If it is there, finish it in Xero, because the app will not: apply it to the invoice it was meant to reduce, or record the refund it was made for. Then use “Resolve (fixed in Xero)”. If it is not there, press Retry in background. ${KEY_LASTS}`;
}

import { keptWordedSentence, writeOutcomeSentence } from "@/hooks/refused-write";
import { loadRefusalFromBody, saveRefusalSentence } from "@/hooks/use-section-edit-state";
import { jsonObjectOrNull, readApiErrorBody } from "@/lib/api-error-message";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";

/**
 * The sentences the rest of the booking desk shows when a request is refused or
 * its outcome is unknown (#5347 step 12c): the import dialog and batch page, the
 * No emails switch, the fresh email copies, the manual payment, the work party
 * add and remove, and the two additional payment buttons. A refused reply is
 * worded by the shared readers; only what is these screens' own lives here.
 */

const PERMISSIONS = "Refresh the page to see the latest permissions.";

// A bare 403 on a read or preview writes nothing, so the sentence is about
// viewing or previewing, and names what each route guards on: the import routes
// need Finance and Bookings at the same level (`bookingImportBookingsRefusal`),
// the work party route needs Bookings view for its GET and Bookings edit for its
// POST.
export const IMPORT_BATCH_VIEW_FORBIDDEN = `Your admin role cannot view this import batch. Finance view and Bookings view access are both required. ${PERMISSIONS}`;
export const IMPORT_PREVIEW_FORBIDDEN = `Your admin role cannot preview a booking import. Finance edit and Bookings edit access are both required. ${PERMISSIONS}`;
export const WORK_PARTIES_VIEW_FORBIDDEN = `Your admin role cannot view work parties for this booking. Bookings view access is required. ${PERMISSIONS}`;
export const BOOKING_WORK_PARTY_VIEW_FORBIDDEN = `Your admin role cannot view this booking's work party. Bookings view access is required. ${PERMISSIONS}`;
export const WORK_PARTY_PREVIEW_FORBIDDEN = `Your admin role cannot check the new total for this change. Bookings edit access is required. ${PERMISSIONS}`;

// A dropped connection, or a success reply that cannot be read, leaves the
// outcome unknown: the server may have done the write. None of these says it
// failed; each says so and sends the officer to the server's own value.

// The booking import and its reversal write in slices and carry on from where
// they stopped: the batch key means a file is imported once, and a reversed
// booking is skipped, so "again" never doubles anything up.
const IMPORT_CARRY_ON = "Confirm again to carry on: bookings already imported are not imported twice.";
export const IMPORT_DROPPED = `The connection dropped. ${IMPORT_CARRY_ON}`;
export const IMPORT_UNREADABLE = unverifiedWriteMessage("the last group of bookings was imported", IMPORT_CARRY_ON);
export const IMPORT_PREVIEW_FAILED = "The file could not be previewed";
// The route's own 500 for a stopped import, which says the same.
export const IMPORT_STOPPED = "The import stopped. Confirm again to carry on where it stopped.";
const REVERSE_CARRY_ON = "Reverse again to carry on: bookings already reversed are not reversed twice.";
export const REVERSE_DROPPED = `The connection dropped. ${REVERSE_CARRY_ON}`;
export const REVERSE_UNREADABLE = unverifiedWriteMessage("the last group of bookings was reversed", REVERSE_CARRY_ON);
// The route's own 500 for a stopped reversal.
export const REVERSE_STOPPED = "The reversal stopped. Reverse again to carry on where it stopped.";
export const IMPORT_BATCH_LOAD_FAILED = "The import batch could not be loaded";

export const NO_EMAILS_FAILED = "Failed to update the No emails setting";
const CHECK_NO_EMAILS = "Reload the booking to see whether emails are on or off before trying again.";
export const NO_EMAILS_UNCONFIRMED = unverifiedWriteMessage("the No emails setting was changed", CHECK_NO_EMAILS);
export const NO_EMAILS_SERVER_UNCONFIRMED = unconfirmedServerWriteMessage("the No emails setting was changed", CHECK_NO_EMAILS);

export const FRESH_COPY_FAILED = "The fresh copy could not be sent.";
const CHECK_FRESH_COPY =
  "Do not send another yet. The owner may already have it, so ask them first. Reload the page to see whether this copy is listed as failed. A failed copy is never retried automatically.";
export const FRESH_COPY_UNCONFIRMED = unverifiedWriteMessage("the fresh copy was sent", CHECK_FRESH_COPY);
export const FRESH_COPY_SERVER_UNCONFIRMED = unconfirmedServerWriteMessage("the fresh copy was sent", CHECK_FRESH_COPY);

const CHECK_PAYMENT = "Reload the booking and check before recording it again.";
export const manualPaymentFailed = (direction: "paid" | "unpaid") =>
  direction === "paid" ? "Could not record this payment." : "Could not reverse this manual payment.";
export const manualPaymentUnconfirmed = (direction: "paid" | "unpaid", fromServer: boolean) => {
  const outcome = direction === "paid" ? "this payment was recorded" : "this manual payment was reversed";
  const check = direction === "paid" ? CHECK_PAYMENT : "Reload the booking and check before reversing it again.";
  return fromServer ? unconfirmedServerWriteMessage(outcome, check) : unverifiedWriteMessage(outcome, check);
};

/**
 * What a manual payment's reply means for the dialog. The busy 503 ("nothing was
 * saved, try again") is the route's own and is a plain refusal. Any other server
 * fault may follow the commit (the route revalidates pages after it), and a
 * success reply that cannot be read may be a recorded payment: both are held
 * as unconfirmed, never "could not record".
 */
export async function manualPaymentReply(
  response: Response,
  direction: "paid" | "unpaid",
): Promise<{ kind: "done" | "refused" | "unconfirmed"; message: string }> {
  const body = await readApiErrorBody(response);
  if (response.ok) {
    const data = jsonObjectOrNull(body);
    return data === null
      ? { kind: "unconfirmed", message: manualPaymentUnconfirmed(direction, false) }
      : { kind: "done", message: typeof data.message === "string" ? data.message : "Done." };
  }
  const serverFault = manualPaymentUnconfirmed(direction, true);
  const message = writeOutcomeSentence(response.status, body, {
    failed: manualPaymentFailed(direction),
    unconfirmed: serverFault,
    contended: true,
  });
  return { kind: message === serverFault ? "unconfirmed" : "refused", message };
}

export const WORK_PARTY_LOAD_FAILED = "Could not load the work parties for this booking.";
export const BOOKING_WORK_PARTY_LOAD_FAILED = "Could not load this booking's work party.";
export const WORK_PARTY_PREVIEW_FAILED = "Could not check the new total.";
const CHECK_WORK_PARTY = "Reload the booking and check its price and history before trying again.";
export const WORK_PARTY_ADD_UNCONFIRMED = unverifiedWriteMessage("the booking was added to the work party", CHECK_WORK_PARTY);
export const WORK_PARTY_REMOVE_UNCONFIRMED = unverifiedWriteMessage("the booking was removed from the work party", CHECK_WORK_PARTY);
export const WORK_PARTY_ADD_SERVER_UNCONFIRMED = unconfirmedServerWriteMessage("the booking was added to the work party", CHECK_WORK_PARTY);
export const WORK_PARTY_REMOVE_SERVER_UNCONFIRMED = unconfirmedServerWriteMessage("the booking was removed from the work party", CHECK_WORK_PARTY);

/**
 * The sentence for a refused work party add or remove. A preview writes nothing,
 * so its bare 403 is about checking the total and a failure says the total could
 * not be checked; an apply is a write, and any server fault is unconfirmed (a
 * connection lost at commit reaches the route's 500 too). Its worded 503 (the
 * Xero lock-date check, "try again") is kept either way.
 */
export function workPartyRefusalSentence(
  direction: "add" | "remove",
  mode: "preview" | "apply",
  status: number,
  body: unknown,
): string {
  const add = direction === "add";
  const failed = `The booking could not be ${add ? "added to" : "removed from"} the work party.`;
  if (mode === "preview") {
    return (
      keptWordedSentence(status, body, WORK_PARTY_PREVIEW_FAILED, 503) ??
      loadRefusalFromBody(status, body, WORK_PARTY_PREVIEW_FAILED, WORK_PARTY_PREVIEW_FORBIDDEN).message
    );
  }
  return writeOutcomeSentence(status, body, {
    failed,
    unconfirmed: add ? WORK_PARTY_ADD_SERVER_UNCONFIRMED : WORK_PARTY_REMOVE_SERVER_UNCONFIRMED,
    worded: WORK_PARTY_WORDED_5XX,
  });
}

export const RESEND_FAILED = "Unable to send the payment request right now.";
const CHECK_RESEND = "Reload the booking and check when the member was last chased before sending it again.";
export const RESEND_UNCONFIRMED = unverifiedWriteMessage("the payment request email was sent", CHECK_RESEND);
export const RESEND_SERVER_UNCONFIRMED = unconfirmedServerWriteMessage("the payment request email was sent", CHECK_RESEND);

export const WITHDRAW_FAILED = "Unable to withdraw the payment request right now.";
const CHECK_WITHDRAW =
  "Do not press Withdraw again yet. Reload the booking and check what is owing; the card request may already have been cancelled.";
export const WITHDRAW_UNCONFIRMED = unverifiedWriteMessage("the payment request was withdrawn", CHECK_WITHDRAW);
export const WITHDRAW_SERVER_UNCONFIRMED = unconfirmedServerWriteMessage("the payment request was withdrawn", CHECK_WITHDRAW);

// The statuses these routes word for the officer, as their own docs list them.
export const FRESH_COPY_WORDED_5XX = [502, 503] as const;
export const RESEND_WORDED_5XX = [502, 503] as const;
export const WITHDRAW_WORDED_5XX = [502] as const;
// The work party route's only worded 503 is the Xero lock-date check ("try again").
export const WORK_PARTY_WORDED_5XX = [503] as const;

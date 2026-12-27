import { writeOutcomeSentence } from "@/hooks/refused-write";
import { jsonObjectOrNull, readApiErrorBody } from "@/lib/api-error-message";
import { loadRefusalFromBody } from "@/hooks/use-section-edit-state";
import { STAY_CHECK_RATE_LIMITED } from "@/lib/stay-check-refusal-copy";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";

/**
 * What the booking desk's create page says when the quote, the create or the
 * draft is refused or its outcome is unknown (#5347 step 12c). A refused reply is
 * worded by the shared readers; only what is this screen's own lives here.
 */

// The quote route is open to any signed-in member; pricing a booking for another
// member is the officer's Bookings edit access (`refuseOnBehalfUnlessBookingOfficer`).
// It writes nothing, so a bare 403 is about pricing, not saving.
export const QUOTE_FORBIDDEN =
  "Your admin role cannot work out the price of a booking for a member. Bookings edit access is required. Refresh the page to see the latest permissions.";
export const QUOTE_FAILED = "Failed to calculate price";
/** The check for free beds got no answer or was refused, so the page stays on the dates. */
export const DATES_NOT_CHECKED =
  "The free beds for these dates could not be checked. Check your connection, then choose the dates again. If this keeps happening, reload the page.";
/** What a check refused with this status says; no status when it got no answer. */
export const datesNotChecked = (status?: number) => (status === 429 ? STAY_CHECK_RATE_LIMITED : DATES_NOT_CHECKED);
/** Whether the page is showing one of those, which goes when the dates it is about do. */
export const isDatesNotChecked = (message: string) =>
  message === DATES_NOT_CHECKED || message === STAY_CHECK_RATE_LIMITED;
export const CREATE_FAILED = "Failed to create booking";
export const DRAFT_FAILED = "Failed to save draft";

// A create can hold beds, take payment and send email, some of it after it
// commits, so a dropped connection, a reply that cannot be read or a server fault
// never says it failed: it says the officer must check the member's bookings.
const CHECK_CREATE =
  "Do not press Confirm again yet. Open the member's bookings and check whether this booking exists first: creating it can hold beds, take payment and send email.";
const CHECK_DRAFT = "Open the member's bookings and check whether the draft exists before saving it again.";
export const CREATE_UNCONFIRMED = unverifiedWriteMessage("the booking was created", CHECK_CREATE);
export const CREATE_SERVER_UNCONFIRMED = unconfirmedServerWriteMessage("the booking was created", CHECK_CREATE);
export const DRAFT_UNCONFIRMED = unverifiedWriteMessage("the draft was saved", CHECK_DRAFT);
export const DRAFT_SERVER_UNCONFIRMED = unconfirmedServerWriteMessage("the draft was saved", CHECK_DRAFT);

/** A refused quote: a read-like preview, so a bare 403 names the access it needs. */
export const quoteRefusal = (status: number, body: unknown) =>
  loadRefusalFromBody(status, body, QUOTE_FAILED, QUOTE_FORBIDDEN).message;

// The route answers a busy transaction with its worded 503 ("nothing was saved,
// try again") and a Xero lock-date check that could not run with another ("try
// again", "reconnect Xero"); both are kept. Any other server fault is unconfirmed.
const createRefusal = (status: number, body: unknown) =>
  writeOutcomeSentence(status, body, { failed: CREATE_FAILED, unconfirmed: CREATE_SERVER_UNCONFIRMED, contended: true });
const draftRefusal = (status: number, body: unknown) =>
  writeOutcomeSentence(status, body, { failed: DRAFT_FAILED, unconfirmed: DRAFT_SERVER_UNCONFIRMED, contended: true });

/**
 * What `POST /api/bookings` came back with. A refused reply carries the sentence
 * to show. A connection that dropped, or a success reply with no booking id in
 * it, is refused with status 0 and no data: the booking may exist, so the
 * sentence says it could not be confirmed. A 403 is a refusal, never a question,
 * so callers read a confirm code with `apiQuestionCodeFromBody(status, data)`.
 */
export type RefusedBookingReply = { kind: "refused"; status: number; data: Record<string, unknown>; message: string };
export type BookingReply = { kind: "saved"; id: string } | RefusedBookingReply;

/**
 * A refusal that lands after the officer has left the booking it is about. It
 * names that booking, because another may be on the page, and says the buttons
 * act on what is shown now, because `message` may ask for another press. It gives no advice
 * of its own: `message` may say to check for the booking first (`INV-PAY-182`).
 */
export function lateRefusal(
  message: string,
  action: "confirm" | "draft",
  bookedFor: string,
  stay: string,
): string {
  const [tried, it] = action === "draft" ? ["save a draft", "draft"] : ["make a booking", "booking"];
  return `The page has changed since you tried to ${tried} for ${bookedFor}, ${stay}, and its buttons act on what it shows now. About that ${it}: ${message}`;
}

/** Posts a create (`draft` false) or a draft. */
export async function postBooking(payload: unknown, draft: boolean): Promise<BookingReply> {
  const unconfirmed = draft ? DRAFT_UNCONFIRMED : CREATE_UNCONFIRMED;
  const lost: BookingReply = { kind: "refused", status: 0, data: {}, message: unconfirmed };
  let res: Response;
  try {
    res = await fetch("/api/bookings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    return lost;
  }
  const data = jsonObjectOrNull(await readApiErrorBody(res)) ?? {};
  if (!res.ok) {
    const refusal = draft ? draftRefusal : createRefusal;
    return { kind: "refused", status: res.status, data, message: refusal(res.status, data) };
  }
  return typeof data.id === "string" ? { kind: "saved", id: data.id } : lost;
}

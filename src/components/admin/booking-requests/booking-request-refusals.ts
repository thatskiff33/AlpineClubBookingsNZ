import { ApiRefusalError, jsonObjectOrNull } from "@/lib/api-error-message";
import { memberSearchRefusal } from "@/hooks/member-search-refusal";
import { contendedWriteRefusalSentence, keptWordedSentence, writeOutcomeSentence } from "@/hooks/refused-write";
import {
  loadRefusalFromBody,
  loadRefusalFromResponse,
} from "@/hooks/use-section-edit-state";
import {
  CORRECTION_NOT_RELOADED_MESSAGE,
  REQUEST_APPROVAL_NOT_COMPLETED_MESSAGE,
} from "@/lib/booking-request-write-copy";
import { formatStayDate, type ClubDateFormat } from "@/lib/club-time";
import { unconfirmedServerWriteMessage } from "@/lib/unverified-write-copy";

/**
 * The sentences the booking request panels show when a request is refused or its
 * outcome is unknown (#5347 step 12b). A refused reply is worded by the shared
 * readers; only what is these screens' own lives here.
 */

const PERMISSIONS = "Refresh the page to see the latest permissions.";

// A bare 403 on a read or preview writes nothing, so the sentence is about
// viewing and names what the route guards on: Bookings view for the four queues,
// Bookings edit for the figures preview.
export const APPROVALS_VIEW_FORBIDDEN = `Your admin role cannot view booking approvals. Bookings view access is required. ${PERMISSIONS}`;
export const CHANGE_REQUESTS_VIEW_FORBIDDEN = `Your admin role cannot view booking change requests. Bookings view access is required. ${PERMISSIONS}`;
export const EXCEPTIONS_VIEW_FORBIDDEN = `Your admin role cannot view exception requests. Bookings view access is required. ${PERMISSIONS}`;
export const REQUESTS_VIEW_FORBIDDEN = `Your admin role cannot view booking requests. Bookings view access is required. ${PERMISSIONS}`;
export const FIGURES_PREVIEW_FORBIDDEN = `Your admin role cannot check the figures for this change. Bookings edit access is required. ${PERMISSIONS}`;

// The screen's own message for a preview or a search that did not answer.
export const FIGURES_FAILED = "Could not work out the figures for this change";
export const MEMBER_SEARCH_FAILED = "Failed to search members";

// A dropped connection, a success reply that cannot be read, or a server fault
// leaves the outcome unknown: several of these writes create bookings, move
// money or send email, some of it after the commit. None says it failed.
const unconfirmed = (outcome: string, check: string) => unconfirmedServerWriteMessage(outcome, check);
const CHECK_DECISION = "Reload the queue and check the request and its booking before deciding again.";
const CHECK_REQUEST = "Reload the queue and check this request before trying again.";

export const DECISION_UNCONFIRMED = unconfirmed("the decision was recorded", CHECK_DECISION);
export const CORRECTION_UNCONFIRMED = unconfirmed("the correction was saved", CHECK_REQUEST);
// A correction the route marks saved, with no sentence of its own to show.
export const CORRECTION_SAVED_UNFINISHED =
  "The correction was saved, but a later step may not have finished. Reload the queue and check this request.";
export const QUOTE_SAVE_UNCONFIRMED = unconfirmed("the quote was saved", CHECK_REQUEST);
export const QUOTE_SEND_UNCONFIRMED = unconfirmed(
  "the quote was sent",
  "Do not send it again yet. Reload the queue and check the request and its held beds; the requester may already have the email.",
);
export const RESEND_LINK_UNCONFIRMED = unconfirmed(
  "the attendee link was re-sent",
  "Reload the queue and check this request before sending it again; the email may already have gone.",
);
export const HOLD_UNCONFIRMED = unconfirmed("the slots were held", CHECK_REQUEST);
export const RELEASE_UNCONFIRMED = unconfirmed("the hold was released", CHECK_REQUEST);
export const APPROVE_UNCONFIRMED = unconfirmed(
  "the request was approved",
  "Do not press Approve again yet. Reload the queue and check the request, its booking and any payment link or invoice first.",
);
export const DECLINE_UNCONFIRMED = unconfirmed(
  "the request was declined",
  "Reload the queue and check this request and its held beds before declining again.",
);

export const approvalsLoad = (response: Response, fallback: string) =>
  loadRefusalFromResponse(response, fallback, APPROVALS_VIEW_FORBIDDEN);
export const changeRequestsLoad = (response: Response, fallback: string) =>
  loadRefusalFromResponse(response, fallback, CHANGE_REQUESTS_VIEW_FORBIDDEN);
export const exceptionsLoad = (response: Response, fallback: string) =>
  loadRefusalFromResponse(response, fallback, EXCEPTIONS_VIEW_FORBIDDEN);
export const requestsLoad = (response: Response, fallback: string) =>
  loadRefusalFromResponse(response, fallback, REQUESTS_VIEW_FORBIDDEN);

/**
 * The figures preview. It writes nothing: a bare 403 is about access, and only
 * the route's busy 503 is kept over the screen's own message.
 */
export function figuresPreview(status: number, body: unknown): string {
  return status === 503
    ? contendedWriteRefusalSentence(status, body, FIGURES_FAILED)
    : loadRefusalFromBody(status, body, FIGURES_FAILED, FIGURES_PREVIEW_FORBIDDEN).message;
}

/** The member search: worded by the one shared rule for both search routes. */
export function memberSearch(response: Response, body: unknown): ApiRefusalError {
  return response.ok
    ? new ApiRefusalError(MEMBER_SEARCH_FAILED)
    : memberSearchRefusal(response.status, body, MEMBER_SEARCH_FAILED);
}

/*
 * The writes. Each is called for a refused reply, or a success reply that cannot
 * be read, which leaves the outcome unknown.
 */

/** A write whose route answers a busy transaction with its worded 503. */
function contendedWrite(response: Response, body: unknown, failed: string, unknownOutcome: string): ApiRefusalError {
  return new ApiRefusalError(
    response.ok
      ? unknownOutcome
      : writeOutcomeSentence(response.status, body, { failed, unconfirmed: unknownOutcome, contended: true }),
  );
}

/** A write whose route words no 5xx: any server fault is an unknown outcome. */
function plainWrite(response: Response, body: unknown, failed: string, unknownOutcome: string): ApiRefusalError {
  return new ApiRefusalError(
    response.ok ? unknownOutcome : writeOutcomeSentence(response.status, body, { failed, unconfirmed: unknownOutcome }),
  );
}

export const review = (response: Response, body: unknown) =>
  contendedWrite(response, body, "Failed to record decision", DECISION_UNCONFIRMED);
export const quoteSave = (response: Response, body: unknown) =>
  plainWrite(response, body, "Failed to create quote", QUOTE_SAVE_UNCONFIRMED);
export const quoteSend = (response: Response, body: unknown) =>
  contendedWrite(response, body, "Failed to send quote", QUOTE_SEND_UNCONFIRMED);
export const resendLink = (response: Response, body: unknown) =>
  plainWrite(response, body, "Failed to re-send the attendee link", RESEND_LINK_UNCONFIRMED);
export const holdSlots = (response: Response, body: unknown) =>
  contendedWrite(response, body, "Failed to hold slots", HOLD_UNCONFIRMED);
export const releaseHold = (response: Response, body: unknown) =>
  contendedWrite(response, body, "Failed to release hold", RELEASE_UNCONFIRMED);
/** A refused approval. A full lodge names its full nights. */
export function approve(response: Response, body: unknown, format: ClubDateFormat): ApiRefusalError {
  const fullNights = jsonObjectOrNull(body)?.fullNights;
  return response.status === 409 && Array.isArray(fullNights)
    ? new ApiRefusalError(`The lodge is at capacity for: ${fullNights.map((night: string) => formatStayDate(night, format)).join(", ")}`)
    : contendedWrite(response, body, "Failed to approve request", APPROVE_UNCONFIRMED);
}
export const decline = (response: Response, body: unknown) =>
  contendedWrite(response, body, "Failed to decline request", DECLINE_UNCONFIRMED);

/**
 * A decision on a change request or policy exception: the route's own "still
 * pending" 500 is kept, with the check it cannot promise for a lost commit.
 */
function decision(response: Response, body: unknown, failed: string): ApiRefusalError {
  if (response.status === 500 && jsonObjectOrNull(body)?.error === REQUEST_APPROVAL_NOT_COMPLETED_MESSAGE) {
    return new ApiRefusalError(
      `${REQUEST_APPROVAL_NOT_COMPLETED_MESSAGE} Reload the queue and check it before trying again.`,
    );
  }
  return contendedWrite(response, body, failed, DECISION_UNCONFIRMED);
}

export const changeDecision = (response: Response, body: unknown) =>
  decision(response, body, "Failed to review request");

/** A refused exception decision says when the request was kept pending. */
export function exceptionDecision(response: Response, body: unknown): ApiRefusalError {
  const refused = decision(response, body, "The decision could not be recorded");
  const keptPending = jsonObjectOrNull(body)?.keptPending && !response.ok && response.status < 500;
  return keptPending ? new ApiRefusalError(`${refused.message} The request is still pending.`) : refused;
}

/**
 * A refused correction. A reply marked `corrected` was saved and says what did
 * not happen afterwards, whatever its status, so its sentence is kept. So is the
 * 500 for a correction that could not be read back, with the next step.
 */
export function correction(response: Response, body: unknown): string {
  const reply = jsonObjectOrNull(body);
  const { status } = response;
  if (reply?.corrected === true) {
    return keptWordedSentence(status, body, CORRECTION_SAVED_UNFINISHED, status) ?? CORRECTION_SAVED_UNFINISHED;
  }
  if (status === 500 && reply?.error === CORRECTION_NOT_RELOADED_MESSAGE) {
    return `${CORRECTION_NOT_RELOADED_MESSAGE}. Reload the queue and check this request before saving again.`;
  }
  return contendedWrite(response, body, "Could not correct this request", CORRECTION_UNCONFIRMED).message;
}

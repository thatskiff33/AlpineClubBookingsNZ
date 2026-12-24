import { readApiErrorBody } from "@/lib/api-error-message";
import { contendedWriteRefusalSentence, keptWordedSentence } from "@/hooks/refused-write";
import { loadRefusalFromBody, loadRefusalFromResponse } from "@/hooks/use-section-edit-state";
import { unverifiedWriteMessage } from "@/lib/unverified-write-copy";
import { wordWholeLodgeHoldRefusal } from "@/lib/whole-lodge-hold-refusal";

/**
 * The sentences the booking desk's bed, hold and waitlist screens show when a
 * request is refused or its outcome is unknown (#5347 step 12a). A refused
 * reply is worded by the shared readers (`saveRefusalSentence`,
 * `contendedWriteRefusalSentence`, `loadRefusalFromBody`); only what is the
 * screen's own lives here.
 */

const PERMISSIONS = "Refresh the page to see the latest permissions.";

// A bare 403 on a read or preview writes nothing, so the sentence is about
// viewing, and names the area every route behind these screens guards on:
// Bookings (`/api/admin/bed-allocation`, `/api/admin/bookings` and
// `/api/admin/waitlist` in `admin-route-areas.ts`), at view level.
export const BOARD_VIEW_FORBIDDEN = `Your admin role cannot view the bed allocation board. Bookings view access is required. ${PERMISSIONS}`;
export const BOOKING_BEDS_VIEW_FORBIDDEN = `Your admin role cannot view this booking's bed allocation. Bookings view access is required. ${PERMISSIONS}`;
export const MOVE_PREVIEW_FORBIDDEN = `Your admin role cannot preview this move. Bookings view access is required. ${PERMISSIONS}`;
export const REMOVAL_PREVIEW_FORBIDDEN = `Your admin role cannot preview this removal. Bookings view access is required. ${PERMISSIONS}`;
export const WAITLIST_VIEW_FORBIDDEN = `Your admin role cannot view the waitlist. Bookings view access is required. ${PERMISSIONS}`;

// A dropped connection, or a success reply that cannot be read, leaves the
// outcome unknown: the server may have done the write. None of these says it
// failed; each says so and sends the officer to the server's own value.
const CHECK_BOOKING = "Reload the booking and check it before trying again.";
const CHECK_BOARD = "Reload the board to see the current allocations before trying again.";

export const CAPACITY_HOLD_UNCONFIRMED = unverifiedWriteMessage("the capacity hold was placed", CHECK_BOOKING);
export const CAPACITY_RELEASE_UNCONFIRMED = unverifiedWriteMessage("the capacity hold was released", CHECK_BOOKING);
export const EXCLUSIVE_HOLD_UNCONFIRMED = unverifiedWriteMessage("the exclusive hold was set", CHECK_BOOKING);
export const EXCLUSIVE_RELEASE_UNCONFIRMED = unverifiedWriteMessage("the exclusive hold was cleared", CHECK_BOOKING);
export const RETURN_TO_WAITLIST_UNCONFIRMED = unverifiedWriteMessage(
  "the booking was returned to the waitlist",
  CHECK_BOOKING,
);

/**
 * Confirming pending guests can charge the member's saved card, so the
 * officer is told to check the booking and its payment before pressing the
 * button again.
 */
export function confirmPendingGuestsUnconfirmed(willCharge: boolean): string {
  return unverifiedWriteMessage(
    willCharge ? "the pending guests were confirmed and the saved card charged" : "the pending guests were confirmed",
    "Do not press the button again yet. Reload the booking and check its status and payments first.",
  );
}

export const MOVE_UNCONFIRMED = unverifiedWriteMessage("the move was applied", CHECK_BOARD);
export const RANGE_UNCONFIRMED = unverifiedWriteMessage("the range was assigned", CHECK_BOARD);
export const PANEL_CONFIRM_BEDS_UNCONFIRMED = unverifiedWriteMessage(
  "the beds were confirmed",
  "Reload the booking to see its bed allocation before trying again.",
);

/** The board's own writes, by the label `mutate` and the allocate handlers carry. */
export const BOARD_WRITE_UNCONFIRMED = {
  auto: unverifiedWriteMessage("the automatic allocation was applied", CHECK_BOARD),
  approve: unverifiedWriteMessage("the allocations were approved", CHECK_BOARD),
  allocate: unverifiedWriteMessage("the bed was allocated", CHECK_BOARD),
} as const;

/** The status the confirm route answers a refused or failed saved-card charge with. */
const CHARGE_FAILED_STATUS = 502;

/**
 * The sentence for a refused confirm of pending guests. Two 5xx replies are the
 * route's own words and tell the officer what happened to the card or booking,
 * so they are kept: the 502 for a failed charge ("The card charge failed; the
 * booking was returned to pending...") and the busy 503 (nothing saved, or
 * check the status first). Any other server fault is unconfirmed, never
 * "failed": the route's last catch also covers steps after the card is charged,
 * and a proxy's page says nothing about the card. A 4xx follows the shared
 * writer reader.
 */
export function confirmPendingGuestsRefusalSentence(status: number, body: unknown, willCharge: boolean): string {
  const fallback = status >= 500 ? confirmPendingGuestsUnconfirmed(willCharge) : "Failed to confirm pending guests";
  return (
    keptWordedSentence(status, body, fallback, CHARGE_FAILED_STATUS) ??
    contendedWriteRefusalSentence(status, wordWholeLodgeHoldRefusal(body), fallback)
  );
}

/**
 * The sentence for a refused force-confirm from the waitlist. The busy 503 is
 * kept; any other server fault is `unconfirmed`, because the route's last catch
 * also covers steps after its commit.
 */
export function forceConfirmRefusalSentence(status: number, body: unknown, unconfirmed: string): string {
  const fallback = status >= 500 ? unconfirmed : "Failed to force-confirm booking";
  return contendedWriteRefusalSentence(status, wordWholeLodgeHoldRefusal(body), fallback);
}

// The refusal sentences of the dialogs and the panel, kept here so each screen's
// handler stays a line long. A preview or a load is read by the load reader (a
// bare 403 is about viewing); a write by the writer reader, which keeps the
// routes' busy 503 ("nothing was saved, try again").
const MOVE_APPLY_FALLBACK = "The move could not be completed. Reload the board and check the allocations before trying again.";

// The move reads its stale-preview branch by the code, never the sentence (a 403 is never a question).
export const movePreviewRefusal = (status: number, body: unknown) =>
  loadRefusalFromBody(status, body, "Failed to preview allocation move", MOVE_PREVIEW_FORBIDDEN).message;
export const moveApplyRefusal = (status: number, body: unknown) =>
  contendedWriteRefusalSentence(status, body, MOVE_APPLY_FALLBACK);
export const removalPreviewRefusal = async (response: Response) =>
  loadRefusalFromBody(response.status, await readApiErrorBody(response), "Removal preview failed", REMOVAL_PREVIEW_FORBIDDEN).message;
export const removalApplyRefusal = async (response: Response) =>
  contendedWriteRefusalSentence(response.status, await readApiErrorBody(response), "Removal failed");
// A 2xx with no result is unconfirmed (`RANGE_UNCONFIRMED`); only a refused reply is worded here.
export const rangeRefusal = (status: number, body: unknown) =>
  contendedWriteRefusalSentence(status, body, "Failed to assign the range");
export const BEDS_LOAD_FAILED = "Failed to load bed allocation";
export const panelLoadRefusal = async (response: Response) =>
  (await loadRefusalFromResponse(response, BEDS_LOAD_FAILED, BOOKING_BEDS_VIEW_FORBIDDEN)).message;
export const panelConfirmBedsRefusal = async (response: Response) =>
  contendedWriteRefusalSentence(response.status, await readApiErrorBody(response), "Failed to confirm beds");

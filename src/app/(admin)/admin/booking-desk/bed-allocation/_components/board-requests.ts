import { ApiRefusalError, apiQuestionCodeFromBody, readApiErrorBody } from "@/lib/api-error-message";
import { BOARD_LODGE_MISMATCH_CODE, BOARD_LODGE_MISMATCH_MESSAGE } from "@/lib/bed-allocation-board-scope";
import { contendedWriteRefusalSentence, writeOutcomeSentence } from "@/hooks/refused-write";
import { loadRefusalFromBody } from "@/hooks/use-section-edit-state";
import { BEDS_LOAD_FAILED, BOARD_VIEW_FORBIDDEN, BOARD_WRITE_UNCONFIRMED } from "@/components/admin/bed-desk-refusals";
import type { DashboardPayload } from "./types";

/**
 * The board read (#5347 step 12a). A refused reply is worded by the shared
 * load reader: a worded 403 keeps its sentence, a bare 403 says the role cannot
 * view the board (Bookings view, the route's guard), a 4xx shows the route's
 * sentence and a 5xx the screen's own. The board-level LODGE_MISMATCH 409 is
 * read by its code, never its sentence (#2701), and a dropped connection or an
 * unreadable success reply is the screen's own message, never the browser's
 * "Failed to fetch". Reading writes nothing, so "failed" is honest here.
 */
export async function fetchBoardDashboard(url: string, signal: AbortSignal): Promise<DashboardPayload> {
  let response: Response;
  try {
    response = await fetch(url, { cache: "no-store", signal });
  } catch (error) {
    // An abort is the hook's own cancel, which it swallows.
    throw signal.aborted ? error : new ApiRefusalError(BEDS_LOAD_FAILED);
  }
  if (!response.ok) {
    const body = await readApiErrorBody(response);
    if (response.status === 409 && apiQuestionCodeFromBody(response.status, body) === BOARD_LODGE_MISMATCH_CODE) {
      throw new ApiRefusalError(BOARD_LODGE_MISMATCH_MESSAGE);
    }
    throw loadRefusalFromBody(response.status, body, BEDS_LOAD_FAILED, BOARD_VIEW_FORBIDDEN);
  }
  const payload = (await response.json().catch(() => null)) as DashboardPayload | null;
  if (!payload) throw new ApiRefusalError(BEDS_LOAD_FAILED);
  return payload;
}

/** The sentence for a refused board write: the route's busy 503 ("nothing was saved, try again") is kept. */
export async function boardWriteRefusal(response: Response, fallback: string): Promise<string> {
  return contendedWriteRefusalSentence(response.status, await readApiErrorBody(response), fallback);
}

/**
 * {@link boardWriteRefusal} for allocating a bed. Both routes write their audit
 * entry after the allocation commits, so any other server fault may follow a
 * saved bed and is unconfirmed, never "failed".
 */
export async function allocateBedRefusal(response: Response): Promise<string> {
  return writeOutcomeSentence(response.status, await readApiErrorBody(response), {
    failed: "Failed to allocate bed",
    unconfirmed: BOARD_WRITE_UNCONFIRMED.allocate,
    contended: true,
  });
}

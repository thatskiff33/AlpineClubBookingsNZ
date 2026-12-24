import { writeOutcomeSentence } from "@/hooks/refused-write";
import { readApiErrorBody } from "@/lib/api-error-message";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";

/**
 * The sentences the minimum stay list shows when a row's Delete or its
 * Activate/Deactivate is refused or its outcome is unknown (#5347 step 13).
 *
 * The policy route (`minimum-stay/[id]`) commits the change in one transaction
 * and only then writes its audit entry and refreshes the public pages, so its
 * generic 500 ("Failed to update minimum stay policy") can follow a saved
 * change. A server fault and a dropped connection therefore say the result could
 * not be confirmed. A second try is safe: each write carries the version the
 * list showed, so a repeat of one that landed is refused as out of date.
 */

/** A refusal with no sentence of its own, as the list has always worded it. */
export const MIN_STAY_DELETE_FAILED = "Failed to deactivate";
export const MIN_STAY_TOGGLE_FAILED = "Failed to update";

export type MinimumStayRowWrite = "delete" | "activate" | "deactivate";

const OUTCOME: Record<MinimumStayRowWrite, string> = {
  delete: "the minimum stay policy was deleted",
  activate: "the minimum stay policy was activated",
  deactivate: "the minimum stay policy was deactivated",
};
const CHECK = "Reload the page and check the list before trying again.";

/** A dropped connection, where the browser's own words never show. */
export function minimumStayRowUnconfirmed(write: MinimumStayRowWrite): string {
  return unverifiedWriteMessage(OUTCOME[write], CHECK);
}

/** A server fault, which may follow the commit. */
export function minimumStayRowServerUnconfirmed(write: MinimumStayRowWrite): string {
  return unconfirmedServerWriteMessage(OUTCOME[write], CHECK);
}

/**
 * What a refused row write shows: a worded 403 keeps its sentence, a bare one is
 * the shared save reason, a 4xx shows the route's sentence (the 409 for an
 * out-of-date version or a duplicate name among them), and any server fault is
 * unconfirmed.
 */
export function minimumStayRowRefusalSentence(
  write: MinimumStayRowWrite,
  status: number,
  body: unknown,
): string {
  return writeOutcomeSentence(status, body, {
    failed: write === "delete" ? MIN_STAY_DELETE_FAILED : MIN_STAY_TOGGLE_FAILED,
    unconfirmed: minimumStayRowServerUnconfirmed(write),
  });
}

/** What sending a row write came to: the reply to read, or the sentence to show. */
export type MinimumStayRowReply = { ok: true; response: Response } | { ok: false; message: string; conflict: boolean };

/**
 * Sends a row write and words every way it can fail (#5347). A request that never
 * got an answer is unconfirmed; a refused one is worded by
 * {@link minimumStayRowRefusalSentence}, and `conflict` marks the 409 after which
 * the list must be reloaded.
 */
export async function sendMinimumStayRowWrite(
  write: MinimumStayRowWrite,
  send: () => Promise<Response>,
): Promise<MinimumStayRowReply> {
  let response: Response;
  try {
    response = await send();
  } catch {
    // The request may have reached the route before the connection dropped.
    return { ok: false, message: minimumStayRowUnconfirmed(write), conflict: false };
  }
  if (response.ok) return { ok: true, response };
  const message = minimumStayRowRefusalSentence(write, response.status, await readApiErrorBody(response));
  return { ok: false, message, conflict: response.status === 409 };
}

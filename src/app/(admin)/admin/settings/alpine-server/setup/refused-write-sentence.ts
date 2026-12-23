import { apiErrorMessageFromBody, readApiErrorBody } from "@/lib/api-error-message";
import { fullAdminWriteRefusalSentence } from "@/hooks/refused-write";
import { saveRefusalSentence } from "@/hooks/use-section-edit-state";

/**
 * The sentence for a refused write whose body is already parsed (#5347): the
 * address and key are Full-Admin writes, so their bare 403 says so; the others
 * are finance edits and show the shared reason. A worded 403 keeps its own
 * sentence either way.
 */
export function refusedBodySentence(
  status: number,
  body: unknown,
  fallback: string,
  fullAdminOnly: boolean,
): string {
  return fullAdminOnly
    ? fullAdminWriteRefusalSentence(status, body, fallback)
    : saveRefusalSentence(status, body, fallback);
}

/** {@link refusedBodySentence} for a reply not yet read. */
export async function refusedWriteSentence(
  res: Response,
  fallback: string,
  fullAdminOnly: boolean,
): Promise<string> {
  return refusedBodySentence(res.status, await readApiErrorBody(res), fallback, fullAdminOnly);
}

/**
 * A refused other-lodges upload or download (#5347). The sync routes answer a
 * 502 with a sentence written for the officer ("Could not reach the Alpine
 * Central Server.", `respondToSyncError`), so a 502 keeps it; every other
 * status follows {@link refusedBodySentence}.
 */
export function refusedSyncSentence(status: number, body: unknown, fallback: string): string {
  if (status === 502) return apiErrorMessageFromBody(body, fallback);
  return refusedBodySentence(status, body, fallback, false);
}

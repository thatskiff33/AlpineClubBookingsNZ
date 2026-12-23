import { readApiErrorBody } from "@/lib/api-error-message";
import { fullAdminWriteRefusalSentence, keptWordedSentence } from "@/hooks/refused-write";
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
 * The status a central-server sync answers with a sentence written for the
 * officer (`respondToSyncError`: "Could not reach the Alpine Central
 * Server."). The other-lodges upload and download and the lodge download
 * after a key save keep it (#5347).
 */
export const SYNC_WORDED_STATUS = 502;

/**
 * A refused other-lodges upload or download (#5347): a
 * {@link SYNC_WORDED_STATUS} reply keeps the route's sentence; every other
 * status follows {@link refusedBodySentence}.
 */
export function refusedSyncSentence(status: number, body: unknown, fallback: string): string {
  return (
    keptWordedSentence(status, body, fallback, SYNC_WORDED_STATUS) ??
    refusedBodySentence(status, body, fallback, false)
  );
}

import { ApiRefusalError, readApiErrorBody } from "@/lib/api-error-message";
import { saveRefusalSentence } from "@/hooks/use-section-edit-state";

/**
 * A refused write made outside `useSectionEditState`: the sentence to show,
 * worded by {@link saveRefusalSentence} (#5347), and whether the reply was a
 * 403, which the screen may also show as its persistent forbidden notice.
 */
export type RefusedWrite = { message: string; forbidden: boolean };

/** {@link refusedWrite} for a body the caller has already parsed. */
export function refusedWriteFromBody(
  status: number,
  body: unknown,
  fallback: string,
): RefusedWrite {
  const message = saveRefusalSentence(status, body, fallback);
  if (status === 403) return { message, forbidden: true };
  return { message, forbidden: false };
}

/** Reads a refused write's reply once, as the shared readers do (ALP-749). */
export async function refusedWrite(response: Response, fallback: string): Promise<RefusedWrite> {
  return refusedWriteFromBody(response.status, await readApiErrorBody(response), fallback);
}

/**
 * A refused write as the error a screen throws into its own catch, which shows
 * `refusalMessageOr(error, fallback)`. A 403 first hands its sentence to
 * `onForbidden`, the screen's standing forbidden notice.
 */
export function refusalError(
  refused: RefusedWrite,
  onForbidden: (message: string) => void,
): ApiRefusalError {
  if (refused.forbidden) onForbidden(refused.message);
  return new ApiRefusalError(refused.message);
}

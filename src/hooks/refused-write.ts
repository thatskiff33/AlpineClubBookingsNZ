import { ApiRefusalError, readApiErrorBody } from "@/lib/api-error-message";
import {
  fullAdminSaveRefusalSentence,
  saveErrorMessage,
  saveRefusalFromBody,
} from "@/hooks/use-section-edit-state";
import { ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE } from "@/hooks/use-admin-area-edit-access";

/**
 * A refused write made outside `useSectionEditState`: the sentence to show,
 * worded by {@link saveRefusalSentence} (#5347), and whether the reply was a
 * 403, which the screen may also show as its persistent forbidden notice.
 */
export type RefusedWrite = { message: string; forbidden: boolean };

/** How a refused write's status and body become the error it is worded from. */
export type WriteRefusalReader = (status: number, body: unknown, fallback: string) => Error;

/**
 * {@link refusedWrite} for a body the caller has already parsed. A screen whose
 * route words more than `error` on a 400 passes its own `reader`, which must
 * still answer a 403 and a 5xx as {@link saveRefusalFromBody} does.
 */
export function refusedWriteFromBody(
  status: number,
  body: unknown,
  fallback: string,
  reader: WriteRefusalReader = saveRefusalFromBody,
): RefusedWrite {
  const message = saveErrorMessage(reader(status, body, fallback), fallback);
  if (status === 403) return { message, forbidden: true };
  return { message, forbidden: false };
}

/**
 * The sentence for a refused write only a Full Admin may make (#5347): a worded
 * 403 keeps its own sentence, a bare 403 says the write needs Full Admin
 * access, and any other status follows {@link refusedWriteFromBody}.
 */
export function fullAdminWriteRefusalSentence(
  status: number,
  body: unknown,
  fallback: string,
): string {
  return (
    fullAdminSaveRefusalSentence(status, body, fallback) ??
    ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE
  );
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

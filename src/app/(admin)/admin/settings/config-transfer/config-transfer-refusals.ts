import { ApiRefusalError, apiErrorMessageFromBody, readApiErrorBody } from "@/lib/api-error-message";
import { fullAdminWriteRefusalSentence } from "@/hooks/refused-write";

/**
 * The refusal for a failed config transfer call whose body is already parsed
 * (#5347). Every one of these routes is Full-Admin only, so a bare 403 says so;
 * a worded 403 keeps its own sentence.
 */
export function refusalFromBody(res: Response, body: unknown, fallback: string): ApiRefusalError {
  return new ApiRefusalError(fullAdminWriteRefusalSentence(res.status, body, fallback));
}

/** {@link refusalFromBody} for a reply not yet read. */
export async function refusalFromResponse(res: Response, fallback: string): Promise<ApiRefusalError> {
  return refusalFromBody(res, await readApiErrorBody(res), fallback);
}

/**
 * A refused apply (#5347). The apply route answers a 503 when the pre-apply
 * backup failed, with a sentence saying nothing was imported, so a 503 keeps
 * it; every other status follows {@link refusalFromBody}.
 */
export function applyRefusalFromBody(res: Response, body: unknown, fallback: string): ApiRefusalError {
  if (res.status === 503) return new ApiRefusalError(apiErrorMessageFromBody(body, fallback));
  return refusalFromBody(res, body, fallback);
}

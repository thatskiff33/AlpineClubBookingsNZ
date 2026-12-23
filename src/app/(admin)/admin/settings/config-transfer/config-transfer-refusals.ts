import { ApiRefusalError, readApiErrorBody } from "@/lib/api-error-message";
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

import { ApiRefusalError, readApiErrorBody } from "@/lib/api-error-message";
import { fullAdminWriteRefusalSentence } from "@/hooks/refused-write";

/**
 * The error a wizard step throws when the credentials route refuses a write
 * (#5347). Storing a credential is Full-Admin only, so a bare 403 says so and a
 * worded 403 keeps its own sentence; a 4xx shows the route's sentence and a
 * 5xx the step's own "Failed to save <key>." message. The step shows it with
 * `refusalMessageOr`, so a request that never got an answer shows the step's
 * own message and not the browser's. The refused value is
 * never read or shown.
 */
export async function credentialWriteRefusal(res: Response, key: string): Promise<ApiRefusalError> {
  const body = await readApiErrorBody(res);
  return new ApiRefusalError(fullAdminWriteRefusalSentence(res.status, body, `Failed to save ${key}.`));
}

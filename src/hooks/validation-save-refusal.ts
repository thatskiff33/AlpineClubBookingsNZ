import { ApiRefusalError } from "@/lib/api-error-message";
import { formatValidationErrorResponse, readValidationDetails } from "@/lib/format-validation-errors";
import { saveRefusalFromBody } from "@/hooks/use-section-edit-state";

/** The statuses a route answers a body that failed its field checks with. */
const FIELD_REFUSAL_STATUSES = [400, 422];

/**
 * {@link saveRefusalFromBody} for a write whose route names the fields it
 * refused (the member create and update routes, #5347): a 400 or 422 carrying
 * zod's field errors shows one line per field ("Date of birth: Invalid date
 * format") instead of the bare "Validation failed". Every other refusal reads
 * as it does on every admin save, so a worded 403 keeps its sentence, a bare
 * 403 shows the shared reason and a 5xx shows `fallback`. The field lines are
 * joined with newlines for a box that renders `whitespace-pre-line`.
 */
export function validationSaveRefusalFromBody(
  status: number,
  body: unknown,
  fallback: string,
): Error {
  if (!FIELD_REFUSAL_STATUSES.includes(status) || !readValidationDetails(body)) {
    return saveRefusalFromBody(status, body, fallback);
  }
  return new ApiRefusalError(
    formatValidationErrorResponse(body, { defaultMessage: fallback }).join("\n"),
  );
}

import { ApiRefusalError, jsonObjectOrNull, readApiErrorBody } from "@/lib/api-error-message";
import { loadRefusalFromBody } from "@/hooks/use-section-edit-state";

/**
 * The rows a list route answered with, or a throw of the refusal to show
 * (#5347). An empty list is only ever the server's own answer: a refused or
 * unreadable reply must not read as "nobody found", because someone acts on it.
 *
 * A refusal follows {@link loadRefusalFromBody}, with `viewForbiddenReason` for
 * a bare 403. A 401 shows `fallback`, because the guards answer it with one bare
 * word ("Unauthorised"). A 2xx with no array at `key` is no answer, so it shows
 * `fallback` too. The caller catches with `refusalMessageOr`, so a dropped
 * connection never shows the browser's own words.
 */
export async function readLoadedList<TRow>(
  response: Response,
  key: string,
  fallback: string,
  viewForbiddenReason: string,
): Promise<TRow[]> {
  const body = await readApiErrorBody(response);
  if (response.status === 401) throw new ApiRefusalError(fallback);
  if (!response.ok) throw loadRefusalFromBody(response.status, body, fallback, viewForbiddenReason);
  const rows = jsonObjectOrNull(body)?.[key];
  if (!Array.isArray(rows)) throw new ApiRefusalError(fallback);
  return rows as TRow[];
}

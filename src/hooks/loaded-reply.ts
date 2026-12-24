import {
  ApiRefusalError,
  isModuleGatedNotFound,
  jsonObjectOrNull,
  readApiErrorBody,
} from "@/lib/api-error-message";
import { loadRefusalFromBody } from "@/hooks/use-section-edit-state";

/**
 * The JSON object a read answered with, or a throw of the refusal to show
 * (#5347). Only for a reply whose success is a JSON object.
 *
 * A refusal follows {@link loadRefusalFromBody}, with `viewForbiddenReason` for
 * a bare 403. A 401 shows `fallback`, because the guards answer it with one bare
 * word ("Unauthorised"), and so does the guards' 404 for the same caller on a
 * module-gated path ({@link isModuleGatedNotFound}). A 2xx that is not an object
 * is no answer, so it shows `fallback` too. The caller catches with
 * `refusalMessageOr`, so a dropped connection never shows the browser's own words.
 */
export async function readLoadedObject(
  response: Response,
  fallback: string,
  viewForbiddenReason: string,
): Promise<Record<string, unknown>> {
  const body = await readApiErrorBody(response);
  if (response.status === 401 || isModuleGatedNotFound(response.status, body)) throw new ApiRefusalError(fallback);
  if (!response.ok) throw loadRefusalFromBody(response.status, body, fallback, viewForbiddenReason);
  const loaded = jsonObjectOrNull(body);
  if (loaded === null) throw new ApiRefusalError(fallback);
  return loaded;
}

/**
 * {@link readLoadedObject} for a route that answers with rows at `key`. An empty
 * list is only ever the server's own answer: a refused or unreadable reply must
 * not read as "nobody found", because someone acts on it.
 */
export async function readLoadedList<TRow>(
  response: Response,
  key: string,
  fallback: string,
  viewForbiddenReason: string,
): Promise<TRow[]> {
  const rows = (await readLoadedObject(response, fallback, viewForbiddenReason))[key];
  if (!Array.isArray(rows)) throw new ApiRefusalError(fallback);
  return rows as TRow[];
}

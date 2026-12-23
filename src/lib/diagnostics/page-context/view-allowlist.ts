/**
 * AI Diagnostics — NARROW THE BROWSER'S RAW VIEW STATE TO THE MATCHED ROUTE'S OWN
 * ALLOWLISTS (#2816). The ask route's gate 10 calls this before it builds the
 * selector.
 *
 * THE VIEW IS FILTERED TO THE MATCHED ROUTE'S OWN ALLOWLISTS HERE, by the same
 * degrade-don't-reject reasoning as the record id: the selector parser's rejection
 * is TOTAL, so one stray query parameter — a pagination key, an uppercase enum
 * spelling, an unregistered filter — would cost the operator their whole page
 * context. The browser sends its live URL state raw; this keeps what the row
 * explicitly permits and silently drops the rest. Nothing here is trusted: whatever
 * survives is re-validated by `parseDiagnosticsPageSelector` against the same
 * allowlists, so this filter can only ever NARROW what reaches the resolver, never
 * widen it.
 *
 * Status/tab spellings are normalised from the pages' own enum casing
 * (`PAYMENT_PENDING`) to the registry's token vocabulary (`payment-pending`) before
 * the allowlist test — a mapping, not a loosening: an unknown token still matches
 * nothing and is dropped.
 *
 * The result is a fresh object with exactly the five view fields, which the route
 * names one by one rather than spreading (see its note on gate 10).
 */

import type { MatchedDiagnosticsRoute } from "./match";
import { DIAGNOSTICS_PAGE_CONTEXT_BOUNDS } from "./types";

/** The browser's raw view state, as the ask route's body schema carries it. */
export interface RawDiagnosticsView {
  tab?: string;
  step?: string;
  status?: string;
  errorCode?: string;
  filters?: Record<string, string>;
}

/**
 * What survives the allowlists: the same five fields, each only when it passed. The
 * type is written out rather than inferred, because the selector names these fields
 * one by one — an inferred `{}` from an early return would make `.tab` a compile
 * error and invite a spread back.
 */
export type AllowlistedDiagnosticsView = RawDiagnosticsView;

function token(value: string | undefined): string | undefined {
  const normalised = value?.trim().toLowerCase().replace(/_/g, "-");
  return normalised && /^[a-z0-9][a-z0-9._-]*$/.test(normalised)
    ? normalised
    : undefined;
}

function pick(
  value: string | undefined,
  allowed: readonly string[],
): string | undefined {
  const candidate = token(value);
  return candidate && allowed.includes(candidate) ? candidate : undefined;
}

/** The filter entries the matched route permits; `undefined` when none survive. */
function allowlistFilters(
  route: MatchedDiagnosticsRoute["route"],
  rawFilters: Record<string, string>,
): Record<string, string> | undefined {
  const filters: Record<string, string> = {};
  let kept = 0;
  for (const [key, value] of Object.entries(rawFilters)) {
    // The bounds are IMPORTED, never restated (review finding, 13 Aug 2026).
    // The selector parser's rejection is total, so tightening `maxFilters` or
    // `filterValueMaxChars` there and not here would silently cost every
    // question its page context — the exact failure this filter exists to
    // avoid.
    if (kept >= DIAGNOSTICS_PAGE_CONTEXT_BOUNDS.maxFilters) break;
    if (!route.filterKeys.includes(key)) continue;
    const trimmed = value.trim();
    // An overlong or control-carrying value is DROPPED, not truncated: a
    // truncated filter value would tell the model the operator filtered by
    // something they did not.
    //
    // The C1 block (U+0080–U+009F) is in the class below because U+0085 is a
    // line terminator that JavaScript's `\s` does NOT match, so it survives
    // the evidence renderer's newline collapse and can fake a new bullet
    // inside the block. `page-context/parse.ts` refuses the same range; this
    // filter must never be the looser of the two, or a value kept here would
    // sink the whole selector there.
    if (
      trimmed.length === 0 ||
      trimmed.length > DIAGNOSTICS_PAGE_CONTEXT_BOUNDS.filterValueMaxChars ||
      /[\u0000-\u001f\u007f\u0080-\u009f]/.test(trimmed)
    ) {
      continue;
    }
    filters[key] = trimmed;
    kept += 1;
  }
  return kept > 0 ? filters : undefined;
}

export function allowlistDiagnosticsView(
  matched: MatchedDiagnosticsRoute | null,
  view: RawDiagnosticsView | undefined,
): AllowlistedDiagnosticsView {
  if (!matched || !view) return {};
  const { route } = matched;
  const out: AllowlistedDiagnosticsView = {};
  const tab = pick(view.tab, route.tabs);
  if (tab) out.tab = tab;
  const step = pick(view.step, route.steps);
  if (step) out.step = step;
  const status = pick(view.status, route.statuses);
  if (status) out.status = status;
  const errorCode = pick(view.errorCode, route.errorCodes);
  if (errorCode) out.errorCode = errorCode;
  if (view.filters) {
    const filters = allowlistFilters(route, view.filters);
    if (filters) out.filters = filters;
  }
  return out;
}

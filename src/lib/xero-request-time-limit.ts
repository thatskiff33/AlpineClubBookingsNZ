import { AsyncLocalStorage } from "node:async_hooks";

import type { XeroClient } from "xero-node";

import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { markXeroWriteUnanswered, xeroAnsweredWithRefusal, xeroConnectionNeverOpened, xeroWriteWentUnanswered } from "@/lib/xero-json";
import { XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";

/**
 * A TIME LIMIT ON ONE XERO REQUEST, KEPT ON THE WIRE (ALP-1154, `INV-PAY-183`;
 * every accounting call, ALP-1198, `INV-INT-039`).
 *
 * xero-node sets no time limit on an accounting call (`XERO_HTTP_TIMEOUT_MS`
 * reaches only the sign-in layer), so a stalled request could wait without end,
 * and one held up on its way could still reach Xero minutes later. At the limit
 * the request itself is aborted and its socket closed. Racing it against a timer
 * would only stop waiting for it.
 *
 * `withXeroRetry` runs each try of every accounting call in
 * `withXeroRequestTimeLimit`. A caller that needs a shorter limit runs its
 * request in one of its own inside that; the first limit to pass ends it.
 */

/**
 * The limit on every accounting request that has no shorter one, reads and
 * writes alike. Long, because a write cut short may still have been made and
 * then waits for an officer, and because a large report or a page of invoices
 * can take Xero tens of seconds. Short enough that one call, with its retries
 * and rate-limit waits, ends inside the webhook lease and the stale-operation
 * window (`xero-request-time-limit-windows.test.ts`).
 */
export const XERO_REQUEST_TIME_LIMIT_MS = 60_000;

/** How many times `withXeroRetry` sends a rate-limited call again, and the longest it waits each time. */
export const DEFAULT_XERO_MAX_RETRIES = 3;
export const DEFAULT_XERO_MAX_WAIT_SEC = 120;

interface LimitScope {
  /** Aborts at this limit, or at a longer one's around it if that passes first. */
  signal: AbortSignal;
  /** A request that could change something in Xero went out under this limit. */
  wrote: boolean;
  outer: LimitScope | undefined;
}

const activeLimit = new AsyncLocalStorage<LimitScope>();

/** Puts the limit the caller runs under, if any, on a request about to go out. */
const applyTimeLimit = (request: { method?: unknown; signal?: unknown }): void => {
  const active = activeLimit.getStore();
  if (!active) return;
  request.signal = active.signal;
  // A request handed a limit already passed is never sent.
  if (active.signal.aborted || String(request.method).toUpperCase() === "GET") return;
  for (let scope: LimitScope | undefined = active; scope; scope = scope.outer) scope.wrote = true;
};

/**
 * Makes a client's accounting requests keep the limit their caller runs under.
 * xero-node asks this hook before every request. Setting it sends nothing, so it
 * takes only the hook's setter and is not a `callXeroApi` request.
 */
export function installXeroRequestTimeLimit(accountingApi: Pick<XeroClient["accountingApi"], "setDefaultAuthentication">): void {
  accountingApi.setDefaultAuthentication({ applyToRequest: applyTimeLimit });
}

/** A request ended at its limit with no answer. `code` is set only on a write, which Xero may have made. */
export class XeroRequestTimedOutError extends Error {
  readonly code: typeof XERO_WRITE_UNANSWERED_ERROR_CODE | undefined;

  constructor(limitMs: number, wrote: boolean) {
    super(`The request to Xero timed out: no answer within ${limitMs / 1000} seconds, so it was ended.${wrote ? " Xero may have received it." : ""}`);
    this.name = "XeroRequestTimedOutError";
    this.code = wrote ? XERO_WRITE_UNANSWERED_ERROR_CODE : undefined;
  }
}

/** ALP-1270: a write that ended with no answer at all: its connection dropped, or its time limit passed. */
export function xeroWriteGotNoAnswer(error: unknown): boolean {
  return !getXeroErrorStatusCode(error) && (xeroWriteWentUnanswered(error) || (error instanceof XeroRequestTimedOutError && error.code !== undefined));
}

/**
 * Runs one Xero request, aborted `limitMs` after this is called. An aborted
 * request is thrown as a time-out with no status, so it reads as one Xero never
 * answered: it may have arrived. A write says so by its code
 * (`XERO_WRITE_UNANSWERED_ERROR_CODE`), which the failed operation keeps. An
 * answer that came first is thrown as it is, but marked where it leaves a write in
 * doubt as a time-out does: a dropped connection or a 5xx (ALP-1270). A refusal,
 * a connection that never opened and a failed read are never marked.
 */
export async function withXeroRequestTimeLimit<T>(limitMs: number, request: () => Promise<T>): Promise<T> {
  const limit = new AbortController();
  const outer = activeLimit.getStore();
  const scope: LimitScope = {
    signal: outer ? AbortSignal.any([outer.signal, limit.signal]) : limit.signal,
    wrote: false,
    outer,
  };
  const timer = setTimeout(() => limit.abort(), limitMs);
  try {
    return await activeLimit.run(scope, request);
  } catch (error) {
    // Only this limit's own end is this limit's to report; one around it that passed first reports its own.
    if (limit.signal.aborted && !getXeroErrorStatusCode(error)) {
      throw new XeroRequestTimedOutError(limitMs, scope.wrote);
    }
    // A time-out of a limit inside this one says so itself, by its code.
    if (error instanceof XeroRequestTimedOutError || !scope.wrote || xeroAnsweredWithRefusal(error) || xeroConnectionNeverOpened(error)) throw error;
    throw markXeroWriteUnanswered(error);
  } finally {
    clearTimeout(timer);
  }
}

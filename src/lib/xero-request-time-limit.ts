import { AsyncLocalStorage } from "node:async_hooks";

import type { XeroClient } from "xero-node";

import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";

/**
 * ALP-1154 (`INV-PAY-183`): A TIME LIMIT ON ONE XERO REQUEST, KEPT ON THE WIRE.
 *
 * xero-node sets no time limit on an accounting call (`XERO_HTTP_TIMEOUT_MS`
 * reaches only the sign-in layer), so a request held up on its way can still
 * reach Xero minutes later. A caller for which that matters runs its request in
 * `withXeroRequestTimeLimit`: at the limit the request itself is aborted and its
 * socket closed. Racing it against a timer would only stop waiting for it.
 *
 * Only a request made inside one is limited. Every other Xero call, a call on the
 * same shared client at the same moment included, goes out as it always has.
 */
const activeLimit = new AsyncLocalStorage<AbortSignal>();

/** Puts the limit the caller runs under, if any, on a request about to go out. */
const applyTimeLimit = (request: { signal?: unknown }): void => {
  const signal = activeLimit.getStore();
  if (signal) request.signal = signal;
};

/**
 * Makes a client's accounting requests keep the limit their caller runs under.
 * xero-node asks this hook before every request. Setting it sends nothing, so it
 * takes only the hook's setter and is not a `callXeroApi` request.
 */
export function installXeroRequestTimeLimit(accountingApi: Pick<XeroClient["accountingApi"], "setDefaultAuthentication">): void {
  accountingApi.setDefaultAuthentication({ applyToRequest: applyTimeLimit });
}

/**
 * Runs one Xero request, aborted `limitMs` after this is called. An aborted
 * request is thrown as a time-out with no status, so it reads as one Xero never
 * answered: it may have arrived. An answer that came first is thrown as it is.
 */
export async function withXeroRequestTimeLimit<T>(limitMs: number, request: () => Promise<T>): Promise<T> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), limitMs);
  try {
    return await activeLimit.run(limit.signal, request);
  } catch (error) {
    if (limit.signal.aborted && !getXeroErrorStatusCode(error)) {
      throw new Error(`The request to Xero timed out: no answer within ${limitMs / 1000} seconds, so it was ended.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

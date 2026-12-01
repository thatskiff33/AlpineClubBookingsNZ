/**
 * The one reading of GitHub's rate-limit signal, shared by the fragility
 * collector and the CI gates' Actions API reader (#5362, INV-SSOT). A response
 * with no headers carries no such signal.
 */
const header = (headers, name) => headers?.get?.(name) ?? null;

/**
 * True when a GitHub error response is a rate limit worth waiting out. A 403
 * is also what a bad token or missing access returns, and retrying that would
 * loop forever, so a 403 only counts when GitHub says the budget is spent.
 */
export function isRateLimited(status, headers) {
  if (status === 429) return true;
  if (status !== 403) return false;
  return header(headers, "x-ratelimit-remaining") === "0" || header(headers, "retry-after") !== null;
}

/**
 * The wait an answer asks for, from its own headers only (never this
 * machine's clock): `Retry-After` in seconds or as a date, else the primary
 * limit's `x-ratelimit-reset` against the answer's `Date`. Undefined when
 * the answer does not say.
 */
export function requestedWaitMs(headers) {
  const sentAt = Date.parse(header(headers, "date") ?? "");
  const retryAfter = header(headers, "retry-after")?.trim() ?? null;
  if (retryAfter !== null) {
    if (/^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;
    const until = Date.parse(retryAfter);
    if (Number.isFinite(until) && Number.isFinite(sentAt)) return Math.max(0, until - sentAt);
  }
  const reset = header(headers, "x-ratelimit-reset");
  if (header(headers, "x-ratelimit-remaining") === "0" && /^\d+$/.test(reset ?? "") && Number.isFinite(sentAt)) {
    return Math.max(0, Number(reset) * 1000 - sentAt);
  }
  return undefined;
}

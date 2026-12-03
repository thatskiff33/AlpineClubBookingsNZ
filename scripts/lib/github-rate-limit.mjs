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
 * An HTTP date as RFC 9110 sends it (IMF-fixdate, which is what GitHub
 * sends), in milliseconds; NaN for anything else. `Date.parse` alone would
 * also take "1.5" or "-5" as dates (#5362 review), so the shape is checked
 * first and a value that is not a real HTTP date gives no reading at all.
 */
const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const httpDateMs = (value) => (IMF_FIXDATE.test(value ?? "") ? Date.parse(value) : Number.NaN);

/**
 * How long until the primary limit resets: `x-ratelimit-reset` against the
 * answer's own `Date`, whatever is left of the budget. The fragility
 * collector uses it to keep a margin on a successful answer. Undefined when
 * the answer does not say.
 */
export function untilResetMs(headers) {
  const sentAt = httpDateMs(header(headers, "date"));
  const reset = header(headers, "x-ratelimit-reset");
  if (!/^\d+$/.test(reset ?? "") || !Number.isFinite(sentAt)) return undefined;
  return Math.max(0, Number(reset) * 1000 - sentAt);
}

/**
 * The wait a limited answer asks for, from its own headers only (never this
 * machine's clock): `Retry-After` in whole seconds or as an HTTP date, else,
 * only once the budget is spent (`x-ratelimit-remaining` is "0"), the time
 * until the primary limit resets. Undefined when the answer does not say.
 */
export function requestedWaitMs(headers) {
  const retryAfter = header(headers, "retry-after")?.trim() ?? null;
  if (retryAfter !== null) {
    if (/^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;
    const until = httpDateMs(retryAfter);
    const sentAt = httpDateMs(header(headers, "date"));
    if (Number.isFinite(until) && Number.isFinite(sentAt)) return Math.max(0, until - sentAt);
  }
  return header(headers, "x-ratelimit-remaining") === "0" ? untilResetMs(headers) : undefined;
}

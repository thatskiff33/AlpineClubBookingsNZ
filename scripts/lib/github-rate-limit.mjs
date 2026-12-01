/**
 * True when a GitHub error response is a rate limit worth waiting out: the
 * one reading of GitHub's rate-limit signal, shared by the fragility collector
 * and the CI gates' Actions API reader (#5362, INV-SSOT). A 403 is also what a
 * bad token or missing access returns, and retrying that would loop forever,
 * so a 403 only counts when GitHub says the budget is spent. A response with
 * no headers carries no such signal.
 */
export function isRateLimited(status, headers) {
  if (status === 429) return true;
  if (status !== 403) return false;
  const header = (name) => headers?.get?.(name) ?? null;
  return header("x-ratelimit-remaining") === "0" || header("retry-after") !== null;
}

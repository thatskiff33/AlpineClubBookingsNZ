/**
 * Was this operation REFUSED by a process-global Xero cooldown BEFORE any HTTP
 * call — i.e. never attempted against Xero — rather than attempted and failed?
 * (#2423 review F2)
 *
 * Keyed on the error NAME **plus its `preHttp` marker**, not `instanceof`.
 * Name-keying keeps this module decoupled from `xero-api-client`'s class
 * identities (which differ across the mock/live paths and under module mocking),
 * matching `getXeroApiErrorInfo` and `classifyOrganisationReadFailure`; reading
 * the plain `preHttp` property is equally identity-independent.
 *
 * The marker is the load-bearing part. `XeroDailyLimitError` has TWO
 * construction sites: the pre-HTTP daily gate (`throwIfXeroDailyLimitActive`,
 * also re-checked inside `getAuthenticatedXeroClient`) sets `preHttp: true`, but
 * `withXeroRetry` ALSO mints a fresh `XeroDailyLimitError` from a real HTTP 429
 * that Xero itself returned carrying `x-rate-limit-problem: day` — an ATTEMPTED
 * call — and that one carries `preHttp: false`. Keying on the bare name alone
 * (the pre-fix behaviour) would misclassify that attempted 429 as never-sent and
 * auto-re-drive an operation that may already have changed provider state.
 * Requiring `preHttp === true` makes "never attempted" a genuine invariant of
 * the classification rather than an accident of which queue types happen to
 * re-drive safely today: only a refusal raised before `fn()` ran is returned to
 * PENDING; every attempted failure — including a Xero-returned 429/day — keeps
 * the replayable FAILED path. On a pre-HTTP refusal the refused call sent
 * nothing, so it left no invoice, credit note or allocation to duplicate and no
 * provider-side state for a re-drive to collide with, whatever the queue type. `XeroTransientOutageError`
 * has only the pre-HTTP construction site, but is marked and checked the same
 * way for symmetry and to stay safe if a post-HTTP use is ever added.
 *
 * `XeroContactEnvironmentUnknownError` (#3036) joins them on the same terms: the
 * environment-role gate that raises it runs before the request is built, so it
 * cannot have reached Xero, and it carries the same `preHttp` marker so the
 * requirement below is a check rather than a courtesy. The state it reports is
 * transient in exactly the way a re-drive needs — an unreadable
 * `EnvironmentSafetySettings` row, or a declaration that has since been set — so
 * an operation refused by it is the clearest case there is of one that belongs
 * back on PENDING rather than needing a hand requeue.
 */
export function isXeroCooldownRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const isCooldownName =
    error.name === "XeroTransientOutageError" ||
    error.name === "XeroDailyLimitError" ||
    /*
      #3036: the environment-role gate inside `callXeroApi` refuses a Xero
      MUTATION while nothing has declared whether this installation is the club's
      live site or a copy. It sits ahead of `withXeroRetry` and ahead of the
      usage meter, so its refusal is pre-HTTP by construction and the class
      carries `preHttp = true` — which is what the requirement below then
      verifies rather than assumes. Without this name the refusal took the
      ordinary path, and twelve of fifteen handlers have written `status: FAILED`
      by that point, leaving never-attempted operations terminally failed: the
      defect this predicate exists to prevent (#2423 F2).
    */
    error.name === "XeroContactEnvironmentUnknownError" ||
    // #5655 (INV-INT-059): the module was switched off, asked at the same place.
    error.name === "XeroModuleOffError";
  return (
    isCooldownName && (error as { preHttp?: unknown }).preHttp === true
  );
}

/**
 * A whole-club subscription billing preview (`buildSubscriptionBillingPreview`
 * with no `memberIds`) reads every member in the database, and the realdb
 * suites share one race database. Its `exceptions`, and the confirm's
 * `exceptionCount`, therefore include whatever members other suites left
 * there: a suite that asserted the whole list or the count passed or failed on
 * those leftovers (#5667).
 *
 * This is the one way a realdb suite reads such a preview's exceptions: only
 * those that name a member the suite owns. An exception that names no member
 * (a family's warning, the club's missing Xero mapping) is left out as well,
 * because nothing on it says whose it is.
 * `whole-club-billing-preview-scope-census.test.ts` refuses any other read.
 */
export function billingExceptionsFor<E extends { memberId: string | null }>(
  preview: { readonly exceptions: readonly E[] },
  ownsMember: (memberId: string) => boolean,
): E[] {
  return preview.exceptions.filter((item) => item.memberId !== null && ownsMember(item.memberId));
}

// The accessibility fixture's guard against a page that moves itself while axe
// runs (#5683). Kept free of Playwright's runtime so a unit test can drive it
// with a fake page, like axe-failure-summary.ts.

// How many times an audit is repeated at the page's new URL after the page
// moved during the previous attempt. A page still moving after that fails.
export const NAVIGATED_DURING_SCAN_RETRIES = 2;

export type AuditedPage = { url(): string; isClosed(): boolean };

export type SettledAudit<R> =
  | { url: string; result: R }
  | { url: string; error: unknown }
  | { closed: true }
  | { url: string; visited: string[] };

// Runs `audit` and keeps its outcome only if the page is still on the URL it
// started on. A move during the audit (a redirect, a client-side route change,
// a page writing its own query) means axe read a document that was partly the
// old page and partly the new one, so that attempt is discarded, whether it
// succeeded or threw, and the audit runs again at the new URL. A page still
// moving after the last retry returns every URL it was seen on, ending at `url`.
export async function auditSettledUrl<R>(
  page: AuditedPage,
  audit: () => Promise<R>,
  retries = NAVIGATED_DURING_SCAN_RETRIES,
): Promise<SettledAudit<R>> {
  const visited: string[] = [];
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const url = page.url();
    visited.push(url);
    let outcome: SettledAudit<R>;
    try {
      outcome = { url, result: await audit() };
    } catch (error) {
      outcome = { url, error };
    }
    if (page.isClosed()) return { closed: true };
    if (page.url() === url) return outcome;
  }
  const url = page.url();
  visited.push(url);
  return { url, visited };
}

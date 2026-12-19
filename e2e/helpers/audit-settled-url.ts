// The accessibility fixture's guard against a page that moves itself while axe
// runs (#5683). Kept free of Playwright's runtime so a unit test can drive it
// with a fake page, like axe-failure-summary.ts.

// How many times an audit is repeated at the page's new URL after the page
// moved during the previous attempt. A page still moving after that fails.
// One more than Booking Requests needs when opened bare: it moves itself twice
// as its counts load, and a debounced filter write can add another move inside
// one scan; each attempt is bounded, and a false failure costs more than one
// more audit.
export const NAVIGATED_DURING_SCAN_RETRIES = 3;

// Only a web page is audited: not `about:blank`, a browser error page or a
// `data:` document, whose pathname would name no page of the app.
export function isAuditableUrl(url: string) {
  return /^https?:/.test(url);
}

type AuditedPage = { url(): string; isClosed(): boolean };

type SettledAudit<R> =
  | { url: string; result: R }
  | { url: string; error: unknown }
  | { closed: true }
  | { url: string; notAuditable: true };

// Runs `audit` and keeps its outcome only if the page is still on the URL it
// started on. A move during the audit (a redirect, a client-side route change,
// a page writing its own query) means axe read a document that was partly the
// old page and partly the new one, so that attempt is discarded, whether it
// succeeded or threw, and the audit runs again at the new URL. A page still
// moving after the last retry returns an error naming every URL it was seen
// on, ending at `url`, which the fixture reports like any other audit error,
// unless its last move took it off the web: that is `notAuditable`, as on any
// attempt.
// A closed page returns `closed` only when there is nothing to keep: the audit
// threw, or the page moved and cannot be audited again.
export async function auditSettledUrl<R>(
  page: AuditedPage,
  audit: () => Promise<R>,
  retries = NAVIGATED_DURING_SCAN_RETRIES,
): Promise<SettledAudit<R>> {
  const visited: string[] = [];
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const url = page.url();
    visited.push(url);
    // Checked on every attempt: a page can move itself off the web mid-audit.
    if (!isAuditableUrl(url)) return { url, notAuditable: true };
    let outcome: SettledAudit<R>;
    try {
      outcome = { url, result: await audit() };
    } catch (error) {
      outcome = { url, error };
    }
    const stayed = page.url() === url;
    // A finished audit of the page it started on stands even if the page has
    // closed since: what axe read was that page, whole.
    if (stayed && "result" in outcome) return outcome;
    if (page.isClosed()) return { closed: true };
    if (stayed) return outcome;
  }
  const url = page.url();
  // The same rule as every attempt: a page whose last move took it off the web
  // is not an app page, whichever attempt it left on.
  if (!isAuditableUrl(url)) return { url, notAuditable: true };
  visited.push(url);
  return { url, error: `page kept navigating during the audit (${retries} retries): ${visited.join(" → ")}` };
}

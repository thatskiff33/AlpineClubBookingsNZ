import { expect, test, type Page } from "./helpers/accessibility";
import { adminHref, adminUrlPattern } from "./helpers/admin-url";
import { storageStatePath } from "./helpers/auth";
import { E2E_ADMIN } from "./helpers/fixtures";
import type { BookingRequestPendingCounts } from "@/lib/admin-booking-request-pending-counts";
import {
  BOOKING_REQUEST_PENDING_COUNTS_PATH,
  buildBookingRequestsHref,
} from "@/lib/admin-booking-requests-path";

// Back and Forward over an address a page wrote itself (Sekreton ALP-924).
//
// `replaceOwnSearch` (src/hooks/own-address.ts) writes a page's query with a
// native `history.replaceState`, and Next's patch on `replaceState` tells the
// router. Next restores an entry on Back or Forward only when its history state
// carries Next's `__NA` marker; without it, `handlePopState` reloads the page.
// Two things could leave an entry without it:
//   * on a full load a page's first effects run before Next patches
//     `replaceState` (Payments writes its default date range in its first
//     effect), so the writer waits a microtask;
//   * production turns on Sentry's history breadcrumbs
//     (src/instrumentation-client.ts), which wrap `replaceState` before
//     hydration, so "someone has wrapped it" never meant "Next has".
// `standInForSentry` wraps both history methods before any page script, as
// Sentry does, and each test opens its page by a full load, so the writer's
// first write meets the same wrapper production does.
//
// Every move stays inside one document: a reload is caught by a per-document
// counter the init script keeps in sessionStorage. Next's route announcer (an
// `aria-live` region) must stay silent through a page's own moves, and focus
// must stay where it was.
//
// Read-only: admin pages opened, one GET answered locally, nothing written.
test.use({ storageState: storageStatePath(E2E_ADMIN.email) });

const LOADS_KEY = "alp924-document-loads";

type StandInWindow = Window & { __foreignHistoryWrites?: number };

/** Wraps `history.replaceState` and `pushState` before hydration, as Sentry's history breadcrumbs do, and counts document loads. */
async function standInForSentry(page: Page) {
  await page.addInitScript((loadsKey) => {
    if (window !== window.top) return;
    sessionStorage.setItem(loadsKey, String(Number(sessionStorage.getItem(loadsKey) ?? "0") + 1));
    const target = window as StandInWindow;
    target.__foreignHistoryWrites = 0;
    for (const method of ["replaceState", "pushState"] as const) {
      const wrapped = history[method];
      history[method] = function foreignHistoryWrapper(this: History, ...args: Parameters<History["replaceState"]>) {
        target.__foreignHistoryWrites = (target.__foreignHistoryWrites ?? 0) + 1;
        return wrapped.apply(this, args);
      };
    }
  }, LOADS_KEY);
}

/** How many documents this tab has loaded since the init script was added. */
function documentLoads(page: Page): Promise<number> {
  return page.evaluate((loadsKey) => Number(sessionStorage.getItem(loadsKey) ?? "0"), LOADS_KEY);
}

/** Whether the current history entry carries Next's marker, so Back or Forward to it restores rather than reloads. */
function entryIsNexts(page: Page): Promise<boolean> {
  return page.evaluate(() => (history.state as { __NA?: unknown } | null)?.__NA === true);
}

/** What Next's route announcer (its `aria-live` region) currently says. */
function routeAnnouncement(page: Page): Promise<string> {
  return page.evaluate(
    () => document.querySelector("next-route-announcer")?.shadowRoot?.textContent?.trim() ?? "",
  );
}

/** A settled page: its address, no loading skeleton, its heading, a title (flake invariant 9). */
async function expectSettled(page: Page, url: RegExp | string, heading: string) {
  await expect(page).toHaveURL(url);
  await expect(page.locator("[data-route-loading]")).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
  await expect(page).toHaveTitle(/\S/);
}

/**
 * Leaves for another admin page by its sidebar link, a client-side navigation
 * inside the same document, and returns the address it settled on.
 */
async function leaveBySidebar(page: Page): Promise<string> {
  const here = new URL(page.url()).pathname;
  const links = page.getByRole("navigation", { name: "Admin sections" }).getByRole("link");
  await expect(links.first()).toBeVisible();
  const hrefs = await links.evaluateAll((anchors) =>
    anchors.map((anchor) => (anchor as HTMLAnchorElement).getAttribute("href") ?? ""),
  );
  const index = hrefs.findIndex((href) => href.startsWith("/") && new URL(href, page.url()).pathname !== here);
  expect(index, "the sidebar links another admin page").toBeGreaterThanOrEqual(0);
  await links.nth(index).click();
  await expect(page).not.toHaveURL((url) => url.pathname === here);
  await expect(page.locator("[data-route-loading]")).toHaveCount(0);
  await expect(page).toHaveTitle(/\S/);
  // A page reached this way may write its own query too: wait until it has.
  await expect.poll(() => entryIsNexts(page)).toBe(true);
  return page.url();
}

/** Back to `ownUrl` and Forward to `awayUrl`, inside one document, each entry restored by Next. */
async function expectBackAndForward(page: Page, ownUrl: string, awayUrl: string, heading: string) {
  const loads = await documentLoads(page);

  await page.goBack();
  await expectSettled(page, ownUrl, heading);
  expect(await entryIsNexts(page)).toBe(true);
  expect(await documentLoads(page), "Back reloaded the page").toBe(loads);

  await page.goForward();
  await expect(page).toHaveURL(awayUrl);
  await expect(page.locator("[data-route-loading]")).toHaveCount(0);
  await expect(page).toHaveTitle(/\S/);
  expect(await documentLoads(page), "Forward reloaded the page").toBe(loads);

  // Leave the page this test owns settled for the fixture's teardown audit.
  await page.goBack();
  await expectSettled(page, ownUrl, heading);
  expect(await documentLoads(page), "Back reloaded the page").toBe(loads);
}

test("Payments opened by a full load writes its date range where Back and Forward restore it (ALP-924)", async ({
  page,
}) => {
  await standInForSentry(page);
  const ownPattern = adminUrlPattern(adminHref("payments"), { requiredParam: "lastUpdatedFrom" });

  await page.goto(adminHref("payments"));
  await expectSettled(page, ownPattern, "Payments");
  await expect(page).toHaveURL(/[?&]lastUpdatedTo=/);
  expect(await documentLoads(page)).toBe(1);

  // The first write went out under the stand-in wrapper and the entry kept Next's marker.
  await expect.poll(() => entryIsNexts(page)).toBe(true);
  expect(
    await page.evaluate(() => (window as StandInWindow).__foreignHistoryWrites ?? 0),
    "the stand-in wrapper sat under the page's writes",
  ).toBeGreaterThan(0);
  expect(await routeAnnouncement(page), "the page's own write was announced as a new page").toBe("");

  const ownUrl = page.url();
  const awayUrl = await leaveBySidebar(page);
  await expectBackAndForward(page, ownUrl, awayUrl, "Payments");
});

// Pending work on the Changes tab only, so the page's own rule (#4969) moves a
// bare link there. The panel under the tab reads the real, seeded queue.
const COUNTS_WITH_WORK_ON_CHANGES_ONLY = {
  bookingReviews: 0,
  lockedPeriodChangeRequests: 1,
  policyExceptionRequests: 0,
  publicBookingRequests: 0,
} satisfies BookingRequestPendingCounts;

test("Booking Requests' own tab moves keep focus, stay unannounced, and survive Back and Forward (ALP-924)", async ({
  page,
}) => {
  await standInForSentry(page);
  const approvalsHref = buildBookingRequestsHref("approvals");
  const changesHref = buildBookingRequestsHref("changes");

  // The first counts read is held until the page has made its first move and
  // the spec has put focus on a tab, so the second move happens under focus.
  let releaseCounts!: () => void;
  const countsHeld = new Promise<void>((resolve) => {
    releaseCounts = resolve;
  });
  let countsReads = 0;
  await page.route(
    (url) => url.pathname === BOOKING_REQUEST_PENDING_COUNTS_PATH,
    async (route) => {
      countsReads += 1;
      if (countsReads === 1) await countsHeld;
      await route.fulfill({ json: COUNTS_WITH_WORK_ON_CHANGES_ONLY });
    },
  );

  await page.goto(adminHref("booking-requests"));
  await expectSettled(page, adminUrlPattern(approvalsHref), "Booking Requests");
  const approvals = page.getByRole("tab", { name: /^Approvals/, selected: true });
  await expect(approvals).toBeVisible();
  await approvals.focus();

  releaseCounts();
  await expectSettled(page, adminUrlPattern(changesHref), "Booking Requests");
  await expect(page.getByRole("tab", { name: /^Changes/, selected: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: /^Approvals/ }), "the page's own move took focus").toBeFocused();
  expect(await routeAnnouncement(page), "the page's own moves were announced as a new page").toBe("");
  await expect.poll(() => entryIsNexts(page)).toBe(true);
  expect(await documentLoads(page)).toBe(1);

  const ownUrl = page.url();
  const awayUrl = await leaveBySidebar(page);
  await expectBackAndForward(page, ownUrl, awayUrl, "Booking Requests");
  await expect(page.getByRole("tab", { name: /^Changes/, selected: true })).toBeVisible();
});

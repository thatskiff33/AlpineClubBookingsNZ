import { expect, test, type Page } from "./helpers/accessibility";
import { adminHref, adminUrlPattern } from "./helpers/admin-url";
import { storageStatePath } from "./helpers/auth";
import { E2E_ADMIN } from "./helpers/fixtures";
import type { BookingRequestPendingCounts } from "@/lib/admin-booking-request-pending-counts";
import {
  BOOKING_REQUEST_PENDING_COUNTS_PATH,
  buildBookingRequestsHref,
} from "@/lib/admin-booking-requests-path";

// Does an admin page that rewrites its own address lose its page title while it
// does (Sekreton ALP-903)? Flake invariant 9 in docs/E2E_PLAYWRIGHT.md said so,
// from reading the code. This spec asks a browser, and the browser says yes:
// the `<title>` element left the document at the first move (to
// `tab=approvals`), and a non-empty title returned. Likely the router removes
// it as it commits the move and restores it with the page's metadata.
//
// Booking Requests is the page with two such moves: opened from a link that
// names no tab, its Approvals panel writes `?tab=approvals`, and once the
// pending counts arrive the page replaces to the first tab with work (#4969).
// The counts are the only thing this spec fulfils itself, so the second move
// always happens and always after the first; the page, the router and the
// title are the built app's own.
//
// Read-only: one admin page opened, one GET answered locally, nothing written,
// nothing for a retry to undo.
test.use({ storageState: storageStatePath(E2E_ADMIN.email) });

type TitleRecord = {
  /** The first non-blank title this document had, and the address it had it at. */
  first: { title: string; href: string } | null;
  /** Every time the title went blank after that, with the address at that moment. */
  blanks: Array<{ href: string; atMs: number; restoredAfterMs: number | null }>;
  /** Every address the document moved to without loading a new document. */
  addresses: Array<{ href: string; title: string }>;
  /**
   * Every time a `<title>` element left the document after the first title,
   * with the address at that moment, whether or not one came back in the same
   * task. Recorded on every run, however fast the page restores it.
   */
  titleRemovals: Array<{ href: string }>;
};

type RecorderWindow = Window & {
  __titleRecorder?: { drain: () => TitleRecord };
};

/**
 * Watches the document title from before the page's first script. A poll would
 * miss a title that is gone for one frame; a MutationObserver is told about
 * every change. `blanks` is sticky: an episode stays recorded after the title
 * comes back.
 *
 * A blank counts when the title is empty at the moment the observer is told,
 * the earliest moment any other code (axe, a screen reader's event) could run.
 * A title taken out and put back inside one task is never empty to anyone and
 * is not a blank, so whether a move shows one depends on how fast the page's
 * metadata arrives. `titleRemovals` does not: every removal is recorded. A
 * document that has not had a title yet (the initial parse) records neither.
 */
async function recordTitle(page: Page) {
  await page.addInitScript(() => {
    const record: TitleRecord = {
      first: null,
      blanks: [],
      addresses: [],
      titleRemovals: [],
    };
    let open: TitleRecord["blanks"][number] | null = null;

    // The page title is an HTML `<title>`; an SVG icon's `<title>` is not.
    const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
    const hasTitleElement = (node: Node) =>
      node instanceof Element &&
      ((node.namespaceURI === HTML_NAMESPACE && node.localName === "title") ||
        node.getElementsByTagNameNS(HTML_NAMESPACE, "title").length > 0);

    const read = (mutations: MutationRecord[]) => {
      if (record.first !== null) {
        for (const mutation of mutations) {
          for (const node of mutation.removedNodes) {
            if (hasTitleElement(node)) record.titleRemovals.push({ href: location.href });
          }
        }
      }
      const title = document.title.trim();
      if (record.first === null) {
        if (title) record.first = { title, href: location.href };
        return;
      }
      if (!title && open === null) {
        open = { href: location.href, atMs: performance.now(), restoredAfterMs: null };
        record.blanks.push(open);
      } else if (title && open !== null) {
        open.restoredAfterMs = performance.now() - open.atMs;
        open = null;
      }
    };

    const observer = new MutationObserver(read);
    observer.observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    // The Navigation API reports `history.replaceState` and `pushState` without
    // this spec patching either, so the router runs unmodified. The router may
    // also replace the entry in place to store its own state; only a change of
    // address is a move.
    let lastHref = location.href;
    const navigation = (window as unknown as { navigation?: EventTarget }).navigation;
    navigation?.addEventListener("currententrychange", () => {
      if (location.href === lastHref) return;
      lastHref = location.href;
      record.addresses.push({ href: location.href, title: document.title.trim() });
    });

    (window as RecorderWindow).__titleRecorder = {
      drain: () => {
        read(observer.takeRecords());
        return record;
      },
    };
  });
}

/** What the recorder has seen in the current document, pending changes included. */
async function titleRecord(page: Page): Promise<TitleRecord> {
  return page.evaluate(() => {
    const recorder = (window as RecorderWindow).__titleRecorder;
    if (!recorder) throw new Error("The title recorder is not installed in this document");
    return recorder.drain();
  });
}

const CONTROL_URL = "https://title-recorder.test/control";
const CONTROL_PAGE =
  '<!doctype html><html lang="en"><head><title>Recorder control</title></head><body><main><h1>Recorder control</h1></main></body></html>';

// Pending work on the Changes tab only, so the page's own rule (#4969) moves a
// bare link there. The panel under the tab reads the real, seeded queue.
const COUNTS_WITH_WORK_ON_CHANGES_ONLY = {
  bookingReviews: 0,
  lockedPeriodChangeRequests: 1,
  policyExceptionRequests: 0,
  publicBookingRequests: 0,
} satisfies BookingRequestPendingCounts;

/** An address as the router writes it: path and query, no origin. */
function pathAndSearch(href: string) {
  const url = new URL(href);
  return `${url.pathname}${url.search}`;
}

test("Booking Requests removes its page title when a bare link selects a tab (ALP-903, until fixed)", async ({
  page,
}, testInfo) => {
  // What the probe has shown, and on which runs, is recorded once, in flake
  // invariant 9 of docs/E2E_PLAYWRIGHT.md. The last assertion states the
  // defect rather than `test.fail` marking the test, so any other failure (the
  // page, a step, the teardown audit) still fails the suite.
  await recordTitle(page);

  await test.step("the recorder reports a title that is gone for less than a frame", async () => {
    await page.route(CONTROL_URL, (route) =>
      route.fulfill({ contentType: "text/html", body: CONTROL_PAGE }),
    );
    await page.goto(CONTROL_URL);
    await expect(page).toHaveTitle("Recorder control");
    const loaded = await titleRecord(page);
    expect(loaded.blanks).toEqual([]);
    expect(loaded.titleRemovals).toEqual([]);

    // Removed and restored inside one task, with only a microtask between: no
    // frame is drawn and no timer runs while the title is missing.
    const control = await page.evaluate(async () => {
      const title = document.querySelector("title")!;
      title.remove();
      await Promise.resolve();
      document.head.append(title);
      await Promise.resolve();
      return (window as RecorderWindow).__titleRecorder!.drain();
    });
    expect(control.first).toEqual({ title: "Recorder control", href: CONTROL_URL });
    expect(control.titleRemovals).toEqual([{ href: CONTROL_URL }]);
    expect(control.blanks).toHaveLength(1);
    expect(control.blanks[0]).toEqual({
      href: CONTROL_URL,
      atMs: expect.any(Number),
      restoredAfterMs: expect.any(Number),
    });
    await expect(page).toHaveTitle("Recorder control");
  });

  const bareHref = adminHref("booking-requests");
  const approvalsHref = buildBookingRequestsHref("approvals");
  const changesHref = buildBookingRequestsHref("changes");

  // The first counts read is held until the page has made its first move, so
  // the two moves cannot merge into one. Later rereads (window focus, tab
  // visibility) are answered at once with the same counts.
  let releaseCounts!: () => void;
  const countsHeld = new Promise<void>((resolve) => {
    releaseCounts = resolve;
  });
  // Resolved by the route handler itself, so the spec knows the read is held
  // without racing the handler against the address change.
  let countsRequested!: () => void;
  const firstCountsRead = new Promise<void>((resolve) => {
    countsRequested = resolve;
  });
  let countsReads = 0;
  await page.route(
    (url) => url.pathname === BOOKING_REQUEST_PENDING_COUNTS_PATH,
    async (route) => {
      countsReads += 1;
      if (countsReads === 1) {
        countsRequested();
        await countsHeld;
      }
      await route.fulfill({ json: COUNTS_WITH_WORK_ON_CHANGES_ONLY });
    },
  );

  // Every server round trip a soft navigation makes, so the last check below
  // runs after the last of them has delivered its whole body.
  const softNavigations: Array<Promise<unknown>> = [];
  page.on("request", (request) => {
    if (request.headers()["rsc"] !== "1") return;
    // Caught at once, so a request that fails before the step awaits it
    // cannot surface as an unhandled rejection; the await below still sees it.
    const delivered = request.response().then((response) => response?.finished());
    delivered.catch(() => undefined);
    softNavigations.push(delivered);
  });

  await test.step("first move: the Approvals panel names its tab in the address", async () => {
    await page.goto(bareHref);
    await expect(page).toHaveURL(adminUrlPattern(approvalsHref));
    await expect(page).toHaveTitle(/\S/);
    await expect(
      page.getByRole("tab", { name: /^Approvals/, selected: true }),
    ).toBeVisible();
    await firstCountsRead;
    expect(countsReads, "only the held counts read has been made").toBe(1);
  });

  await test.step("second move: the counts arrive and the page selects the tab with work", async () => {
    releaseCounts();
    await expect(page).toHaveURL(adminUrlPattern(changesHref));
    await expect(
      page.getByRole("tab", { name: /^Changes/, selected: true }),
    ).toBeVisible();
    const panel = page.getByRole("tabpanel", { name: /^Changes/ });
    await expect(panel.getByRole("button", { name: "Requested", exact: true })).toBeVisible();
    await expect(panel.getByText("Loading...", { exact: true })).toHaveCount(0);
    await Promise.all(softNavigations);
  });

  const record = await titleRecord(page);
  await testInfo.attach("title-record", {
    body: JSON.stringify(record, null, 2),
    contentType: "application/json",
  });

  // Both moves happened, in order, inside the one document that had the title.
  const origin = new URL(page.url()).origin;
  expect(record.first, "the page had a title before it moved").toEqual({
    title: expect.stringMatching(/\S/),
    href: `${origin}${bareHref}`,
  });
  expect(record.addresses.map((address) => address.href)).toEqual([
    `${origin}${approvalsHref}`,
    `${origin}${changesHref}`,
  ]);

  // Leave a settled page for the fixture's teardown audit (flake invariant 9),
  // before the claim, so the one assertion that fails is the claim itself.
  await expect(page).toHaveURL(adminUrlPattern(changesHref));
  await expect(page.locator("[data-route-loading]")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { level: 1, name: "Booking Requests" }),
  ).toBeVisible();
  await expect(page).toHaveTitle(/\S/);

  // The defect under test, as the product behaves today: the `<title>` element
  // leaves the document at the first move. Only a removal at that move's
  // address counts, so one elsewhere (the bare address, say) cannot keep this
  // green once that removal is gone. Whether the title is also seen blank
  // depends on timing, so the blanks are in the attachment and not asserted.
  //
  // The fix that keeps the title makes this fail. Then replace it with
  // `expect(record.blanks).toEqual([])` (nothing anywhere, the bare address
  // included) as the required check, rename the test and update flake
  // invariant 9. Add `expect(record.titleRemovals).toEqual([])` too, unless the
  // fix swaps the `<title>` element for a new one without the title ever being
  // empty: then a removal is no defect, and `titleRemovals` is relaxed (left
  // in the attachment, or checked only for a non-empty title after each).
  expect(
    record.titleRemovals.filter((removal) => pathAndSearch(removal.href) === approvalsHref),
    "ALP-903: the `<title>` element is expected to leave the document at `?tab=approvals` as the page rewrites its own address; if it no longer does, flip this assertion",
  ).not.toEqual([]);
});

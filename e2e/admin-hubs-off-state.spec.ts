import { expect, test } from "./helpers/accessibility";
import { storageStatePath } from "./helpers/auth";
import { E2E_ADMIN } from "./helpers/fixtures";
import { ADMIN_HUBS, ADMIN_PAGES, resolveAdminHref } from "@/lib/admin-hubs";
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";

// The admin hubs, switched off (epic #4468, C17 #4814): what every officer gets
// today. For one moved page per hub, chosen from the registry, the old URL
// renders and the hub URL answers 307 back to it with the query kept. The
// redirect rules have unit tests (`next-config-admin-hub-urls.test.ts`); this
// proves the built app serves them. `admin-hubs.spec.ts` is the on-state twin,
// and C18 (#4815) retires this file when it flips the switch.
test.skip(
  ADMIN_HUBS_LIVE,
  "Admin hubs are on: admin-hubs.spec.ts covers the redirects in this state",
);

test.use({ storageState: storageStatePath(E2E_ADMIN.email) });

/** A redirect's target, resolved against any origin, for comparison by part. */
function target(location: string): URL {
  return new URL(location, "http://hubs.invalid");
}

/**
 * The first moved, menu-listed static page of `hubKey` that the seeded Full
 * Admin can open with no module switched on and no special admission rule, so
 * the check does not depend on a module another spec toggles.
 */
function samplePage(hubKey: string) {
  return ADMIN_PAGES.find(
    (entry) =>
      entry.hub === hubKey &&
      entry.moved &&
      entry.kind === "page" &&
      entry.admission === "area" &&
      entry.flags.length === 0 &&
      !entry.oldPath.includes("["),
  );
}

// Home's dashboard keeps its URL, so it has nothing to redirect.
for (const hub of ADMIN_HUBS.filter((entry) => entry.key !== "dashboard")) {
  test(`${hub.label}: the old URL renders and the hub URL redirects to it`, async ({
    page,
  }) => {
    const sample = samplePage(hub.key);
    expect(
      sample,
      `${hub.label} has no moved static page without a module or special rule to check`,
    ).toBeDefined();
    const oldHref = resolveAdminHref(sample!, false);
    const hubHref = resolveAdminHref(sample!, true);
    expect(hubHref).not.toBe(oldHref);

    // Served in place by the rewrite: a 200, not a redirect to somewhere else.
    const rendered = await page.request.get(`${oldHref}?hub=1`, { maxRedirects: 0 });
    expect(rendered.status(), `${oldHref} should render`).toBe(200);

    const res = await page.request.get(`${hubHref}?hub=1`, { maxRedirects: 0 });
    expect(res.status(), `${hubHref} should redirect`).toBe(307);
    const location = target(res.headers()["location"] ?? "");
    expect(location.pathname).toBe(oldHref);
    expect(location.searchParams.get("hub")).toBe("1");
  });
}

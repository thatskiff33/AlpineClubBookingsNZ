import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";

import { expect, test } from "./helpers/accessibility";
import {
  MOVED_STATIC_PAGES,
  adminHref,
  adminSettledUrl,
  adminUrl,
  adminUrlPattern,
  isSelfMovingAdminPage,
  redirectTarget,
} from "./helpers/admin-url";
import { loginPersona, proveRecentAuth, storageStatePath } from "./helpers/auth";
import { E2E_ADMIN, ROLE_PERSONAS } from "./helpers/fixtures";
import { hubLinkName } from "./helpers/hub-link-name";
import {
  ADMIN_HUBS,
  ADMIN_RETIRED_PAGES,
  getAdminPage,
  resolveAdminHref,
  retiredAdminPageHref,
  retiredAdminPageSources,
  type AdminPageId,
} from "@/lib/admin-hubs";
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";
import { PREVIEW_VIEW_ONLY_MESSAGE } from "@/lib/admin-preview-message";
import { SEEDED_ROLE_DRAWN_HUB_LABELS } from "@/lib/__tests__/support/admin-menu-role-hubs";

// The admin hubs, switched on (epic #4468, C17 #4814): the moved and retired
// pages' redirects, the role menu and its switcher, Preview as role, and the
// command palette. Every expectation is read from the hub registry, never
// written by hand.
//
// The hub URLs exist only while `ADMIN_HUBS_LIVE` is true, as it is since C18
// (#4815), the PR where this file first ran. Were the switch set back to false
// (the rollback), this file would skip, every spec that expects admin URLs
// would follow `adminUrl(id)` to the old URLs, and `admin-hubs-off-state.spec.ts`
// would prove the off-state redirects instead.
test.skip(
  !ADMIN_HUBS_LIVE,
  "Admin hubs are off (rollback): admin-hubs-off-state.spec.ts covers this state",
);

// No serial group: nothing here hands state to the next test, so one failure
// must not hide the rest (the first run, at C18, is the one that needs every
// result). The two-role test sets its own roles and restores them in `finally`.

// A private login bucket for E2E_ADMIN, the most shared login in the suite
// (see submitLoginForm). Outside syntheticClientIp's 10.99.0.0/16.
const ADMIN_GRANT_IP = "10.48.14.1";

/** The hub links the sidebar shows, as the C14 role menu renders them. */
function hubLinks(page: Page) {
  return page
    .getByRole("navigation", { name: "Admin sections" })
    .getByRole("link");
}

/**
 * The hubs a seeded role's sidebar draws, as `admin-menu-role.test.ts` pins
 * them: the role's hubs less any whose root it cannot open (C13, C14).
 */
function hubsFor(role: string): string[] {
  const labels = SEEDED_ROLE_DRAWN_HUB_LABELS[role];
  if (!labels) throw new Error(`no seeded hub row for ${role}`);
  return [...labels];
}

/**
 * The sidebar links exactly these hubs, in order, by the name a screen reader
 * announces (`hubLinkName`: the label, then any count badge's spoken text).
 */
async function expectHubMenu(page: Page, labels: readonly string[]) {
  const links = hubLinks(page);
  await expect(links).toHaveCount(labels.length);
  for (const [index, label] of labels.entries()) {
    await expect(links.nth(index)).toHaveAccessibleName(
      hubLinkName(label),
    );
  }
}

/** Opens the command palette with its shortcut, once the page has hydrated. */
async function openPalette(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Search admin features" });
  // The shortcut listener attaches on hydration; retry until it answers.
  await expect(async () => {
    if (!(await dialog.isVisible())) {
      await page.keyboard.press("ControlOrMeta+k");
    }
    await expect(dialog).toBeVisible({ timeout: 1_000 });
  }).toPass();
  return dialog;
}

function paletteSearch(dialog: Locator) {
  return dialog.getByPlaceholder("Search admin features…");
}

function paletteOption(dialog: Locator, label: string) {
  return dialog.getByRole("option", { name: label, exact: true });
}

/**
 * The one palette entry called `label`. Some labels name two entries once the
 * hubs are live ("Members" is the hub landing and the page), and a test that
 * meant one of them must say which, so a second match fails here by name.
 */
async function onePaletteOption(dialog: Locator, label: string) {
  const option = paletteOption(dialog, label);
  await expect(
    option,
    `"${label}" should name exactly one palette entry; choose a label no other entry carries`,
  ).toHaveCount(1);
  return option;
}

/**
 * Waits for the page a navigation landed on to finish rendering, so the axe
 * audit at teardown reads it and not a streaming shell (flake invariant 9).
 */
async function expectRendered(page: Page) {
  await expect(page).toHaveTitle(/\S/);
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
}

async function adminSession(browser: Browser) {
  return browser.newContext({ storageState: storageStatePath(E2E_ADMIN.email) });
}

test.describe("old addresses redirect once to the hubs", () => {
  test.use({ storageState: storageStatePath(E2E_ADMIN.email) });

  // Home's dashboard keeps its URL, so it has no moved page to find. A hub with
  // none at all would leave its pages unchecked, so each one is named.
  for (const hub of ADMIN_HUBS.filter((entry) => entry.key !== "dashboard")) {
    test(`${hub.label} has a moved page to check`, () => {
      expect(
        MOVED_STATIC_PAGES.some((entry) => entry.hub === hub.key),
        `${hub.label} has no moved static page: every hub's pages move before the switch`,
      ).toBe(true);
    });
  }

  // Every static, menu-listed page whose directory has moved (#4814 section 5).
  for (const moved of MOVED_STATIC_PAGES) {
    test(`${moved.oldPath} answers 307 to its hub path, query kept`, async ({
      page,
    }) => {
      const oldHref = resolveAdminHref(moved, false);
      const hubHref = resolveAdminHref(moved, true);
      expect(hubHref).not.toBe(oldHref);

      const res = await page.request.get(`${oldHref}?hub=1`, { maxRedirects: 0 });
      expect(res.status(), `${oldHref} should redirect`).toBe(307);
      const location = redirectTarget(res.headers()["location"] ?? "");
      expect(location.pathname).toBe(hubHref);
      expect(location.searchParams.get("hub")).toBe("1");

      const landed = await page.request.get(`${hubHref}?hub=1`, { maxRedirects: 0 });
      const again = landed.headers()["location"];
      expect(
        again === undefined || !redirectTarget(again).pathname.startsWith("/admin"),
        `${oldHref} chained to ${again}`,
      ).toBe(true);
    });
  }

  // Each retired page's old URL and, for a retired redirect-only page, the hub
  // URL it had (C18 #4815).
  for (const [retired, source] of ADMIN_RETIRED_PAGES.flatMap((entry) =>
    retiredAdminPageSources(entry).map((url) => [entry, url] as const),
  )) {
    test(`retired ${source} lands on its merged page in one hop`, async ({
      page,
    }) => {
      const expected = redirectTarget(retiredAdminPageHref(retired, true));

      const res = await page.request.get(`${source}?hub=1`, {
        maxRedirects: 0,
      });
      expect(res.status(), `${source} should redirect`).toBe(307);
      const location = redirectTarget(res.headers()["location"] ?? "");
      expect(location.pathname).toBe(expected.pathname);
      for (const [key, value] of expected.searchParams) {
        expect(location.searchParams.get(key), `?${key}`).toBe(value);
      }
      expect(location.searchParams.get("hub")).toBe("1");
      // A fragment, when the merged page names a section, may or may not
      // survive the Location header; it is never a different one.
      expect(["", expected.hash]).toContain(location.hash);

      const next = await page.request.get(`${location.pathname}${location.search}`, {
        maxRedirects: 0,
      });
      const again = next.headers()["location"];
      expect(
        again === undefined || !redirectTarget(again).pathname.startsWith("/admin"),
        `${source} chained to ${again}`,
      ).toBe(true);
    });
  }
});

test.describe("the role menu", () => {
  test("a Full Admin sees every hub and no role switcher", async ({ browser }) => {
    const context = await adminSession(browser);
    try {
      const page = await context.newPage();
      await page.goto(adminHref("dashboard"));
      await expectHubMenu(page, hubsFor("ADMIN"));
      await expect(page.getByRole("combobox", { name: "Show menu for" })).toHaveCount(0);
      // The finance workspace draws the same menu (C18 #4815).
      await page.goto("/finance");
      await expectRendered(page);
      await expectHubMenu(page, hubsFor("ADMIN"));
    } finally {
      await context.close();
    }
  });

  // LODGE holds no admin area, so it has no admin menu (admin-roles.spec).
  const personas = (Object.keys(ROLE_PERSONAS) as (keyof typeof ROLE_PERSONAS)[]).filter(
    (role) => role !== "LODGE",
  );
  for (const role of personas) {
    test(`the ${role} officer sees exactly the hubs its menu draws`, async ({ page }) => {
      await loginPersona(page, ROLE_PERSONAS[role].email);
      await page.goto(adminHref("dashboard"));
      // FINANCE_USER has no Home; the layout sends it to its first page.
      await expectHubMenu(page, hubsFor(role));
      // One menu role: nothing to switch between.
      await expect(page.getByRole("combobox", { name: "Show menu for" })).toHaveCount(0);
      if (role === "FINANCE_USER") {
        // Its workspace draws the same menu (C18 #4815). The test opens
        // /finance directly rather than through a link.
        await page.goto("/finance");
        await expectRendered(page);
        await expectHubMenu(page, hubsFor(role));
      }
    });
  }

  test("an officer with two roles switches between their menus", async ({
    browser,
    page,
  }) => {
    test.setTimeout(120_000);
    const treasurer = ROLE_PERSONAS.FINANCE_ADMIN;
    // Opened inside the try, so a failed lookup still closes it and puts the
    // Treasurer's roles back; each retry starts from the seeded roles.
    let adminContext: BrowserContext | undefined;
    let restoreRoles: (() => Promise<void>) | undefined;
    try {
      adminContext = await browser.newContext();
      const adminPage = await adminContext.newPage();
      // A fresh sign-in with the authenticator app starts the five-minute
      // clock; setRoles still proves again so the restore in `finally` holds
      // however long the journey ran (PUT members/[id] is a step-up route).
      await loginPersona(adminPage, E2E_ADMIN.email, ADMIN_GRANT_IP);

      const search = await adminPage.request.get(
        `/api/admin/members?search=${encodeURIComponent(treasurer.email)}`,
      );
      expect(search.ok(), `member search (${search.status()})`).toBeTruthy();
      const { members = [] } = (await search.json()) as {
        members?: Array<{ id: string; email: string }>;
      };
      const memberId = members.find((member) => member.email === treasurer.email)?.id;
      expect(memberId, "the seeded Treasurer").toBeTruthy();

      const detail = await adminPage.request.get(`/api/admin/members/${memberId}`);
      expect(detail.ok(), `member detail (${detail.status()})`).toBeTruthy();
      const { accessRoles = [] } = (await detail.json()) as { accessRoles?: string[] };
      // Without Content Manager, whatever an earlier run left behind.
      const seeded = accessRoles.filter((token) => token !== "ADMIN_CONTENT");

      const setRoles = async (tokens: string[]) => {
        await proveRecentAuth(adminPage, E2E_ADMIN.email);
        const res = await adminPage.request.put(`/api/admin/members/${memberId}`, {
          data: { accessRoles: tokens },
        });
        expect(res.ok(), `set roles ${tokens.join(",")}: ${await res.text()}`).toBeTruthy();
      };
      restoreRoles = () => setRoles(seeded);

      await setRoles([...seeded, "ADMIN_CONTENT"]);
      await loginPersona(page, treasurer.email);
      await page.goto(adminHref("dashboard"));
      const switcher = page.getByRole("combobox", { name: "Show menu for" });

      await switcher.click();
      await page.getByRole("option", { name: "Content Manager", exact: true }).click();
      await expectHubMenu(page, hubsFor("ADMIN_CONTENT"));
      await expect(hubLinks(page).filter({ hasText: "Website" })).toHaveCount(1);
      await expect(hubLinks(page).filter({ hasText: "Finance" })).toHaveCount(0);
      // The menu narrows; what the officer may open does not. The palette
      // still finds a Treasurer's page outside the Content Manager's hubs.
      const payments = getAdminPage("payments");
      const dialog = await openPalette(page);
      await paletteSearch(dialog).fill(payments.label);
      await expect(await onePaletteOption(dialog, payments.label)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();

      await switcher.click();
      await page.getByRole("option", { name: "Treasurer", exact: true }).click();
      await expectHubMenu(page, hubsFor("FINANCE_ADMIN"));
      await expect(hubLinks(page).filter({ hasText: "Finance" })).toHaveCount(1);
      await expect(hubLinks(page).filter({ hasText: "Website" })).toHaveCount(0);
    } finally {
      try {
        await restoreRoles?.();
      } finally {
        await adminContext?.close();
      }
    }
  });
});

test("Preview as role is view-only, and Exit restores the full menu", async ({
  browser,
}) => {
  // A preview is a cookie on this context alone, so no other test that signs
  // in as the Full Admin can see it; the context closes in `finally`.
  const context = await adminSession(browser);
  try {
    const page = await context.newPage();
    await page.goto(adminHref("club-identity"));
    // The page has a staged-edit section per card, each with its own Edit;
    // this is the club names section's (club-identity-smoke.spec.ts).
    const edit = page
      .getByRole("region", { name: "Club names and details", exact: true })
      .getByRole("button", { name: "Edit", exact: true });
    await expect(edit).toBeEnabled();

    await page.getByRole("combobox", { name: "Preview as role" }).click();
    await page.getByRole("option", { name: "Content Manager", exact: true }).click();
    const banner = page.getByRole("status").filter({ hasText: "Previewing as Content Manager" });
    await expect(banner).toBeVisible();
    await expectHubMenu(page, hubsFor("ADMIN_CONTENT"));
    await expect(page).toHaveURL(adminUrl("club-identity"));

    // The server refuses the save whatever the screen offers. The body is
    // one the route would reject (400) after the refusal, so a preview that
    // failed to refuse still writes nothing another spec reads.
    const refused = await page.request.put("/api/admin/club-identity", { data: {} });
    expect(refused.status(), await refused.text()).toBe(403);
    expect(((await refused.json()) as { error?: string }).error).toBe(
      PREVIEW_VIEW_ONLY_MESSAGE,
    );
    await expect(edit).toBeDisabled();

    await banner.getByRole("button", { name: "Exit", exact: true }).click();
    await expect(banner).toBeHidden();
    await expectHubMenu(page, hubsFor("ADMIN"));
    await expect(edit).toBeEnabled();
  } finally {
    await context.close();
  }
});

/**
 * What each seeded persona's palette must offer and refuse, written by hand
 * from the role's areas in `admin-permissions.ts` so it is not the palette's
 * own filter read back. Labels and addresses still come from the registry.
 * `ADMIN` is the Full Admin. The palette offers every page the officer may
 * open, not only their menu's hubs: the Booking and Membership Officers hold
 * finance view, so they are offered Payments, and the Treasurer holds bookings
 * and membership view. The first `offers` entry is the one the test opens.
 * Every label here names one palette entry: "Members" is not used because the
 * Members hub landing carries the same label as the Members page.
 */
const PALETTE_PERSONAS: Record<
  "ADMIN" | Exclude<keyof typeof ROLE_PERSONAS, "LODGE">,
  { readonly offers: readonly AdminPageId[]; readonly refuses: readonly AdminPageId[] }
> = {
  ADMIN: { offers: ["page-content", "payments", "family-groups"], refuses: [] },
  ADMIN_READONLY: { offers: ["payments", "page-content", "family-groups"], refuses: [] },
  ADMIN_BOOKINGS: {
    offers: ["bookings", "seasons", "lodges", "payments"],
    refuses: ["page-content", "club-identity"],
  },
  ADMIN_MEMBERSHIP: {
    offers: ["family-groups", "bookings", "payments"],
    refuses: ["page-content", "lodges"],
  },
  ADMIN_CONTENT: {
    offers: ["page-content", "club-identity"],
    refuses: ["payments", "bookings", "family-groups"],
  },
  FINANCE_ADMIN: {
    offers: ["payments", "bookings", "family-groups"],
    refuses: ["page-content", "lodges"],
  },
  FINANCE_USER: { offers: ["payments"], refuses: ["page-content", "bookings", "family-groups"] },
};

test.describe("the command palette", () => {
  for (const [index, [persona, coverage]] of Object.entries(PALETTE_PERSONAS).entries()) {
    test(`${persona}: every entry opens where it says, and nothing outside the role is offered`, async ({
      browser,
      page: personaPage,
    }) => {
      test.setTimeout(180_000);
      // The Full Admin uses its stored session; each officer signs in.
      const context = persona === "ADMIN" ? await adminSession(browser) : null;
      try {
        const page = context ? await context.newPage() : personaPage;
        if (!context) {
          // A private login bucket per persona, beside ADMIN_GRANT_IP: the
          // role menu tests above already sign each of these officers in.
          await loginPersona(
            page,
            ROLE_PERSONAS[persona as keyof typeof ROLE_PERSONAS].email,
            `10.48.15.${index + 1}`,
          );
        }
        await page.goto(adminHref("dashboard"));
        const dialog = await openPalette(page);

        // cmdk writes each item's value, here "<href> <label>", to data-value.
        const items = dialog.locator("[cmdk-item]");
        await expect(items.first()).toBeVisible();
        const values = await items.evaluateAll((nodes) =>
          nodes.map((node) => node.getAttribute("data-value") ?? ""),
        );
        const hrefs = [...new Set(values.map((value) => value.split(" ", 1)[0] ?? ""))];
        expect(hrefs.length).toBeGreaterThan(0);

        // Every entry answers 200 at the address it links: no page the
        // officer is then turned away from, and no redirect to another page.
        for (const href of hrefs) {
          expect(href, "a palette entry is an admin link").toMatch(/^\/admin(?:[/?#]|$)/);
          const res = await page.request.get(href, { maxRedirects: 0 });
          expect(res.status(), `${persona}: ${href}`).toBe(200);
        }

        for (const id of coverage.offers) {
          await onePaletteOption(dialog, getAdminPage(id).label);
        }
        for (const id of coverage.refuses) {
          const label = getAdminPage(id).label;
          // Searching must not reveal what the unfiltered list leaves out.
          await paletteSearch(dialog).fill(label);
          await expect(paletteOption(dialog, label)).toHaveCount(0);
        }

        // A search that matches nothing says so, rather than an empty list.
        await paletteSearch(dialog).fill("zqxjvw");
        await expect(dialog.getByText("No matching admin pages.")).toBeVisible();
        await expect(dialog.getByRole("option")).toHaveCount(0);
        // Beside the listbox, never inside it (axe aria-required-children),
        // and in a live region so it is announced.
        await expect(dialog.getByRole("listbox")).not.toContainText("No matching");
        await expect(dialog.getByRole("status")).toHaveText("No matching admin pages.");

        // Choosing an entry navigates to it, at its hub address.
        const destination = coverage.offers[0]!;
        await paletteSearch(dialog).fill(getAdminPage(destination).label);
        await (await onePaletteOption(dialog, getAdminPage(destination).label)).click();
        await expect(dialog).toBeHidden();
        // A self-moving list still rewrites its address after it first
        // matches, so wait for the settled one (flake invariant 9).
        await expect(page).toHaveURL(
          isSelfMovingAdminPage(destination)
            ? adminSettledUrl(destination)
            : adminUrl(destination),
        );
        await expectRendered(page);
      } finally {
        await context?.close();
      }
    });
  }

  test("a retired page's old name opens the tab that now holds it", async ({ browser }) => {
    const retired = ADMIN_RETIRED_PAGES.find((entry) => entry.tab !== undefined);
    if (!retired) throw new Error("no retired page with a tab to check");
    const context = await adminSession(browser);
    try {
      const page = await context.newPage();
      await page.goto(adminHref("dashboard"));
      const dialog = await openPalette(page);
      await paletteSearch(dialog).fill(retired.label);
      await (await onePaletteOption(dialog, retired.label)).click();
      await expect(page).toHaveURL(adminUrlPattern(retiredAdminPageHref(retired)));
      await expectRendered(page);
    } finally {
      await context.close();
    }
  });
});

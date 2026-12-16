import { expect, test, type Page } from "./helpers/accessibility";
import { loginPersona } from "./helpers/auth";
import { relDateOnly, ROLE_PERSONAS } from "./helpers/fixtures";

// The lodge kiosk and roster wizard draw outside every skip-link layout, so
// each draws its own `<main>` (Sekreton ALP-912). Exactly one, with the page's
// own header and footer left outside it as banner and contentinfo landmarks.
// Counted in the browser because where a screen is drawn is a fact about the
// rendered page, not the source (Sekreton ALP-914). The unit census
// (`app-theme-layout-contract.test.ts`) holds which files may draw a `<main>`.

async function expectOneMain(page: Page, where: string) {
  await expect(page.locator("main"), `${where} must have exactly one main landmark`).toHaveCount(1);
}

test("the lodge kiosk draws one main landmark in its week and day views", async ({ page }) => {
  await loginPersona(page, ROLE_PERSONAS.LODGE.email);

  await page.goto("/lodge/kiosk");
  const week = page.getByRole("region", { name: "Lodge kiosk week view", exact: true });
  await expect(week.getByRole("heading", { level: 1, name: "Week View" })).toBeVisible();
  await expectOneMain(page, "the kiosk week view");
  await expect(page.locator("main").getByRole("region", { name: "Lodge kiosk week view" })).toBeVisible();

  // Open the first day this kiosk may see for the day view.
  await week.getByRole("button", { name: /^Open / }).first().click();
  await expect(page.getByRole("button", { name: "Previous day" })).toBeVisible();
  await expectOneMain(page, "the kiosk day view");
  await expect(page.locator("header")).toHaveCount(1);
  await expect(page.locator("main header")).toHaveCount(0);
  await expect(page.locator("footer")).toHaveCount(1);
  await expect(page.locator("main footer")).toHaveCount(0);
});

test("the roster wizard draws one main landmark after its header", async ({ page }) => {
  await loginPersona(page, ROLE_PERSONAS.LODGE.email);

  // A relative future in-season date (issue #2117), as `admin-roles.spec.ts` uses.
  await page.goto(`/lodge/roster/${relDateOnly(30)}/setup`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expectOneMain(page, "the roster wizard");
  await expect(page.locator("header")).toHaveCount(1);
  await expect(page.locator("main header")).toHaveCount(0);
});

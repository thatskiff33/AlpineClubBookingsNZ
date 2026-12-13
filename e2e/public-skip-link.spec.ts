import { expect, test } from "./helpers/accessibility";
import { expectSkipLinkReachesMain } from "./helpers/skip-link";

// "Skip to main content" on the pages a visitor sees before signing in
// (ALP-910). Their `<main>` had the link's target id but was not focusable, so
// activating the link scrolled to the content and, in some browsers, left
// keyboard focus on the link: the next Tab went back into the header.
//
// Two pages because two files draw the landmark: the public website chrome
// (`src/components/website/website-chrome.tsx`, the home page) and the public
// layout (`src/app/(public)/layout.tsx`, the sign-in page). The staff layouts
// are held to the same rule in `admin-roles.spec.ts`.
//
// Anonymous and read-only: no sign-in, no write, nothing for a retry to undo.
test.describe("public skip link (anonymous)", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("moves keyboard focus into the content on the home page", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page).toHaveTitle(/\S/);
    await expect(page.locator("main#main-content")).toBeVisible();

    await expectSkipLinkReachesMain(page);
  });

  test("moves keyboard focus into the content on the sign-in page", async ({
    page,
  }) => {
    await page.goto("/login");
    await expect(page).toHaveTitle(/\S/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Sign in" }),
    ).toBeAttached();

    await expectSkipLinkReachesMain(page);
  });
});

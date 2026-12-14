import { expect, type Page } from "./accessibility";

/**
 * The first Tab on a page reaches "Skip to main content", and activating it
 * puts keyboard focus on the page's one `main#main-content`, so the next Tab
 * starts in the content and not back in the top bar (ALP-897 for the staff
 * layouts, ALP-910 for the public ones).
 *
 * Call it once the page has settled: after a fresh `goto` the active element is
 * the body, so a single Tab goes to the first focusable element in document
 * order, and a regression (something focusable placed before the link) fails
 * this assertion at its normal timeout rather than being retried past. Tab and
 * Enter on a link are native browser behaviour, so neither waits for hydration.
 * Read-only, so a retry has nothing to undo.
 */
export async function expectSkipLinkReachesMain(page: Page): Promise<void> {
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Skip to main content" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("main#main-content")).toBeFocused();
  await expect(page.locator("#main-content")).toHaveCount(1);
}

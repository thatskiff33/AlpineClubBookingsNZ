import { resolve } from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { test, expect, type Page } from "../../e2e/helpers/accessibility";
import { TOAST_SELECTOR } from "../../e2e/helpers/toast-selector";

// The app's real toaster, the toast library's real fades and the application
// CSS, without a database. accessibility.pw.ts proves the same rule on a
// synthetic toast whose fade never ends; this proves the library still fades
// the way that toast assumes. Without the fixture's hold these fail whenever
// axe measures during the fade (48 of 50 runs when the tests were written).
let server: ViteDevServer;
let url: string;
test.beforeAll(async () => {
  server = await createServer({
    configFile: false,
    root: resolve("scripts/e2e-contracts/fixtures/toast-audit"),
    resolve: { alias: { "@": resolve("src") } },
    esbuild: { jsx: "automatic" },
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
});
test.afterAll(async () => { await server?.close(); });

const settledToast = (page: Page) => page.locator(`${TOAST_SELECTOR}[data-mounted="true"][data-removed="false"]`);

// The fixture's look for running animations is the last moment a wait could
// catch a toast moving, so the toast changes straight after it, once.
async function duringTheNextAudit(page: Page, change: "raise" | "dismiss") {
  await page.evaluate((requested) => {
    const getAnimations = document.getAnimations.bind(document);
    document.getAnimations = () => {
      const running = getAnimations();
      document.getAnimations = getAnimations;
      if (requested === "dismiss") window.toast.dismiss();
      else window.toast.success("Details confirmed", { duration: Infinity });
      return running;
    };
  }, change);
  // Any locator action is audited first.
  await page.getByRole("heading").click();
}

test("a success toast dismissed while axe measures is not reported mid-fade", async ({ page }) => {
  await page.goto(url);
  await page.evaluate(() => window.toast.success("Details confirmed", { duration: Infinity }));
  await expect(settledToast(page)).toHaveCSS("opacity", "1");
  await duringTheNextAudit(page, "dismiss");
  await expect(page.locator(TOAST_SELECTOR)).toHaveCount(0);
});

test("a success toast raised while axe measures is not reported mid-fade", async ({ page }) => {
  await page.goto(url);
  await expect(page.getByRole("heading")).toBeVisible();
  await duringTheNextAudit(page, "raise");
  // The teardown audit reads it settled; this wait is what settles it.
  await expect(settledToast(page)).toHaveCSS("opacity", "1");
});

// A newer toast covers the older one by fading the older one's parts, not the
// toast itself; the hold's `> *` clause rests on that, and on sonner's real
// markup this proves it still holds. It cannot prove the clause itself: here
// the newer toast overlaps the older one, so axe files the older one's text
// as "incomplete" (background obscured) rather than measuring it mid-fade,
// and this passes with or without the clause. The synthetic, unobscured toast
// in accessibility.pw.ts is what fails without it.
test("a success toast covered by a newer one while axe measures fades its parts, not itself", async ({ page }) => {
  await page.goto(url);
  await page.evaluate(() => window.toast.success("Payment recorded", { duration: Infinity }));
  await expect(settledToast(page)).toHaveCSS("opacity", "1");
  await duringTheNextAudit(page, "raise");
  const covered = page.locator(`${TOAST_SELECTOR}[data-front="false"]`);
  await expect(covered).toContainText("Payment recorded");
  await expect(covered).toHaveCSS("opacity", "1");
  await expect(covered.locator("> *").first()).toHaveCSS("opacity", "0");
});

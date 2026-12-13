import { resolve } from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { test, expect } from "../../../../e2e/helpers/accessibility";

let server: ViteDevServer;
let url: string;
test.beforeAll(async () => {
  server = await createServer({
    configFile: false,
    root: resolve("scripts/e2e-contracts/fixtures/zz-toast-scratch"),
    resolve: { alias: { "@": resolve("src") } },
    esbuild: { jsx: "automatic" },
    server: { host: "127.0.0.1", port: 0 },
    logLevel: "error",
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
});
test.afterAll(async () => { await server?.close(); });

for (const change of ["leave", "arrive"]) {
  test(`real sonner toast starts to ${change} right after the sample`, async ({ page }) => {
    await page.goto(url);
    await page.waitForFunction(() => "toast" in window);
    if (change === "leave") {
      await page.evaluate(() => (window as any).toast.success("Details confirmed", { duration: Infinity }));
      await expect(page.locator("[data-sonner-toast][data-mounted=true]")).toBeVisible();
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
    }
    await page.evaluate((c) => {
      const getAnimations = document.getAnimations.bind(document);
      document.getAnimations = () => {
        const running = getAnimations();
        if (c === "leave") (window as any).toast.dismiss();
        else (window as any).toast.success("Details confirmed", { duration: Infinity });
        document.getAnimations = getAnimations;
        return running;
      };
    }, change);
    await page.getByRole("link").press("Escape");
    if (change === "leave") await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
    else {
      await expect(page.locator("[data-sonner-toast][data-mounted=true]")).toBeVisible();
      // let the teardown scan see a settled toast in both variants
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
    }
  });
}

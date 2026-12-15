// THROWAWAY evidence probe for Sekreton ALP-915. Records, never asserts.
// Revert with a new commit before the PR goes ready. Lives in e2e/pre-setup/
// so it runs in shard 1 after `chromium`, like setup-gate.spec.ts. Only the
// second test un-completes setup, and restores it in `finally`.
import type { Page } from "@playwright/test";
import { expect, test } from "../helpers/accessibility";
import { setSiteSetupComplete } from "../helpers/setup-state";

// Not "serial": the shared fixture's teardown axe scan can fail test 1 on a
// non-HTML miss (e.g. /_next/data), and serial would then skip the pre-setup
// test. workers: 1 keeps file order either way (playwright.config.ts).
test.describe.configure({ mode: "default" });
const MARK_404 = "The page you are looking for does not exist.";
const log = (o: object) => console.log("ALP915 " + JSON.stringify(o));

async function record(page: Page, url: string, tag: string) {
  const res = await page.request.get(url);
  const raw = await res.text();
  await page.goto(url).catch(() => undefined);
  log({
    tag, url, status: res.status(), type: res.headers()["content-type"],
    rawHas404Text: raw.includes(MARK_404), rawHasHolding: raw.includes("Site setup in progress"),
    rawErrorShell: raw.includes('id="__next_error__"'),
    domMain: await page.locator("main").count(),
    domMainContent: await page.locator("main#main-content").count(),
    dom404InMainContent: await page.locator("main#main-content", { hasText: MARK_404 }).count(),
    domHeader: await page.locator("header").count(), domFooter: await page.locator("footer").count(),
    domHas404Text: (await page.getByText(MARK_404).count()) > 0,
    domHasHolding: (await page.getByText("Site setup in progress").count()) > 0,
  });
}

test("set-up site: where the 404 screen is drawn", async ({ page }) => {
  // "/about" is a 200 control: is the /404 text in a NORMAL page's data?
  for (const url of ["/about", "/definitely-missing", "/join/alp915-no-such-code", "/join/verify/alp915-no-such-token",
    "/_error", "/_not-found", "/_next/data/x/index.json", "/API/x.png"]) await record(page, url, "setup");
  const post = await page.request.post("/definitely-missing", { data: "" });
  const body = await post.text();
  log({ tag: "setup", url: "POST /definitely-missing", status: post.status(),
    rawHas404Text: body.includes(MARK_404), rawMain: (body.match(/<main/g) ?? []).length });
});

test("pre-setup: /API/x.png, the one address that still reaches the render", async ({ page }) => {
  await setSiteSetupComplete(false);
  try {
    await expect.poll(async () => (await page.request.get("/")).status(), { timeout: 30_000 }).toBe(503);
    await expect.poll(async () => (await (await page.request.get("/API/x.png")).text())
      .includes("Site setup in progress"), { timeout: 60_000 }).toBe(true);
    await record(page, "/API/x.png", "pre-setup");
    await record(page, "/API/missing-page.png", "pre-setup");
  } finally {
    await setSiteSetupComplete(true);
    await expect.poll(async () => (await page.request.get("/definitely-missing")).status(), { timeout: 60_000 }).toBe(404);
  }
});

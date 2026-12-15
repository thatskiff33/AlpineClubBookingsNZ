import { test, expect } from "../../e2e/helpers/accessibility";

const good = '<!doctype html><html lang="en"><head><title>Fixture</title></head><body><main><h1>Ready</h1><a href="/next">Next</a></main></body></html>';
const bad = good.replace("<h1>Ready</h1>", '<h1>Ready</h1><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">');

test("a clean page passes and locator chaining still works", async ({ page }) => {
  await page.route("https://fixture.test/**", (route) => route.fulfill({ contentType: "text/html", body: good }));
  await page.goto("https://fixture.test/good");
  await expect(page.getByRole("main").getByRole("heading")).toHaveText("Ready");
  await page.getByRole("main").getByRole("link").first().click();
  await expect(page).toHaveURL("https://fixture.test/next");
});

for (const manualContext of [false, true]) {
  test(`axe catches a violation before leaving a page (manual context: ${manualContext})`, async ({ browser, page }) => {
    test.fail(true, "The fixture must fail at teardown and attach image-alt evidence");
    const context = manualContext ? await browser.newContext() : page.context();
    const target = manualContext ? await context.newPage() : page;
    await target.route("https://fixture.test/**", (route) => route.fulfill({
      contentType: "text/html", body: route.request().url().endsWith("/bad") ? bad : good,
    }));
    await target.goto("https://fixture.test/bad");
    await expect(target.getByRole("heading")).toHaveText("Ready");
    await target.goto("https://fixture.test/good");
    await target.close();
    if (manualContext) await context.close();
  });
}

test("axe audits a popup before it closes", async ({ page }) => {
  test.fail(true, "Popup must attach the image-alt violation");
  await page.context().route("https://fixture.test/**", (route) => route.fulfill({
    contentType: "text/html",
    body: route.request().url().endsWith("/bad") ? bad : good.replace('href="/next"', 'href="/bad" target="_blank"'),
  }));
  await page.goto("https://fixture.test/good");
  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("link").click();
  const popup = await popupPromise;
  await expect(popup.getByRole("heading")).toHaveText("Ready");
  await popup.close();
});

test("axe audits a client-side destination before the next action", async ({ page }) => {
  test.fail(true, "Client navigation must attach the image-alt violation");
  await page.route("https://fixture.test/**", (route) => route.fulfill({ contentType: "text/html", body: good }));
  await page.goto("https://fixture.test/good");
  await page.getByRole("link").click();
  await expect(page).toHaveURL("https://fixture.test/next");
  await page.evaluate((html) => {
    history.pushState(null, "", "/bad");
    document.documentElement.innerHTML = html;
  }, bad);
  await expect(page.getByRole("heading")).toHaveText("Ready");
  await page.getByRole("link").click();
  await expect(page).toHaveURL("https://fixture.test/next");
});

test("axe audits both pages when actions run concurrently", async ({ context }) => {
  test.fail(true, "Concurrent navigation must attach the image-alt violation");
  await context.route("https://fixture.test/**", (route) => route.fulfill({
    contentType: "text/html", body: route.request().url().endsWith("/bad") ? bad : good,
  }));
  const clean = await context.newPage();
  const broken = await context.newPage();
  await clean.goto("https://fixture.test/good");
  await broken.goto("https://fixture.test/bad");
  await Promise.all([clean.getByRole("link").click(), broken.getByRole("link").click()]);
  await expect(broken).toHaveURL("https://fixture.test/next");
});

test("axe audits a changed wizard step at the same URL", async ({ page }) => {
  test.fail(true, "A later wizard step must attach the image-alt violation");
  await page.route("https://fixture.test/**", (route) => route.fulfill({ contentType: "text/html", body: good }));
  await page.goto("https://fixture.test/flow");
  await page.evaluate((html) => {
    const link = document.querySelector("a")!;
    link.addEventListener("click", (event) => {
      event.preventDefault();
      document.documentElement.innerHTML = html;
    }, { once: true });
  }, bad);
  await page.getByRole("link").click();
  await expect(page).toHaveURL("https://fixture.test/flow");
  await page.getByRole("link").click();
  await expect(page).toHaveURL("https://fixture.test/next");
});

// An audit raised as a `beforeAll` page closes is reported at the next test's
// teardown, here a test that opens no page. The report must say where it was
// raised, or it reads as a failure of that test (ALP-903). The reporter finds
// the marked line below and requires the report to name it.
test.describe("an audit raised in beforeAll", () => {
  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("https://fixture.test/**", (route) => route.fulfill({ contentType: "text/html", body: bad }));
    await page.goto("https://fixture.test/bad");
    await expect(page.getByRole("heading")).toHaveText("Ready");
    const closing = page.close(); // a11y-contract: beforeAll page close
    await closing;
    await context.close();
  });

  test("names where it was raised when the first test opens no page", () => {
    test.fail(true, "The beforeAll audit must be reported here, naming its page close");
  });
});

// The navigation and locator-action wrappers read their caller's line the same
// way, before their first await. Each case leaves a failing page through one
// wrapper; the reporter requires the report to name the marked line and the
// action. Every marked action is started on one line and awaited on the next:
// a capture moved after the wrapper's first await still reaches the spec, but
// only through V8's async stack frames, which name the awaiting line instead,
// so the move fails here.
test.describe("an audit names the action that raised it", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("https://fixture.test/**", (route) => route.fulfill({
      contentType: "text/html", body: route.request().url().endsWith("/bad") ? bad : good,
    }));
    await page.goto("https://fixture.test/bad");
    await expect(page.getByRole("heading")).toHaveText("Ready");
  });

  test("goto", async ({ page }) => {
    test.fail(true, "The audit must name the goto that left the page");
    const leaving = page.goto("https://fixture.test/good"); // a11y-contract: goto
    await leaving;
    await expect(page).toHaveURL("https://fixture.test/good");
  });

  test("click", async ({ page }) => {
    test.fail(true, "The audit must name the click that left the page");
    const leaving = page.getByRole("link").click(); // a11y-contract: click
    await leaving;
    await expect(page).toHaveURL("https://fixture.test/next");
  });
});

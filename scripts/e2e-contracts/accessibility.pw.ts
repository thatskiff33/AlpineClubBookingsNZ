import { test, expect } from "../../e2e/helpers/accessibility";
import { TOAST_SELECTOR } from "../../e2e/helpers/toast-selector";
import { A11Y_ORIGIN_SUITES } from "./accessibility-contract";

const good = '<!doctype html><html lang="en"><head><title>Fixture</title></head><body><main><h1>Ready</h1><a href="/next">Next</a></main></body></html>';
const bad = good.replace("<h1>Ready</h1>", '<h1>Ready</h1><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">');

// A toast marked the way sonner marks one, with sonner's fades (the toast
// itself arriving and leaving, its parts when a newer toast covers it) slowed
// to a minute and started halfway. Left to fade, it is half-transparent
// whenever axe measures it: its settled grey passes on white (7:1) and its
// half-faded grey does not (2.3:1). Every selector reads TOAST_SELECTOR; the
// bare attribute in the markup is the library's output being imitated.
const toastPage = (attributes: string) => good.replace("</main>", `<style>
    ${TOAST_SELECTOR}, ${TOAST_SELECTOR} > * { transition: opacity 60s linear -30s; }
    ${TOAST_SELECTOR} { color: #595959; background: white; opacity: 0; }
    ${TOAST_SELECTOR}[data-mounted=true] { opacity: 1; }
    ${TOAST_SELECTOR}[data-removed=true], ${TOAST_SELECTOR}[data-front=false] > * { opacity: 0; }
  </style><div data-sonner-toast data-front="true" ${attributes}><div data-title>Details confirmed</div></div></main>`);

for (const { change, attributes, flip, fades, settledOpacity } of [
  { change: "arrive", attributes: "", flip: ["mounted", "true"], fades: TOAST_SELECTOR, settledOpacity: "1" },
  { change: "leave", attributes: 'data-mounted="true"', flip: ["removed", "true"], fades: TOAST_SELECTOR, settledOpacity: "0" },
  { change: "be covered by a newer toast", attributes: 'data-mounted="true"', flip: ["front", "false"], fades: `${TOAST_SELECTOR} [data-title]`, settledOpacity: "0" },
] as const) {
  test(`a toast that starts to ${change} after the audit has looked for movement is not measured half-faded`, async ({ page }) => {
    await page.route("https://fixture.test/**", (route) => route.fulfill({ contentType: "text/html", body: toastPage(attributes) }));
    await page.goto("https://fixture.test/toast");
    // The fixture's look for running animations is the last moment a wait could
    // catch the toast moving, so the toast starts to move straight after it.
    await page.evaluate(([selector, attribute, value]) => {
      const getAnimations = document.getAnimations.bind(document);
      document.getAnimations = () => {
        const running = getAnimations();
        document.querySelector<HTMLElement>(selector)!.dataset[attribute] = value;
        document.getAnimations = getAnimations;
        return running;
      };
    }, [TOAST_SELECTOR, ...flip] as const);
    await page.getByRole("link").press("Escape");
    await expect(page.locator(TOAST_SELECTOR)).toHaveAttribute(`data-${flip[0]}`, flip[1]);
    const fading = page.locator(fades);
    await expect(fading).toHaveCSS("opacity", settledOpacity);
    // The audit hands the page back as it found it: the toast fades again.
    await expect(fading).toHaveCSS("transition-duration", "60s");
  });
}

test("axe still reports unreadable text on a settled toast", {
  annotation: { type: "expected-axe-rule", description: "color-contrast" },
}, async ({ page }) => {
  test.fail(true, "The audit must report the toast's own text contrast");
  await page.route("https://fixture.test/**", (route) => route.fulfill({
    contentType: "text/html",
    body: toastPage('data-mounted="true" style="color:#aaa"'),
  }));
  await page.goto("https://fixture.test/toast");
});

test("a clean page passes and locator chaining still works", async ({ page }) => {
  await page.route("https://fixture.test/**", (route) => route.fulfill({ contentType: "text/html", body: good }));
  await page.goto("https://fixture.test/good");
  await expect(page.getByRole("main").getByRole("heading")).toHaveText("Ready");
  await page.getByRole("main").getByRole("link").first().click();
  await expect(page).toHaveURL("https://fixture.test/next");
});

// Stripe.js injects an untitled frame of its own (ALP-1045). Its content is
// Stripe's too, so the stand-in also carries an image with no alt text.
const frameHost = (src: string) => good.replace("</main>", `<iframe src="${src}"></iframe></main>`);
const providerFrame = bad.replace("<title>Fixture</title>", "");

test("an untitled Stripe frame and its content are left out of the audit", async ({ page }) => {
  await page.route("https://m.stripe.network/**", (route) => route.fulfill({ contentType: "text/html", body: providerFrame }));
  await page.route("https://fixture.test/**", (route) => route.fulfill({
    contentType: "text/html", body: frameHost("https://m.stripe.network/inner.html#url=fixture"),
  }));
  await page.goto("https://fixture.test/stripe-frame");
  await expect(page.frameLocator("iframe").getByRole("heading")).toHaveText("Ready");
  await page.getByRole("link").click();
});

test("axe still reports an untitled frame the app renders", {
  annotation: { type: "expected-axe-rule", description: "frame-title" },
}, async ({ page }) => {
  test.fail(true, "Only a provider's frames are left out of the audit");
  await page.route("https://fixture.test/**", (route) => route.fulfill({
    contentType: "text/html", body: route.request().url().endsWith("/frame") ? good : frameHost("/frame"),
  }));
  await page.goto("https://fixture.test/app-frame");
  await expect(page.frameLocator("iframe").getByRole("heading")).toHaveText("Ready");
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

// #5683: axe reads /bad (image-alt), then the page moves itself to /moved,
// whose button has no name, before the audit returns. The stale image-alt
// result must not be filed under /bad, and the audit must run again at /moved
// before the press: the report names button-name at /moved, raised by the
// press. The page is made clean straight after, so teardown's own audit finds
// nothing; a fix that only discarded the stale result would report nothing.
test("a page that moves itself during the audit is audited again at its destination", {
  annotation: [
    { type: "expected-axe-rule", description: "button-name" },
    { type: "expected-axe-url", description: "https://fixture.test/moved" },
  ],
}, async ({ page }) => {
  test.fail(true, "The re-audit at /moved must report its button-name violation");
  await page.route("https://fixture.test/**", (route) => route.fulfill({ contentType: "text/html", body: bad }));
  await page.goto("https://fixture.test/bad");
  await expect(page.getByRole("heading")).toHaveText("Ready");
  // Each audit injects axe as `window.axe`. The first one's page read is
  // wrapped once so the move lands after axe has read /bad.
  await page.evaluate((html) => {
    let current: { runPartial: (...args: unknown[]) => Promise<unknown> } | undefined;
    let moved = false;
    Object.defineProperty(window, "axe", {
      configurable: true,
      set: (value) => { current = value; },
      get: () => {
        if (current && !moved && typeof current.runPartial === "function") {
          moved = true;
          const runPartial = current.runPartial.bind(current);
          current.runPartial = async (...args) => {
            const partial = await runPartial(...args);
            history.replaceState(null, "", "/moved");
            document.documentElement.innerHTML = html;
            return partial;
          };
        }
        return current;
      },
    });
  }, good.replace("</main>", "<button></button></main>"));
  await page.getByRole("link").press("Escape");
  await expect(page).toHaveURL("https://fixture.test/moved");
  await expect(page.locator("img")).toHaveCount(0);
  // Not a wrapped action, so no audit runs: teardown then finds a clean page.
  await page.evaluate((html) => { document.documentElement.innerHTML = html; }, good);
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
test.describe(A11Y_ORIGIN_SUITES.beforeAll, () => {
  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("https://fixture.test/**", (route) => route.fulfill({ contentType: "text/html", body: bad }));
    await page.goto("https://fixture.test/bad");
    await expect(page.getByRole("heading")).toHaveText("Ready");
    const closing = page.close(); // a11y-contract: page close
    await closing;
    await context.close();
  });

  test("names where it was raised when the first test opens no page", () => {
    test.fail(true, "The beforeAll audit must be reported here, naming its page close");
  });
});

// The navigation, locator-action and context-close wrappers read their caller's
// line the same way, before their first await. Each case leaves a failing page
// through one wrapper; the reporter requires the report to name the marked line
// and the action (the test's title). Every marked action is started on one line
// and awaited on the next: a capture moved after the wrapper's first await
// still reaches the spec, but only through V8's async stack frames, which name
// the awaiting line instead, so the move fails here.
test.describe(A11Y_ORIGIN_SUITES.action, () => {
  // History: /good, then /bad, so goBack has an entry to return to.
  test.beforeEach(async ({ page }) => {
    await page.route("https://fixture.test/**", (route) => route.fulfill({
      contentType: "text/html", body: route.request().url().endsWith("/bad") ? bad : good,
    }));
    await page.goto("https://fixture.test/good");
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

  test("reload", async ({ page }) => {
    test.fail(true, "The audit must name the reload that left the page");
    // Reloaded as /good, so the only failing audit is the one before the reload.
    await page.unroute("https://fixture.test/**");
    await page.route("https://fixture.test/**", (route) => route.fulfill({ contentType: "text/html", body: good }));
    const leaving = page.reload(); // a11y-contract: reload
    await leaving;
    await expect(page.getByRole("link")).toBeVisible();
  });

  test("goBack", async ({ page }) => {
    test.fail(true, "The audit must name the goBack that left the page");
    const leaving = page.goBack(); // a11y-contract: goBack
    await leaving;
    await expect(page).toHaveURL("https://fixture.test/good");
  });

  test("goForward", async ({ page }) => {
    test.fail(true, "The audit must name the goForward that left the page");
    // On to /next and back to /bad through the page's own link and history,
    // so no wrapper audits on the way; then goForward leaves /bad for /next.
    await page.evaluate(() => {
      setTimeout(() => document.querySelector("a")!.click());
    });
    await expect(page).toHaveURL("https://fixture.test/next");
    await page.evaluate(() => history.back());
    await expect(page).toHaveURL("https://fixture.test/bad");
    await expect(page.getByRole("heading")).toHaveText("Ready");
    const leaving = page.goForward(); // a11y-contract: goForward
    await leaving;
    await expect(page).toHaveURL("https://fixture.test/next");
  });

  test("context close", async ({ browser }) => {
    test.fail(true, "The audit must name the context close that left the page");
    const context = await browser.newContext();
    const target = await context.newPage();
    await target.route("https://fixture.test/**", (route) => route.fulfill({ contentType: "text/html", body: bad }));
    await target.goto("https://fixture.test/bad");
    await expect(target.getByRole("heading")).toHaveText("Ready");
    const closing = context.close(); // a11y-contract: context close
    await closing;
  });
});

// The fixture's own teardown audit has no spec line to name: its report must
// say `teardown` with `at` null, rather than borrow a line. It audits pages
// still open when a test ends, such as a context a `beforeAll` keeps between
// tests; the test's own page is audited earlier, as Playwright closes its
// context (`context close`, also with no line).
test.describe(A11Y_ORIGIN_SUITES.teardown, () => {
  let kept: import("@playwright/test").Page;
  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext();
    kept = await context.newPage();
    await kept.route("https://fixture.test/**", (route) => route.fulfill({ contentType: "text/html", body: bad }));
    await kept.goto("https://fixture.test/bad");
    await expect(kept.getByRole("heading")).toHaveText("Ready");
  });

  // Mended before closing, so the close audit adds no report for a later test.
  test.afterAll(async () => {
    await kept.evaluate(() => document.querySelector("img")?.remove());
    await kept.context().close();
  });

  test("teardown", () => {
    test.fail(true, "The teardown audit must name itself, with no line");
  });
});

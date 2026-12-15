import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { test as base, expect, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { accessibilityAllowlist } from "./accessibility-allowlist";
import { TOAST_SELECTOR } from "./toast-selector";

export { expect };
// Named, not `export type *`: Semgrep's TypeScript parser skips that form, and
// the coverage gate refuses a partially parsed file. Add a type here when a spec needs it.
export type { APIRequestContext, APIResponse, Browser, BrowserContext, Locator, Page, Response } from "@playwright/test";

// Instrument browser.newContext as well as the default page: many journeys
// create their own contexts in beforeAll (and keep them between tests).
const pages = new Set<Page>();
type AxeResult = Awaited<ReturnType<AxeBuilder["analyze"]>>;
// `violations` is only what fails the test; `fullResult` is everything axe
// returned, kept for the separate `axe-full-result` attachment so the failing
// node is not buried among axe's "needs review" (`incomplete`) entries.
const reports: Array<{
  url: string;
  raisedBy: AuditOrigin;
  violations?: AxeResult["violations"];
  fullResult?: AxeResult;
  error?: string;
}> = [];
const pendingScans = new WeakMap<Page, Promise<void>>();

// Where an audit was raised. Reports wait for the next test's teardown, so an
// audit raised as a `beforeAll` page closes fails the file's first test, which
// may open no page at all (ALP-903). `trigger` is the action the audit ran
// before; `at` is the spec or helper line that took it (null at teardown).
type AuditOrigin = { trigger: string; at: string | null };

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const CALLER_DIRS = ["e2e", "scripts/e2e-contracts"].map((dir) => path.join(REPO_ROOT, dir) + path.sep);
const STACK_FRAME = /\(?((?:\/|[A-Za-z]:\\)[^()]+?):(\d+):\d+\)?$/;

// Read synchronously, before the wrapper's first await. After it the stack
// reaches the caller only through V8's async frames, which name the line that
// awaits the action rather than the line that took it.
function auditOrigin(trigger: string): AuditOrigin {
  for (const line of (new Error().stack ?? "").split("\n").slice(1)) {
    const [, file, lineNumber] = STACK_FRAME.exec(line.trim()) ?? [];
    if (!file || file === __filename) continue;
    if (CALLER_DIRS.some((dir) => file.startsWith(dir))) {
      return { trigger, at: `${path.relative(REPO_ROOT, file).split(path.sep).join("/")}:${lineNumber}` };
    }
  }
  return { trigger, at: null };
}

function describeOrigin({ url, raisedBy }: Pick<(typeof reports)[number], "url" | "raisedBy">) {
  return `${url} (audited before ${raisedBy.trigger}${raisedBy.at ? ` at ${raisedBy.at}` : ""})`;
}

// One line per failing node or audit error, so the failure message alone names
// the rule and the element without opening an attachment.
function describeFailure(report: (typeof reports)[number]) {
  const origin = describeOrigin(report);
  if (report.error !== undefined) return [`${origin} axe error: ${report.error}`];
  return (report.violations ?? []).flatMap(({ id, impact, nodes }) =>
    nodes.map((node) => `${origin} ${id} (${impact}): ${node.target.join(" ")}`));
}

async function scan(page: Page, origin: AuditOrigin) {
  if (page.isClosed() || !/^https?:/.test(page.url())) return;
  const pending = pendingScans.get(page);
  if (pending) return pending;
  const audit = scanPage(page, origin);
  pendingScans.set(page, audit);
  try {
    await audit;
  } finally {
    pendingScans.delete(page);
  }
}

// Let FINITE CSS transitions and animations finish before measuring: a toast
// fading in or a dialog overlay fading out is caught at partial opacity, and
// axe then reports the half-faded colours as a contrast failure the settled
// page does not have. Infinite animations (spinners) are left alone, and the
// wait is capped so it can never hold a journey up. Not a sleep: it resolves
// the moment the last transition ends.
const ANIMATION_SETTLE_CAP_MS = 2_000;
async function settleAnimations(page: Page) {
  await page.evaluate(async (capMs) => {
    const finite = document.getAnimations().filter((animation) =>
      animation.playState === "running" &&
      Number.isFinite(Number(animation.effect?.getComputedTiming().endTime ?? Infinity)));
    if (finite.length === 0) return;
    await Promise.race([
      Promise.all(finite.map((animation) => animation.finished.catch(() => undefined))),
      new Promise((resolve) => setTimeout(resolve, capMs)),
    ]);
  }, ANIMATION_SETTLE_CAP_MS);
}

// Next streams a route's metadata: after an in-app navigation the old <title>
// is removed and the new one arrives a few hundred milliseconds later, so an
// audit in that window reports document-title on a page that has one. Wait,
// capped, for a title; a page that really has none is still audited and fails.
async function settleTitle(page: Page) {
  await page
    .waitForFunction(() => document.title.trim() !== "", undefined, { timeout: ANIMATION_SETTLE_CAP_MS })
    .catch(() => undefined);
}

// settleAnimations sees only what is moving when it looks. A toast runs on its
// own clock: it can start to fade in (the response it reports lands) or out
// (its four seconds end, or a newer toast covers it) after that look, while axe
// is measuring, and axe then reports its text at the half-faded colours. No
// wait before the scan can close that gap, so while an audit runs toasts follow
// the rule sonner itself ships for `prefers-reduced-motion`: an arriving toast
// shows its settled colours at once and is audited, and a leaving or covered
// one is invisible at once, which axe skips. Sonner unmounts a toast on a
// timer, not on `transitionend`, so its lifetime is unchanged; that is why
// this is safe for toasts and is not applied to the rest of the page. A
// constructed sheet adds no element, so nothing a journey selects or counts
// can see it.
const TOASTS_HOLD_STILL =
  `${TOAST_SELECTOR}, ${TOAST_SELECTOR} > * { transition: none !important; animation: none !important; }`;
async function holdToastsStill(page: Page) {
  const sheet = await page.evaluateHandle((css) => {
    const held = new CSSStyleSheet();
    held.replaceSync(css);
    document.adoptedStyleSheets.push(held);
    return held;
  }, TOASTS_HOLD_STILL);
  return async () => {
    // A navigation during the audit took the sheet away with its document.
    await sheet.evaluate((held) => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((current) => current !== held);
    }).catch(() => undefined);
    await sheet.dispose().catch(() => undefined);
  };
}

async function analyzeSettledPage(page: Page) {
  const releaseToasts = await holdToastsStill(page);
  try {
    await settleAnimations(page);
    return await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
      .analyze();
  } finally {
    await releaseToasts();
  }
}

async function scanPage(page: Page, origin: AuditOrigin) {
  const url = page.url();
  try {
    await page.waitForLoadState("domcontentloaded");
    await settleTitle(page);
    const result = await analyzeSettledPage(page);
    const pathname = new URL(url).pathname;
    const violations = result.violations.filter((violation) =>
      (violation.impact === "serious" || violation.impact === "critical") &&
      !accessibilityAllowlist.some((entry) => entry.rule === violation.id && entry.page === pathname),
    );
    if (violations.length) reports.push({ url, raisedBy: origin, violations, fullResult: result });
  } catch (error) {
    // A concurrent navigation invalidates axe's execution context. The next
    // settled interaction/teardown audits the destination again.
    if (page.isClosed() || page.url() !== url) return;
    reports.push({ url, raisedBy: origin, error: String(error) });
  }
}

const locatorActions = new Set(["click", "dblclick", "press", "fill", "check", "uncheck", "selectOption", "tap"]);
function instrumentLocator(locator: Locator, page: Page): Locator {
  return new Proxy(locator, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const invoke = () => {
          const result = Reflect.apply(value, target, args);
          return result && typeof result === "object" && "allTextContents" in result
            ? instrumentLocator(result as Locator, page) : result;
        };
        // Scan BEFORE the next action, after the preceding assertions have
        // settled streaming content. Do not introduce sleeps or networkidle.
        return locatorActions.has(String(key)) ? scan(page, auditOrigin(String(key))).then(invoke) : invoke();
      };
    },
  });
}

function instrumentPage(page: Page) {
  if (pages.has(page)) return;
  pages.add(page);
  page.on("close", () => pages.delete(page));
  for (const key of ["goto", "reload", "goBack", "goForward"] as const) {
    const navigate = page[key].bind(page);
    Object.defineProperty(page, key, {
      configurable: true,
      value: async (...args: unknown[]) => {
        await scan(page, auditOrigin(key));
        const result = await Reflect.apply(navigate, page, args);
        // The next action or teardown checks the destination once the journey's
        // assertions have settled it, rather than auditing a Suspense placeholder.
        return result;
      },
    });
  }
  const close = page.close.bind(page);
  page.close = async (...args) => {
    await scan(page, auditOrigin("page close"));
    await close(...args);
    pages.delete(page);
  };
  for (const key of ["locator", "getByRole", "getByText", "getByLabel", "getByTestId", "getByPlaceholder", "getByTitle", "getByAltText"] as const) {
    const original = page[key].bind(page);
    // All these factories return a Locator; their argument overloads differ.
    Object.defineProperty(page, key, {
      configurable: true,
      value: (...args: unknown[]) => instrumentLocator(Reflect.apply(original, page, args), page),
    });
  }
}

function instrumentContext(context: BrowserContext) {
  context.pages().forEach(instrumentPage);
  context.on("page", instrumentPage); // Includes popups and manually created pages.
  const close = context.close.bind(context);
  context.close = async (...args) => {
    const origin = auditOrigin("context close");
    for (const page of context.pages()) await scan(page, origin);
    await close(...args);
  };
}

export const test = base.extend<{ accessibilityAudit: void }, { browser: Browser }>({
  browser: [async ({ browser }, use) => {
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...args) => {
      const context = await newContext(...args);
      instrumentContext(context);
      return context;
    };
    await use(browser);
    browser.newContext = newContext;
  }, { scope: "worker" }],
  accessibilityAudit: [async ({}, use, testInfo) => {
    await use();
    for (const page of pages) await scan(page, { trigger: "teardown", at: null });
    const failures = reports.splice(0);
    if (failures.length) {
      // `axe-report` holds only what failed; read it first. axe's full result,
      // "needs review" entries included, goes in a second attachment.
      const trimmed = failures.map(({ url, raisedBy, violations, error }) => ({ url, raisedBy, violations, error }));
      await testInfo.attach("axe-report", {
        body: JSON.stringify(trimmed, null, 2),
        contentType: "application/json",
      });
      const fullResults = failures.flatMap(({ url, raisedBy, fullResult }) =>
        fullResult ? [{ url, raisedBy, result: fullResult }] : []);
      if (fullResults.length) {
        await testInfo.attach("axe-full-result", {
          body: JSON.stringify(fullResults, null, 2),
          contentType: "application/json",
        });
      }
      expect(
        trimmed,
        ["Serious/critical WCAG violations or axe errors; see axe-report attachment.", ...failures.flatMap(describeFailure)].join("\n"),
      ).toEqual([]);
    }
  }, { auto: true }],
});

import { expect, test, type Page } from "./helpers/accessibility";
import { adminHref, adminHrefPattern, adminSettledUrl } from "./helpers/admin-url";

import { answerConfirmItsYou, loginPersona, proveRecentAuth, storageStatePath } from "./helpers/auth";
import { E2E_ADMIN, ROLE_PERSONAS } from "./helpers/fixtures";
import { e2eDatabaseClient } from "./helpers/setup-state";
import { hubLinkName } from "./helpers/hub-link-name";
import { ADMIN_HUBS, getAdminPage } from "@/lib/admin-hubs";
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";
import { overrideModules, setModuleSettings } from "./helpers/modules";
import { encryptCredential } from "@/lib/integration-crypto";
import {
  ANTHROPIC_API_KEY_CREDENTIAL_KEY,
  ANTHROPIC_KEY_SLOTS,
  ANTHROPIC_KEY_STATE_LABELS,
} from "@/lib/anthropic-key-slots";

/**
 * AI DIAGNOSTICS, END TO END (AID-7, #2378).
 *
 * WHAT THIS DELIBERATELY DOES NOT DO: reach the provider. Diagnostics calls a paid
 * model, so no E2E here spends money, and none of them mocks the product's own
 * contracts to pretend otherwise (#2378: "E2E/screenshots use seeded data and the
 * real combined registry, not mocked product contracts").
 *
 * WHAT IT DOES INSTEAD, AND WHY THAT IS THE INTERESTING HALF. A demo deployment has
 * no dedicated diagnostics credential and no SELECT-only database role, so a real
 * question travels through the REAL route and is refused by a REAL gate — module,
 * rate limit, body, module flag, global backstop, metering, readiness, credential —
 * before a provider is ever contacted. The thing #2378 actually asks to be proved is
 * that the operator is then told something true and actionable rather than "AI
 * failed", and that is exactly what an unconfigured deployment exercises for free.
 *
 * So these specs prove: the tab exists only where the server granted it, the
 * stethoscope names a real seeded booking, the consent ticks start unticked, hold
 * as badges and clear on the badge, the refusal is the server's own copy, and it
 * never tells anybody to reload.
 */

test.use({ storageState: storageStatePath(E2E_ADMIN.email) });
test.describe.configure({ mode: "serial" });

const launcher = (page: Page) => page.getByTestId("help-widget-launcher");
const panel = (page: Page) => page.getByTestId("help-widget-panel");
const diagnosticsTab = (page: Page) =>
  page.getByTestId("help-widget-tab-diagnostics");

let previousModules: Record<string, boolean> | null = null;

/**
 * Removes any dedicated Diagnostics key, so the key card starts "Not configured"
 * and the specs above keep refusing at the credential gate (ALP-908). Directly on
 * the E2E database because, deliberately, no screen or route removes a key.
 */
async function forgetDiagnosticsKey(): Promise<void> {
  const db = e2eDatabaseClient();
  try {
    await db.integrationCredential.deleteMany({
      where: { provider: ANTHROPIC_KEY_SLOTS.diagnostics },
    });
  } finally {
    await db.$disconnect();
  }
}

/**
 * Stores an obviously fake dedicated Diagnostics key directly on the E2E database,
 * so a test that needs a "Saved" key owns that precondition instead of inheriting
 * it from an earlier test (E2E_PLAYWRIGHT.md flake invariant 1: a retry or a
 * `--grep` run starts with no key). Encrypted with the store's own function under
 * the env file the stack exports to Playwright and the app alike, so the page
 * decrypts it and shows "Saved" rather than "needs re-entry".
 */
async function storeFakeDiagnosticsKey(): Promise<void> {
  const provider = ANTHROPIC_KEY_SLOTS.diagnostics;
  const key = ANTHROPIC_API_KEY_CREDENTIAL_KEY;
  const encrypted = encryptCredential({
    provider,
    key,
    plaintext: "sk-ant-FAKE-e2e-readonly-0000000000000000",
  });
  const db = e2eDatabaseClient();
  try {
    await db.integrationCredential.upsert({
      where: { provider_key: { provider, key } },
      create: { provider, key, ...encrypted },
      update: encrypted,
    });
  } finally {
    await db.$disconnect();
  }
}

test.beforeAll(async ({ browser }) => {
  await forgetDiagnosticsKey();
  const context = await browser.newContext({
    storageState: storageStatePath(E2E_ADMIN.email),
  });
  previousModules = await overrideModules(context.request, {
    aiDiagnostics: true,
  });
  await context.close();
});

test.afterAll(async ({ browser }) => {
  await forgetDiagnosticsKey();
  if (!previousModules) return;
  const context = await browser.newContext({
    storageState: storageStatePath(E2E_ADMIN.email),
  });
  await setModuleSettings(context.request, previousModules);
  await context.close();
});

test("the module switch controls the tab AND the route together", async ({
  page,
}) => {
  // Module ON: the tab is offered to an admin who may use it.
  await page.goto("/admin/bookings");
  await launcher(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(diagnosticsTab(page)).toBeVisible();

  // Module OFF: the tab goes, and so does the endpoint. A UI that hid the tab while
  // the route still answered would be a permission story told only in markup.
  await setModuleSettings(page.request, {
    ...(previousModules as Record<string, boolean>),
    aiDiagnostics: false,
  });

  const refused = await page.request.post("/api/admin/ai-diagnostics/ask", {
    data: {
      pathname: "/admin/bookings",
      question: "why will this booking not confirm?",
      transcript: [],
      allowPeopleSearch: false,
      allowRecordPersonalDetails: false,
    },
  });
  expect(refused.status()).toBe(404);

  // The tab still EXISTS with the module off — its presence is the admin's
  // permission, decided by the layout; `moduleEnabled` only changes what it says.
  // The design is deliberate (the docblock on `HelpWidgetProps.diagnostics`): a tab
  // that says "switched off" beats a box whose every question would be refused.
  // The first cut of this spec asserted the tab was GONE, which is the opposite of
  // the shipped behaviour and of the unit test that clicks this very tab.
  await page.goto("/admin/bookings");
  await launcher(page).click();
  await expect(panel(page)).toBeVisible();
  await diagnosticsTab(page).click();
  await expect(page.getByText("AI Diagnostics is switched off")).toBeVisible();
  // Its call to action must be a page that EXISTS with the module off — the Modules
  // page — never /admin/ai-diagnostics, which 404s in exactly this state.
  await expect(
    panel(page).getByRole("link", { name: `Open ${getAdminPage("modules").label}` }),
  ).toHaveAttribute("href", adminHrefPattern(adminHref("modules")));

  // Back on, for the specs that follow.
  await setModuleSettings(page.request, {
    ...(previousModules as Record<string, boolean>),
    aiDiagnostics: true,
  });
});

test("a seeded booking row becomes the subject, and the refusal is honest", async ({
  page,
}) => {
  await page.goto("/admin/bookings");

  // The stethoscope renders per row, off the widget's published availability — so
  // its presence here is itself the proof that the admin layout resolved both the
  // permission and the module flag.
  const stethoscope = page.getByTestId("diagnostics-record-button").first();
  await expect(stethoscope).toBeVisible();

  // Its accessible name names the ROW, not the feature: a table of identical
  // "Ask diagnostics" buttons is unusable with a screen reader.
  await expect(stethoscope).toHaveAccessibleName(/Ask diagnostics about the booking for /);

  await stethoscope.click();

  // Choosing a record opens the panel already on Diagnostics.
  await expect(panel(page)).toBeVisible();
  await expect(page.getByTestId("diagnostics-input")).toBeVisible();

  // The panel says which record it is asking about: choosing one is what lets the
  // assistant read its state (owner decision, 18 Dec 2026, ALP-945).
  await expect(page.getByTestId("diagnostics-subject")).toContainText(
    /Asking about: the booking for /,
  );
  await expect(page.getByTestId("diagnostics-subject-clear")).toBeVisible();

  // Both consent ticks start unticked.
  await expect(page.getByTestId("diagnostics-consent-search")).not.toBeChecked();
  await expect(page.getByTestId("diagnostics-consent-record")).not.toBeChecked();

  // Ask for real. The route runs its gates against the real database and the real
  // registry; a demo deployment has no diagnostics credential, so a gate refuses.
  // `click`, not `check`: a ticked box is replaced by its badge, so there is no
  // checked box left for `check` to confirm.
  await page.getByTestId("diagnostics-consent-search").click();
  await expect(page.getByTestId("diagnostics-consent-search-badge")).toBeVisible();
  await page
    .getByTestId("diagnostics-input")
    .fill("why will this booking not confirm?");

  const askResponse = page.waitForResponse((response) =>
    response.url().includes("/api/admin/ai-diagnostics/ask"),
  );
  await page.getByTestId("diagnostics-send").click();
  const response = await askResponse;

  // 200 with a typed refusal, not a 500 and not a thrown error: a blocked question
  // is a first-class outcome of this product, not a fault.
  expect(response.status()).toBe(200);
  const body = (await response.json()) as {
    status: string;
    reason?: string;
    message?: string;
    nextStep?: string;
  };
  expect(body.status).toBe("blocked");
  expect(body.message).toBeTruthy();

  // THE POINT OF THE WHOLE SPEC. Whatever refused, the operator is told something
  // actionable in the server's own words — never a bare "AI failed" — and is never
  // told to reload, because a reload during contention makes the cause worse
  // (#2804, owner decision 12 Aug 2026).
  const copy = `${body.message ?? ""} ${body.nextStep ?? ""}`;
  expect(copy).not.toMatch(/reload|refresh the page/i);
  await expect(panel(page).getByText(body.message as string)).toBeVisible();

  // The tick HOLDS for the conversation, refused question or not, and it holds in
  // the open: the badge is still there, and its own Clear turns it back into an
  // unticked box (owner decision, 18 Dec 2026, ALP-945, relaxing D9).
  await expect(page.getByTestId("diagnostics-consent-search-badge")).toBeVisible();
  await page.getByTestId("diagnostics-consent-search-clear").click();
  await expect(page.getByTestId("diagnostics-consent-search")).not.toBeChecked();
});

test("the conversation survives a navigation but the chosen record does not", async ({
  page,
}) => {
  await page.goto("/admin/bookings");
  await page.getByTestId("diagnostics-record-button").first().click();
  await expect(page.getByTestId("diagnostics-input")).toBeVisible();

  // Page guide is page-specific and genuinely stale after a move; an open
  // investigation is not, so the tab stays put (owner decision D8).
  //
  // The move must be IN-APP — the sidebar link, not page.goto(). D8's promise is
  // about navigating while investigating: the widget lives in the admin layout,
  // which Next preserves across soft navigations, so the panel and transcript
  // survive. A goto() is a full reload, and losing the conversation there is the
  // documented, owner-accepted Q5 cost ("do not silently introduce persistence
  // to avoid that UX cost") — the first cut of this test asserted D8 through a
  // reload and was testing Q5's cost instead.
  //
  // Since C18 (#4815) the sidebar lists hubs, not pages: move through the
  // payments page's hub link, then that hub landing's list, both soft
  // navigations. Labels come from the hub registry. (After a rollback the
  // legacy sidebar names the page itself, so its link is taken directly.)
  const payments = getAdminPage("payments");
  const hub = ADMIN_HUBS.find((entry) => entry.key === payments.hub);
  if (!hub) throw new Error(`no hub ${payments.hub}`);
  const sections = page.getByRole("navigation", { name: "Admin sections" });
  if (ADMIN_HUBS_LIVE) {
    await sections.getByRole("link", { name: hubLinkName(hub.label) }).click();
    await expect(page.getByRole("heading", { level: 1, name: hub.label })).toBeVisible();
    await page
      .getByRole("main")
      .getByRole("link", { name: hubLinkName(payments.label) })
      .click();
  } else {
    await sections.getByRole("link", { name: payments.label, exact: true }).click();
  }
  await page.waitForURL(adminSettledUrl("payments"));
  // No launcher click: the panel never closed. It is still on Diagnostics.
  await expect(page.getByTestId("diagnostics-input")).toBeVisible();

  // Payments rows offer their own record, of the kind THIS route declares.
  await expect(
    page.getByTestId("diagnostics-record-button").first(),
  ).toHaveAccessibleName(/Ask diagnostics about the .* payment for /);
});

test("the page owns setup and status, and the budget states its own limits", async ({
  page,
}) => {
  await page.goto("/admin/ai-diagnostics");
  await expect(
    page.getByRole("heading", { name: "Monthly budget" }),
  ).toBeVisible();

  // A full admin holds support:view, so the figure is readable rather than refused.
  await expect(page.getByTestId("budget-input")).toBeVisible();

  // Save is inert until the figure actually changes — the server owns the number,
  // and an enabled Save on an unedited field invites a pointless write.
  await expect(page.getByTestId("budget-save")).toBeDisabled();

  // Module off: the whole setup page is behind the aiDiagnostics feature-route
  // rule, so it 404s rather than rendering a budget editor for a switched-off
  // product. (The budget card's own module-off copy is reachable only in a flip
  // race between the proxy's module read and the page's, which a browser test
  // cannot stage — its unit suite covers that state.)
  await setModuleSettings(page.request, {
    ...(previousModules as Record<string, boolean>),
    aiDiagnostics: false,
  });
  const offResponse = await page.goto("/admin/ai-diagnostics");
  expect(offResponse?.status()).toBe(404);

  await setModuleSettings(page.request, {
    ...(previousModules as Record<string, boolean>),
    aiDiagnostics: true,
  });
});

test("a Full Admin saves the dedicated key on the page, and it is never shown back", async ({
  page,
}) => {
  // An obviously fake key: never a real one. The budget stays zero, so even a
  // saved key leaves Diagnostics refusing every question and spending nothing.
  const fakeKey = "sk-ant-FAKE-e2e-only-0000000000000000";
  await answerConfirmItsYou(page, E2E_ADMIN.email);
  await page.goto("/admin/ai-diagnostics");

  // The Credential row's value alone: the blocker list below it names the
  // missing credential too.
  const credentialState = page
    .getByRole("region", { name: "Status" })
    .locator("dl > div")
    .filter({ has: page.getByRole("term").filter({ hasText: /^Credential$/ }) })
    .getByRole("definition");
  // The status row and the key card's pill both read the state's label (ALP-947), so
  // the pill is looked for inside the card, not on the whole page.
  const keyCard = page.locator("#diagnostics-key");
  await expect(credentialState).toHaveText(ANTHROPIC_KEY_STATE_LABELS.not_configured);
  await expect(
    page.getByRole("heading", { level: 2, name: "Anthropic API key" }),
  ).toBeVisible();
  await expect(
    keyCard.getByText(ANTHROPIC_KEY_STATE_LABELS.not_configured, { exact: true }),
  ).toBeVisible();

  const field = page.getByLabel("API key", { exact: true });
  await field.fill(fakeKey);
  // Prove a recent sign-in BEFORE the click (docs/E2E_PLAYWRIGHT.md, "Confirm
  // it's you"). The wait below is an event wait, and an event wait never runs
  // the answerConfirmItsYou handler: with a stale stored sign-in the first POST
  // is refused, the dialog opens, nothing answers it, and the wait times out.
  await proveRecentAuth(page, E2E_ADMIN.email);
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/admin/integrations/credentials") &&
      response.request().method() === "POST" &&
      response.ok(),
  );
  await page.getByRole("button", { name: "Save API key" }).click();
  const response = await saved;
  expect(response.request().postDataJSON()).toMatchObject({
    provider: "anthropic-diagnostics",
    key: "api_key",
  });
  expect(await response.text()).not.toContain(fakeKey);

  await expect(page.getByText(/write-only and never shown again/)).toBeVisible();
  await expect(field).toHaveValue("");
  // The server re-renders the readiness it reads from the store.
  await expect(credentialState).toHaveText(ANTHROPIC_KEY_STATE_LABELS.saved);
  expect(await page.content()).not.toContain(fakeKey);
});

test("an officer with support view but not Full Admin sees the key's state and no field", async ({
  browser,
}) => {
  // Its own saved key, not the one the Full Admin test above left behind.
  await storeFakeDiagnosticsKey();
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();
  await loginPersona(page, ROLE_PERSONAS.ADMIN_READONLY.email);
  await page.goto("/admin/ai-diagnostics");

  await expect(
    page.getByRole("heading", { level: 2, name: "Anthropic API key" }),
  ).toBeVisible();
  await expect(
    page
      .locator("#diagnostics-key")
      .getByText(ANTHROPIC_KEY_STATE_LABELS.saved, { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/needs Full Admin access/)).toBeVisible();
  await expect(page.getByLabel("API key", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save API key" })).toHaveCount(0);
  await context.close();
  await forgetDiagnosticsKey();
});

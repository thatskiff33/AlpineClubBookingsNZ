import { expect, test } from "./helpers/accessibility";
import { adminHref } from "./helpers/admin-url";

import { answerConfirmItsYou, proveRecentAuth, storageStatePath } from "./helpers/auth";
import { E2E_ADMIN } from "./helpers/fixtures";
import { overrideModules, setModuleSettings, type ModuleSettings } from "./helpers/modules";
import { e2eDatabaseClient } from "./helpers/setup-state";
import { adminPageLabelById } from "@/lib/admin-menu-path";
import { AI_DIAGNOSTICS_DISCLOSURE } from "@/lib/ai-diagnostics-disclosure";
import { DIAGNOSTICS_BLOCKER_OPERATOR_STEPS } from "@/lib/ai-diagnostics-blockers";
import { ANTHROPIC_KEY_SLOTS } from "@/lib/anthropic-key-slots";
import { DIAGNOSTICS_NO_PAGE_CONTEXT_COPY } from "@/lib/diagnostics/consent-copy";

/**
 * AI DIAGNOSTICS, THE FIRST RUN, THROUGH THE SCREENS (Sekreton ALP-947).
 *
 * `ai-diagnostics.spec.ts` switches the module on through the admin API helper, which
 * skips the one screen a volunteer actually starts on. This spec starts where they do:
 * the Modules page, the real tick, the real "I understand" tick, the real Save. It then
 * opens the status page and reads the first thing it says is still needed, in the
 * words an officer is given rather than a code.
 *
 * NO PROVIDER IS REACHED AND NOTHING IS SPENT. The key is never saved and the budget is
 * never raised, so the status page stays "Not ready yet" and no question is asked.
 *
 * E2E_PLAYWRIGHT.md flake invariant 1: each test owns its starting state in a hook that
 * re-runs on every attempt (module off, no dedicated key), because a retry re-runs
 * against the database the failed attempt left behind. Invariant 11: the module save is
 * a listed step-up route, so the officer's sign-in is proved before the click that is
 * waited on, and the dialog is answered if it opens.
 */

test.use({ storageState: storageStatePath(E2E_ADMIN.email) });

/**
 * Every module as the seeded deployment has it, with Diagnostics off. Captured once and
 * put back afterwards. `aiDiagnostics` is forced off rather than read, so a retry of an
 * attempt that left it on does not "restore" it to on.
 */
let baseline: ModuleSettings | null = null;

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

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext({
    storageState: storageStatePath(E2E_ADMIN.email),
  });
  const previous = await overrideModules(context.request, { aiDiagnostics: false });
  baseline = { ...previous, aiDiagnostics: false };
  await context.close();
});

test.afterAll(async ({ browser }) => {
  await forgetDiagnosticsKey();
  if (!baseline) return;
  const context = await browser.newContext({
    storageState: storageStatePath(E2E_ADMIN.email),
  });
  await setModuleSettings(context.request, baseline);
  await context.close();
});

test("an officer ticks AI Diagnostics on the Modules page and is told, in plain English, what is still needed", async ({
  page,
}) => {
  // Start from a standing start: module off, no key.
  await setModuleSettings(page.request, baseline as ModuleSettings);
  await forgetDiagnosticsKey();
  await answerConfirmItsYou(page, E2E_ADMIN.email);

  await page.goto(adminHref("modules"));
  await expect(
    page.getByRole("heading", { level: 1, name: adminPageLabelById("modules") }),
  ).toBeVisible();

  // The card says to switch the module on FIRST, because its setup page does not exist
  // while it is off.
  await expect(page.getByText(/Switch the module on first/)).toBeVisible();

  const moduleSwitch = page.getByRole("checkbox", {
    name: "AI Diagnostics",
    exact: true,
  });
  await expect(moduleSwitch).not.toBeChecked();
  await moduleSwitch.check();

  // Switching it on asks for the provider tick, and Save says why it is held.
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect(page.getByText(AI_DIAGNOSTICS_DISCLOSURE.acknowledgementRequired)).toBeVisible();
  await expect(save).toBeDisabled();
  await page
    .getByRole("checkbox", { name: AI_DIAGNOSTICS_DISCLOSURE.acknowledgementLabel })
    .check();
  await expect(save).toBeEnabled();

  // An event wait never runs the "Confirm it's you" handler, so prove the sign-in
  // first (flake invariant 11).
  await proveRecentAuth(page, E2E_ADMIN.email);
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/admin/modules") &&
      response.request().method() === "PUT",
  );
  await save.click();
  expect((await saved).ok()).toBe(true);
  await expect(page.getByText("Module settings saved.")).toBeVisible();

  // The setup page now exists, and its first item is a sentence, not a code.
  await page.goto(adminHref("ai-diagnostics"));
  await expect(page.getByRole("heading", { level: 1, name: "AI Diagnostics" })).toBeVisible();
  await expect(page.getByText("Not ready yet")).toBeVisible();

  const firstItem = page.locator('[data-testid^="blocker-"]').first();
  await expect(firstItem).toHaveAttribute("data-testid", "blocker-credential_not_configured");
  await expect(firstItem).toContainText(
    DIAGNOSTICS_BLOCKER_OPERATOR_STEPS.credential_not_configured.sentence,
  );
  const action = DIAGNOSTICS_BLOCKER_OPERATOR_STEPS.credential_not_configured.action;
  await expect(
    firstItem.getByRole("link", { name: action?.label ?? "Go to the API key" }),
  ).toBeVisible();
});

test("the finance portal offers the Diagnostics tab, and says it has no page context there", async ({
  page,
}) => {
  await setModuleSettings(page.request, { ...(baseline as ModuleSettings), aiDiagnostics: true });

  await page.goto("/finance");
  await expect(
    page.getByRole("heading", { level: 1, name: /finance workspace/ }),
  ).toBeVisible();

  await page.getByTestId("help-widget-launcher").click();
  await expect(page.getByTestId("help-widget-panel")).toBeVisible();
  await page.getByTestId("help-widget-tab-diagnostics").click();

  // The finance dashboard is not a registered page, so the panel says so rather than
  // looking the same as it does on a page Diagnostics knows.
  const note = page.getByTestId("diagnostics-no-page-context");
  await expect(note).toContainText(DIAGNOSTICS_NO_PAGE_CONTEXT_COPY.heading);
  await expect(page.getByTestId("diagnostics-input")).toBeVisible();
});

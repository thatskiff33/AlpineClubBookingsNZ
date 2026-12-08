import { expect, test, type Page } from "./helpers/accessibility";
import {
  acceptableTotpCode,
  loginPersona,
  readStoredTwoFactor,
  storageStatePath,
  submitLoginForm,
} from "./helpers/auth";
import { completeMemberDetailsGateIfShown } from "./helpers/booking";
import { E2E_ADMIN } from "./helpers/fixtures";
import { overrideModules } from "./helpers/modules";
import {
  createDedicatedAccount,
  daysAgo,
  dedicatedAccount,
  deleteDedicatedAccount,
  readFactorState,
} from "./helpers/officer-fixtures";
import { DEMO_PASSWORD, personas } from "./helpers/personas";

// #4617: enrol a passkey on the profile, sign out, sign in with the password
// and that passkey, then use the same passkey in the confirm dialog. Reads
// the database through E2E_DATABASE_URL (e2e/helpers/officer-fixtures.ts).
// The virtual authenticator is attached before registration. A private client
// IP keeps this journey out of the shared login-rate bucket. Pip, not Bob
// (#5160): two-factor-login.spec.ts asserts Bob has never enrolled, and both
// specs can share a shard's database in either order.
test.describe.configure({ timeout: 180_000 });

const enrollee = personas.passkeyEnrollee;
const clientIp = "10.50.61.17";
const CONFIRM_DIALOG = "Confirm it's you";

/** The test hook the confirm host fills in. One shape for every cast below. */
type ConfirmHostWindow = Window & {
  __PW_CONFIRM__?: { open?: () => Promise<boolean> };
};

/**
 * Opens the confirm dialog from the page, as a refused listed request would.
 * The host assigns `open` in an effect, after hydration. The URL and "the
 * details dialog is absent" both pass on a streaming shell, so opening in
 * that gap throws "confirm dialog is not mounted" (flake invariant 12).
 * `waitForFunction` retries when a navigation destroys the page; a poll
 * around `evaluate` fails at the first "Execution context was destroyed".
 */
async function openConfirmDialog(page: Page): Promise<boolean> {
  try {
    await page.waitForFunction(
      () => typeof (window as ConfirmHostWindow).__PW_CONFIRM__?.open === "function",
      undefined,
      { timeout: 15_000 },
    );
  } catch (error) {
    throw new Error(`Confirm it's you is not mounted at ${page.url()}`, { cause: error });
  }
  return page.evaluate(async () => {
    const open = (window as ConfirmHostWindow).__PW_CONFIRM__?.open;
    if (!open) throw new Error("confirm dialog is not mounted");
    return open();
  });
}

/** The test hook the confirm host fills in, and a virtual passkey authenticator. */
async function preparePasskeyPage(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as ConfirmHostWindow).__PW_CONFIRM__ = {};
  });
  const client = await page.context().newCDPSession(page);
  await client.send("WebAuthn.enable");
  await client.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

/** Counts the passkey-registration options requests the page sends. */
function countRegistrationStarts(page: Page): () => number {
  let starts = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/auth/2fa/webauthn/register/options"
    ) {
      starts += 1;
    }
  });
  return () => starts;
}

test("password then passkey, then the confirm dialog", async ({ page }) => {
  await preparePasskeyPage(page);
  const registrationStarts = countRegistrationStarts(page);

  // Adding a factor needs a recent proof with a factor Pip already holds
  // (#4620, INV-AUTH-008). A sign-in that verifies the authenticator app is
  // one; the first sign-in on a fresh database ENROLS the app instead, which
  // proves nothing, so then "Confirm it's you" asks for the app's code.
  const enrolsAtSignIn = !(await readFactorState(enrollee)).twoFactorEnabled;
  await loginPersona(page, enrollee.email, clientIp);
  await completeMemberDetailsGateIfShown(page);

  await page.goto("/profile");
  await page.getByRole("button", { name: "Add passkey" }).click();
  const confirm = page.getByRole("dialog", { name: CONFIRM_DIALOG });
  if (enrolsAtSignIn) {
    await expect(confirm).toBeVisible();
    const stored = readStoredTwoFactor(enrollee.email);
    expect(stored, "loginPersona stores the secret it enrolled").toBeTruthy();
    await confirm.getByLabel("Authenticator code").fill(await acceptableTotpCode(stored!.secret));
    await confirm.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(confirm).toBeHidden();
  }
  await expect(page.getByText("Passkey", { exact: true }).first()).toBeVisible();
  await expect(confirm).toHaveCount(0);
  // The refused start and one replay after the proof, or the one start.
  expect(registrationStarts()).toBe(enrolsAtSignIn ? 2 : 1);

  await page.getByRole("button", { name: enrollee.firstName }).click();
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await page.waitForURL(/\/login/);

  await submitLoginForm(page, enrollee.email, DEMO_PASSWORD, clientIp);
  await expect(page.getByText("Verify your sign-in")).toBeVisible();
  await page.getByRole("button", { name: "Use your passkey" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
  await completeMemberDetailsGateIfShown(page);

  const proved = openConfirmDialog(page);
  const dialog = page.getByRole("dialog", { name: CONFIRM_DIALOG });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Use your passkey" }).click();
  await expect(proved).resolves.toBe(true);
});

test("signs in from the passkey button with no password and no second page", async ({ page }) => {
  const buttonIp = "10.50.61.46";
  await preparePasskeyPage(page);
  const enrolsAtSignIn = !(await readFactorState(enrollee)).twoFactorEnabled;
  await loginPersona(page, enrollee.email, buttonIp);
  await completeMemberDetailsGateIfShown(page);

  await page.goto("/profile");
  await page.getByRole("button", { name: "Add passkey" }).click();
  const confirm = page.getByRole("dialog", { name: CONFIRM_DIALOG });
  if (enrolsAtSignIn) {
    await expect(confirm).toBeVisible();
    const stored = readStoredTwoFactor(enrollee.email);
    expect(stored, "loginPersona stores the secret it enrolled").toBeTruthy();
    await confirm.getByLabel("Authenticator code").fill(await acceptableTotpCode(stored!.secret));
    await confirm.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(confirm).toBeHidden();
  }
  await expect(page.getByText("Passkey", { exact: true }).first()).toBeVisible();

  await page.getByRole("button", { name: enrollee.firstName }).click();
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await page.waitForURL(/\/login/);

  // loginPersona already set this page's address to buttonIp. A second
  // setExtraHTTPHeaders would be another blanket forwarded-for, which the
  // booking-create isolation census allows only inside submitLoginForm.
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page).not.toHaveURL(/\/login/, { timeout: 30_000 });
});

// #4620: an officer whose ONLY factor is a passkey. The club-wide module (on
// in this stack) makes every member enrol an app or an emailed code at sign-in
// and nothing removes one, so this case turns the module off for its own run,
// as a club without it would be, and turns it back on afterwards. A required
// officer in grace signs in with the password alone, adds a passkey, is then
// challenged for that passkey at every sign-in, and "Confirm it's you" offers
// only it.
test.describe("a passkey-only officer", () => {
  // The module is put back in a hook of its own, with fresh contexts, so a
  // timed-out attempt cannot leave it off for the retries and the specs after
  // it (docs/E2E_PLAYWRIGHT.md, flake invariant 1). The stack's baseline is
  // ON, so that is what is restored, never a value a dirty attempt read.
  test.afterEach(async ({ browser }) => {
    const adminContext = await browser.newContext({
      storageState: storageStatePath(E2E_ADMIN.email),
    });
    try {
      await overrideModules(adminContext.request, { twoFactor: true });
    } finally {
      await adminContext.close();
    }
    await deleteDedicatedAccount(dedicatedAccount("passkey", "Piper"));
  });

  test("is challenged for the passkey and confirms with it", async ({ browser, page }) => {
    const officer = dedicatedAccount("passkey", "Piper");
    const officerIp = `10.243.4.${test.info().retry + 1}`;
    const adminContext = await browser.newContext({
      storageState: storageStatePath(E2E_ADMIN.email),
    });
    try {
      await overrideModules(adminContext.request, { twoFactor: false });
    } finally {
      await adminContext.close();
    }
    // A Treasurer one day into grace: required, but not locked out yet.
    // Details are already confirmed. The onboarding dialog would cover the
    // passkey card, and filling its date of birth does not return before the
    // test's own time limit, so the challenge this case exists for never starts.
    await createDedicatedAccount(officer, {
      officer: true,
      graceStartedAt: daysAgo(1),
      detailsConfirmed: true,
    });

    await preparePasskeyPage(page);
    await submitLoginForm(page, officer.email, DEMO_PASSWORD, officerIp);
    await page.goto("/profile");
    await expect(page.getByText("Confirm member details")).toHaveCount(0);
    // No factor held: a sign-in from the last five minutes is the proof, so
    // no dialog. Adding it can send this session to finish the challenge the
    // new passkey now owes, so the database says when it is saved.
    const addPasskey = page.getByRole("button", { name: "Add passkey" });
    await expect(addPasskey).toBeEnabled();
    await addPasskey.click();
    await expect
      .poll(async () => (await readFactorState(officer))._count.webAuthnCredentials)
      .toBe(1);
    const factors = await readFactorState(officer);
    expect(factors.twoFactorEnabled).toBe(false);

    // ── Sign-in: the password, then the passkey (no app, no emailed code) ──
    // The save above refreshes the session (flake invariant 12).
    await submitLoginForm(page, officer.email, DEMO_PASSWORD, officerIp);
    await expect(page).toHaveURL(/\/login\/verify/);
    await expect(page.getByText("Use your passkey to continue.")).toBeVisible();
    await expect(page.locator("#two-factor-code")).toHaveCount(0);
    await page.getByRole("button", { name: "Use your passkey" }).click();
    // Bounded, so a refused passkey fails here rather than at the test timeout.
    await expect(page).not.toHaveURL(/\/login/, { timeout: 30_000 });
    await expect(page.getByText("Confirm member details")).toHaveCount(0);

    // ── "Confirm it's you" offers the passkey and nothing else ──
    const proved = openConfirmDialog(page);
    const dialog = page.getByRole("dialog", { name: CONFIRM_DIALOG });
    await expect(dialog).toBeVisible();
    const usePasskey = dialog.getByRole("button", { name: "Use your passkey" });
    await expect(usePasskey).toHaveCount(1);
    await expect(dialog.getByLabel("Authenticator code")).toHaveCount(0);
    await expect(dialog.getByLabel("Password")).toHaveCount(0);
    await usePasskey.click();
    // The dialog closes only on a proof; a refusal stays open with its reason.
    await expect(dialog).toBeHidden();
    await expect(proved).resolves.toBe(true);
  });
});

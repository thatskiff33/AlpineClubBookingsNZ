import { expect, test, type BrowserContext, type Page } from "./helpers/accessibility";
import {
  acceptableTotpCode,
  enrollTotp,
  loginPersona,
  readStoredTwoFactor,
  routeReauthPrivately,
  storageStatePath,
  submitLoginForm,
} from "./helpers/auth";
import { completeMemberDetailsGateIfShown } from "./helpers/booking";
import { E2E_ADMIN, NOMINATOR_TWO } from "./helpers/fixtures";
import {
  createDedicatedAccount,
  daysAgo,
  dedicatedAccount,
  deleteDedicatedAccount,
  enrolEmailCode,
  enrolEmailCodeAtSignIn,
  makeOfficer,
  readFactorState,
  setGraceStartedAt,
  signInWithEmailCode,
} from "./helpers/officer-fixtures";
import { OFFICER_TWO_FACTOR_GRACE_MAX_DAYS } from "../src/lib/officer-two-factor-grace";
import { RECENT_AUTH_WINDOW_MS, REAUTH_REQUIRED_CODE, REAUTH_ROUTE_PATH } from "../src/lib/recent-auth";

// docs/END_TO_END_TEST_MATRIX.md, "Officer sign-in" rows (#4620). Officer
// sign-in is on: a listed destructive admin route refuses a session whose last
// proof is more than five minutes old, and the page asks "Confirm it's you"
// before sending the request once more. A required officer must hold an
// authenticator app or a passkey once their grace period (14 days by default)
// ends; an emailed code does not count (INV-AUTH-010, INV-AUTH-012).
//
// This spec drives the dialog BY HAND: it never installs answerConfirmItsYou.
// The officer states (in grace, past grace, reset) are reached on accounts the
// spec creates per attempt and deletes (e2e/helpers/officer-fixtures.ts), so
// no seeded persona another spec signs in is ever left in them. Each sign-in
// uses its own client address per attempt, outside the suite's other ranges.
test.describe.configure({ timeout: 180_000 });

const CONFIRM_DIALOG = "Confirm it's you";

function clientIp(scenario: number, step: number): string {
  const retry = test.info().retry;
  return `10.243.${scenario}.${retry * 10 + step + 1}`;
}

/**
 * Waits until the stored admin sign-in is past the five-minute window. The
 * setup project's sign-in starts the clock, so a run that reaches this spec
 * within five minutes of it (a lone spec run, a light shard) would otherwise
 * never see the dialog. Usually returns at once.
 */
async function waitUntilSignInIsStale(page: Page): Promise<void> {
  const response = await page.request.get("/api/auth/session");
  expect(response.ok(), `GET /api/auth/session (${response.status()})`).toBe(true);
  const body = (await response.json()) as { user?: { lastAuthenticatedAt?: unknown } };
  const provedAt = body.user?.lastAuthenticatedAt;
  if (typeof provedAt !== "number") return;
  await expect
    .poll(() => Date.now() - provedAt, {
      message: "waiting for the stored admin sign-in to age past five minutes",
      timeout: RECENT_AUTH_WINDOW_MS + 30_000,
      intervals: [5_000],
    })
    .toBeGreaterThan(RECENT_AUTH_WINDOW_MS + 5_000);
}

test("a member signs in and browses without ever being asked to confirm it's them", async ({
  page,
}) => {
  const proofRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === REAUTH_ROUTE_PATH) proofRequests.push(request.method());
  });
  const dialog = page.getByRole("dialog", { name: CONFIRM_DIALOG });

  await loginPersona(page, NOMINATOR_TWO.email, clientIp(1, 0));
  for (const path of ["/dashboard", "/bookings", "/profile"]) {
    await page.goto(path);
    await completeMemberDetailsGateIfShown(page);
    await expect(page.locator(".app-brand-mark").filter({ visible: true }).first()).toBeVisible();
    await expect(dialog).toHaveCount(0);
  }
  await expect(page.locator("#security")).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(proofRequests, "a member's pages never ask for a fresh proof").toEqual([]);

  // A listed route answers a member by role, before any freshness check, so a
  // member can never be shown the dialog by one.
  const refused = await page.request.get("/api/admin/members/export");
  expect([401, 403]).toContain(refused.status());
  expect(await refused.text()).not.toContain(REAUTH_REQUIRED_CODE);
});

test("a stale admin session confirms a factor reset by hand: cancel sends nothing more, confirming replays once", async ({
  browser,
}) => {
  // The stale-sign-in wait can take up to the whole window.
  test.setTimeout(RECENT_AUTH_WINDOW_MS + 240_000);
  const target = dedicatedAccount("reset", "Rhea");
  let targetContext: BrowserContext | undefined;
  let adminContext: BrowserContext | undefined;
  let freshContext: BrowserContext | undefined;
  try {
    // A required officer who has enrolled the authenticator app at sign-in.
    await createDedicatedAccount(target, { officer: true, graceStartedAt: daysAgo(0) });
    targetContext = await browser.newContext();
    const targetPage = await targetContext.newPage();
    await loginPersona(targetPage, target.email, clientIp(2, 0));
    expect((await readFactorState(target)).twoFactorMethod).toBe("TOTP");

    adminContext = await browser.newContext({ storageState: storageStatePath(E2E_ADMIN.email) });
    const page = await adminContext.newPage();
    // The dialog's own requests share the two-factor limiter: a private address.
    await routeReauthPrivately(page);
    await waitUntilSignInIsStale(page);

    const resetPath = `/api/admin/security/two-factor-reset/${target.id}`;
    let resetPosts = 0;
    let proofPosts = 0;
    page.on("request", (request) => {
      if (request.method() !== "POST") return;
      const { pathname } = new URL(request.url());
      if (pathname === resetPath) resetPosts += 1;
      if (pathname === REAUTH_ROUTE_PATH) proofPosts += 1;
    });

    await page.goto(`/admin/members/${target.id}`);
    await page.getByRole("button", { name: /Account & Access/ }).click();
    const resetButton = page.getByRole("button", { name: "Reset two-factor" });
    const dialog = page.getByRole("dialog", { name: CONFIRM_DIALOG });

    // ── Cancel: the refused first attempt is the only request ──
    await resetButton.click();
    await expect(dialog).toBeVisible();
    await expect.poll(() => resetPosts).toBe(1);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText("The reset needs you to confirm it's you first.")).toBeVisible();
    expect(resetPosts, "cancelling sends nothing beyond the refused attempt").toBe(1);
    expect(proofPosts).toBe(0);
    expect((await readFactorState(target)).factorsResetAt).toBeNull();

    // ── Confirm: one proof, then exactly one replay, and the reset runs ──
    await resetButton.click();
    await expect(dialog).toBeVisible();
    await expect.poll(() => resetPosts).toBe(2);
    const stored = readStoredTwoFactor(E2E_ADMIN.email);
    expect(stored, "the setup project stores the admin's authenticator secret").toBeTruthy();
    await dialog.getByLabel("Authenticator code").fill(await acceptableTotpCode(stored!.secret));
    await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(
      page.getByText("Their authenticator and passkeys were reset, and their sessions ended."),
    ).toBeVisible();
    expect(proofPosts).toBe(1);
    expect(resetPosts, "the refused attempt and one replay").toBe(3);
    const cleared = await readFactorState(target);
    expect(cleared.twoFactorEnabled).toBe(false);
    expect(cleared.twoFactorMethod).toBeNull();
    expect(cleared.factorsResetAt).not.toBeNull();

    // ── The reset officer: signed out, and sent to set-up with no new grace ──
    await targetPage.goto("/dashboard");
    await expect(targetPage).toHaveURL(/\/login/);
    freshContext = await browser.newContext();
    const freshPage = await freshContext.newPage();
    await submitLoginForm(freshPage, target.email, undefined, clientIp(2, 2));
    await expect(freshPage).toHaveURL(/\/login\/enroll/);
    await expect(
      freshPage.getByRole("heading", { name: "Set up two-factor authentication" }),
    ).toBeVisible();
    // No new grace: the module's set-up still offers an emailed code, which
    // finishes signing in but never satisfies the officer rule, and the reset
    // closed grace, so set-up then holds them for the app or a passkey.
    await enrolEmailCode(freshPage, target);
    await expect(freshPage.getByRole("link", { name: "Add a passkey from your profile" })).toBeVisible();
    await expect(freshPage).toHaveURL(/\/login\/enroll/);
    await expect(freshPage.getByRole("button", { name: "Email", exact: true })).toHaveCount(0);
  } finally {
    await freshContext?.close();
    await adminContext?.close();
    await targetContext?.close();
    await deleteDedicatedAccount(target);
  }
});

test("an officer on an emailed code is reminded during grace, then held at set-up until they add the app", async ({
  browser,
  page,
}) => {
  test.setTimeout(240_000);
  const officer = dedicatedAccount("grace", "Gale");
  let laterContext: BrowserContext | undefined;
  try {
    // Enrolled with an emailed code while still an ordinary member (an officer
    // is offered only the app), then made a Treasurer one day into grace.
    await createDedicatedAccount(officer, { officer: false });
    await enrolEmailCodeAtSignIn(page, officer, clientIp(3, 0));
    expect((await readFactorState(officer)).twoFactorMethod).toBe("EMAIL");
    await makeOfficer(officer, daysAgo(1));

    // ── In grace: the banner, and the profile security card, say what to do ──
    await page.goto("/dashboard");
    await completeMemberDetailsGateIfShown(page);
    const banner = page.getByRole("status").filter({
      hasText: /^Set up an authenticator app or a passkey by .+\./,
    });
    await expect(banner).toBeVisible();
    await expect(
      banner.getByRole("link", { name: "Open the Security section of your profile" }),
    ).toBeVisible();
    await page.goto("/profile");
    const security = page.locator("#security");
    await expect(security.getByText("Not enrolled", { exact: true })).toBeVisible();
    await expect(
      security.getByText(/^Set up an authenticator app or a passkey by .+\.$/),
    ).toBeVisible();
    await expect(page.getByRole("dialog", { name: CONFIRM_DIALOG })).toHaveCount(0);
    // The profile's notification preferences are answered while grace still
    // runs. Ending grace with that request in flight refuses it, and the audit
    // then reads a page the settled profile never shows (flake invariant 9;
    // ALP-901).
    const reminderSwitch = page.getByRole("switch", { name: "Check-in Reminders" });
    await expect(reminderSwitch).toHaveAttribute("aria-checked", /^(true|false)$/);

    // ── Grace over: every page sends the officer to set-up ──
    // Past the longest grace a club can set, whatever the E2E club's is.
    await setGraceStartedAt(officer, daysAgo(OFFICER_TWO_FACTOR_GRACE_MAX_DAYS + 1));
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/login\/enroll/);
    await expect(page.getByRole("heading", { name: "Set up two-factor authentication" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Add a passkey from your profile" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Email", exact: true })).toHaveCount(0);

    // The profile stays open so a passkey can be added there, but the
    // preferences route is refused until set-up is done. The card says it
    // could not load; it never draws the refusal as five switches (ALP-901).
    // Leaving set-up audits it, so it is settled first (flake invariant 9).
    await expect(page).toHaveTitle(/\S/);
    await page.goto("/profile");
    await expect(page).toHaveURL(/\/profile$/);
    await expect(page.locator("#security")).toBeVisible();
    await expect(page.getByText("Failed to load notification preferences.")).toBeVisible();
    await expect(reminderSwitch).toHaveCount(0);
    await expect(page).toHaveTitle(/\S/);

    // Adding the app needs an emailed-code sign-in from the last five minutes
    // (the sign-in that enrolled the code proved nothing), so sign in again.
    laterContext = await browser.newContext();
    const later = await laterContext.newPage();
    await signInWithEmailCode(later, officer, clientIp(3, 1));
    await expect(later).toHaveURL(/\/login\/enroll/);
    await enrollTotp(later, officer.email);
    expect((await readFactorState(officer)).twoFactorMethod).toBe("TOTP");
    await later.goto("/admin/dashboard");
    await expect(later.getByRole("heading", { level: 1, name: "Admin Dashboard" })).toBeVisible();
  } finally {
    await laterContext?.close();
    await deleteDedicatedAccount(officer);
  }
});

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import * as OTPAuth from "otpauth";
import { adminUrl } from "./admin-url";
import { E2E_ADMIN, ROLE_PERSONAS } from "./fixtures";
import { RECENT_AUTH_WINDOW_MS } from "@/lib/recent-auth";
import { DEMO_PASSWORD, type Persona } from "./personas";

// Matches the app's TOTP parameters (src/lib/two-factor.ts): SHA1, 6 digits,
// 30-second period.
const TOTP_PERIOD_MS = 30_000;
const totpStepAt = (ms: number) => Math.floor(ms / TOTP_PERIOD_MS);

function codeForStep(secretBase32: string, step: number): string {
  return OTPAuth.HOTP.generate({
    algorithm: "SHA1",
    digits: 6,
    counter: step,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
}

/**
 * The last time step this suite used for a secret, kept per secret under
 * `e2e/.auth/totp-steps/` (a hash of the secret names the file). Per secret
 * rather than in `<persona>.two-factor.json`: the navigation spec's accounts
 * have no persona file, and a reseeded database enrols a new secret, so an old
 * record can never refuse a new authenticator. Only one sign-in runs at a
 * time (`workers: 1`, `fullyParallel: false`, and each CI shard has its own
 * runner and `.auth`), and the write is atomic (temporary file, then rename),
 * so a retry's fresh worker reads either the old record or the new one.
 */
function totpStepFile(secretBase32: string): string {
  const name = createHash("sha256").update(secretBase32).digest("hex").slice(0, 16);
  return path.join(AUTH_DIR, "totp-steps", `${name}.json`);
}

function readLastTotpStep(secretBase32: string): number | null {
  const file = totpStepFile(secretBase32);
  if (!fs.existsSync(file)) return null;
  const { step } = JSON.parse(fs.readFileSync(file, "utf8")) as { step?: unknown };
  return Number.isSafeInteger(step) ? (step as number) : null;
}

function recordTotpStep(secretBase32: string, step: number): void {
  const file = totpStepFile(secretBase32);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ step }));
  fs.renameSync(temporary, file);
}

/**
 * A code the app will accept for this secret now, recorded as used (#5610).
 *
 * The app accepts each authenticator code once: a code for a step at or before
 * the last one accepted is refused, and its window accepts the current step
 * and one either side. So: the current step when it is past the last one used;
 * otherwise the next step, once; and when the next step is already used, wait
 * (a bounded poll on the clock, at most one period) until the clock reaches it
 * and use the step after. The step is recorded before the code is returned, so
 * a retry after a submit that was accepted never reuses it.
 *
 * Every authenticator code this suite submits comes from here.
 */
export async function acceptableTotpCode(secretBase32: string): Promise<string> {
  const last = readLastTotpStep(secretBase32);
  if (last !== null && last > totpStepAt(Date.now()) + 1) {
    throw new Error(`The recorded authenticator step ${last} is ahead of the clock; delete e2e/.auth/totp-steps`);
  }
  if (last !== null && last === totpStepAt(Date.now()) + 1) {
    await expect
      .poll(() => totpStepAt(Date.now()), {
        message: "waiting for the clock to reach the authenticator step already used",
        timeout: TOTP_PERIOD_MS + 5_000,
        intervals: [250],
      })
      .toBeGreaterThanOrEqual(last);
  }
  const step = Math.max(totpStepAt(Date.now()), last === null ? -Infinity : last + 1);
  recordTotpStep(secretBase32, step);
  return codeForStep(secretBase32, step);
}

// A six-digit code guaranteed invalid for this secret right now: the server
// accepts a ±1-period window, so avoid all three candidate codes.
export function wrongTotpCode(secretBase32: string): string {
  const totp = new OTPAuth.TOTP({
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
  const now = Date.now();
  const valid = new Set([
    totp.generate({ timestamp: now - 30_000 }),
    totp.generate({ timestamp: now }),
    totp.generate({ timestamp: now + 30_000 }),
  ]);
  for (const candidate of ["000000", "111111", "222222", "333333"]) {
    if (!valid.has(candidate)) return candidate;
  }
  throw new Error("Could not derive an invalid TOTP code");
}

export type StoredTwoFactor = {
  secret: string;
  recoveryCodes: string[];
};

const AUTH_DIR = path.join(__dirname, "..", ".auth");

function twoFactorPath(email: string): string {
  return path.join(AUTH_DIR, `${email.split("@")[0]}.two-factor.json`);
}

export function storageStatePath(email: string): string {
  return path.join(AUTH_DIR, `${email.split("@")[0]}.state.json`);
}

export function readStoredTwoFactor(email: string): StoredTwoFactor | null {
  const file = twoFactorPath(email);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8")) as StoredTwoFactor;
}

function storeTwoFactor(email: string, data: StoredTwoFactor): void {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  fs.writeFileSync(twoFactorPath(email), JSON.stringify(data, null, 2));
}

// Each persona logs in from its own synthetic client IP (via x-forwarded-for,
// which getClientIp trusts the same way it trusts the reverse proxy in real
// deployments). Without this, the suite's repeated logins from one runner IP
// can exhaust the per-IP login rate limit and late specs stall on
// 429 retries. Deterministic per email so re-logins share their bucket.
function syntheticClientIp(email: string): string {
  let hash = 0;
  for (const ch of email) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return `10.99.${(hash >> 8) & 0xff}.${(hash & 0xfe) + 1}`;
}

export async function submitLoginForm(
  page: Page,
  email: string,
  password: string = DEMO_PASSWORD,
  // Override the synthetic client IP for this login. Every login for a given
  // email otherwise shares one deterministic IP bucket, and the login limiter
  // uses rateLimiters.login. A heavily reused persona can exhaust that bucket
  // within a suite run, so a spec
  // that would push a heavily-shared persona (E2E_ADMIN) past the ceiling can
  // pass its own IP to log in from a private bucket instead. Must stay outside
  // syntheticClientIp's 10.99.0.0/16 range to avoid colliding with a real one.
  clientIp: string = syntheticClientIp(email),
): Promise<void> {
  await page.setExtraHTTPHeaders({ "x-forwarded-for": clientIp });
  // Leave the page before clearing cookies. A session refresh still in flight
  // can restore the cookie during the scan that runs before goto("/login"),
  // and /login then redirects away from the form (flake invariant 12). The
  // hop stays on this page, so a virtual authenticator attached to it remains.
  await page.goto("about:blank");
  await page.context().clearCookies();
  await page.goto("/login");
  // The login form transiently duplicates its inputs during hydration: #email
  // briefly resolves to TWO nodes right after a single-node settle. First seen
  // in #1154; recurred on CI for #1189 and #1202, where the race window sits
  // between a count assertion and the subsequent fill. #1207 addresses the
  // suspected root cause — the login page read its query params via
  // useSearchParams(), which forced the form into a Suspense boundary whose
  // hard-load hydration is the likely source of the transient duplicate; the
  // params are now resolved server-side so the form renders deterministically.
  // This ride-through stays as defence in depth:
  // (a) target the first node for every interaction so any residual transient
  // duplicate never trips strict mode, and (b) retry the fill until the typed
  // values stick, so a value dropped by a hydration swap is simply re-entered.
  const emailField = page.locator("#email").first();
  const passwordField = page.locator("#password").first();
  // Bounded: a redirect away from the form used to wait here until the test
  // itself was killed (flake invariant 5). The URL is the page we landed on.
  try {
    await emailField.waitFor({ state: "visible", timeout: 15_000 });
  } catch (error) {
    const landed = page.url();
    // The redirect sentence is only true when the visit left /login. A slow
    // or broken form that is still there used to send the reader the wrong way.
    let leftTheForm = false;
    try {
      const url = new URL(landed);
      leftTheForm = (url.protocol === "http:" || url.protocol === "https:") && url.pathname !== "/login";
    } catch {
      leftTheForm = false;
    }
    const why = leftTheForm
      ? " An authenticated visit to /login is redirected away from the form."
      : "";
    throw new Error(`Sign-in form did not appear at ${landed}.${why}`, { cause: error });
  }
  await expect(async () => {
    await emailField.fill(email);
    await passwordField.fill(password);
    await expect(emailField).toHaveValue(email);
    await expect(passwordField).toHaveValue(password);
  }).toPass({ timeout: 15_000 });
  // The values stuck, so hydration has settled: a *persistent* duplicate input
  // is a real app bug and must still fail the run.
  await expect(page.locator("#email")).toHaveCount(1);
  // exact: the passkey button's name also contains "Sign in", and a substring
  // match would click neither (strict mode) and block every persona login.
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  // Password sign-in always continues somewhere: the two-factor gate, a forced
  // password change, or the post-login destination.
  await page.waitForURL((url) => url.pathname !== "/login", { timeout: 15_000 });
}

// Completes TOTP enrollment on /login/enroll: reads the on-page typed setup
// key, answers with a generated authenticator code, and captures the recovery
// codes. Leaves the browser on the post-login destination.
export async function enrollTotp(page: Page, email: string): Promise<StoredTwoFactor> {
  await expect(
    page.getByRole("heading", { name: "Set up two-factor authentication" }),
  ).toBeVisible();

  const setupKey = page.getByLabel("Or type this setup key", { exact: true });
  await expect(setupKey).not.toHaveText(/Preparing setup key/);
  const secret = (await setupKey.innerText()).trim();

  await page.locator("#totp-code").fill(await acceptableTotpCode(secret));
  await page.getByRole("button", { name: "Enroll" }).click();

  await expect(
    page.getByRole("heading", { name: "Save your recovery codes" }),
  ).toBeVisible();
  const recoveryCodes = (
    await page.locator("div.font-mono > div").allInnerTexts()
  ).map((code) => code.trim());
  expect(recoveryCodes.length).toBeGreaterThan(0);

  const stored = { secret, recoveryCodes };
  storeTwoFactor(email, stored);

  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
  return stored;
}

// Answers the /login/verify challenge with a TOTP code for the stored secret.
async function verifyTotp(page: Page, secret: string): Promise<void> {
  await expect(page.getByText("Verify your sign-in")).toBeVisible();
  await page.locator("#two-factor-code").fill(await acceptableTotpCode(secret));
  await page.getByRole("button", { name: "Verify" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
}

type LoginState = "enroll" | "verify" | "authenticated" | "unexpected" | "pending";

// A destination URL can precede the protected layout's two-factor redirect.
// NavBar's brand mark only renders after the member/admin/finance layout gate;
// the lodge layout likewise gates its kiosk before rendering it. Neither mark
// exists on the public login layout, even while its old DOM is still visible.
async function waitForLoginState(page: Page): Promise<Exclude<LoginState, "pending">> {
  let state: LoginState = "pending";
  await expect.poll(async () => {
    const pathname = new URL(page.url()).pathname;
    if (pathname === "/login/enroll" || pathname === "/login/verify") {
      const challenge = pathname === "/login/enroll" ? "enroll" : "verify";
      const marker = challenge === "enroll"
        ? page.getByRole("heading", { name: "Set up two-factor authentication", exact: true })
        : page.getByText("Verify your sign-in", { exact: true }).filter({ visible: true }).first();
      state = await marker.isVisible()
        ? challenge
        : "pending";
    } else if (pathname.startsWith("/login") || pathname === "/change-password") {
      state = "unexpected";
    } else {
      state = await page.locator(".app-brand-mark, .theme-aware-kiosk")
        .filter({ visible: true }).first().isVisible()
        ? "authenticated"
        : "pending";
    }
    return state;
  }, {
    message: "Sign-in never reached a visible two-factor challenge or authenticated destination",
    timeout: 15_000,
  }).not.toBe("pending");
  if (state === "pending") throw new Error("Sign-in did not settle");
  return state;
}

// Signs a persona in and clears whatever two-factor step the server demands,
// leaving the browser on the post-login destination WITHOUT asserting it is
// /dashboard. Scoped-role personas (finance/lodge/admin officers) can land
// elsewhere, so specs that log in as arbitrary personas use this instead of
// signIn. Enrollment secrets are persisted under e2e/.auth for later logins.
export async function loginPersona(
  page: Page,
  email: string,
  // See submitLoginForm: pass a private IP bucket for a persona this spec would
  // otherwise push past the shared login rate-limit ceiling.
  clientIp?: string,
): Promise<void> {
  await submitLoginForm(page, email, DEMO_PASSWORD, clientIp);

  const state = await waitForLoginState(page);
  if (state === "enroll") {
    await enrollTotp(page, email);
  } else if (state === "verify") {
    const stored = readStoredTwoFactor(email);
    if (!stored) {
      throw new Error(
        `${email} is enrolled in two-factor auth but no TOTP secret is stored ` +
          "under e2e/.auth. Reseed the E2E database (pnpm run test:e2e:prepare).",
      );
    }
    await verifyTotp(page, stored.secret);
  } else if (state === "unexpected") {
    throw new Error(`Sign-in reached an unexpected destination: ${page.url()}`);
  }

  if (state !== "authenticated") {
    // Re-enter the destination through its server auth gate after the challenge.
    // Client navigation can leave an empty streamed shell after the cookie changes.
    await page.goto(page.url());
  }

  if (state !== "authenticated" && await waitForLoginState(page) !== "authenticated") {
    throw new Error(`Sign-in did not complete at an authenticated destination: ${page.url()}`);
  }
}

// Full sign-in for the booking persona (Alice): password, then whichever
// two-factor step the server demands. Enrollment secrets are persisted under
// e2e/.auth so later logins in the same run (and re-runs without a database
// reset) can verify. Used only by auth.setup.ts for personas.booker.
export async function signIn(page: Page, persona: Persona): Promise<void> {
  await loginPersona(page, persona.email);

  // Alice (personas.booker) is seeded financeAccessLevel: "MANAGER"
  // (prisma/demo-seed.ts), which maps to the FINANCE_ADMIN access role whose
  // definition grants overview: view (admin-permissions.ts) — so her first
  // accessible admin page is /admin/dashboard. Post-login now defaults an
  // admin-access member to that page (#2090 D-D3). (A finance VIEWER like Bob
  // maps to FINANCE_USER — finance only — and lands on /admin/payments; see
  // two-factor-login.spec.ts.) This helper's only caller (auth.setup.ts) just
  // needs a completed sign-in, so asserting her deterministic landing keeps it
  // a real gate.
  await expect(page).toHaveURL(adminUrl("dashboard"));
}

// --- "Confirm it's you" (#4619, #4620) -------------------------------------
//
// Officer sign-in is on, so a listed destructive admin route refuses a session
// whose last proof is more than five minutes old, and the page asks "Confirm
// it's you" before it sends the request again. A stored admin sign-in from
// auth.setup.ts is older than that for nearly every spec. Two opt-in helpers
// answer for it with the stored authenticator code; neither is ever installed
// for a member. Specs that test the dialog itself drive it by hand.

/**
 * The officer sign-ins these helpers may answer for. Closed on purpose: a
 * member never sees "Confirm it's you" on member pages (only before changing
 * a factor they hold), and officer-sign-in.spec.ts asserts that, so adding a
 * member here would hide exactly the regression it guards.
 * Each enrols an authenticator app at its first sign-in (the club-wide module
 * is on in the E2E stack), and `loginPersona` stores the secret.
 */
const CONFIRM_ITS_YOU_OFFICERS: ReadonlySet<string> = new Set([
  E2E_ADMIN.email,
  // The seeded Membership Officer edits a member in admin-member-detail.spec.ts.
  // Its fresh sign-in is a proof only when it verified an app it already had:
  // a first sign-in that enrols one proves nothing (INV-AUTH-008).
  ROLE_PERSONAS.ADMIN_MEMBERSHIP.email,
]);

function storedOfficerSecret(email: string): string {
  if (!CONFIRM_ITS_YOU_OFFICERS.has(email)) {
    throw new Error(
      `${email} is not an officer persona: "Confirm it's you" is only ever answered for an admin sign-in.`,
    );
  }
  const stored = readStoredTwoFactor(email);
  if (!stored) {
    throw new Error(
      `No authenticator secret is stored for ${email} under e2e/.auth; run the setup project first.`,
    );
  }
  return stored.secret;
}

/**
 * A private client-IP bucket for one test attempt's proofs. The reauth route
 * shares the two-factor limiter (10 per 10 minutes per client IP), so every
 * proof in a run from one address would exhaust it. The worker index changes
 * on every retry and the test id differs per test, so attempts rarely share a
 * bucket (the test id hashes to one of 256 values; a shared bucket costs only
 * a shared limiter count). Outside syntheticClientIp's 10.99.0.0/16 and the booking-create
 * buckets (10.240.0.0/16). Only inside a running test or hook: a script
 * outside the test runner passes its own `clientIp`.
 */
function reauthClientIp(): string {
  const info = test.info();
  let hash = 0;
  for (const ch of info.testId) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return `10.241.${hash & 0xff}.${(info.workerIndex % 250) + 1}`;
}

/**
 * When each request context last proved itself through `proveRecentAuth`. A
 * proof lasts `RECENT_AUTH_WINDOW_MS` on the server. One younger than a fifth
 * of that is reused, so calls in quick succession (a cleanup loop, a module
 * toggle and the reset after it) spend one authenticator step and one limiter
 * slot, and four fifths of the window remain whenever the helper returns. A
 * browser page and its `page.request` share one context.
 */
const REUSE_PROOF_FOR_MS = RECENT_AUTH_WINDOW_MS / 5;
const lastProofAt = new WeakMap<APIRequestContext, number>();

/**
 * Proves this officer session again, as the dialog would, so the next listed
 * request (a browser action, `page.request` or a standalone request context)
 * passes the five-minute check. Uses the stored authenticator code and POST
 * /api/auth/reauth; the response's session cookie lands in the context that
 * sent it. Pass a page or a request context signed in as `email`. At least
 * four minutes of proof remain on return, so a test (or hook) that runs longer
 * calls it again before its later listed requests.
 */
export async function proveRecentAuth(
  target: Page | APIRequestContext,
  email: string,
  options: { clientIp?: string } = {},
): Promise<void> {
  // Refuses a non-officer before anything else, a reused proof included.
  const secret = storedOfficerSecret(email);
  const request = "request" in target ? target.request : target;
  const provedAt = lastProofAt.get(request);
  if (provedAt !== undefined && Date.now() - provedAt < REUSE_PROOF_FOR_MS) return;
  const response = await request.post("/api/auth/reauth", {
    headers: { "x-forwarded-for": options.clientIp ?? reauthClientIp() },
    data: { factor: "TOTP", code: await acceptableTotpCode(secret) },
  });
  expect(response.status(), await response.text()).toBe(200);
  lastProofAt.set(request, Date.now());
}

/**
 * Sends this page's "Confirm it's you" requests (GET and POST
 * /api/auth/reauth) from this test attempt's private client-IP bucket, and
 * changes nothing else on the page. For a spec that answers the dialog by
 * hand; `answerConfirmItsYou` does it for itself.
 */
export async function routeReauthPrivately(page: Page): Promise<void> {
  const clientIp = reauthClientIp();
  await page.route("**/api/auth/reauth", async (route) => {
    await route.continue({
      headers: { ...route.request().headers(), "x-forwarded-for": clientIp },
    });
  });
}

/**
 * Answers "Confirm it's you" with the stored authenticator code whenever the
 * dialog opens on this page, for the rest of the test. Opt in per admin page;
 * only an officer persona is accepted. The dialog's own POST is routed through
 * this attempt's private IP bucket, and nothing else on the page is changed.
 *
 * Playwright runs the handler only inside a locator action or a web-first
 * assertion. After a click into a listed route, a wait that is neither (a
 * download, a response, `expect.poll`) leaves the dialog open and unanswered:
 * put a web-first assertion on what the answered request changes before it.
 */
export async function answerConfirmItsYou(page: Page, email: string): Promise<void> {
  const secret = storedOfficerSecret(email);
  await routeReauthPrivately(page);
  const dialog = page.getByRole("dialog", { name: "Confirm it's you" });
  await page.addLocatorHandler(dialog, async () => {
    const code = dialog.getByLabel("Authenticator code");
    await code.fill(await acceptableTotpCode(secret));
    await dialog.getByRole("button", { name: "Confirm" }).click();
    await expect(dialog).toBeHidden();
  });
}

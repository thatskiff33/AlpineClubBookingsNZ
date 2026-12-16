import { randomUUID } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import { expect, test } from "../helpers/accessibility";
import { NOT_FOUND_FALLBACK_COPY } from "@/lib/not-found-fallback-copy";
import { SETUP_IN_PROGRESS_COPY } from "@/lib/setup-in-progress-screen";
import { adminHref } from "../helpers/admin-url";
import {
  e2eDatabaseClient,
  setSiteSetupComplete,
} from "../helpers/setup-state";

/**
 * The pre-setup gate ON THE WIRE (#2420, review finding F5).
 *
 * The unit suite calls the exported `proxy()` and asserts on the `NextResponse`
 * it returns — which is exactly the layer at which this whole class of bug LOOKS
 * fine. `NextResponse.rewrite(url, { status: 503 })` also carries `status: 503`
 * on the object and still answers 200 on the wire, because Next only propagates
 * a middleware status on the direct-response branch. Nothing but a real server
 * can tell those apart, so this spec exists to read the status line itself.
 *
 * ## Why this runs against the SAME stack, not a second one
 *
 * Every stack `scripts/e2e-stack.sh` builds is seeded `SEED_THEME_COMPLETE=1`,
 * so pre-setup was unmeasured. A second stack seeded without the flag was the
 * obvious answer and was rejected: it means another `docker compose up --build`,
 * another Postgres, another seed and another ~15-minute CI job, for four
 * assertions — and it would need a new required check added to branch
 * protection, which is not something this branch can do.
 *
 * Instead this is a project of its own that runs LAST (`dependencies:
 * ["chromium"]` in playwright.config.ts), flips the one row that decides the
 * state, and puts it back. Two things make that safe rather than reckless:
 * `workers: 1` and `fullyParallel: false`, so nothing else is in flight while
 * the site is closed; and it is the last thing to run, so even a failed restore
 * cannot affect another spec. The restore is still in `afterAll`, and the first
 * test of the run re-asserts the site is open, so a leaked state is loud.
 *
 * The state change is made directly against the database because the
 * application genuinely cannot make it: `saveClubTheme()` never clears
 * `completedAt`. See `e2e/helpers/setup-state.ts`.
 */

// The proxy caches the setup state for SETUP_STATE_TTL_MS (15s, see
// src/lib/setup-gate.ts), so a flip is not visible instantly. Written out rather
// than imported: pulling setup-gate.ts in would drag next/server and Prisma into
// the Playwright process for one number. Every assertion polls rather than
// sleeping, so a change to the TTL only affects how long this waits.
const SETTLE_MS = 30_000;

test.describe.configure({ mode: "serial" });

// ---------------------------------------------------------------------------
// The club's published `/404` page text must not ride along pre-setup
// (Sekreton ALP-931).
//
// The gate claims only page addresses. An asset-shaped address no route
// serves (`/API/x.png`), an address starting `_` (`/_not-found`, `/_error`)
// and the login flows are answered by the app instead. The root not-found
// file used to read the `/404` page on those renders, and its header text was
// sent in the page data, or (for `/_error`) drawn. The probe writes a unique
// marker into that page's header text, then greps every raw response for it.
//
// Every probe has a set-up control in the last test: with the site open, the
// same shape must carry the marker, so no probe can pass because its address
// never reaches the not-found file. `/_next/data/*` is not probed: measured on
// a dev server it mostly met the gate's 503, so it could not fail reliably.
//
// Each attempt uses a fresh address: the `[...slug]` catch-all stores its 404
// responses, and this spec's direct database writes clear nothing, so a
// repeated address could replay a render made before the state changed. No
// address contains the marker, so an echoed URL cannot fake a leak.
// ---------------------------------------------------------------------------
const RUN_ID = randomUUID().slice(0, 8);
const LEAK_MARKER = `Alp931LeakMarker${RUN_ID.toUpperCase()}`;

// Text only the hard-coded fallback in `src/app/not-found.tsx` draws: the end
// of its sentence, after the last apostrophe, which HTML escapes. Not its
// heading ("Page Not Found"): the starter `/404` page uses that title too.
const BUILT_IN_NOT_FOUND_TEXT = NOT_FOUND_FALLBACK_COPY.body.slice(
  NOT_FOUND_FALLBACK_COPY.body.lastIndexOf("'") + 1,
);
const HOLDING_SCREEN_TEXT = SETUP_IN_PROGRESS_COPY.eyebrow;

type PageTextProbe = {
  label: string;
  build: (attempt: number) => string;
  headers?: Record<string, string>;
};

// Shapes whose pre-setup answer shows it is pre-setup: the holding screen, or
// (for `/_not-found`, which a production build draws with no site layout) the
// built-in not-found text. Each is polled until it says so.
const POLLED_PROBES: PageTextProbe[] = [
  {
    label: "/API/<probe>.png",
    build: (n) => `/API/alp931-probe-${RUN_ID}-${n}.png`,
  },
  {
    label: "/API/missing-page.png",
    build: (n) => `/API/missing-page-${RUN_ID}-${n}.png`,
  },
  {
    label: "/API/<probe>.png page data (RSC)",
    build: (n) => `/API/alp931-probe-rsc-${RUN_ID}-${n}.png`,
    headers: { RSC: "1" },
  },
  {
    label: "/_not-found",
    build: (n) => `/_not-found?attempt=${RUN_ID}-${n}`,
  },
  {
    label: "/_not-found page data (RSC)",
    build: (n) => `/_not-found?attempt=rsc-${RUN_ID}-${n}`,
    headers: { RSC: "1" },
  },
];

// Shapes that show neither screen pre-setup (`/login` draws the sign-in page;
// `/_error` drew the club's `/404` before the fix). Requested once, after the
// polled probes have shown the setup state the not-found file reads is
// settled. Each names the status and the text its pre-setup render must carry,
// so an error page or a redirect cannot pass by merely lacking the marker.
type SingleProbe = PageTextProbe & {
  expectedStatus: number;
  expectedText: string;
};

const SINGLE_PROBES: SingleProbe[] = [
  {
    label: "/_error",
    build: (n) => `/_error?attempt=${RUN_ID}-${n}`,
    // `e2e/unmatched-url-status.spec.ts` pins the 404; pre-setup it must draw
    // the built-in not-found text, not the club's `/404` page.
    expectedStatus: 404,
    expectedText: BUILT_IN_NOT_FOUND_TEXT,
  },
  {
    label: "/login",
    build: (n) => `/login?attempt=${RUN_ID}-${n}`,
    // The gate leaves sign-in open pre-setup: the sign-in form's own line
    // (`src/app/(public)/login/login-form.tsx`).
    expectedStatus: 200,
    expectedText: "Sign in to your account to manage bookings",
  },
];

let original404HeaderText: string | null = null;

// ---------------------------------------------------------------------------
// The sign-in and token pages draw no club page inventory pre-setup
// (Sekreton ALP-934).
//
// The gate leaves these pages open so the operator can sign in and finish
// setup. Their layout (`src/app/(public)/layout.tsx`) used to draw the full
// site header regardless, and the header lists every published page with a
// menu title, with its path. The probe gives a published page a unique menu
// title and greps each page's HTML and page data (RSC) for it.
//
// Every probe has a set-up control in the last test: once the site is open,
// the same request must carry the marker, so no probe passes because its
// response never reached the header.
// ---------------------------------------------------------------------------
const MENU_MARKER = `Alp934MenuMarker${RUN_ID.toUpperCase()}`;
// A page the seed publishes with a menu title (`prisma/starter-page-content.ts`).
const MENU_PROBE_PAGE = "/about";
// The page's path in quotes: matches both an HTML `href="/about"` and the page
// data's JSON `"href":"/about"`.
const MENU_PATH_NEEDLE = `"${MENU_PROBE_PAGE}"`;

// Also the probe the settle poll below waits on.
const LOGIN_CHROME_PROBE: SingleProbe = {
  label: "/login",
  build: (n) => `/login?attempt=menu-${RUN_ID}-${n}`,
  expectedStatus: 200,
  expectedText: "Sign in to your account to manage bookings",
};

const SIGN_IN_CHROME_PROBES: SingleProbe[] = [
  LOGIN_CHROME_PROBE,
  {
    label: "/login page data (RSC)",
    build: (n) => `/login?attempt=menu-rsc-${RUN_ID}-${n}`,
    headers: { RSC: "1" },
    expectedStatus: 200,
    // The page's metadata title: the form itself is a client component, so
    // its text is not in the page data.
    expectedText: "Sign in |",
  },
  {
    label: "/forgot-password",
    build: (n) => `/forgot-password?attempt=menu-${RUN_ID}-${n}`,
    expectedStatus: 200,
    expectedText: "Reset your password",
  },
];

let originalMenuTitle: string | null = null;

/**
 * Replaces one text field of a seeded page and returns its old value, or
 * `null` when the page does not exist (nothing is written then).
 */
async function replacePageText(
  path: string,
  field: "headerText" | "menuTitle",
  value: string,
): Promise<string | null> {
  const prisma = e2eDatabaseClient();

  try {
    const existing = await prisma.pageContent.findUnique({
      where: { path },
      select: { headerText: true, menuTitle: true, published: true },
    });
    if (!existing) return null;
    // A menu title only reaches the header from a published page.
    if (field === "menuTitle" && !existing.published) return null;

    await prisma.pageContent.update({
      where: { path },
      data: { [field]: value },
    });
    return existing[field];
  } finally {
    await prisma.$disconnect();
  }
}

async function set404HeaderText(headerText: string): Promise<string | null> {
  return replacePageText("/404", "headerText", headerText);
}

/**
 * Requests a fresh address per attempt (`build(n)`) until the response is a
 * pre-setup one: the holding screen, or (for `/_not-found`, which a production
 * build draws with no site layout) the built-in not-found text. Returns that
 * response's raw body.
 */
async function preSetupBody(
  request: APIRequestContext,
  label: string,
  build: (attempt: number) => string,
  headers?: Record<string, string>,
): Promise<string> {
  let attempt = 0;
  let body = "";

  await expect
    .poll(
      async () => {
        attempt += 1;
        body = await (await request.get(build(attempt), { headers })).text();
        return (
          body.includes(HOLDING_SCREEN_TEXT) ||
          body.includes(BUILT_IN_NOT_FOUND_TEXT)
        );
      },
      {
        timeout: SETTLE_MS,
        message: `${label} must answer with a pre-setup screen`,
      },
    )
    .toBe(true);

  return body;
}

test.beforeAll(async () => {
  originalMenuTitle = await replacePageText(
    MENU_PROBE_PAGE,
    "menuTitle",
    MENU_MARKER,
  );
  await setSiteSetupComplete(false);
});

test.afterAll(async () => {
  try {
    await setSiteSetupComplete(true);
  } finally {
    try {
      if (original404HeaderText !== null) {
        await set404HeaderText(original404HeaderText);
      }
    } finally {
      if (originalMenuTitle !== null) {
        await replacePageText(MENU_PROBE_PAGE, "menuTitle", originalMenuTitle);
      }
    }
  }
});

test("every public address answers 503 with the holding screen", async ({
  request,
}) => {
  // `/` first, and polled: this is also where we wait out the proxy's cache.
  await expect
    .poll(async () => (await request.get("/")).status(), {
      timeout: SETTLE_MS,
      message: "the home page must answer 503 once setup is un-completed",
    })
    .toBe(503);

  // And the catch-all separately, because it is a different code path that
  // observes the same database write on its own schedule. Polling only `/` and
  // then asserting the rest in one pass is a race: it happens to hold here
  // because the loop below runs after the home page has already settled, but
  // the same shape in the completing direction below did NOT hold, and read a
  // stale 200 for a miss. Waiting for both paths costs nothing and removes the
  // question.
  await expect
    .poll(async () => (await request.get("/definitely-missing")).status(), {
      timeout: SETTLE_MS,
      message: "a miss must answer 503 once setup is un-completed",
    })
    .toBe(503);

  for (const url of ["/", "/about", "/contact", "/definitely-missing"]) {
    const response = await request.get(url);

    // A REAL page (/about, /contact) and a miss must be indistinguishable —
    // answering 200 for one and 503 for the other would publish the club's page
    // inventory from a half-built site.
    expect(response.status(), `${url} must answer 503 pre-setup`).toBe(503);

    const body = await response.text();
    expect(body, `${url} must carry the holding screen`).toContain(
      HOLDING_SCREEN_TEXT,
    );
    // The club's real page content must not appear on any of them.
    expect(body).not.toContain("dynamic-header");
  }
});

test("the 503 tells clients when to retry and forbids caching", async ({
  request,
}) => {
  const response = await request.get("/");
  const headers = response.headers();

  // Without Retry-After a long-running 503 is a signal to DROP the club's URLs
  // from an index; with it, it reads as a temporary outage.
  expect(headers["retry-after"]).toBeTruthy();
  // `/` is otherwise allow-listed as anonymously cacheable for 60s (#2322); the
  // holding screen must never be stored under that entry.
  expect(headers["cache-control"]).toContain("no-store");
  expect(headers["content-type"]).toContain("text/html");
});

test("the operator can still reach everything needed to finish setup", async ({
  request,
}) => {
  // The whole point of the gate is that it does not lock the admin out of the
  // wizard that ends it. Un-authenticated here, so a redirect to login is the
  // expected answer for the admin pages — what matters is that it is NOT 503.
  for (const url of [adminHref("site-style"), "/admin", "/login"]) {
    const response = await request.get(url, { maxRedirects: 0 });

    expect(response.status(), `${url} must not be gated`).not.toBe(503);
  }

  // #2405's terminal JSON 404 must hold in this state too.
  const api = await request.get("/api/definitely-missing");
  expect(api.status()).toBe(404);
  expect(api.headers()["content-type"]).toContain("application/json");
  expect(await api.json()).toEqual({ error: "Not found" });

  // And a real API route keeps working, so the wizard can save.
  const health = await request.get("/api/health");
  expect(health.status()).toBe(200);
});

test("pre-setup responses carry no published page text", async ({
  request,
}) => {
  original404HeaderText = await set404HeaderText(LEAK_MARKER);
  expect(
    original404HeaderText,
    "the seeded /404 page must exist, or this probe proves nothing",
  ).not.toBeNull();

  for (const { label, build, headers } of POLLED_PROBES) {
    const body = await preSetupBody(request, label, build, headers);

    expect(
      body,
      `${label} must not carry the club's /404 page text pre-setup`,
    ).not.toContain(LEAK_MARKER);
  }

  for (const {
    label,
    build,
    headers,
    expectedStatus,
    expectedText,
  } of SINGLE_PROBES) {
    // No redirect is followed: a bounce elsewhere must fail the status check.
    const response = await request.get(build(1), { headers, maxRedirects: 0 });
    const body = await response.text();

    expect(response.status(), `${label} must reach the render it tests`).toBe(
      expectedStatus,
    );
    expect(body, `${label} must draw its own pre-setup screen`).toContain(
      expectedText,
    );
    expect(
      body,
      `${label} must not carry the club's /404 page text pre-setup`,
    ).not.toContain(LEAK_MARKER);
  }

  // A gate check, not a probe of the fix: a plain missing address is claimed
  // by the gate, whose 503 is a hand-built document (`src/lib/setup-gate.ts`)
  // that never renders the not-found file.
  const gated = await request.get(`/definitely-missing-${RUN_ID}`);
  expect(gated.status(), "a plain miss must meet the gate's 503").toBe(503);
  expect(await gated.text()).not.toContain(LEAK_MARKER);
});

test("pre-setup sign-in pages carry no club menu", async ({ request }) => {
  expect(
    originalMenuTitle,
    `the seeded ${MENU_PROBE_PAGE} page must be published, or this probe proves nothing`,
  ).not.toBeNull();

  // The layout reads the setup state through its own 15-second cache, apart
  // from the gate's, so the first probe waits for it to drop the menu. A
  // fresh address per attempt, as above.
  const first = LOGIN_CHROME_PROBE;
  let attempt = 0;
  await expect
    .poll(
      async () => {
        attempt += 1;
        const body = await (await request.get(first.build(attempt))).text();
        return body.includes(first.expectedText) && !body.includes(MENU_MARKER);
      },
      {
        timeout: SETTLE_MS,
        message: `${first.label} must draw the sign-in page without the club menu pre-setup`,
      },
    )
    .toBe(true);

  for (const {
    label,
    build,
    headers,
    expectedStatus,
    expectedText,
  } of SIGN_IN_CHROME_PROBES) {
    const response = await request.get(build(1000), { headers });
    const body = await response.text();

    expect(response.status(), `${label} must stay open pre-setup`).toBe(
      expectedStatus,
    );
    expect(body, `${label} must draw its own page`).toContain(expectedText);
    expect(
      body,
      `${label} must not carry the club's menu titles pre-setup`,
    ).not.toContain(MENU_MARKER);
    expect(
      body,
      `${label} must not carry the club's menu paths pre-setup`,
    ).not.toContain(MENU_PATH_NEEDLE);
  }
});

test("completing setup opens the site again", async ({ request }) => {
  await setSiteSetupComplete(true);

  await expect
    .poll(async () => (await request.get("/")).status(), {
      timeout: SETTLE_MS,
      message: "the site must open once setup is completed",
    })
    .toBe(200);

  // The gate is inert again: a miss goes back to being a real 404, not a 503.
  //
  // Polled, not asserted once, and for the same reason the assertion above is:
  // completing setup is a database write, and the two paths do not observe it
  // at the same instant. `/` turning 200 says the home route has caught up; it
  // says nothing about the catch-all that answers an unknown path, which is
  // served by its own code and settles on its own schedule. Asserting this one
  // synchronously the moment the first poll returned made it a race that lost
  // whenever the home route happened to settle first — reading 200, the gate
  // still serving the wizard for every path, rather than the 404 a miss earns
  // once the gate is genuinely inert.
  await expect
    .poll(async () => (await request.get("/definitely-missing")).status(), {
      timeout: SETTLE_MS,
      message: "a miss must go back to being a real 404 once setup is complete",
    })
    .toBe(404);

  // Controls for the page-text probes above: once the site is set up, every
  // probed shape carries the club's /404 page text, marker and all. Without
  // these, a probe that never reached the not-found file would pass
  // vacuously. A fresh address per attempt, as above.
  if (original404HeaderText !== null) {
    for (const { label, build, headers } of [
      ...POLLED_PROBES,
      ...SINGLE_PROBES,
    ]) {
      let attempt = 0;
      await expect
        .poll(
          async () => {
            attempt += 1;
            const url = build(1000 + attempt);
            const body = await (await request.get(url, { headers })).text();
            return body.includes(LEAK_MARKER);
          },
          {
            timeout: SETTLE_MS,
            message: `${label} must carry the club's /404 page text once set up`,
          },
        )
        .toBe(true);
    }
  }

  // Controls for the menu probe: once set up, every sign-in probe draws the
  // full header again, menu title and path.
  if (originalMenuTitle !== null) {
    for (const { label, build, headers } of SIGN_IN_CHROME_PROBES) {
      let attempt = 0;
      await expect
        .poll(
          async () => {
            attempt += 1;
            const url = build(2000 + attempt);
            const body = await (await request.get(url, { headers })).text();
            return (
              body.includes(MENU_MARKER) && body.includes(MENU_PATH_NEEDLE)
            );
          },
          {
            timeout: SETTLE_MS,
            message: `${label} must carry the club's menu once set up`,
          },
        )
        .toBe(true);
    }
  }
});

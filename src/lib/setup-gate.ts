import { NextResponse, type NextRequest } from "next/server";
import { clubConfig } from "@/config/club";
import { getClubIdentity } from "@/lib/club-identity-settings";
import {
  getWebsiteThemeRenderState,
  readSetupCompletion,
} from "@/lib/club-theme";
import { loadEmailMessageSettings } from "@/lib/email-message-settings";
import { isPublicWebsitePath } from "@/lib/public-website-paths";
import {
  buildSetupInProgressDocument,
  SETUP_IN_PROGRESS_RETRY_AFTER_SECONDS,
} from "@/lib/setup-in-progress-screen";

/**
 * "Not ready yet" for the whole public website until setup is complete (#2420).
 *
 * ## Why the decision lives in the proxy and not in a layout
 *
 * While `ClubTheme.completedAt IS NULL`, the shared public chrome
 * (`src/components/website/website-chrome.tsx`) returns its
 * holding screen INSTEAD of `{children}`, so the page component never runs, its
 * `notFound()` never fires, and every address — real page and typo alike —
 * answers `200 OK`. A layout has no way to set a status code: `notFound()` is
 * the only status a render can raise and it means something else. So the
 * decision has to be made before the render starts, and the proxy is the only
 * place in this app that runs before every request and can write a status.
 *
 * ## The two choices this gate makes, stated rather than left to fall out
 *
 * - **A real, published page is 503 too, not 200.** While setup is incomplete
 *   the site is not open, so "this page exists" is not a distinction worth
 *   drawing for a visitor. Answering 200 for `/about` and 503 for `/nope` would
 *   also publish the club's page inventory to anyone probing a half-built
 *   install, and would let a crawler index pages before the club has chosen how
 *   they look. Every gated address gets the same screen and the same status.
 * - **`Retry-After` is sent.** Rationale and the value live with the constant in
 *   `setup-in-progress-screen.ts`.
 *
 * ## Interaction with #2352 (static / ISR rendering of website pages)
 *
 * This gate is deliberately NOT a render-time check, so making `(website)`
 * routes static or incrementally cached cannot bypass it: the proxy runs on the
 * request even when the response would have been served from a prerender. What
 * #2352 does need to handle is the reverse direction — a page prerendered while
 * setup was incomplete must be revalidated when setup completes, or the first
 * post-setup visitor gets a cache entry built under the holding screen.
 */

/**
 * The path classifier now lives in `src/lib/public-website-paths.ts` and is
 * RE-EXPORTED here, unchanged, so every existing importer and the filesystem
 * exhaustiveness check in `setup-gate.test.ts` keep working.
 *
 * It moved in the #2352 slice-1 review because other callers need it and must not
 * pay for this module's database reads. Since the D1 narrowing (owner decision,
 * 3 Aug 2026) those callers use a DIFFERENT predicate from the same module: the
 * nonce split and the CMS catch-all's territory are `isFixedNonceWebsitePath()`
 * and `isCmsServablePageSlug()`, which cover only the five approved routes, while
 * `isPublicWebsitePath()` — the one this gate asks — deliberately still claims the
 * whole public website, both route groups. That is what keeps the pre-setup 503
 * holding screen in front of `/hut-leader-instructions`, `/join/[code]` and
 * `/join/verify/[token]` after they moved out of the fixed-nonce group. The
 * module's header sets out all three questions and which predicate answers each.
 */
export {
  isPublicWebsitePath,
  NON_WEBSITE_ROOT_SEGMENTS,
} from "@/lib/public-website-paths";

type ClosedSetupGateState = { isComplete: false; document: string };
type SetupGateState = { isComplete: true } | ClosedSetupGateState;

/**
 * How long the resolved setup state (and, while incomplete, the rendered
 * holding-screen document) is treated as fresh.
 *
 * The point of caching is the constraint that this gate must not add a database
 * read to every request. Matching the shared public chrome's 15-second theme
 * cache (`getCachedWebsiteThemeRenderState`) means the gate costs at most one
 * extra single-column read per 15 seconds per process, not one per request.
 * Once setup IS complete, that read is `completedAt` alone
 * (`readSetupCompletion`); the theme and the holding screen are only loaded
 * while setup is incomplete.
 *
 * The proxy is bundled separately from the app's route handlers, so the
 * `revalidateTag` the site-style save already issues cannot reach this memo —
 * the TTL is the propagation bound. An expired answer is still served while one
 * background refresh runs (see `getSetupGateState`), so an operator who
 * finishes setup sees the site open on the second request after the 15 seconds
 * are up: the first starts the refresh, a later one gets its answer.
 */
export const SETUP_STATE_TTL_MS = 15_000;

/**
 * How long one refresh may take before it counts as a thrown read. Prisma has
 * no query timeout, so a query on a half-open connection (after a database
 * failover, say) can hang indefinitely; without this bound the single-flight
 * promise would never clear and the stale answer would be served forever with
 * no retry. The hung query is abandoned, not cancelled; its late result is
 * ignored.
 */
export const SETUP_STATE_READ_TIMEOUT_MS = 5_000;

/**
 * How long an answer the database did NOT give is treated as fresh: the
 * config-derived screen after a cold start's read threw or timed out, or the
 * holding screen built when a cold start's reads all failed (#5352). It is
 * still a closed answer — the site stays on the 503 — but it says nothing about
 * the club, so it must not sit in the memo for the full
 * {@link SETUP_STATE_TTL_MS}: a live club whose first read after a deploy was
 * merely slow would otherwise show "Site setup in progress" for 15 seconds or
 * more. After this short life the next request is still answered closed at once
 * and starts the single background retry (see `getSetupGateState`).
 *
 * This is the FIRST unanswered life. Each further consecutive unanswered read
 * doubles it — 1, 2, 4, 8 seconds — capped at {@link SETUP_STATE_TTL_MS}, and
 * any answer resets it (see `unansweredTtlMs`). A database that hangs abandons
 * each read at {@link SETUP_STATE_READ_TIMEOUT_MS} with its connection still
 * held, so a flat one second would pile up an abandoned query every six seconds
 * for as long as the outage lasts, where the full TTL gave one every twenty.
 */
export const SETUP_STATE_UNANSWERED_TTL_MS = 1_000;

/**
 * A resolved state, and whether it rests on a database answer — this read's or,
 * when this read failed, an earlier one's. Only an answered state earns the full
 * TTL, and only an answered state is kept when a later read fails.
 */
type GateAnswer =
  | { state: SetupGateState; answered: true }
  // Never "complete": an answer the database did not give is always closed.
  | { state: ClosedSetupGateState; answered: false };

let cachedState: (GateAnswer & { expiresAt: number }) | null = null;
let inFlight: Promise<SetupGateState> | null = null;
/** Unanswered reads in a row since the last answer (or process start). */
let consecutiveUnanswered = 0;

/**
 * The life of the `n`th unanswered read in a row (1-based): the short life,
 * doubled for each earlier failure, never longer than the answered TTL.
 */
function unansweredTtlMs(n: number): number {
  return Math.min(
    SETUP_STATE_UNANSWERED_TTL_MS * 2 ** Math.min(n - 1, 30),
    SETUP_STATE_TTL_MS,
  );
}

function withReadTimeout<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("setup-gate read timed out")),
      SETUP_STATE_READ_TIMEOUT_MS,
    );
  });
  return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Last-resort holding screen, for the case where even resolving the setup state
 * throws — a Prisma client that failed to construct at all, say, which is a
 * realistic first-boot state for the very install this screen exists to cover.
 * Config-derived only, so it needs nothing but the club file. Answering 503 with
 * a readable screen beats the 500 an unhandled throw in the proxy would produce.
 */
function fallbackSetupGateState(): ClosedSetupGateState {
  return {
    isComplete: false,
    document: buildSetupInProgressDocument({
      clubName: clubConfig.name,
      contactEmail: clubConfig.contactEmail ?? clubConfig.supportEmail,
      themeCss: "",
    }),
  };
}

/**
 * One read of the setup state. `cached` is the memo this read will replace.
 *
 * A failed `completedAt` read with anything in the memo ends there (#5352),
 * keeping the memo's state as it is:
 * - a known "complete" stays open, and building the holding screen (theme,
 *   identity and contact address, hundreds of milliseconds of CPU) on every TTL
 *   of a database outage only to discard it would be pure waste;
 * - a known "not complete" keeps the club's themed closed screen, rather than
 *   swapping it for a default-styled one rebuilt from reads that also fail, and
 *   stays "answered" because it rests on the earlier answer, not this read;
 * - an unanswered cold start keeps the closed screen it already has: it is
 *   retried on the backoff above, and a failed theme read's stylesheets are not
 *   memoised, so rebuilding the screen on each retry would block the server's
 *   only thread through an outage.
 * Only a cold start, which has nothing better, builds the holding screen after
 * a failed read.
 */
async function loadSetupGateState(
  cached: GateAnswer | null,
): Promise<GateAnswer> {
  const completion = await readSetupCompletion();

  if (!completion.readFailed && completion.isComplete) {
    return { state: { isComplete: true }, answered: true };
  }

  if (completion.readFailed) {
    // A database that did not answer never replaces what the memo holds: a
    // known "complete", a known "not complete" with its themed screen, or an
    // unanswered cold start's closed screen. Each keeps its own `answered`.
    if (cached) {
      return cached.answered
        ? { state: cached.state, answered: true }
        : { state: cached.state, answered: false };
    }
    // A cold start has nothing better. Answered only if the theme read got
    // through where the completion read did not.
    const { state, readFailed } = await loadHoldingScreen(completion);
    if (!readFailed || state.isComplete) {
      return { state, answered: true };
    }
    return { state, answered: false };
  }

  // The database positively said "not complete". That is a real answer, so a
  // throw while building the screen must not fall into the refresh's rejection
  // arm, which would keep a stale "complete": close with the config screen.
  try {
    const { state } = await loadHoldingScreen(completion);
    return { state, answered: true };
  } catch {
    return { state: fallbackSetupGateState(), answered: true };
  }
}

async function loadHoldingScreen(
  completion: Awaited<ReturnType<typeof readSetupCompletion>>,
): Promise<{ state: SetupGateState; readFailed: boolean }> {
  const theme = await getWebsiteThemeRenderState();

  // Setup finished between the two reads.
  if (theme.isComplete) {
    return { state: { isComplete: true }, readFailed: false };
  }

  // Only read once the site is known to be unconfigured, and read from exactly
  // the sources the shared public chrome's own pre-setup branch reads, so the two
  // screens can never name the club or the contact address differently. Neither
  // call throws — both fall back to config defaults if the database is
  // unreachable — which matters because this path has to be able to render a
  // 503 body during precisely the outage that produced it.
  const [identity, emailSettings] = await Promise.all([
    getClubIdentity(),
    loadEmailMessageSettings(),
  ]);

  return {
    state: {
      isComplete: false,
      document: buildSetupInProgressDocument({
        clubName: identity.name,
        contactEmail: emailSettings.contactEmail,
        themeCss: theme.css,
      }),
    },
    // Failed only if neither read answered: a positive "not complete" from
    // either is a real answer, even if the other read did not get through.
    readFailed: completion.readFailed && theme.readFailed,
  };
}

/**
 * Reads the state and memoises it, keeping the last answered state when the
 * read fails. A known "complete" survives a database that does not answer:
 * closing a live club's website because of a blip would be the same
 * launch-state lie `getWebsiteThemeRenderState()`'s `readFailed` exists to
 * prevent. A thrown load keeps the last answered state too, or falls back to
 * the config-derived screen when there is none.
 *
 * An answered state is stamped with {@link SETUP_STATE_TTL_MS}, so a failing
 * database is retried once per TTL rather than on every request. An unanswered
 * one — a cold start that never reached the database — gets only
 * {@link SETUP_STATE_UNANSWERED_TTL_MS}, so it is retried within a second or so
 * while staying closed meanwhile, backing off on each further unanswered retry.
 *
 * A read that neither answers nor fails within
 * {@link SETUP_STATE_READ_TIMEOUT_MS} counts as thrown (see `withReadTimeout`).
 */
function refreshSetupGateState(): Promise<SetupGateState> {
  inFlight ??= startRefresh();
  return inFlight;
}

function startRefresh(): Promise<SetupGateState> {
  const cached = cachedState;
  const known = cached?.answered ? cached.state : null;

  return withReadTimeout(loadSetupGateState(cached))
    .catch(
      (): GateAnswer =>
        known
          ? { state: known, answered: true }
          : { state: fallbackSetupGateState(), answered: false },
    )
    .then((answer) => {
      consecutiveUnanswered = answer.answered ? 0 : consecutiveUnanswered + 1;
      const ttl = answer.answered
        ? SETUP_STATE_TTL_MS
        : unansweredTtlMs(consecutiveUnanswered);
      cachedState = { ...answer, expiresAt: Date.now() + ttl };
      return answer.state;
    })
    .finally(() => {
      inFlight = null;
    });
}

/**
 * The current setup state, memoised for {@link SETUP_STATE_TTL_MS}.
 * The proxy also uses this state to answer non-GET/HEAD requests to odd-cased
 * `/API/` image paths before rendering.
 *
 * Stale while refreshing: once any answer exists it is returned at once, and an
 * expired one starts a single background refresh. Only a cold start waits for
 * the read. Before #5264 every expiry made the request that found it wait for
 * the whole theme to load and its CSS to build, which stalled a public page
 * every 15 seconds.
 *
 * Single-flight: concurrent requests share one read rather than each opening
 * their own.
 *
 * Fails CLOSED. A cold start whose read fails, or throws, answers with the
 * holding screen, which is both what the layout does and what 503 literally
 * means. That answer lives only {@link SETUP_STATE_UNANSWERED_TTL_MS} (backing
 * off while the database keeps not answering); once it
 * expires it is still served, closed, while the one shared retry runs, so a
 * slow database sees one read at a time per process however many requests
 * arrive. Failing open would put the site back to answering 200 for every
 * address, which is the defect this gate exists to fix.
 */
export async function getSetupGateState(): Promise<SetupGateState> {
  if (!cachedState) {
    return refreshSetupGateState();
  }

  if (cachedState.expiresAt <= Date.now()) {
    // The refresh handles its own failures; the catch is insurance against an
    // unhandled rejection taking the process down.
    refreshSetupGateState().catch(() => {});
  }

  return cachedState.state;
}

// test seam
export function resetSetupGateCache() {
  cachedState = null;
  inFlight = null;
  consecutiveUnanswered = 0;
}

/**
 * The 503 holding-screen response for a gated request, or `null` to let the
 * request continue.
 *
 * `no-store` is not optional: the holding screen must not outlive setup in a
 * browser or shared cache, and `/` is otherwise allow-listed as cacheable for
 * 60 seconds by `getAnonymousPageCacheControl`.
 */
export async function getSetupInProgressResponse(
  request: NextRequest,
): Promise<NextResponse | null> {
  if (!isPublicWebsitePath(request.nextUrl.pathname)) {
    return null;
  }

  const state = await getSetupGateState();

  if (state.isComplete) {
    return null;
  }

  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Retry-After": String(SETUP_IN_PROGRESS_RETRY_AFTER_SECONDS),
  });

  // Every method, not just GET: a form POST to a website address during setup is
  // no more serviceable than a GET of it. HEAD carries the same status with no
  // body, per HTTP.
  return new NextResponse(request.method === "HEAD" ? null : state.document, {
    status: 503,
    headers,
  });
}

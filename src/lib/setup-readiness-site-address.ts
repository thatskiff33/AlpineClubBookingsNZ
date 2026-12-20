/**
 * The site address settings' part of the "Runtime Environment" readiness step:
 * `NEXTAUTH_URL` (#5499) and, when set, `AUTH_URL` (#5660).
 *
 * Pure: `setup-readiness.ts` reads both raw settings and passes them in. Like
 * the rest of that report it never gates boot, `/api/health/ready` or a
 * deploy; `runtime-config.ts` alone does that, and only for `NEXTAUTH_URL`.
 */
import { appOriginOf } from "@/config/app-origin";
import { hasHttpProtocol } from "@/lib/http-url";
import { authRoutesBasePath, hasNonDefaultAuthPath } from "@/lib/session-cookie";

const AUTH_URL_PROBLEM = "sign-in follows AUTH_URL, so a mismatch breaks sign-in";

/**
 * A site address warning and the step message's hint naming the setting it
 * concerns. The hint is prose, never the bare setting name, which
 * `app-origin-env-read-guard.test.ts` counts as a read.
 */
type SiteAddressWarning = { readonly hint: string; readonly text: string };

function authUrlWarningOf(text: string): SiteAddressWarning {
  return { hint: "check AUTH_URL", text };
}

/**
 * `NEXTAUTH_URL` must give an origin by the rule links use (`appOriginOf`), so
 * "valid" here and "links have an origin" are one answer. A problem blocks the
 * step, as it always has. `nextAuthUrl` is already trimmed, blank as `undefined`.
 */
export function nextAuthUrlIssue(nextAuthUrl: string | undefined): string | null {
  return nextAuthUrl && appOriginOf(nextAuthUrl) === null
    ? "NEXTAUTH_URL must be a valid http(s) URL"
    : null;
}

/**
 * `AUTH_URL` is optional, and a problem with it is a warning that leaves the
 * runtime-env step `required` but never blocked, like the secret-strength one
 * (#5660 review): the report reads it from this shell and `.env`, and the
 * shipped Compose files do not pass it to the app, so it may not be what the
 * running app sees.
 *
 * next-auth reads `AUTH_URL ?? NEXTAUTH_URL`, so with both set sign-in follows
 * `AUTH_URL` while every link the app builds and the passkey relying party
 * follow `NEXTAUTH_URL`. Another origin sends sign-in to another site, and a
 * path moves next-auth's routes. Unset, or the same origin with no path (or the
 * auth routes' own path, which changes nothing), is fine. `authUrl` is the raw
 * value, untrimmed: `??` takes a blank one as set, and next-auth then ignores
 * `NEXTAUTH_URL` and uses each request's own host (`next-auth/lib/env.js`).
 */
function authUrlWarning(
  authUrl: string | undefined,
  nextAuthUrl: string | undefined,
): SiteAddressWarning | null {
  if (authUrl === undefined) return null;
  if (authUrl.trim() === "") {
    return authUrlWarningOf("AUTH_URL is set but blank, so sign-in ignores NEXTAUTH_URL and takes the site address from each request's host; delete the AUTH_URL= line");
  }
  const parsed = URL.parse(authUrl);
  if (!parsed || !hasHttpProtocol(parsed)) {
    return authUrlWarningOf(`AUTH_URL must be a valid http(s) URL, or be left unset (${AUTH_URL_PROBLEM})`);
  }
  if (parsed.username || parsed.password || /[?#]/.test(parsed.href)) {
    return authUrlWarningOf(`AUTH_URL must not include credentials, a query or a fragment (${AUTH_URL_PROBLEM})`);
  }
  if (hasNonDefaultAuthPath(parsed)) {
    return authUrlWarningOf(`AUTH_URL must have no path, or be left unset (${AUTH_URL_PROBLEM})`);
  }
  if (parsed.origin !== appOriginOf(nextAuthUrl)) {
    return authUrlWarningOf(`AUTH_URL must have the same origin as NEXTAUTH_URL, or be left unset (${AUTH_URL_PROBLEM})`);
  }
  return null;
}

/**
 * With `AUTH_URL` unset, next-auth takes its site URL from `NEXTAUTH_URL`, and
 * a path in it becomes the base path of next-auth's routes
 * (`authRoutesBasePath`), moving sign-in away from `/api/auth` where this app
 * serves it. Links and passkeys use the origin alone, so they still work, and
 * this is a warning like `authUrlWarning`. With `AUTH_URL` set, sign-in follows
 * that instead and `authUrlWarning` judges it. An invalid `NEXTAUTH_URL` is
 * `nextAuthUrlIssue`'s, so this says nothing about it.
 */
function nextAuthUrlPathWarning(
  authUrl: string | undefined,
  nextAuthUrl: string | undefined,
): SiteAddressWarning | null {
  if (authUrl !== undefined || !nextAuthUrl || appOriginOf(nextAuthUrl) === null) return null;
  return hasNonDefaultAuthPath(new URL(nextAuthUrl))
    ? {
        hint: "check NEXTAUTH_URL",
        text: `NEXTAUTH_URL must have no path while AUTH_URL is unset (sign-in takes the path as the base of its routes, which this app serves at ${authRoutesBasePath(null)})`,
      }
    : null;
}

/**
 * The runtime-env step's one site address warning, its hint from the helper
 * that fired. At most one applies: `authUrlWarning` needs `AUTH_URL` set, the
 * path warning needs it unset.
 */
export function siteAddressWarning(
  authUrl: string | undefined,
  nextAuthUrl: string | undefined,
): SiteAddressWarning | null {
  return authUrlWarning(authUrl, nextAuthUrl) ?? nextAuthUrlPathWarning(authUrl, nextAuthUrl);
}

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
import { authRoutesBasePath } from "@/lib/session-cookie";

const AUTH_URL_PROBLEM = "sign-in follows AUTH_URL, so a mismatch breaks sign-in";

/**
 * `NEXTAUTH_URL` must give an origin by the rule links use (`appOriginOf`), so
 * "valid" here and "links have an origin" are one answer.
 *
 * `AUTH_URL` is optional. next-auth reads `AUTH_URL ?? NEXTAUTH_URL`, so with
 * both set sign-in follows `AUTH_URL` while every link the app builds and the
 * passkey relying party follow `NEXTAUTH_URL`. Another origin sends sign-in to
 * another site, and a path moves next-auth's routes, so either breaks sign-in.
 * Unset, or the same origin with no path (or the auth routes' own path, which
 * changes nothing), is fine. `authUrl` is the raw value, untrimmed: next-auth
 * treats a blank one as set (`??`), so it is flagged, not taken as unset.
 *
 * `nextAuthUrl` is already trimmed, blank as `undefined`.
 */
export function siteAddressIssues(
  nextAuthUrl: string | undefined,
  authUrl: string | undefined,
): string[] {
  const issues: string[] = [];
  const origin = appOriginOf(nextAuthUrl);
  if (nextAuthUrl && origin === null) {
    issues.push("NEXTAUTH_URL must be a valid http(s) URL");
  }
  if (authUrl === undefined) return issues;

  const parsed = URL.parse(authUrl);
  if (!parsed || !hasHttpProtocol(parsed)) {
    issues.push(`AUTH_URL must be a valid http(s) URL, or be left unset (${AUTH_URL_PROBLEM})`);
    return issues;
  }
  if (parsed.username || parsed.password || /[?#]/.test(parsed.href)) {
    issues.push(`AUTH_URL must not include credentials, a query or a fragment (${AUTH_URL_PROBLEM})`);
  } else if (authRoutesBasePath(parsed) !== authRoutesBasePath(null)) {
    issues.push(`AUTH_URL must have no path, or be left unset (${AUTH_URL_PROBLEM})`);
  } else if (parsed.origin !== origin) {
    issues.push(
      `AUTH_URL must have the same origin as NEXTAUTH_URL, or be left unset (${AUTH_URL_PROBLEM})`,
    );
  }
  return issues;
}

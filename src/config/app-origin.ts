import { hasHttpProtocol } from "@/lib/http-url";

/**
 * The site's own origin as configured in `NEXTAUTH_URL`, or `null` when that is
 * unset, blank or not an http(s) address (#5499).
 *
 * This is the one module that turns the setting into an origin. It keeps the
 * scheme, host and port only, so a value written with a trailing slash or a
 * path (`https://club.example/`, `https://club.example/bookings`) still gives
 * `https://club.example`, and a link built as `${origin}/admin` never doubles
 * its slash or inherits a path.
 *
 * Callers that need an address whatever happens use `getAppBaseUrl()` from
 * `@/lib/app-url`, which falls back to localhost. Callers whose answer is
 * different when nothing is configured (a provider callback address the setup
 * wizard must not invent, the bootstrap identity's safe default) read this and
 * decide for themselves. Its only import is the import-free `@/lib/http-url`:
 * it is read at module load by the bootstrap identity layer and is safe on
 * either side of the client-server boundary (in the browser the setting is
 * simply absent).
 */
export function configuredAppOrigin(): string | null {
  return appOriginOf(process.env.NEXTAUTH_URL);
}

/**
 * The rule `configuredAppOrigin()` applies, for a value already in hand. The
 * boot check (`runtime-config.ts`) and the setup readiness report call it on
 * the raw setting they read, so "the setting is valid" and "links have an
 * origin" are one answer: neither can pass while the other refuses.
 */
export function appOriginOf(value: string | null | undefined): string | null {
  const candidate = value?.trim();
  if (!candidate) return null;

  try {
    const parsed = new URL(candidate);
    return hasHttpProtocol(parsed) ? parsed.origin : null;
  } catch {
    return null;
  }
}

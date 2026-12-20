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
 * When the setting is unset or invalid (#5660), each helper answers on purpose
 * differently, and this is the one place that says so:
 *
 * - `configuredAppOrigin()` returns `null`, so a caller that must not invent an
 *   address (a provider callback the setup wizard shows, an OAuth redirect)
 *   can tell "not configured" apart from any real address.
 * - `getAppBaseUrl()` (`@/lib/app-url`) returns `LOCAL_APP_BASE_URL`, the
 *   local development address, for callers that need an address whatever
 *   happens: on a developer's machine that is where the app runs.
 * - `resolveBootstrapPublicUrl()` (`@/config/club-identity`) returns
 *   `SAFE_DEFAULT_CONFIG.publicUrl`, a real-looking host, because the identity
 *   layer derives `publicHost` and club-domain email addresses from it.
 * - The email message defaults (`@/lib/email-message-settings`) try this
 *   origin, then `config/club.json`'s `publicUrl`, then `LOCAL_APP_BASE_URL`,
 *   so the editable email settings start from the club's own address.
 *
 * Production never takes any of these fallbacks: the runtime config check
 * (`@/lib/runtime-config`) reports an unset or invalid setting, which fails
 * `/api/health/ready`, so a deploy never switches traffic to that container.
 *
 * Its only import is the import-free `@/lib/http-url`:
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

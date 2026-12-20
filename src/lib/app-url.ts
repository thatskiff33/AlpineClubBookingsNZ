import { configuredAppOrigin } from "@/config/app-origin";
import { hasHttpProtocol } from "@/lib/http-url";

/**
 * The local development address, the last fallback for the site's own
 * address. The one definition (#5660): what each helper returns with the
 * setting unset, and why, is on `configuredAppOrigin()` in
 * `@/config/app-origin`.
 */
export const LOCAL_APP_BASE_URL = "http://localhost:3000";

/**
 * The site's own origin, from configuration (`NEXTAUTH_URL`, read once in
 * `@/config/app-origin`) and from nowhere else, falling back to localhost when
 * nothing usable is configured. It takes no argument on purpose: a link the
 * club sends, stores or shows must never be built from a request's `Host` or
 * `X-Forwarded-Host` header, or from `request.nextUrl.origin`, which is derived
 * from them. A caller can set those wherever a proxy does not overwrite them.
 *
 * Always a bare origin (no trailing slash, no path), so `${getAppBaseUrl()}/x`
 * is a well-formed link whatever the setting looks like (#5499).
 */
export function getAppBaseUrl(): string {
  return configuredAppOrigin() ?? LOCAL_APP_BASE_URL;
}

function resolveUrlCandidate(input: string, baseUrl: string): URL | null {
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }

  try {
    if (
      trimmed.startsWith("/") ||
      trimmed.startsWith("?") ||
      trimmed.startsWith("#")
    ) {
      return new URL(trimmed, baseUrl);
    }

    return new URL(trimmed);
  } catch {
    return null;
  }
}

/**
 * The page of THIS site that a caller-supplied address names: its path, query
 * and fragment, placed on the configured origin. The host the caller sent is
 * discarded, so the result cannot point anywhere else, whatever was submitted
 * and whatever headers the request carried. `null` when the input is not a
 * relative reference or an http(s) address.
 *
 * Used where a member tells us which page they were on (the issue-report
 * widget posts `window.location.href`), and again when a stored value is read
 * back, so a row written before this rule existed is held to it too.
 */
export function rebaseOntoAppOrigin(input: string): string | null {
  const baseUrl = getAppBaseUrl();
  const resolved = resolveUrlCandidate(input, baseUrl);

  if (!resolved || !hasHttpProtocol(resolved)) {
    return null;
  }

  const rebased = new URL(baseUrl);
  // One leading slash only: a path that begins `//host` reads as another site
  // to anything that later treats it as a relative reference.
  rebased.pathname = resolved.pathname.replace(/^\/{2,}/, "/");
  rebased.search = resolved.search;
  rebased.hash = resolved.hash;

  // The setters above cannot change the host, and this says so in code: a
  // result on any other origin is refused rather than returned.
  return rebased.origin === new URL(baseUrl).origin ? rebased.toString() : null;
}

export function sanitizeEmailHref(
  input: string,
  options?: { baseUrl?: string; sameOrigin?: boolean }
): string {
  const baseUrl = options?.baseUrl || getAppBaseUrl();
  const resolved = resolveUrlCandidate(input, baseUrl);

  if (!resolved || !hasHttpProtocol(resolved)) {
    return baseUrl;
  }

  if (options?.sameOrigin && resolved.origin !== new URL(baseUrl).origin) {
    return baseUrl;
  }

  return resolved.toString();
}

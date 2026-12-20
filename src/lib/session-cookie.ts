/**
 * The one reader of this app's Auth.js session cookie outside Auth.js itself.
 * It works out the cookie name, which is also the key-derivation salt, the
 * way `@auth/core` does, so a caller cannot guess it differently.
 */
import { decode, getToken } from "next-auth/jwt";

/** The app's Auth.js URL, which `next-auth` puts in place of the request's. */
export function authEnvUrl(): URL | null {
  const envUrl = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL;
  if (!envUrl) return null;
  try {
    return new URL(envUrl);
  } catch {
    return null;
  }
}

/**
 * The base path `next-auth` gives its routes for an Auth.js URL
 * (`setEnvDefaults`): the URL's path when it is not `/`, else `/api/auth`,
 * where this app mounts them (`src/app/api/auth/[...nextauth]`). Auth.js
 * preserves trailing slashes when it builds provider callback URLs.
 */
export function authRoutesBasePath(envUrl: URL | null): string {
  const envPath = envUrl?.pathname;
  return envPath && envPath !== "/" ? envPath : "/api/auth";
}

/**
 * Whether an Auth.js URL's path moves `next-auth`'s routes away from where this
 * app mounts them (`authRoutesBasePath(null)`). `/` and exactly that mount path
 * change nothing.
 */
export function hasNonDefaultAuthPath(envUrl: URL): boolean {
  return authRoutesBasePath(envUrl) !== authRoutesBasePath(null);
}

/**
 * The name Auth.js gives the session cookie. Mirrors `@auth/core`'s `init`
 * (`useSecureCookies ?? url.protocol === "https:"`) over the URL `next-auth`'s
 * route handlers pass it (`reqWithEnvURL`: the `AUTH_URL`/`NEXTAUTH_URL`
 * origin when set, else the request's own, given here as `requestUrl`).
 */
export function sessionCookieName(
  requestUrl: URL,
  useSecureCookies: boolean | undefined,
): string {
  const protocol = (authEnvUrl() ?? requestUrl).protocol;
  const secure = useSecureCookies ?? protocol === "https:";
  return `${secure ? "__Secure-" : ""}authjs.session-token`;
}

export type SessionCookieRead =
  | { readonly status: "absent" }
  | { readonly status: "undecodable" }
  | { readonly status: "decoded"; readonly claims: Readonly<Record<string, unknown>> };

/**
 * Decode the session cookie in a `Cookie` header. "absent" means no session
 * cookie was sent; "undecodable" means one was sent and did not decode under
 * this name and secret, which a caller that relies on a claim must refuse
 * rather than read as "no claim". Only the cookie is read, never an
 * `Authorization: Bearer` header, as Auth.js's own session read does.
 */
export async function readSessionCookie(
  cookieHeader: string | null,
  options: {
    readonly secret: string | string[];
    readonly requestUrl: URL;
    readonly useSecureCookies?: boolean;
  },
): Promise<SessionCookieRead> {
  if (!cookieHeader) return { status: "absent" };
  const cookieName = sessionCookieName(options.requestUrl, options.useSecureCookies);
  // `raw` reassembles a chunked cookie without decoding it.
  const raw = await getToken({
    req: { headers: new Headers({ cookie: cookieHeader }) },
    secret: options.secret,
    cookieName,
    salt: cookieName,
    raw: true,
  });
  if (!raw) return { status: "absent" };
  try {
    const claims = await decode({ token: raw, secret: options.secret, salt: cookieName });
    return claims ? { status: "decoded", claims } : { status: "undecodable" };
  } catch {
    return { status: "undecodable" };
  }
}

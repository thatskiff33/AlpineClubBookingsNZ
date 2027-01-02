import "server-only";

import { createHash, randomBytes } from "node:crypto";

import { configuredAppOrigin } from "@/config/app-origin";

/**
 * THE OAUTH CALLS FOR A GOOGLE OR MICROSOFT MAILBOX, whatever the site then
 * does with it (#5694), defined only here: the sign-in address the
 * administrator is sent to, the code exchange when they come back, and the
 * refresh of a short-lived access token. What is stored between the first two
 * is `mailbox-pending-sign-in.ts`; this module touches no database.
 *
 * Nothing here knows which mailbox it serves. The caller supplies the scopes
 * and the callback path, and turns a failure into its own error and wording.
 * The bounce mailbox is the caller today (`bounce-mailbox-oauth.ts`,
 * `INV-INT-052`).
 *
 * Every call goes to the provider's fixed address over HTTPS, with a timeout,
 * and none logs or returns the provider's own words: a failure is one of a few
 * fixed kinds.
 *
 * The authorization code flow with PKCE (RFC 7636) and the club's client
 * secret, so a code caught on its way back is useless on its own. The
 * account's address is read from the id token in the token endpoint's own
 * response, received directly over TLS from the provider, which OpenID
 * Connect Core 1.0 section 3.1.3.7 lets a client trust without checking its
 * signature.
 */

const PROVIDER_FETCH_TIMEOUT_MS = 15_000;

/**
 * The providers this module has endpoints for. A mailbox's own setting says
 * which of them it offers: one that grew a provider not listed here would not
 * compile against `MailboxOAuthApp`.
 */
type MailboxOAuthProvider = "GOOGLE" | "MICROSOFT";

/** The club's own app registration, which the sign-in goes through. */
export type MailboxOAuthApp = {
  provider: MailboxOAuthProvider;
  clientId: string;
  /** Microsoft only; null means `MICROSOFT_DEFAULT_TENANT`. */
  tenant: string | null;
};

/**
 * The Microsoft directory a sign-in goes through when the club names none:
 * `common` admits a work account and a personal Outlook.com one. An app
 * registered for one organisation only needs that organisation's tenant id
 * or domain instead.
 */
const MICROSOFT_DEFAULT_TENANT = "common";

/**
 * The redirect URI: the caller's callback path under this site's configured
 * public address (`NEXTAUTH_URL`, read through `configuredAppOrigin` as every
 * provider callback is, #5499). The club registers it in its app, the sign-in
 * sends it, and the code exchange must send the very same one. Null while no
 * public address is configured: a sign-in then cannot start, rather than
 * registering a fallback address the provider could never reach. Not required
 * to be HTTPS here: the providers enforce that themselves, and local
 * development uses http://localhost.
 */
export function mailboxRedirectUri(callbackPath: string): string | null {
  const origin = configuredAppOrigin();
  return origin ? `${origin}${callbackPath}` : null;
}

function microsoftBase(tenant: string | null): string {
  return `https://login.microsoftonline.com/${encodeURIComponent(tenant ?? MICROSOFT_DEFAULT_TENANT)}/oauth2/v2.0`;
}

function authorizeEndpoint(provider: MailboxOAuthProvider, tenant: string | null): string {
  return provider === "GOOGLE" ? "https://accounts.google.com/o/oauth2/v2/auth" : `${microsoftBase(tenant)}/authorize`;
}

function tokenEndpoint(provider: MailboxOAuthProvider, tenant: string | null): string {
  return provider === "GOOGLE" ? "https://oauth2.googleapis.com/token" : `${microsoftBase(tenant)}/token`;
}

/** A fresh PKCE verifier (43 base64url characters) and its S256 challenge. */
export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/**
 * The provider's sign-in page for this app, asking for `scopes`. Besides what
 * the mailbox is for, the caller's scopes must name the account (`openid
 * email`, and `profile` for Microsoft), or `exchangeMailboxCode` finds no
 * address; and, for Microsoft, lasting access (`offline_access`). Google's
 * lasting access is no scope, so it is asked for here.
 */
export function mailboxAuthorizationUrl(
  app: MailboxOAuthApp,
  params: { scopes: readonly string[]; redirectUri: string; state: string; codeChallenge: string },
): string {
  const url = new URL(authorizeEndpoint(app.provider, app.tenant));
  url.searchParams.set("client_id", app.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", params.scopes.join(" "));
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (app.provider === "GOOGLE") {
    // Google issues a refresh token only for offline access, and only on a
    // consent it shows, so a second sign-in still gets one.
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
  } else {
    // Ask which account, so an administrator signed in as themselves can pick the club's mailbox.
    url.searchParams.set("prompt", "select_account");
  }
  return url.toString();
}

export type ProviderFetch = (input: string, init: RequestInit) => Promise<Response>;

type TokenResponse = {
  access_token?: unknown;
  refresh_token?: unknown;
  id_token?: unknown;
  expires_in?: unknown;
  error?: unknown;
};

type TokenCall =
  | { ok: true; body: TokenResponse }
  | { ok: false; unreachable: boolean; error: string | null };

/** One form POST to the token endpoint. Never throws; never carries the provider's text out except its error code. */
async function callTokenEndpoint(
  app: MailboxOAuthApp,
  form: Record<string, string>,
  fetchImpl: ProviderFetch,
): Promise<TokenCall> {
  let response: Response;
  try {
    response = await fetchImpl(tokenEndpoint(app.provider, app.tenant), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(PROVIDER_FETCH_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, unreachable: true, error: null };
  }
  let body: TokenResponse | null = null;
  try {
    body = (await response.json()) as TokenResponse;
  } catch {
    body = null;
  }
  if (response.ok && body && typeof body === "object") return { ok: true, body };
  // A 5xx is the provider's trouble, not this app's access.
  const error = body && typeof body.error === "string" ? body.error : null;
  return { ok: false, unreachable: response.status >= 500 && error === null, error };
}

/** The claims of a JWT's payload, unverified (see the module note), or null. */
function idTokenClaims(idToken: unknown): Record<string, unknown> | null {
  if (typeof idToken !== "string") return null;
  const payload = idToken.split(".")[1];
  if (!payload) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return claims && typeof claims === "object" ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const ADDRESS = /^[^\s@<>\u0000-\u001f\u007f]{1,64}@[^\s@<>\u0000-\u001f\u007f]{1,253}$/;

/**
 * The address of the account that signed in: Google's verified `email`; for
 * Microsoft `email`, else `preferred_username` when it is an address (a work
 * account's sign-in name, its mailbox in the usual setup).
 */
export function signedInAddress(provider: MailboxOAuthProvider, idToken: unknown): string | null {
  const claims = idTokenClaims(idToken);
  if (!claims) return null;
  const candidates =
    provider === "GOOGLE"
      ? claims.email_verified === true ? [claims.email] : []
      : [claims.email, claims.preferred_username];
  const address = candidates.find((value): value is string => typeof value === "string" && ADDRESS.test(value.trim()));
  return address ? address.trim().toLowerCase() : null;
}

/** What a code exchange gave, or the fixed reason it gave nothing the site can keep. */
type MailboxCodeExchange =
  | { ok: true; refreshToken: string; address: string }
  | { ok: false; reason: "unreachable" | "token-refused" | "no-refresh-token" | "no-address" };

/**
 * Exchange the code the provider sent back for lasting access: the refresh
 * token and the account it is for.
 */
export async function exchangeMailboxCode(
  app: MailboxOAuthApp & { clientSecret: string },
  params: { code: string; codeVerifier: string; redirectUri: string },
  fetchImpl: ProviderFetch,
): Promise<MailboxCodeExchange> {
  const result = await callTokenEndpoint(
    app,
    {
      grant_type: "authorization_code",
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri,
      client_id: app.clientId,
      client_secret: app.clientSecret,
    },
    fetchImpl,
  );
  if (!result.ok) return { ok: false, reason: result.unreachable ? "unreachable" : "token-refused" };
  const { refresh_token: refreshToken, id_token: idToken } = result.body;
  if (typeof refreshToken !== "string" || !refreshToken) return { ok: false, reason: "no-refresh-token" };
  const address = signedInAddress(app.provider, idToken);
  // The access was given all the same, and the token is not kept.
  if (!address) return { ok: false, reason: "no-address" };
  return { ok: true, refreshToken, address };
}

/**
 * The provider's answers to a refresh that mean the access itself is gone:
 * the refresh token was revoked or expired (`invalid_grant`), or the app's
 * client id or secret no longer works. Only a new sign-in fixes these.
 */
const REVOKED_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client", "interaction_required", "consent_required"]);

/** Why a refresh failed: the access is gone (an administrator must sign in again), or the provider could not be asked. */
export type MailboxRefreshFailureKind = "revoked" | "unreachable";

type MailboxRefresh =
  | {
      ok: true;
      accessToken: string;
      /** The provider's `expires_in`, or null when it gave no usable one: the token's life is then unknown, not endless. */
      expiresInSeconds: number | null;
      rotatedRefreshToken: string | null;
    }
  | { ok: false; kind: MailboxRefreshFailureKind };

/**
 * A short-lived access token. Microsoft also returns a new refresh token each
 * time, which replaces the stored one; Google keeps the one it gave.
 * `scopes` are sent to Microsoft only, which issues the token for them.
 */
export async function refreshMailboxAccessToken(
  app: MailboxOAuthApp & { clientSecret: string; refreshToken: string },
  scopes: readonly string[],
  fetchImpl: ProviderFetch,
): Promise<MailboxRefresh> {
  const result = await callTokenEndpoint(
    app,
    {
      grant_type: "refresh_token",
      refresh_token: app.refreshToken,
      client_id: app.clientId,
      client_secret: app.clientSecret,
      ...(app.provider === "MICROSOFT" ? { scope: scopes.join(" ") } : {}),
    },
    fetchImpl,
  );
  if (!result.ok) {
    return { ok: false, kind: !result.unreachable && result.error && REVOKED_ERRORS.has(result.error) ? "revoked" : "unreachable" };
  }
  const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn } = result.body;
  if (typeof accessToken !== "string" || !accessToken) return { ok: false, kind: "unreachable" };
  return {
    ok: true,
    accessToken,
    expiresInSeconds: typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : null,
    rotatedRefreshToken: typeof refreshToken === "string" && refreshToken && refreshToken !== app.refreshToken ? refreshToken : null,
  };
}

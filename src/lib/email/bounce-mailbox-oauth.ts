import "server-only";

import { createHash, randomBytes } from "node:crypto";

import { configuredAppOrigin } from "@/config/app-origin";
import {
  BOUNCE_MAILBOX_MICROSOFT_DEFAULT_TENANT,
  BOUNCE_MAILBOX_OAUTH_CALLBACK_PATH,
  BOUNCE_MAILBOX_OAUTH_SCOPES,
  type BounceMailboxOAuthProvider,
  type BounceMailboxSignInError,
} from "./bounce-mailbox-oauth-shared";

/**
 * #5518: THE OAUTH CALLS FOR A GOOGLE OR MICROSOFT BOUNCE MAILBOX
 * (`INV-INT-052`): the sign-in address the administrator is sent to, the code
 * exchange when they come back, the refresh the job makes before each read,
 * and the request to cancel a Google grant the site no longer uses
 * (ALP-1172). Every call goes to the provider's fixed address over HTTPS, with a
 * timeout, and none logs or returns the provider's own words: a failure is
 * one of a few fixed kinds.
 *
 * The authorization code flow with PKCE (RFC 7636) and the club's client
 * secret, so a code caught on its way back is useless on its own. The
 * account's address is read from the id token in the token endpoint's own
 * response, received directly over TLS from the provider, which OpenID
 * Connect Core 1.0 section 3.1.3.7 lets a client trust without checking its
 * signature.
 */

const PROVIDER_FETCH_TIMEOUT_MS = 15_000;

/** An administrator waits on this one, and what it follows is already done, so it gets less. */
const GOOGLE_REVOKE_TIMEOUT_MS = 5_000;

/**
 * The redirect URI: the callback under this site's configured public address
 * (`NEXTAUTH_URL`, read through `configuredAppOrigin` as every provider
 * callback is, #5499). The club registers it in its app, the sign-in sends
 * it, and the code exchange must send the very same one. Null while no public
 * address is configured: a sign-in then cannot start, rather than registering
 * a fallback address the provider could never reach. Not required to be
 * HTTPS here: the providers enforce that themselves, and local development
 * uses http://localhost.
 */
export function bounceMailboxRedirectUri(): string | null {
  const origin = configuredAppOrigin();
  return origin ? `${origin}${BOUNCE_MAILBOX_OAUTH_CALLBACK_PATH}` : null;
}

function microsoftBase(tenant: string | null): string {
  return `https://login.microsoftonline.com/${encodeURIComponent(tenant ?? BOUNCE_MAILBOX_MICROSOFT_DEFAULT_TENANT)}/oauth2/v2.0`;
}

function authorizeEndpoint(provider: BounceMailboxOAuthProvider, tenant: string | null): string {
  return provider === "GOOGLE" ? "https://accounts.google.com/o/oauth2/v2/auth" : `${microsoftBase(tenant)}/authorize`;
}

function tokenEndpoint(provider: BounceMailboxOAuthProvider, tenant: string | null): string {
  return provider === "GOOGLE" ? "https://oauth2.googleapis.com/token" : `${microsoftBase(tenant)}/token`;
}

/** A fresh PKCE verifier (43 base64url characters) and its S256 challenge. */
export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export type BounceMailboxOAuthApp = {
  provider: BounceMailboxOAuthProvider;
  clientId: string;
  tenant: string | null;
};

/** The provider's sign-in page for this app, asking for the mailbox scopes and lasting (offline) access. */
export function bounceMailboxAuthorizationUrl(
  app: BounceMailboxOAuthApp,
  params: { redirectUri: string; state: string; codeChallenge: string },
): string {
  const url = new URL(authorizeEndpoint(app.provider, app.tenant));
  url.searchParams.set("client_id", app.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", BOUNCE_MAILBOX_OAUTH_SCOPES[app.provider].join(" "));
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

/** A sign-in that did not finish, as one of the screen's fixed reasons. */
export class BounceMailboxSignInFailure extends Error {
  constructor(readonly reason: BounceMailboxSignInError) {
    super(`The bounce mailbox sign-in did not finish: ${reason}`);
    this.name = "BounceMailboxSignInFailure";
  }
}

/** Why a refresh failed: the access is gone (an administrator must sign in again), or the provider could not be asked. */
export type BounceMailboxRefreshFailureKind = "revoked" | "unreachable";

export class BounceMailboxRefreshFailure extends Error {
  constructor(readonly kind: BounceMailboxRefreshFailureKind) {
    super(`The bounce mailbox access token could not be refreshed: ${kind}`);
    this.name = "BounceMailboxRefreshFailure";
  }
}

export type ProviderFetch = (input: string, init: RequestInit) => Promise<Response>;

type TokenResponse = {
  access_token?: unknown;
  refresh_token?: unknown;
  id_token?: unknown;
  error?: unknown;
};

type TokenCall =
  | { ok: true; body: TokenResponse }
  | { ok: false; unreachable: boolean; error: string | null };

/** One form POST to the token endpoint. Never throws; never carries the provider's text out except its error code. */
async function callTokenEndpoint(
  app: BounceMailboxOAuthApp,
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
export function signedInAddress(provider: BounceMailboxOAuthProvider, idToken: unknown): string | null {
  const claims = idTokenClaims(idToken);
  if (!claims) return null;
  const candidates =
    provider === "GOOGLE"
      ? claims.email_verified === true ? [claims.email] : []
      : [claims.email, claims.preferred_username];
  const address = candidates.find((value): value is string => typeof value === "string" && ADDRESS.test(value.trim()));
  return address ? address.trim().toLowerCase() : null;
}

/**
 * Exchange the code the provider sent back for lasting access. Returns the
 * refresh token and the account it reads; throws `BounceMailboxSignInFailure`.
 */
export async function exchangeBounceMailboxCode(
  app: BounceMailboxOAuthApp & { clientSecret: string },
  params: { code: string; codeVerifier: string; redirectUri: string },
  fetchImpl: ProviderFetch = fetch,
): Promise<{ refreshToken: string; address: string }> {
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
  if (!result.ok) throw new BounceMailboxSignInFailure(result.unreachable ? "unreachable" : "token-refused");
  const { refresh_token: refreshToken, id_token: idToken } = result.body;
  if (typeof refreshToken !== "string" || !refreshToken) throw new BounceMailboxSignInFailure("no-refresh-token");
  const address = signedInAddress(app.provider, idToken);
  // The access was given all the same, and the token is not kept.
  if (!address) throw new BounceMailboxSignInFailure(app.provider === "GOOGLE" ? "no-address-google" : "no-address");
  return { refreshToken, address };
}

/**
 * The provider's answers to a refresh that mean the access itself is gone:
 * the refresh token was revoked or expired (`invalid_grant`), or the app's
 * client id or secret no longer works. Only a new sign-in fixes these.
 */
const REVOKED_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client", "interaction_required", "consent_required"]);

/**
 * A short-lived access token for one read of the mailbox. Microsoft also
 * returns a new refresh token each time, which replaces the stored one;
 * Google keeps the one it gave. Throws `BounceMailboxRefreshFailure`.
 */
export async function refreshBounceMailboxAccessToken(
  app: BounceMailboxOAuthApp & { clientSecret: string; refreshToken: string },
  fetchImpl: ProviderFetch = fetch,
): Promise<{ accessToken: string; rotatedRefreshToken: string | null }> {
  const result = await callTokenEndpoint(
    app,
    {
      grant_type: "refresh_token",
      refresh_token: app.refreshToken,
      client_id: app.clientId,
      client_secret: app.clientSecret,
      ...(app.provider === "MICROSOFT" ? { scope: BOUNCE_MAILBOX_OAUTH_SCOPES.MICROSOFT.join(" ") } : {}),
    },
    fetchImpl,
  );
  if (!result.ok) {
    throw new BounceMailboxRefreshFailure(!result.unreachable && result.error && REVOKED_ERRORS.has(result.error) ? "revoked" : "unreachable");
  }
  const { access_token: accessToken, refresh_token: refreshToken } = result.body;
  if (typeof accessToken !== "string" || !accessToken) throw new BounceMailboxRefreshFailure("unreachable");
  return {
    accessToken,
    rotatedRefreshToken: typeof refreshToken === "string" && refreshToken && refreshToken !== app.refreshToken ? refreshToken : null,
  };
}

/** Google's token revocation endpoint, as its discovery document names it. */
const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";

/**
 * Ask Google to cancel the grant behind a refresh token (ALP-1172), as
 * "Token revocation" describes:
 * https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke
 * True only for its documented success, an HTTP 200. Never throws, and reads
 * nothing of the answer but its status.
 *
 * It cancels more than the one token: every scope the account granted to the
 * same Google Cloud project, and every token issued to any client registered
 * under that project. A caller must not use it on an old token when the same
 * account has just signed in again.
 *
 * Google's own curl and Python samples put the token in the address; its
 * Node.js sample posts it, as here, so it is in no address a proxy could log.
 *
 * Google only: Microsoft publishes no equivalent (its discovery document
 * names no revocation endpoint, and Graph's `revokeSignInSessions` ends every
 * one of the user's sessions, under a permission this app never asks for).
 */
export async function revokeGoogleGrant(refreshToken: string, fetchImpl: ProviderFetch = fetch): Promise<boolean> {
  try {
    const response = await fetchImpl(GOOGLE_REVOKE_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshToken }).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(GOOGLE_REVOKE_TIMEOUT_MS),
    });
    // Nothing waits on the unread answer, whatever becomes of it.
    void response.body?.cancel().catch(() => undefined);
    return response.status === 200;
  } catch {
    return false;
  }
}

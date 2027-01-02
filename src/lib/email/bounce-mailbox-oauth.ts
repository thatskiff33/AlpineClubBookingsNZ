import "server-only";

import {
  BOUNCE_MAILBOX_OAUTH_CALLBACK_PATH,
  BOUNCE_MAILBOX_OAUTH_SCOPES,
  type BounceMailboxOAuthProvider,
  type BounceMailboxSignInError,
} from "./bounce-mailbox-oauth-shared";
import {
  exchangeMailboxCode,
  mailboxAuthorizationUrl,
  mailboxRedirectUri,
  refreshMailboxAccessToken,
  type MailboxRefreshFailureKind,
  type ProviderFetch,
} from "./mailbox-oauth";

/**
 * #5518: THE OAUTH CALLS FOR A GOOGLE OR MICROSOFT BOUNCE MAILBOX
 * (`INV-INT-052`): the calls every mailbox sign-in makes (`mailbox-oauth.ts`,
 * which says how each is made safe), with this mailbox's scopes, callback and
 * errors, and the request to cancel a Google grant the site no longer uses
 * (ALP-1172). Like those, the cancel request goes to the provider's fixed
 * address over HTTPS, with a timeout, and neither logs nor returns the
 * provider's own words.
 */

/** An administrator waits on this one, and what it follows is already done, so it gets less. */
const GOOGLE_REVOKE_TIMEOUT_MS = 5_000;

/** The redirect URI the club registers and the sign-in sends, or null while no public address is configured (`mailboxRedirectUri`). */
export function bounceMailboxRedirectUri(): string | null {
  return mailboxRedirectUri(BOUNCE_MAILBOX_OAUTH_CALLBACK_PATH);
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
  return mailboxAuthorizationUrl(app, { ...params, scopes: BOUNCE_MAILBOX_OAUTH_SCOPES[app.provider] });
}

/** A sign-in that did not finish, as one of the screen's fixed reasons. */
export class BounceMailboxSignInFailure extends Error {
  constructor(readonly reason: BounceMailboxSignInError) {
    super(`The bounce mailbox sign-in did not finish: ${reason}`);
    this.name = "BounceMailboxSignInFailure";
  }
}

export class BounceMailboxRefreshFailure extends Error {
  constructor(readonly kind: MailboxRefreshFailureKind) {
    super(`The bounce mailbox access token could not be refreshed: ${kind}`);
    this.name = "BounceMailboxRefreshFailure";
  }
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
  const result = await exchangeMailboxCode(app, params, fetchImpl);
  if (result.ok) return { refreshToken: result.refreshToken, address: result.address };
  // Google's own reason says to remove the access there: it was given all the same.
  throw new BounceMailboxSignInFailure(
    result.reason === "no-address" && app.provider === "GOOGLE" ? "no-address-google" : result.reason,
  );
}

/**
 * A short-lived access token for one read of the mailbox, and the refresh
 * token that replaces the stored one, if the provider gave one. Throws
 * `BounceMailboxRefreshFailure`.
 */
export async function refreshBounceMailboxAccessToken(
  app: BounceMailboxOAuthApp & { clientSecret: string; refreshToken: string },
  fetchImpl: ProviderFetch = fetch,
): Promise<{ accessToken: string; rotatedRefreshToken: string | null }> {
  const result = await refreshMailboxAccessToken(app, BOUNCE_MAILBOX_OAUTH_SCOPES[app.provider], fetchImpl);
  if (!result.ok) throw new BounceMailboxRefreshFailure(result.kind);
  // One read uses the token at once, so how long it lasts is not passed on.
  return { accessToken: result.accessToken, rotatedRefreshToken: result.rotatedRefreshToken };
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

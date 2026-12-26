import type { BounceMailboxSignIn } from "@prisma/client";

import { RECENT_AUTH_WINDOW_MS } from "@/lib/recent-auth";
import { BOUNCE_MAILBOX_DEFAULTS, BOUNCE_MAILBOX_LIMITS, type BounceMailboxTlsMode } from "./bounce-mailbox-settings-shared";

/**
 * #5518: SIGNING IN TO A GOOGLE OR MICROSOFT BOUNCE MAILBOX, as the admin
 * screen and the server both read it. Server-free, so the screen can import
 * it.
 *
 * Google Workspace or Gmail and Microsoft 365 or Outlook do not let an outside
 * app read a mailbox with the account's password, so the club signs in with
 * OAuth through its OWN app registration (a Google Cloud OAuth client, or a
 * Microsoft Entra app registration), whose client id and secret it enters
 * here. No app is shared between clubs (`INV-CONFIG-001`). The job then reads
 * the provider's own IMAP server over TLS, signing in with a short-lived
 * access token (SASL XOAUTH2). What each provider documents:
 *
 * - Google: "The scope for IMAP, POP, and SMTP access is
 *   `https://mail.google.com/`" (developers.google.com/workspace/gmail/imap/xoauth2-protocol);
 *   the narrower Gmail API scopes do not open a mailbox over IMAP.
 * - Microsoft: the delegated scope `https://outlook.office.com/IMAP.AccessAsUser.All`
 *   with `offline_access` for a refresh token, for Microsoft 365 and
 *   Outlook.com alike (learn.microsoft.com, "Authenticate an IMAP, POP or SMTP
 *   connection using OAuth").
 *
 * `openid email` (and `profile` for Microsoft, whose work accounts may carry
 * the address only as `preferred_username`) name the account that signed in,
 * which is the mailbox the job reads.
 */

/** How the job signs in: the schema's enum, so the two cannot drift. */
export type BounceMailboxSignInMethod = BounceMailboxSignIn;
export type BounceMailboxOAuthProvider = Exclude<BounceMailboxSignIn, "PASSWORD">;

/** How the screen names each provider, in the issue's words. */
export const BOUNCE_MAILBOX_PROVIDER_LABEL: Readonly<Record<BounceMailboxOAuthProvider, string>> = {
  GOOGLE: "Google Workspace or Gmail",
  MICROSOFT: "Microsoft 365 or Outlook",
};

/** Each provider's IMAP server. Fixed: the club names the account, never the server. */
export const BOUNCE_MAILBOX_OAUTH_IMAP: Readonly<
  Record<BounceMailboxOAuthProvider, { host: string; port: number; tls: BounceMailboxTlsMode }>
> = {
  GOOGLE: { host: "imap.gmail.com", port: 993, tls: "IMPLICIT" },
  MICROSOFT: { host: "outlook.office365.com", port: 993, tls: "IMPLICIT" },
};

/**
 * Every OAuth provider, for the route's validation and the checks below:
 * the keys of the server map, which the type makes name every provider the
 * schema's enum has, so a new one cannot be left out of this list.
 */
export const BOUNCE_MAILBOX_OAUTH_PROVIDERS = Object.keys(BOUNCE_MAILBOX_OAUTH_IMAP) as [
  BounceMailboxOAuthProvider,
  ...BounceMailboxOAuthProvider[],
];

export function isBounceMailboxOAuthProvider(value: unknown): value is BounceMailboxOAuthProvider {
  return BOUNCE_MAILBOX_OAUTH_PROVIDERS.some((provider) => provider === value);
}

/** The scopes each sign-in asks for: reading the mailbox over IMAP, staying signed in, and the account's address. */
export const BOUNCE_MAILBOX_OAUTH_SCOPES: Readonly<Record<BounceMailboxOAuthProvider, readonly string[]>> = {
  GOOGLE: ["https://mail.google.com/", "openid", "email"],
  MICROSOFT: ["https://outlook.office.com/IMAP.AccessAsUser.All", "offline_access", "openid", "email", "profile"],
};

/**
 * The Microsoft directory a sign-in goes through when the club names none:
 * `common` admits a work account and a personal Outlook.com one. An app
 * registered for one organisation only needs that organisation's tenant id
 * or domain instead.
 */
export const BOUNCE_MAILBOX_MICROSOFT_DEFAULT_TENANT = "common";

/** The sign-in's routes: the start, and beneath it the callback, which is also all the state cookie is sent to. */
export const BOUNCE_MAILBOX_SIGN_IN_PATH = "/api/admin/email-bounce-mailbox/sign-in";
/** Where the provider sends the browser back to, under the app's public address. */
export const BOUNCE_MAILBOX_OAUTH_CALLBACK_PATH = `${BOUNCE_MAILBOX_SIGN_IN_PATH}/callback`;

/**
 * Why a sign-in cannot start while no public address is configured: there is
 * no redirect address to register or send. The start route answers it and
 * the card shows it in place of the address.
 */
export const BOUNCE_MAILBOX_NO_REDIRECT_URI_ERROR =
  "This site's public address (NEXTAUTH_URL) is not set, so a sign-in cannot start. Ask whoever runs the site to set it.";

export const BOUNCE_MAILBOX_OAUTH_LIMITS = {
  clientIdMaxLength: 255,
  tenantMaxLength: 100,
  clientSecretMaxLength: 1024,
} as const;

/** The fields an administrator enters to sign in; the secret is never read back. */
export type BounceMailboxOAuthDraft = {
  provider: BounceMailboxOAuthProvider;
  clientId: string;
  /** Microsoft only; null means `common`. */
  tenant: string | null;
  folder: string;
};

// A client id is printable ASCII with no spaces: Google's ends in
// `.apps.googleusercontent.com`, Microsoft's is a GUID.
const CLIENT_ID = /^[\x21-\x7e]+$/;
// A tenant is a GUID, a domain name, or one of Microsoft's named audiences;
// it becomes a path segment of the sign-in address, so nothing else passes.
const TENANT = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+|common|organizations|consumers)$/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

export type BounceMailboxOAuthValidation =
  | { ok: true; value: BounceMailboxOAuthDraft }
  | { ok: false; reason: string };

/** The sign-in draft as it will be used, or the reason it cannot be. */
export function validateBounceMailboxOAuthDraft(draft: {
  provider: BounceMailboxOAuthProvider;
  clientId: string;
  tenant?: string | null;
  folder?: string | null;
}): BounceMailboxOAuthValidation {
  const clientId = draft.clientId.trim();
  if (!clientId || clientId.length > BOUNCE_MAILBOX_OAUTH_LIMITS.clientIdMaxLength || !CLIENT_ID.test(clientId)) {
    return { ok: false, reason: "Enter the client id of your app registration, without spaces." };
  }
  let tenant: string | null = null;
  if (draft.provider === "MICROSOFT") {
    const entered = (draft.tenant ?? "").trim().toLowerCase();
    if (entered) {
      if (entered.length > BOUNCE_MAILBOX_OAUTH_LIMITS.tenantMaxLength || !TENANT.test(entered)) {
        return {
          ok: false,
          reason: "Enter the directory (tenant) id, or your organisation's domain such as example.onmicrosoft.com, or leave it empty.",
        };
      }
      tenant = entered;
    }
  }
  const folder = (draft.folder ?? "").trim() || BOUNCE_MAILBOX_DEFAULTS.folder;
  if (folder.length > BOUNCE_MAILBOX_LIMITS.folderMaxLength || CONTROL_CHARACTER.test(folder)) {
    return { ok: false, reason: "Enter the folder bounces arrive in, usually INBOX." };
  }
  return { ok: true, value: { provider: draft.provider, clientId, tenant, folder } };
}

/**
 * Whether `draft` names the app already connected (#5518): the same provider,
 * client id and Microsoft directory once each is read as a sign-in would use
 * it. Decides both whether the server may reuse the stored client secret and
 * whether the screen offers to keep it, so the two cannot disagree.
 */
export function isSameBounceMailboxApp(
  connected: {
    signIn: BounceMailboxSignInMethod | null | undefined;
    clientId: string | null | undefined;
    tenant: string | null | undefined;
  },
  draft: { provider: BounceMailboxOAuthProvider; clientId: string; tenant?: string | null },
): boolean {
  const entered = validateBounceMailboxOAuthDraft({ provider: draft.provider, clientId: draft.clientId, tenant: draft.tenant });
  return (
    entered.ok &&
    connected.signIn === entered.value.provider &&
    connected.clientId === entered.value.clientId &&
    (connected.tenant ?? null) === entered.value.tenant
  );
}

/** The reason a client secret cannot be stored, or null. Never trimmed. */
export function bounceMailboxClientSecretProblem(secret: string): string | null {
  if (!secret) return "Enter the client secret of your app registration.";
  if (secret.length > BOUNCE_MAILBOX_OAUTH_LIMITS.clientSecretMaxLength || CONTROL_CHARACTER.test(secret)) {
    return "That client secret cannot be used: copy it again from your app registration.";
  }
  return null;
}

/** Where a person removes an app's access to their own Google account. */
const GOOGLE_APP_ACCESS_PAGE = "myaccount.google.com/permissions";

const NO_ADDRESS = "The provider did not say which mailbox signed in. Check the app registration asks for the account's email address.";
const CHANGED = "Someone else changed the bounce mailbox at the same time.";

/**
 * Shown beside a sign-in's own message when Google had already given it
 * access and it was then not saved (ALP-1172, `leavesGoogleAccess`): the site
 * holds no token to cancel that with. Google cancels a grant for every site
 * and sign-in that uses it, hence the conditions.
 */
export const UNSAVED_GOOGLE_ACCESS = `Google still allows the access you just gave. If you will not sign in with that Google account again, no other site uses that access and this card does not show that mailbox, remove your club's app from the account at ${GOOGLE_APP_ACCESS_PAGE}.`;

/**
 * Why a sign-in did not finish, as the callback tells the screen. A closed
 * list: the screen shows its own sentence for each and never text from the
 * address bar, which anyone can write.
 */
export const BOUNCE_MAILBOX_SIGN_IN_ERRORS = {
  // A sign-in lasts only as long as the confirmation that started it (#5518).
  "not-started": `That sign-in was not started from this page, or it was not finished within ${RECENT_AUTH_WINDOW_MS / 60_000} minutes of confirming it's you. Start it again.`,
  "cancelled": "The sign-in was cancelled or refused at the provider. Nothing was changed.",
  "confirm-again": "Your own sign-in to this site needs confirming again. Start the connection again.",
  "token-refused":
    "The provider would not finish the sign-in. Check the client id, client secret and redirect address in your app registration.",
  "unreachable": "The provider could not be reached. Try again in a few minutes.",
  "no-address": NO_ADDRESS,
  "no-address-google": NO_ADDRESS,
  "no-refresh-token":
    "The provider did not grant lasting access. If no other site uses that access, remove this app's access from the account, then sign in again.",
  "changed": `${CHANGED} Reload the page and try again.`,
  // Lost after Google had given access; "changed" alone is a loss before that, or at Microsoft.
  // It does not say to reload: that would take UNSAVED_GOOGLE_ACCESS off the page.
  "changed-google": `${CHANGED} Try again.`,
  // The same sign-in returned twice (a reload while the first was connecting): the first one carries on.
  "in-progress": "This sign-in is already finishing. Reload the page to see the result.",
  "not-allowed": "Only a Full Admin can connect the bounce mailbox.",
} as const;

export type BounceMailboxSignInError = keyof typeof BOUNCE_MAILBOX_SIGN_IN_ERRORS;

export function isBounceMailboxSignInError(value: unknown): value is BounceMailboxSignInError {
  return typeof value === "string" && Object.hasOwn(BOUNCE_MAILBOX_SIGN_IN_ERRORS, value);
}

/** Whether Google goes on allowing the access given to a sign-in that ended this way, so UNSAVED_GOOGLE_ACCESS is shown too. */
export function leavesGoogleAccess(error: BounceMailboxSignInError): boolean {
  return error === "no-address-google" || error === "changed-google";
}

/** The audit entry that names the account an administrator must remove access from; the instruction below quotes it. */
export const GOOGLE_ACCESS_NOT_CONFIRMED_SUMMARY = "Could not confirm the bounce mailbox's earlier access is cancelled at Google";

/**
 * What became of the Google access a mailbox had before it was turned off or
 * changed (ALP-1172), in the screen's words. A closed list, for the same
 * reason. "not-confirmed" always asks the administrator to act: it covers a
 * refusal, no answer, and a saved access that could not be read. The card may
 * by then show another account, a second change may have followed, and the
 * callback puts no address in the page's own, so the instruction names the
 * audit entry that says which account to look in.
 */
export const BOUNCE_MAILBOX_GOOGLE_ACCESS = {
  "cancelled": "Google confirmed that this site's earlier access to the mailbox is cancelled.",
  "not-confirmed":
    `Google did not confirm that this site's earlier access to a mailbox is cancelled. Remove it yourself: find “${GOOGLE_ACCESS_NOT_CONFIRMED_SUMMARY}” in the audit log, sign in to the Google account it names, go to ${GOOGLE_APP_ACCESS_PAGE} and remove your club's app if it is listed. Leave it if another site uses that access, or if this card shows a Google sign-in with that account. If there is a second new entry, do the same for its account.`,
  // A copy of the live site's data holds the live site's access, so only the declared live site asks (`INV-CONFIG-003`).
  // Also the answer on a live site that is undeclared or could not read which installation it is, where someone must act.
  "not-live-site":
    `Google was not asked to cancel the earlier access, because this site is not confirmed as your club's live site, and cancelling could stop the live site reading the mailbox. If no other site uses that access and this card does not show a Google sign-in with that account, remove your club's app from the account at ${GOOGLE_APP_ACCESS_PAGE}. The audit log names the account.`,
  // Google cancels per account and Cloud project, so where both share a project the old one takes the new with it.
  // It may stand beside a later "cancelled", so it says which change it is about.
  "kept-same-account":
    `Signing in again did not cancel this Google account's earlier access, because that could cancel the new sign-in too. If you changed to an app in a different Google Cloud project and no other site uses that access, remove the old app at ${GOOGLE_APP_ACCESS_PAGE}.`,
} as const;

export type BounceMailboxGoogleAccess = keyof typeof BOUNCE_MAILBOX_GOOGLE_ACCESS;

export function isBounceMailboxGoogleAccess(value: unknown): value is BounceMailboxGoogleAccess {
  return typeof value === "string" && Object.hasOwn(BOUNCE_MAILBOX_GOOGLE_ACCESS, value);
}

/** Whether an answer may leave access at Google that someone must remove by hand, so the card shows it as an alert. */
export function mayNeedRemovalAtGoogle(access: BounceMailboxGoogleAccess): boolean {
  return access === "not-confirmed" || access === "not-live-site";
}

/** Whether an answer says what to do at Google, so it stays on the card until dismissed. "kept-same-account" rarely applies, so it is no alert. */
export function staysUntilDismissed(access: BounceMailboxGoogleAccess): boolean {
  return mayNeedRemovalAtGoogle(access) || access === "kept-same-account";
}

/** The query parameters the callback adds to the deliverability page. */
export const BOUNCE_MAILBOX_SIGN_IN_QUERY = {
  connected: "bounceMailboxConnected",
  error: "bounceMailboxError",
  googleAccess: "bounceMailboxGoogleAccess",
} as const;

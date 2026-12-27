import type { BounceMailboxCheckOutcome } from "@prisma/client";

import { adminMenuPath } from "@/lib/admin-menu-path";
import type { DeliveryBlockReason } from "@/lib/environment-delivery-policy";
import type { IntegrationCredentialNamespace } from "@/lib/integration-credential-namespaces";
import { isBlockedDestinationHost, normaliseDestinationHost } from "@/lib/private-destination-hosts";
import type { BounceMailboxSignInMethod } from "./bounce-mailbox-oauth-shared";

/**
 * #5517: THE BOUNCE MAILBOX'S SETTINGS, as the admin screen and its route both
 * read them: the field limits, the defaults a new setup starts from, and the
 * one validation both sides run. Server-free, so the screen can import it.
 *
 * The mailbox is the club's to name (`INV-CONFIG-001`): its server, user name
 * and folder are stored in `BounceMailboxSettings`, its password in the
 * encrypted credential store under `BOUNCE_MAILBOX_PROVIDER`. No mailbox is
 * the default, and then the job reads nothing.
 */

export const BOUNCE_MAILBOX_PROVIDER = "bounce-mailbox" satisfies IntegrationCredentialNamespace;
export const BOUNCE_MAILBOX_PASSWORD_KEY = "password";
/** #5518: a Google or Microsoft mailbox's OAuth client secret and refresh token, written and removed together. */
export const BOUNCE_MAILBOX_CLIENT_SECRET_KEY = "oauth-client-secret";
export const BOUNCE_MAILBOX_REFRESH_TOKEN_KEY = "oauth-refresh-token";
/** #5518: a sign-in started and not yet finished: the app, its secret, the state and PKCE verifier, who and until when. */
export const BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY = "oauth-pending-sign-in";
/** Every key a Google or Microsoft sign-in stores, finished or not, so a password mailbox keeps none of them. */
export const BOUNCE_MAILBOX_OAUTH_CREDENTIAL_KEYS = [
  BOUNCE_MAILBOX_CLIENT_SECRET_KEY,
  BOUNCE_MAILBOX_REFRESH_TOKEN_KEY,
  BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY,
] as const;
/** Every key the bounce mailbox stores, so a turn-off removes them all. */
export const BOUNCE_MAILBOX_CREDENTIAL_KEYS = [BOUNCE_MAILBOX_PASSWORD_KEY, ...BOUNCE_MAILBOX_OAUTH_CREDENTIAL_KEYS] as const;
export const BOUNCE_MAILBOX_SETTINGS_ID = "default";

export type BounceMailboxTlsMode = "IMPLICIT" | "STARTTLS";

/** IMAP's standard port for each mode: what the form offers, and what its labels say. */
export const BOUNCE_MAILBOX_STANDARD_PORT: Readonly<Record<BounceMailboxTlsMode, number>> = {
  IMPLICIT: 993,
  STARTTLS: 143,
};

export const BOUNCE_MAILBOX_TLS_LABEL: Readonly<Record<BounceMailboxTlsMode, string>> = {
  IMPLICIT: `TLS (usually port ${BOUNCE_MAILBOX_STANDARD_PORT.IMPLICIT})`,
  STARTTLS: `STARTTLS (usually port ${BOUNCE_MAILBOX_STANDARD_PORT.STARTTLS})`,
};

export const BOUNCE_MAILBOX_LIMITS = {
  hostMaxLength: 253,
  usernameMaxLength: 320,
  folderMaxLength: 200,
} as const;

/** The fields an administrator edits; the password is separate because it is never read back. */
export type BounceMailboxDraft = {
  host: string;
  port: number;
  tls: BounceMailboxTlsMode;
  username: string;
  folder: string;
};

/** Whether a stored secret can be used: saved, never saved, or saved under a key that changed. */
export type BounceMailboxSecretState = "set" | "not-set" | "needs-reentry";

/** How the card and the audit log word a site that has not been confirmed as the live one, whatever it held back. */
export const NOT_THE_LIVE_SITE = "this site is not confirmed as the club's live site";

/** ALP-1181: why this site does not read the mailbox (`INV-INT-057`): it is a copy, or it cannot tell what it is. */
export type BounceMailboxNotReadReason = "copy" | DeliveryBlockReason;

const DECLARE_THIS_SITE =
  "If this is the live site, ask whoever runs it to set APP_ENVIRONMENT_ROLE=production and restart it. If it is a copy, set it to non-production.";

/** The card's words for each reason, and the failed run's: what is not happening, why, and what to do. */
export const BOUNCE_MAILBOX_NOT_READ: Readonly<Record<BounceMailboxNotReadReason, string>> = {
  copy:
    `This site does not read the mailbox, because it is set as a copy, not the club's live site. Reading it here would mark the live site's bounce reports as read. Nothing needs doing on a copy. Any last check shown here may be the live site's, from before this copy was made. If this is the live site, ask a Full Admin to open ${adminMenuPath("environment")}, which says what makes it a copy.`,
  declaration_missing:
    `Bounces are not being read, because ${NOT_THE_LIVE_SITE}: APP_ENVIRONMENT_ROLE is not set. ${DECLARE_THIS_SITE}`,
  declaration_invalid:
    `Bounces are not being read, because ${NOT_THE_LIVE_SITE}: APP_ENVIRONMENT_ROLE is set to something other than production or non-production. ${DECLARE_THIS_SITE}`,
  // The declaration may be right already, so this does not send anyone to change it.
  override_unreadable:
    `Bounces are not being read, because ${NOT_THE_LIVE_SITE}: it could not read its own safety setting from the database. It tries again every 30 minutes. If this message stays, ask whoever runs the site to check the database and that every migration has been applied.`,
};

/** What the admin route answers and the screen shows; never the password, client secret or token. */
export type BounceMailboxStatus = {
  settings: BounceMailboxDraft | null;
  /** #5518: how the job signs in. For GOOGLE and MICROSOFT, `settings` holds the provider's server and the account that signed in. */
  signIn: BounceMailboxSignInMethod;
  password: BounceMailboxSecretState;
  /** #5518: the club's OAuth app and whether its access is stored, or null for a password mailbox. */
  oauth: { clientId: string | null; tenant: string | null; access: BounceMailboxSecretState } | null;
  /**
   * #5518: the address to register in a Google or Microsoft app as its
   * redirect URI, under this site's public address; null while no public
   * address is configured, when a sign-in cannot start.
   */
  oauthRedirectUri: string | null;
  /**
   * #5518 review: a sign-in was started and not finished, by anyone, so its
   * client secret is still stored. Only this flag: nothing about the sign-in
   * itself. The card offers to remove it even with no mailbox named.
   */
  pendingSignIn: boolean;
  lastCheckedAt: string | null;
  lastCheckOutcome: BounceMailboxCheckOutcome | null;
  lastBouncesApplied: number | null;
  /** Messages read in this mailbox that were not bounce reports. Only the number is kept. */
  nonBounceMessagesSeen: number;
  /** ALP-1181: why this site does not read the mailbox, asked afresh with each status; null on the club's live site. */
  notReadBecause: BounceMailboxNotReadReason | null;
};

/** Where a new setup starts: IMAP over TLS on its standard port, reading the inbox. */
export const BOUNCE_MAILBOX_DEFAULTS: Omit<BounceMailboxDraft, "host" | "username"> = {
  port: BOUNCE_MAILBOX_STANDARD_PORT.IMPLICIT,
  tls: "IMPLICIT",
  folder: "INBOX",
};

export type BounceMailboxValidation =
  | { ok: true; value: BounceMailboxDraft }
  | { ok: false; reason: string };

// One DNS name (labels of letters, digits and inner hyphens) or an IPv4 literal.
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

/**
 * The draft as it will be stored, or the reason it cannot be. The server must
 * be a public name or address: the password is sent to it, and the job must
 * not be pointed at this machine or the club's private network.
 */
export function validateBounceMailboxDraft(draft: BounceMailboxDraft): BounceMailboxValidation {
  const host = normaliseDestinationHost(draft.host.trim());
  if (!host) return { ok: false, reason: "Enter the mail server's name, such as mail.example.org." };
  if (host.length > BOUNCE_MAILBOX_LIMITS.hostMaxLength || !HOST_NAME.test(host)) {
    return { ok: false, reason: "Enter the mail server as a name, such as mail.example.org, without a scheme, port or path." };
  }
  if (isBlockedDestinationHost(host)) {
    return { ok: false, reason: "The mail server must be a public server, not this machine or a private network address." };
  }
  if (!Number.isInteger(draft.port) || draft.port < 1 || draft.port > 65_535) {
    return { ok: false, reason: "Enter a port between 1 and 65535." };
  }
  const username = draft.username.trim();
  if (!username || username.length > BOUNCE_MAILBOX_LIMITS.usernameMaxLength || CONTROL_CHARACTER.test(username)) {
    return { ok: false, reason: "Enter the mailbox's user name, usually its email address." };
  }
  const folder = draft.folder.trim() || BOUNCE_MAILBOX_DEFAULTS.folder;
  if (folder.length > BOUNCE_MAILBOX_LIMITS.folderMaxLength || CONTROL_CHARACTER.test(folder)) {
    return { ok: false, reason: "Enter the folder bounces arrive in, usually INBOX." };
  }
  return { ok: true, value: { host, port: draft.port, tls: draft.tls, username, folder } };
}

/**
 * The reason a password cannot be stored, or null. Never trimmed: spaces can
 * be part of it. Its length is the credential store's own limit, which the
 * route applies.
 */
export function bounceMailboxPasswordProblem(password: string): string | null {
  if (!password) return "Enter the mailbox's password.";
  if (CONTROL_CHARACTER.test(password)) return "That password cannot be used: it contains a line break or another control character.";
  return null;
}

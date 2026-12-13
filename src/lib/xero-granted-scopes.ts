/**
 * Which OAuth scopes the club's Xero connection was actually granted (#4997).
 *
 * Adding a scope to the app's request (`xero-config.ts`) changes nothing for
 * a connection made before: its tokens keep the grant they were consented
 * with, through every refresh, until Xero is reconnected. A write that needs
 * the new scope then fails with Xero's 401 `insufficient_scope`. This reads
 * the grant so the setup screen can say "reconnect" first, and so a switch
 * that needs a scope (the Stripe fee and payout poster, #4997 PR 2) can
 * refuse to turn on without it.
 *
 * Xero's access token is expected to be a JWT whose `scope` claim lists the
 * grant (unconfirmed until the owner's sandbox capture, docs/TESTING.md). The
 * claim is read, not verified: the token is the one the app itself stored
 * from Xero, and the answer only decides what the app warns about or
 * refuses. A token that cannot be read that way is "unknown", never
 * "granted". The token is never logged, returned or stored by this module.
 */
import { adminMenuPath } from "@/lib/admin-menu-path";
import { XERO_REQUIRED_ACCOUNTING_OAUTH_SCOPES } from "@/lib/xero-config";
import { loadXeroTokens } from "@/lib/xero-token-store";

/** The scopes listed in a Xero access token's `scope` claim, or null when the token does not carry one. */
export function xeroAccessTokenScopes(accessToken: string): ReadonlySet<string> | null {
  const [, payload] = accessToken.split(".");
  if (!payload) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const scope = claims !== null && typeof claims === "object" ? (claims as { scope?: unknown }).scope : undefined;
    // Xero sends a list; a space-separated string is the OAuth form, read the same way.
    const listed = Array.isArray(scope) ? scope : typeof scope === "string" ? scope.split(" ") : null;
    if (!listed?.every((entry): entry is string => typeof entry === "string")) return null;
    return new Set(listed.filter((entry) => entry !== ""));
  } catch {
    return null;
  }
}

export type XeroScopeGrant =
  | { state: "granted" }
  | { state: "missing"; missing: string[] }
  /** Connected, but the grant could not be read; nothing is claimed either way. */
  | { state: "unknown" }
  | { state: "not-connected" };

/** Whether the stored connection was granted every scope in `required`. */
export async function readXeroScopeGrant(required: readonly string[]): Promise<XeroScopeGrant> {
  let accessToken: string;
  try {
    const tokens = await loadXeroTokens();
    if (!tokens) return { state: "not-connected" };
    accessToken = tokens.accessToken;
  } catch {
    // Unreadable tokens are reported by the connection check as "reconnect".
    return { state: "unknown" };
  }
  const granted = xeroAccessTokenScopes(accessToken);
  if (!granted) return { state: "unknown" };
  const missing = required.filter((scope) => !granted.has(scope));
  return missing.length === 0 ? { state: "granted" } : { state: "missing", missing };
}

/**
 * The accounting scopes the app asks for that the connection lacks; empty
 * when none are, or when the grant cannot be read. Never throws.
 */
export async function missingXeroAccountingScopes(): Promise<string[]> {
  const grant = await readXeroScopeGrant(XERO_REQUIRED_ACCOUNTING_OAUTH_SCOPES).catch(() => null);
  return grant?.state === "missing" ? grant.missing : [];
}

/** The setup step's reconnect message for scopes the connection lacks, or null when none are missing. */
export function xeroReconnectForScopesMessage(missing: readonly string[]): string | null {
  if (missing.length === 0) return null;
  const them = missing.length === 1 ? "it" : "them";
  return `Reconnect Xero: this connection was made before the app asked for ${missing.join(", ")}, so Xero refuses what needs ${them}. Add ${them} to the Xero app's allowed scopes first, then reconnect from the in-app setup (${adminMenuPath("xero-setup")}).`;
}

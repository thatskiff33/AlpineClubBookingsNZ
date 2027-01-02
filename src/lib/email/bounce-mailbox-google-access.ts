import "server-only";

import type { BounceMailboxSettings, Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { readIntegrationCredentialRow } from "@/lib/integration-credentials";
import logger from "@/lib/logger";
import { whyNotTheLiveSite } from "./bounce-mailbox-live-site";
import { revokeGoogleGrant } from "./bounce-mailbox-oauth";
import { GOOGLE_ACCESS_NOT_CONFIRMED_SUMMARY } from "./bounce-mailbox-oauth-shared";
import {
  BOUNCE_MAILBOX_PROVIDER,
  BOUNCE_MAILBOX_REFRESH_TOKEN_KEY,
  BOUNCE_MAILBOX_SETTINGS_ID,
  NOT_THE_LIVE_SITE,
} from "./bounce-mailbox-settings-shared";
import type { ProviderFetch } from "./mailbox-oauth";

/**
 * ALP-1172: CANCELLING A GOOGLE GRANT THE SITE NO LONGER USES
 * (`INV-INT-056`). Deleting the stored refresh token does not end the grant:
 * a copy in an old database backup, with its key, would go on working. So
 * each writer that drops or replaces a Google sign-in (a turn-off, a password
 * save, a finished sign-in to another mailbox) does this in two steps:
 *
 * 1. In its own transaction, under the settings row's lock and before it
 *    removes the secrets, `readStoredGoogleGrant` takes the token out.
 * 2. After that transaction has committed, `cancelGoogleGrant` asks Google,
 *    with no lock held. The stored token is already gone, so nothing Google
 *    does or fails to do can bring it back or undo the change.
 *
 * Only the club's declared live site asks (`INV-CONFIG-003`). A copy restored
 * from the live database holds the live site's own grant, and Google cancels a
 * grant for every site that uses it.
 *
 * The token stays in this process's memory between the two, and goes nowhere
 * but the body of the one request.
 */

export type StoredGoogleGrant = {
  /** The mailbox it reads: which Google account to look in, for a person. */
  address: string | null;
  /** Null when the stored token is missing or can no longer be decrypted. */
  refreshToken: string | null;
};

/**
 * Said in the change's own audit row, which commits before `cancelGoogleGrant`
 * runs and writes a row of its own. It names the account, so an administrator
 * can still find it when that second row was never written.
 */
export function googleAccessCancelNext(grant: StoredGoogleGrant): string {
  return `earlier Google sign-in to ${grant.address ?? "an unknown mailbox"} removed, what became of its access at Google is recorded next`;
}

/**
 * The Google grant `row` names, or null when it names none (no mailbox, a
 * password or a Microsoft one). The caller holds the row's lock, so of two
 * turn-offs at once only the first finds one. The job's own token refresh
 * takes no such lock and could still replace the token before the caller
 * deletes it; cancelling either token cancels the whole grant.
 */
export async function readStoredGoogleGrant(
  tx: Prisma.TransactionClient,
  row: Pick<BounceMailboxSettings, "signIn" | "username"> | null,
): Promise<StoredGoogleGrant | null> {
  if (row?.signIn !== "GOOGLE") return null;
  const stored = await readIntegrationCredentialRow(tx, BOUNCE_MAILBOX_PROVIDER, BOUNCE_MAILBOX_REFRESH_TOKEN_KEY);
  return { address: row.username, refreshToken: stored.status === "configured" ? stored.value : null };
}

/** What each result writes in the audit log. */
const AUDITED = {
  "cancelled": {
    severity: "info",
    outcome: "success",
    summary: "Cancelled the bounce mailbox's earlier access at Google",
  },
  "not-confirmed": { severity: "important", outcome: "failure", summary: GOOGLE_ACCESS_NOT_CONFIRMED_SUMMARY },
  "not-live-site": {
    severity: "important",
    outcome: "blocked",
    summary: "Did not ask Google to cancel the bounce mailbox's earlier access",
  },
} as const;

/** The result, and the reason the audit row gives for it. */
async function askGoogle(
  { refreshToken }: StoredGoogleGrant,
  fetchImpl?: ProviderFetch,
): Promise<{ access: keyof typeof AUDITED; reason: string }> {
  // Asked first, so a copy that cannot read the token does not send anyone to Google to remove the live site's access.
  if ((await whyNotTheLiveSite()) !== null) {
    return { access: "not-live-site", reason: `not asked: ${NOT_THE_LIVE_SITE}` };
  }
  if (refreshToken === null) return { access: "not-confirmed", reason: "not asked: the saved access could not be read" };
  return (await revokeGoogleGrant(refreshToken, fetchImpl))
    ? { access: "cancelled", reason: "Google confirmed" }
    : { access: "not-confirmed", reason: "Google did not confirm" };
}

/**
 * On the live site, ask Google to cancel a grant whose stored token is already
 * deleted, and record whether it confirmed. Never throws: the change it
 * follows has committed, and must not be reported as failed.
 */
export async function cancelGoogleGrant(params: {
  grant: StoredGoogleGrant;
  memberId: string;
  fetchImpl?: ProviderFetch;
}): Promise<keyof typeof AUDITED> {
  const { grant, memberId } = params;
  const { access, reason } = await askGoogle(grant, params.fetchImpl);
  const { severity, outcome, summary } = AUDITED[access];
  await createAuditLog({
    action: "email.bounce_mailbox.google_access_cancel",
    category: "admin",
    severity,
    outcome,
    memberId,
    actorMemberId: memberId,
    entityType: "BounceMailboxSettings",
    entityId: BOUNCE_MAILBOX_SETTINGS_ID,
    summary,
    details: `mailbox ${grant.address ?? "unknown"}; ${reason}`,
  }).catch((err: unknown) => {
    logger.error({ err, access }, "Failed to record what became of a bounce mailbox's access at Google (ALP-1172)");
  });
  return access;
}

import "server-only";

import type { BounceMailboxSettings, Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { readIntegrationCredentialRow } from "@/lib/integration-credentials";
import logger from "@/lib/logger";
import { revokeGoogleGrant, type ProviderFetch } from "./bounce-mailbox-oauth";
import type { BounceMailboxGoogleAccess } from "./bounce-mailbox-oauth-shared";
import {
  BOUNCE_MAILBOX_PROVIDER,
  BOUNCE_MAILBOX_REFRESH_TOKEN_KEY,
  BOUNCE_MAILBOX_SETTINGS_ID,
} from "./bounce-mailbox-settings-shared";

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
 * The token stays in this process's memory between the two, and goes nowhere
 * but the body of the one request.
 */

/** Said in the change's own audit row, which commits before Google is asked; `cancelGoogleGrant` writes the answer. */
export const GOOGLE_ACCESS_CANCEL_NEXT = "earlier Google sign-in removed, asking Google to cancel its access next";

export type StoredGoogleGrant = {
  /** The mailbox it reads: which Google account to look in, for a person. */
  address: string | null;
  /** Null when the stored token is missing or can no longer be decrypted. */
  refreshToken: string | null;
};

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

/**
 * Ask Google to cancel a grant whose stored token is already deleted, and
 * record whether it confirmed. Never throws: the change it follows has
 * committed, and must not be reported as failed.
 */
export async function cancelGoogleGrant(params: {
  grant: StoredGoogleGrant;
  memberId: string;
  fetchImpl?: ProviderFetch;
}): Promise<BounceMailboxGoogleAccess> {
  const { grant, memberId } = params;
  const confirmed = grant.refreshToken !== null && (await revokeGoogleGrant(grant.refreshToken, params.fetchImpl));
  const result = confirmed
    ? "Google confirmed"
    : grant.refreshToken === null
      ? "not asked: the saved access could not be read"
      : "Google did not confirm";
  await createAuditLog({
    action: "email.bounce_mailbox.google_access_cancel",
    category: "admin",
    severity: confirmed ? "info" : "important",
    outcome: confirmed ? "success" : "failure",
    memberId,
    actorMemberId: memberId,
    entityType: "BounceMailboxSettings",
    entityId: BOUNCE_MAILBOX_SETTINGS_ID,
    summary: confirmed
      ? "Cancelled the bounce mailbox's earlier access at Google"
      : "Could not confirm the bounce mailbox's earlier access is cancelled at Google",
    details: `mailbox ${grant.address ?? "unknown"}; ${result}`,
  }).catch((err: unknown) => {
    logger.error({ err, confirmed }, "Failed to record whether Google cancelled a bounce mailbox's access (ALP-1172)");
  });
  return confirmed ? "cancelled" : "not-confirmed";
}

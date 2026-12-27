import "server-only";

import { unconfirmedRoleReason } from "@/lib/environment-delivery-policy";
import { resolveEnvironmentRole } from "@/lib/environment-role";
import type { BounceMailboxNotReadReason } from "./bounce-mailbox-settings-shared";

/**
 * ALP-1181: WHETHER THIS SITE MAY USE THE BOUNCE MAILBOX (`INV-INT-057`), null
 * when it may, else why not. A site restored from the live database with the
 * live key holds the live site's mailbox and its sign-in, so only a confirmed
 * live site may read the mailbox or ask Google to cancel its access. The job,
 * the admin card and the cancelling all ask here, afresh each time.
 *
 * Never throws: a role that could not be read is a reason, not an error.
 */
export async function whyNotTheLiveSite(): Promise<BounceMailboxNotReadReason | null> {
  const resolution = await resolveEnvironmentRole();
  if (resolution.role === "PRODUCTION") return null;
  return resolution.role === "NON_PRODUCTION" ? "copy" : unconfirmedRoleReason(resolution);
}

import "server-only";

import { NextResponse } from "next/server";

import { isFullAdmin } from "@/lib/access-roles";
import { createAuditLog } from "@/lib/audit";
import { BOUNCE_MAILBOX_SETTINGS_ID } from "./bounce-mailbox-settings-shared";

/**
 * The Full Admin half of the bounce mailbox's edit gate, after each route's
 * `support: edit` guard (#5517, #5518): null to go on, or the refusal,
 * recorded. Every write shares it: the password save, the turn-off and both
 * halves of a Google or Microsoft sign-in, since whoever names the mailbox
 * chooses which account's mail the site reads and where its secret goes.
 */
export async function refuseBounceMailboxUnlessFullAdmin(
  user: { id: string } & Parameters<typeof isFullAdmin>[0],
  action: string,
): Promise<NextResponse | null> {
  if (isFullAdmin(user)) return null;
  await createAuditLog({
    action: "email.bounce_mailbox.denied",
    category: "security",
    severity: "important",
    outcome: "failure",
    memberId: user.id,
    actorMemberId: user.id,
    entityType: "BounceMailboxSettings",
    entityId: BOUNCE_MAILBOX_SETTINGS_ID,
    summary: `Refused a non-Full-Admin attempt to ${action} the bounce mailbox`,
  });
  return NextResponse.json({ error: "Full admin access is required to change the bounce mailbox." }, { status: 403 });
}

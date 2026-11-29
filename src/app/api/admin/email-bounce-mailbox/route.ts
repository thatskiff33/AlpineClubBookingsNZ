import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";

import { isFullAdmin } from "@/lib/access-roles";
import { parseJsonRequestBody } from "@/lib/api-json";
import { createAuditLog, getAuditRequestContext } from "@/lib/audit";
import {
  BounceMailboxChangedError,
  BounceMailboxPasswordRequiredError,
  getBounceMailboxStatus,
  saveBounceMailboxSettings,
  turnOffBounceMailbox,
} from "@/lib/email/bounce-mailbox-config";
import {
  BOUNCE_MAILBOX_LIMITS,
  BOUNCE_MAILBOX_SETTINGS_ID,
  bounceMailboxPasswordProblem,
  validateBounceMailboxDraft,
} from "@/lib/email/bounce-mailbox-settings-shared";
import { INTEGRATION_CREDENTIAL_VALUE_MAX_LENGTH } from "@/lib/integration-credentials";
import { requireRecentAuth } from "@/lib/require-recent-auth";
import { requireAdmin } from "@/lib/session-guards";

/**
 * The club's bounce mailbox (#5517, `INV-INT-046`), on Admin → System → Email
 * deliverability.
 *
 * GET    — what is set up and what the last check found; never the password.
 *          Any admin who can see the deliverability page.
 * PUT    — name the mailbox, with its password when it is new or the server
 *          or user name changed. FULL ADMIN, recently signed in.
 * DELETE — stop reading bounces and remove the password. The same gate.
 *
 * WHY FULL ADMIN, as for the video-meeting server: the server named here is
 * where the stored password is sent, so whoever can name it could collect the
 * password, and the mailbox may hold the club's other mail. `support: edit`
 * admits any custom role carrying it.
 */

const bodySchema = z
  .object({
    host: z.string().trim().max(BOUNCE_MAILBOX_LIMITS.hostMaxLength),
    port: z.number().int(),
    tls: z.enum(["IMPLICIT", "STARTTLS"]),
    username: z.string().trim().max(BOUNCE_MAILBOX_LIMITS.usernameMaxLength),
    folder: z.string().trim().max(BOUNCE_MAILBOX_LIMITS.folderMaxLength),
    // Absent or "" keeps the stored password; it is never sent back to fill the box.
    password: z.string().max(INTEGRATION_CREDENTIAL_VALUE_MAX_LENGTH).optional(),
  })
  .strict();

const PERMISSION_VIEW = { area: "support", level: "view" } as const;
const PERMISSION_EDIT = { area: "support", level: "edit" } as const;

/**
 * The Full Admin half of the edit gate PUT and DELETE share, after their
 * `support: edit` guard: null to go on, or the refusal, recorded.
 */
async function refuseUnlessFullAdmin(user: { id: string } & Parameters<typeof isFullAdmin>[0], action: string) {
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

export async function GET() {
  const guard = await requireAdmin({ permission: PERMISSION_VIEW });
  if (!guard.ok) return guard.response;
  return NextResponse.json(await getBounceMailboxStatus());
}

export async function PUT(request: Request) {
  const guard = await requireAdmin({ permission: PERMISSION_EDIT });
  if (!guard.ok) return guard.response;
  const refused = await refuseUnlessFullAdmin(guard.session.user, "change");
  if (refused) return refused;
  const recent = await requireRecentAuth();
  if (!recent.ok) return recent.response;

  const json = await parseJsonRequestBody(request);
  if (!json.ok) return json.response;
  const parsed = bodySchema.safeParse(json.body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request", details: parsed.error.flatten() }, { status: 400 });
  }
  const { password: rawPassword, ...fields } = parsed.data;
  const draft = validateBounceMailboxDraft(fields);
  if (!draft.ok) return NextResponse.json({ error: draft.reason }, { status: 400 });
  const password = rawPassword ? rawPassword : null;
  if (password !== null) {
    const problem = bounceMailboxPasswordProblem(password);
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
  }

  try {
    const saved = await saveBounceMailboxSettings({
      draft: draft.value,
      password,
      actor: { kind: "admin", memberId: guard.session.user.id },
      request: getAuditRequestContext(request),
    });
    return NextResponse.json({ ...(await getBounceMailboxStatus()), readPositionReset: saved.readPositionReset });
  } catch (error) {
    if (error instanceof BounceMailboxPasswordRequiredError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof BounceMailboxChangedError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    throw error;
  }
}

export async function DELETE(request: Request) {
  const guard = await requireAdmin({ permission: PERMISSION_EDIT });
  if (!guard.ok) return guard.response;
  const refused = await refuseUnlessFullAdmin(guard.session.user, "turn off");
  if (refused) return refused;
  const recent = await requireRecentAuth();
  if (!recent.ok) return recent.response;
  await turnOffBounceMailbox({
    actor: { kind: "admin", memberId: guard.session.user.id },
    request: getAuditRequestContext(request),
  });
  return NextResponse.json(await getBounceMailboxStatus());
}

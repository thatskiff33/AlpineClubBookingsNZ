import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";

import { parseJsonRequestBody } from "@/lib/api-json";
import { getAppBaseUrl } from "@/lib/app-url";
import { getAuditRequestContext } from "@/lib/audit";
import { refuseBounceMailboxUnlessFullAdmin } from "@/lib/email/bounce-mailbox-admin-gate";
import {
  BOUNCE_MAILBOX_OAUTH_CALLBACK_PATH,
  BOUNCE_MAILBOX_OAUTH_LIMITS,
  bounceMailboxClientSecretProblem,
  validateBounceMailboxOAuthDraft,
} from "@/lib/email/bounce-mailbox-oauth-shared";
import { BOUNCE_MAILBOX_LIMITS } from "@/lib/email/bounce-mailbox-settings-shared";
import {
  BOUNCE_MAILBOX_SIGN_IN_COOKIE_PATH,
  BOUNCE_MAILBOX_SIGN_IN_STATE_COOKIE,
  BounceMailboxClientSecretRequiredError,
  startBounceMailboxSignIn,
} from "@/lib/email/bounce-mailbox-sign-in";
import { requireRecentAuth } from "@/lib/require-recent-auth";
import { requireAdmin } from "@/lib/session-guards";
import { getOAuthStateCookieOptions } from "@/lib/xero-oauth-state";

/**
 * POST /api/admin/email-bounce-mailbox/sign-in (#5518, `INV-INT-048`): start
 * connecting a Google Workspace or Gmail, or Microsoft 365 or Outlook, bounce
 * mailbox. Stores the club's app and its client secret as a pending sign-in
 * and answers the provider's sign-in address, which the screen then opens;
 * the `state` goes in a cookie only the callback beside this route reads.
 *
 * The same gate as saving a password mailbox, and for the same reason: FULL
 * ADMIN, recently signed in. Whoever connects the mailbox chooses which
 * account's mail the site reads.
 */

const bodySchema = z
  .object({
    provider: z.enum(["GOOGLE", "MICROSOFT"]),
    clientId: z.string().max(BOUNCE_MAILBOX_OAUTH_LIMITS.clientIdMaxLength),
    tenant: z.string().max(BOUNCE_MAILBOX_OAUTH_LIMITS.tenantMaxLength).nullable().optional(),
    folder: z.string().max(BOUNCE_MAILBOX_LIMITS.folderMaxLength).optional(),
    // Absent or "" reuses the stored secret, for the app already connected.
    clientSecret: z.string().max(BOUNCE_MAILBOX_OAUTH_LIMITS.clientSecretMaxLength).optional(),
  })
  .strict();

export async function POST(request: Request) {
  const guard = await requireAdmin({ permission: { area: "support", level: "edit" } });
  if (!guard.ok) return guard.response;
  const refused = await refuseBounceMailboxUnlessFullAdmin(guard.session.user, "connect");
  if (refused) return refused;
  const recent = await requireRecentAuth();
  if (!recent.ok) return recent.response;

  const json = await parseJsonRequestBody(request);
  if (!json.ok) return json.response;
  const parsed = bodySchema.safeParse(json.body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request", details: parsed.error.flatten() }, { status: 400 });
  }
  const { clientSecret: rawSecret, ...fields } = parsed.data;
  const draft = validateBounceMailboxOAuthDraft(fields);
  if (!draft.ok) return NextResponse.json({ error: draft.reason }, { status: 400 });
  const clientSecret = rawSecret ? rawSecret : null;
  if (clientSecret !== null) {
    const problem = bounceMailboxClientSecretProblem(clientSecret);
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
  }

  try {
    const started = await startBounceMailboxSignIn({
      draft: draft.value,
      clientSecret,
      redirectUri: new URL(BOUNCE_MAILBOX_OAUTH_CALLBACK_PATH, getAppBaseUrl()).toString(),
      actor: { kind: "admin", memberId: guard.session.user.id },
      request: getAuditRequestContext(request),
      now: new Date(),
    });
    const response = NextResponse.json({ authorizationUrl: started.authorizationUrl });
    response.cookies.set(
      BOUNCE_MAILBOX_SIGN_IN_STATE_COOKIE,
      started.state,
      getOAuthStateCookieOptions(BOUNCE_MAILBOX_SIGN_IN_COOKIE_PATH, request.url),
    );
    return response;
  } catch (error) {
    if (error instanceof BounceMailboxClientSecretRequiredError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }
}

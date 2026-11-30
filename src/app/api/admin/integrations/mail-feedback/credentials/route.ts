import "server-only";

import { NextResponse } from "next/server";

import { isFullAdmin } from "@/lib/access-roles";
import { getAuditRequestContext } from "@/lib/audit";
import { MAIL_FEEDBACK_PROVIDER, MAIL_FEEDBACK_WRITABLE_CREDENTIAL_KEYS } from "@/lib/email/mail-feedback/credentials";
import { StaleCredentialWriteError } from "@/lib/integration-credential-actor";
import { deleteIntegrationCredential } from "@/lib/integration-credentials";
import logger from "@/lib/logger";
import { requireRecentAuth } from "@/lib/require-recent-auth";
import { requireAdmin } from "@/lib/session-guards";

/** The longest concurrency token read: a hex SHA-256 is 64 characters. */
const VERSION_MAX_LENGTH = 128;

/**
 * DELETE /api/admin/integrations/mail-feedback/credentials?key=…&version=…
 *
 * #5520: REMOVE ONE RELAY MAIL SERVICE'S STORED WEBHOOK SECRET. Full Admin,
 * recently signed in. The Email Deliverability page lists every stored secret,
 * the declared service's (`EMAIL_RELAY_SERVICE`) or not, and this is how one
 * is taken away: for the declared service it disconnects its bounce reports;
 * for any other it clears a secret that already let nothing in.
 *
 * Its own route, as MiroTalk's clear is, because the shared credentials route
 * only overwrites. A removal is a read-modify-write (the admin was shown that
 * a secret is stored), so it must name the `version` it was shown: if someone
 * replaced the secret since, nothing is removed and the answer is 409. An
 * unconditional delete cannot be asked for. Only this namespace's keys can be
 * named. Nothing about the value is returned or logged; the store writes the
 * audit row in the delete's own transaction.
 */
export async function DELETE(request: Request) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  if (!isFullAdmin(guard.session.user)) {
    return NextResponse.json({ error: "Full admin access is required." }, { status: 403 });
  }

  const recent = await requireRecentAuth();
  if (!recent.ok) return recent.response;

  const params = new URL(request.url).searchParams;
  const key = params.get("key") ?? "";
  const version = params.get("version") ?? "";
  if (!MAIL_FEEDBACK_WRITABLE_CREDENTIAL_KEYS.includes(key)) {
    return NextResponse.json({ error: "Unknown credential key." }, { status: 400 });
  }
  if (!version || version.length > VERSION_MAX_LENGTH) {
    return NextResponse.json({ error: "Reload the page and try again." }, { status: 400 });
  }

  try {
    await deleteIntegrationCredential({
      provider: MAIL_FEEDBACK_PROVIDER,
      key,
      actor: { kind: "admin", memberId: guard.session.user.id },
      expect: { expect: "version", version },
      request: getAuditRequestContext(request),
    });
  } catch (error) {
    if (error instanceof StaleCredentialWriteError) {
      return NextResponse.json(
        { error: "This was changed or removed since the page loaded. Reload the page and try again." },
        { status: 409 },
      );
    }
    logger.error(
      { provider: MAIL_FEEDBACK_PROVIDER, key, err: error instanceof Error ? error.name : "unknown" },
      "Failed to remove a relay mail service's webhook secret",
    );
    return NextResponse.json({ error: "Could not remove the stored secret." }, { status: 500 });
  }

  return NextResponse.json({ ok: true, key });
}

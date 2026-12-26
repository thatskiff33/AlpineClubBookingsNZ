import "server-only";

import { NextRequest, NextResponse } from "next/server";

import { adminHref } from "@/lib/admin-hubs";
import { getAppBaseUrl } from "@/lib/app-url";
import { getAuditRequestContext } from "@/lib/audit";
import { refuseBounceMailboxUnlessFullAdmin } from "@/lib/email/bounce-mailbox-admin-gate";
import { BounceMailboxSignInFailure, bounceMailboxRedirectUri } from "@/lib/email/bounce-mailbox-oauth";
import { BOUNCE_MAILBOX_SIGN_IN_QUERY, type BounceMailboxSignInError } from "@/lib/email/bounce-mailbox-oauth-shared";
import {
  BOUNCE_MAILBOX_SIGN_IN_STATE_COOKIE,
  bounceMailboxSignInCookieOptions,
  completeBounceMailboxSignIn,
} from "@/lib/email/bounce-mailbox-sign-in";
import logger from "@/lib/logger";
import { requireRecentAuth } from "@/lib/require-recent-auth";
import { requireAdmin } from "@/lib/session-guards";

/**
 * GET /api/admin/email-bounce-mailbox/sign-in/callback (#5518,
 * `INV-INT-052`): where Google or Microsoft sends the browser back after a
 * bounce mailbox sign-in. Finishes it (`completeBounceMailboxSignIn` checks
 * the `state` against the cookie and the pending sign-in, which must be this
 * administrator's and unexpired: it lasts only as long as the recent-auth
 * proof the start was made with) and returns to the deliverability page with
 * a fixed result code, never the provider's words.
 *
 * The same gate as starting it: a Full Admin with `support: edit`, recently
 * signed in, since this is where the mailbox's access is stored. A browser
 * redirect, so every refusal lands back on the page rather than as JSON.
 */
export async function GET(request: NextRequest) {
  const baseUrl = getAppBaseUrl();
  const back = (query: Record<string, string>) => {
    const url = new URL(adminHref("email-deliverability"), baseUrl);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const response = NextResponse.redirect(url);
    // One use: the cookie goes whatever happened.
    response.cookies.set(BOUNCE_MAILBOX_SIGN_IN_STATE_COOKIE, "", bounceMailboxSignInCookieOptions(0));
    return response;
  };
  const failed = (reason: BounceMailboxSignInError) => back({ [BOUNCE_MAILBOX_SIGN_IN_QUERY.error]: reason });

  const loginRedirect = () => NextResponse.redirect(new URL("/login", baseUrl));
  const guard = await requireAdmin({
    permission: { area: "support", level: "edit" },
    unauthenticatedResponse: loginRedirect,
    forbiddenResponse: () => failed("not-allowed"),
  });
  if (!guard.ok) return guard.response;
  // The shared gate records the refusal; a browser here gets the page, not its JSON.
  if (await refuseBounceMailboxUnlessFullAdmin(guard.session.user, "connect")) return failed("not-allowed");
  const recent = await requireRecentAuth();
  if (!recent.ok) return failed("confirm-again");

  // No public address: no sign-in could have started with one to come back to.
  const redirectUri = bounceMailboxRedirectUri();
  if (redirectUri === null) return failed("not-started");

  const params = request.nextUrl.searchParams;
  try {
    const connected = await completeBounceMailboxSignIn({
      state: params.get("state"),
      cookieState: request.cookies.get(BOUNCE_MAILBOX_SIGN_IN_STATE_COOKIE)?.value ?? null,
      code: params.get("code"),
      providerError: params.get("error"),
      redirectUri,
      actor: { kind: "admin", memberId: guard.session.user.id },
      request: getAuditRequestContext(request),
      now: new Date(),
    });
    return back({
      [BOUNCE_MAILBOX_SIGN_IN_QUERY.connected]: connected.provider,
      ...(connected.googleAccess ? { [BOUNCE_MAILBOX_SIGN_IN_QUERY.googleAccess]: connected.googleAccess } : {}),
    });
  } catch (error) {
    if (error instanceof BounceMailboxSignInFailure) {
      // The reason only: the address bar's parameters are anyone's to write.
      logger.warn({ reason: error.reason }, "A bounce mailbox sign-in did not finish (#5518)");
      return failed(error.reason);
    }
    throw error;
  }
}

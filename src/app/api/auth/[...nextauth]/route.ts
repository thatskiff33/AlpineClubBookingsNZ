import { auth, handlers } from "@/lib/auth";
import { NextRequest } from "next/server";
import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import { AUTH_RATE_LIMIT_EXEMPT_ACTIONS, authRateLimitedResponse } from "@/lib/auth-rate-limit";
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";
import { responseWithAdminPreviewCookie, readHonouredAdminPreview } from "@/lib/admin-preview";
import { createStructuredAuditLog, getAuditRequestContext } from "@/lib/audit";
import { SESSION_COOKIE_NAME_PATTERN } from "@/lib/auth-diagnostics";
import logger from "@/lib/logger";

export const { GET } = handlers;

export async function POST(request: NextRequest) {
  // Match the entire action path, never a query/body/header supplied action.
  const action = request.nextUrl.pathname.replace(/^\/api\/auth\//, "");
  const signingOut = action === "signout";
  const exempt = AUTH_RATE_LIMIT_EXEMPT_ACTIONS.includes(action);
  if (!signingOut && exempt) {
    return handlers.POST(request);
  }

  if (!exempt) {
    const rateLimitResponse = await applyRateLimit(rateLimiters.login, request);
    if (rateLimitResponse) return authRateLimitedResponse(rateLimitResponse, request.url);
  }

  // Read the preview before Auth.js deletes the session. Other actions,
  // and sign-out while hubs are off, are unchanged.
  let actorId: string | null = null;
  let preview: Awaited<ReturnType<typeof readHonouredAdminPreview>> = null;
  // A failed read must not stop the sign-out: it only loses the stop audit.
  if (signingOut && ADMIN_HUBS_LIVE) {
    try {
      const session = await auth();
      actorId = session?.user?.id ?? null;
      if (actorId) preview = await readHonouredAdminPreview(actorId);
    } catch (error) {
      logger.error({ err: error }, "Failed to read a role preview before sign-out");
    }
  }

  const response = await handlers.POST(request);
  // Auth.js answers 200 for the client sign-out and 302 for the confirm-page
  // form, and also 302 or 200 when it refuses one (a missing CSRF token).
  // Only a response that clears the session cookie ends the preview. A failed
  // audit must not throw that response away: the session cookie is only
  // removed if this response is returned.
  if (!signingOut || !ADMIN_HUBS_LIVE || !clearsSessionCookie(response)) {
    return response;
  }

  if (preview && actorId) {
    try {
      await createStructuredAuditLog({
        action: "ADMIN_PREVIEW_STOPPED",
        category: "admin",
        severity: "info",
        summary: "Preview ended",
        actor: { memberId: actorId },
        metadata: { token: preview.token, label: preview.label },
        request: getAuditRequestContext(request),
      });
    } catch (error) {
      logger.error({ err: error }, "Failed to record the end of a role preview during sign-out");
    }
  }
  return responseWithAdminPreviewCookie(response, "", 0);
}

/** Whether Auth.js's response deletes the session cookie (or one of its chunks). */
function clearsSessionCookie(response: Response): boolean {
  return response.headers.getSetCookie().some((header) => {
    const [pair = ""] = header.split(";");
    const separator = pair.indexOf("=");
    if (separator <= 0) return false;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    return SESSION_COOKIE_NAME_PATTERN.test(name) && value === "";
  });
}

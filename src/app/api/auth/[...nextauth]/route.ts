import { auth, handlers } from "@/lib/auth";
import { NextRequest } from "next/server";
import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import { AUTH_RATE_LIMIT_EXEMPT_ACTIONS, authRateLimitedResponse } from "@/lib/auth-rate-limit";
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";
import { responseWithAdminPreviewCookie, readHonouredAdminPreview } from "@/lib/admin-preview";
import { createStructuredAuditLog, getAuditRequestContext } from "@/lib/audit";

export const { GET } = handlers;

export async function POST(request: NextRequest) {
  // Match the entire action path, never a query/body/header supplied action.
  const action = request.nextUrl.pathname.replace(/^\/api\/auth\//, "");
  const signingOut = action === "signout";
  if (!signingOut && AUTH_RATE_LIMIT_EXEMPT_ACTIONS.includes(action)) {
    return handlers.POST(request);
  }

  if (!AUTH_RATE_LIMIT_EXEMPT_ACTIONS.includes(action)) {
    const rateLimitResponse = await applyRateLimit(rateLimiters.login, request);
    if (rateLimitResponse) return authRateLimitedResponse(rateLimitResponse, request.url);
  }

  // Read the preview before Auth.js deletes the session. Other actions,
  // and sign-out while hubs are off, are unchanged.
  let actorId: string | null = null;
  let preview: Awaited<ReturnType<typeof readHonouredAdminPreview>> = null;
  if (signingOut && ADMIN_HUBS_LIVE) {
    const session = await auth();
    actorId = session?.user?.id ?? null;
    if (actorId) preview = await readHonouredAdminPreview(actorId);
  }

  const response = await handlers.POST(request);
  if (!signingOut || !ADMIN_HUBS_LIVE || !response.ok) return response;

  if (preview && actorId) {
    await createStructuredAuditLog({
      action: "ADMIN_PREVIEW_STOPPED",
      category: "admin",
      severity: "info",
      summary: "Preview ended",
      actor: { memberId: actorId },
      metadata: { token: preview.token, label: preview.label },
      request: getAuditRequestContext(request),
    });
  }
  return responseWithAdminPreviewCookie(response, "", 0);
}

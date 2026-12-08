/**
 * Start or end a view-only role preview (epic #4468, C15 #4812).
 *
 * Full Admin only. While admin hubs are off every method answers 404 before
 * authentication, the same JSON a switched-off module route sends. The audit
 * row is written before the cookie changes. POST and DELETE stay usable
 * during a preview because `requireAdmin` exempts this exact path.
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { loadAccessRoleDefinitions } from "@/lib/access-role-definitions";
import {
  ADMIN_PREVIEW_LIVE,
  ADMIN_PREVIEW_MAX_AGE_SECONDS,
  adminPreviewOptions,
  applyAdminPreviewCookie,
  previewEndsAt,
  readHonouredAdminPreview,
  signAdminPreviewCookie,
  type HonouredAdminPreview,
} from "@/lib/admin-preview";
import { parseJsonRequestBody } from "@/lib/api-json";
import { createStructuredAuditLog, getAuditRequestContext } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/session-guards";

const bodySchema = z.object({
  roleToken: z.string().min(1),
});

function notFound(): NextResponse {
  return NextResponse.json({ error: "Not found" }, { status: 404 });
}

function invalid(): NextResponse {
  return NextResponse.json({ error: "Invalid request" }, { status: 400 });
}

/** 404 while hubs are off, before auth. Otherwise the method is not this route. */
async function unsupportedMethod(): Promise<NextResponse> {
  if (!ADMIN_PREVIEW_LIVE) return notFound();
  const guard = await requireAdmin({ permission: false });
  if (!guard.ok) return guard.response;
  return new NextResponse(null, {
    status: 405,
    headers: { Allow: "POST, DELETE" },
  });
}

/** The stop row, written before the cookie that ends or replaces `preview` changes. */
async function auditPreviewStopped(
  request: Request,
  memberId: string,
  preview: HonouredAdminPreview,
): Promise<void> {
  await createStructuredAuditLog({
    action: "ADMIN_PREVIEW_STOPPED",
    category: "admin",
    severity: "info",
    summary: "Preview ended",
    actor: { memberId },
    metadata: { token: preview.token, label: preview.label },
    request: getAuditRequestContext(request),
  });
}

export async function GET() {
  return unsupportedMethod();
}

export async function PUT() {
  return unsupportedMethod();
}

export async function PATCH() {
  return unsupportedMethod();
}

export async function HEAD() {
  return unsupportedMethod();
}

export async function OPTIONS() {
  return unsupportedMethod();
}

export async function POST(request: Request) {
  if (!ADMIN_PREVIEW_LIVE) return notFound();

  const guard = await requireAdmin({ permission: false });
  if (!guard.ok) return guard.response;

  const jsonBody = await parseJsonRequestBody(request);
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = bodySchema.safeParse(jsonBody.body);
  if (!parsed.success) return invalid();

  const definitions = await loadAccessRoleDefinitions(prisma);
  const option = adminPreviewOptions(definitions).find(
    (candidate) => candidate.token === parsed.data.roleToken,
  );
  if (!option) return invalid();

  // Switching straight from one role to another ends the first preview.
  const current = await readHonouredAdminPreview(guard.session.user.id);
  if (current) await auditPreviewStopped(request, guard.session.user.id, current);

  const now = new Date();
  const endsAt = previewEndsAt(now.getTime());
  await createStructuredAuditLog({
    action: "ADMIN_PREVIEW_STARTED",
    category: "admin",
    severity: "info",
    summary: `Preview as ${option.label} started`,
    actor: { memberId: guard.session.user.id },
    metadata: {
      token: option.token,
      label: option.label,
      endsAt: endsAt.toISOString(),
    },
    request: getAuditRequestContext(request),
  });

  const response = NextResponse.json({ ok: true });
  applyAdminPreviewCookie(
    response,
    signAdminPreviewCookie(guard.session.user.id, now.getTime(), option.token),
    ADMIN_PREVIEW_MAX_AGE_SECONDS,
  );
  return response;
}

export async function DELETE(request: Request) {
  if (!ADMIN_PREVIEW_LIVE) return notFound();

  const guard = await requireAdmin({ permission: false });
  if (!guard.ok) return guard.response;

  const preview = await readHonouredAdminPreview(guard.session.user.id);
  if (preview) await auditPreviewStopped(request, guard.session.user.id, preview);

  const response = NextResponse.json({ ok: true });
  applyAdminPreviewCookie(response, "", 0);
  return response;
}

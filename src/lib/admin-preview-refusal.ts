import { ADMIN_PREVIEW_LIVE } from "@/lib/admin-preview-release";
import type { HonouredAdminPreview } from "@/lib/admin-preview";
import type { AdminPermissionInput } from "@/lib/admin-permissions";
import type { NextResponse } from "next/server";

/*
 * The light entry point to the role preview. Nothing here loads the preview
 * reader (role definitions, Prisma) until the preview is on, so a page or
 * route test that mocks only part of those modules is unaffected while it is
 * off.
 */

/** The message every preview refusal carries. */
export const PREVIEW_VIEW_ONLY_MESSAGE = "Preview is view only";

/** The permission input guards and pages should use for this preview. */
export function previewPermissionInput(
  preview: HonouredAdminPreview,
): AdminPermissionInput {
  return {
    canLogin: true,
    accessRoles: preview.subject.accessRoles,
    adminPermissionMatrix: preview.matrix,
  };
}

/** The honoured preview for `memberId`, or null. Null before any read while off. */
export async function readHonouredPreview(
  memberId: string,
): Promise<HonouredAdminPreview | null> {
  if (!ADMIN_PREVIEW_LIVE) return null;
  const { readHonouredAdminPreview } = await import("@/lib/admin-preview");
  return readHonouredAdminPreview(memberId);
}

/**
 * The write refusal routes call.
 *
 * While the preview is off this returns before the preview reader is loaded.
 * That reader pulls role definitions in at import time, and a route test that
 * replaces `@/lib/access-roles` with a small stub would fail just by importing
 * it. The decision itself stays in `admin-preview.ts`.
 */
export async function refuseWhilePreviewing(
  memberId: string,
): Promise<NextResponse | null> {
  if (!ADMIN_PREVIEW_LIVE) return null;
  const { refuseWhilePreviewing: refuse } = await import("@/lib/admin-preview");
  return refuse(memberId);
}

/**
 * Whether `memberId` has a preview honoured on this request. For a shared
 * helper, such as the lodge kiosk check, that answers with its own error
 * shape rather than a response.
 */
export async function isPreviewHonoured(memberId: string): Promise<boolean> {
  return (await refuseWhilePreviewing(memberId)) !== null;
}

/**
 * What the member and lodge layouts' notice shows, with the end time in the
 * club's clock, or null when nothing is previewed. Loads the reader only
 * while the preview is on.
 */
export async function readPreviewNotice(
  memberId: string,
): Promise<{ label: string; endsAtLabel: string } | null> {
  const preview = await readHonouredPreview(memberId);
  if (!preview) return null;
  const { clubTime } = await import("@/lib/club-time/server");
  return {
    label: preview.label,
    endsAtLabel: (await clubTime()).instantTime(preview.endsAt),
  };
}

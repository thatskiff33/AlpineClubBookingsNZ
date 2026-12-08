import { ADMIN_PREVIEW_LIVE } from "@/lib/admin-preview-release";
import type { NextResponse } from "next/server";

/** The message every preview refusal carries. */
export const PREVIEW_VIEW_ONLY_MESSAGE = "Preview is view only";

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
  if (!ADMIN_PREVIEW_LIVE) return null;
  const { readHonouredAdminPreview } = await import("@/lib/admin-preview");
  const preview = await readHonouredAdminPreview(memberId);
  if (!preview) return null;
  const { clubTime } = await import("@/lib/club-time/server");
  return {
    label: preview.label,
    endsAtLabel: (await clubTime()).instantTime(preview.endsAt),
  };
}

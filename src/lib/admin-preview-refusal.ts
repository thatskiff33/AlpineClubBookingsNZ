import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";
import type { NextResponse } from "next/server";

/**
 * The write refusal routes call.
 *
 * While admin hubs are off this returns before the preview reader is loaded.
 * That reader pulls role definitions in at import time, and a route test that
 * replaces `@/lib/access-roles` with a small stub would fail just by importing
 * it. The decision itself stays in `admin-preview.ts`.
 */
export async function refuseWhilePreviewing(
  memberId: string,
): Promise<NextResponse | null> {
  if (!ADMIN_HUBS_LIVE) return null;
  const { refuseWhilePreviewing: refuse } = await import("@/lib/admin-preview");
  return refuse(memberId);
}

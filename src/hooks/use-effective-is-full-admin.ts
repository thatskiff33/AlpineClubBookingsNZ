"use client";

import { useSession } from "next-auth/react";
import { isFullAdmin, sessionPrivilegeInput } from "@/lib/access-roles";
import { useAdminPreviewMatrix } from "@/components/admin/admin-preview-provider";

/**
 * Whether the screen should SHOW a Full Admin control or report (#4812).
 * Unlike `useFullAdminEditAccess` this is a plain boolean for display
 * decisions such as hiding Merge or the subject access report: false while
 * the session resolves, false during a role preview (a preview is never of
 * Full Admin), otherwise the signed-in member's own standing. Screens use
 * this instead of reading `useSession()` roles themselves, which would show
 * the Full Admin's controls inside a preview.
 */
export function useEffectiveIsFullAdmin(): boolean {
  const preview = useAdminPreviewMatrix();
  const { data: session } = useSession();
  if (preview) return false;
  return isFullAdmin(sessionPrivilegeInput(session?.user));
}

/**
 * The permission input a server-rendered admin page should show controls
 * for (C15 #4812). Normally the signed-in member's fresh roles; during a
 * honoured role preview, the previewed role clamped to that member. Pages
 * use this instead of `auth()` plus their own member read, so a preview
 * never shows a control or a report the previewed role lacks.
 *
 * Display only. The routes still decide what is allowed, and a preview is
 * refused every write there.
 */
import { cache } from "react";

import { MEMBER_PRIVILEGE_CHECK_SELECT } from "@/lib/access-role-definitions";
import { isFullAdmin } from "@/lib/access-roles";
import {
  emptyAdminPermissionMatrix,
  getAdminPermissionMatrix,
  hasAdminAreaAccess,
  type AdminPermissionArea,
  type AdminPermissionInput,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";
import {
  previewPermissionInput,
  readHonouredAdminPreview,
} from "@/lib/admin-preview";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export type EffectiveAdminPermission = {
  /** The signed-in member. A preview never replaces this identity. */
  readonly actorId: string;
  /** Who the page shows controls for: the actor, or the previewed role. */
  readonly input: AdminPermissionInput;
  readonly matrix: AdminPermissionMatrix;
  readonly previewing: boolean;
};

/** Null when nobody is signed in or the member row is gone. */
export const effectiveAdminPermission = cache(
  async (): Promise<EffectiveAdminPermission | null> => {
    const session = await auth();
    const actorId = session?.user?.id;
    if (!actorId) return null;
    const member = await prisma.member.findUnique({
      where: { id: actorId },
      select: MEMBER_PRIVILEGE_CHECK_SELECT,
    });
    if (!member) return null;
    const preview = await readHonouredAdminPreview(actorId);
    const input: AdminPermissionInput = preview
      ? previewPermissionInput(preview)
      : member;
    return {
      actorId,
      input,
      matrix: getAdminPermissionMatrix(input),
      previewing: preview !== null,
    };
  },
);

/** The matrix for `effectiveAdminPermission`, or an empty one when signed out. */
export async function effectiveAdminPermissionMatrix(): Promise<AdminPermissionMatrix> {
  return (await effectiveAdminPermission())?.matrix ?? emptyAdminPermissionMatrix();
}

/**
 * Whether the page should offer `area` edit controls. Always false during a
 * preview, which is view only, matching `useAdminAreaEditAccess`.
 */
export async function effectiveAdminCanEdit(area: AdminPermissionArea): Promise<boolean> {
  const effective = await effectiveAdminPermission();
  if (!effective || effective.previewing) return false;
  return hasAdminAreaAccess(effective.input, { area, level: "edit" });
}

/**
 * Whether the page should show a Full Admin control or report. False during
 * a preview: a preview is never of Full Admin.
 */
export async function effectiveIsFullAdmin(): Promise<boolean> {
  const effective = await effectiveAdminPermission();
  return effective !== null && !effective.previewing && isFullAdmin(effective.input);
}

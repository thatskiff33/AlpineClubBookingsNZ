/**
 * What a server-rendered admin page should show controls for (C15 #4812).
 * Normally the signed-in member's fresh roles. During a honoured role
 * preview it is the previewed role, clamped to the member and then to view,
 * because a preview is view only. Pages use this instead of `auth()` plus
 * their own member read, so a preview never shows a control or a report the
 * previewed role lacks. Client components use the hooks in
 * `src/hooks/use-admin-area-edit-access.ts`, which follow the same rule.
 *
 * Display only. The routes still decide what is allowed, and a preview is
 * refused every write there.
 */
import { cache } from "react";

import { MEMBER_PRIVILEGE_CHECK_SELECT } from "@/lib/access-role-definitions";
import { isFullAdmin } from "@/lib/access-roles";
import {
  ADMIN_PERMISSION_AREAS,
  emptyAdminPermissionMatrix,
  getAdminPermissionMatrix,
  hasAdminAreaAccess,
  intersectAdminPermissionMatrices,
  type AdminAccessRequirement,
  type AdminPermissionInput,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";
import {
  previewPermissionInput,
  readHonouredPreview,
} from "@/lib/admin-preview-refusal";
import { auth } from "@/lib/auth";

export type EffectiveAdminPermission = {
  /** The signed-in member. A preview never replaces this identity. */
  readonly actorId: string;
  /**
   * Who the page shows controls for: the actor, or during a preview the
   * previewed role at view level. Pass this, never the session user, to the
   * permission helpers.
   */
  readonly input: AdminPermissionInput;
  readonly matrix: AdminPermissionMatrix;
  readonly previewing: boolean;
};

function viewOnly(matrix: AdminPermissionMatrix): AdminPermissionMatrix {
  const ceiling = emptyAdminPermissionMatrix();
  for (const area of ADMIN_PERMISSION_AREAS) ceiling[area.key] = "view";
  return intersectAdminPermissionMatrices(ceiling, matrix);
}

type EffectiveInput = Pick<EffectiveAdminPermission, "actorId" | "input" | "previewing">;

/** The actor's own input, or the previewed role's at view level. */
async function withPreview(
  actorId: string,
  actor: AdminPermissionInput,
): Promise<EffectiveInput> {
  const preview = await readHonouredPreview(actorId);
  if (!preview) return { actorId, input: actor, previewing: false };
  return {
    actorId,
    input: {
      ...previewPermissionInput(preview),
      adminPermissionMatrix: viewOnly(preview.matrix),
    },
    previewing: true,
  };
}

/**
 * From a fresh read of the member's roles, for pages that resolve
 * definition-backed roles themselves. Null when nobody is signed in or the
 * member row is gone.
 */
export const effectiveAdminPermission = cache(
  async (): Promise<EffectiveAdminPermission | null> => {
    const session = await auth();
    const actorId = session?.user?.id;
    if (!actorId) return null;
    // Loaded here, not at the top, so a page that only reads the session
    // claim does not pull Prisma in.
    const { prisma } = await import("@/lib/prisma");
    const member = await prisma.member.findUnique({
      where: { id: actorId },
      select: MEMBER_PRIVILEGE_CHECK_SELECT,
    });
    if (!member) return null;
    const effective = await withPreview(actorId, member);
    return { ...effective, matrix: getAdminPermissionMatrix(effective.input) };
  },
);

/**
 * From the session's own claim (roles and the matrix it carries), for pages
 * that read the session rather than the member. Null when nobody is signed in.
 */
export const effectiveSessionAdminPermission = cache(
  async (): Promise<EffectiveInput | null> => {
    const session = await auth();
    const user = session?.user;
    if (!user?.id) return null;
    return withPreview(user.id, user);
  },
);

/** The matrix for `effectiveAdminPermission`, or an empty one when signed out. */
export async function effectiveAdminPermissionMatrix(): Promise<AdminPermissionMatrix> {
  return (await effectiveAdminPermission())?.matrix ?? emptyAdminPermissionMatrix();
}

/**
 * Whether the page should offer what `requirement` gates, from the session.
 * False during a preview for any edit.
 */
export async function effectiveAdminAreaAccess(
  requirement: AdminAccessRequirement,
): Promise<boolean> {
  const effective = await effectiveSessionAdminPermission();
  return effective !== null && hasAdminAreaAccess(effective.input, requirement);
}

/**
 * Whether the page should show a Full Admin control or report, from the
 * session. False during a preview: a preview is never of Full Admin.
 */
export async function effectiveIsFullAdmin(): Promise<boolean> {
  const effective = await effectiveSessionAdminPermission();
  return effective !== null && !effective.previewing && isFullAdmin(effective.input);
}

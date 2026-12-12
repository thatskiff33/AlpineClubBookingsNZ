/**
 * The admin sidebar's menu, for every staff layout that draws it: `/admin` and
 * the `/finance` workspace (C14 #4811, C18 #4815). One rule, so the two never
 * show different menus to the same officer.
 *
 * While the hubs are on, the hub menu: a role preview shows the previewed
 * role's own hubs and no role switcher; otherwise the officer's held roles,
 * narrowed by their menu-role cookie. While the hubs are off (the rollback),
 * nothing, which leaves the legacy per-role panels.
 *
 * The cookie is a menu preference. It is not read while the hubs are off or
 * while a preview is showing, and it is never passed to the palette, the help
 * widget or a guard (`admin-menu-role-guard-census.test.ts`).
 */
import { cookies } from "next/headers";

import type { PrivilegeCheckInput } from "@/lib/access-roles";
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";
import {
  ADMIN_MENU_ROLE_COOKIE,
  hubsForRoleMatrix,
  resolveAdminMenu,
  type AdminMenuRoleChoice,
} from "@/lib/admin-menu-role";
import type { AdminPermissionMatrix } from "@/lib/admin-permissions";

/** The `AdminSidebar` props that choose its menu. Empty: the legacy panels. */
export type AdminSidebarMenu = {
  readonly menuHubKeys?: readonly string[];
  readonly menuRoles?: readonly AdminMenuRoleChoice[];
  readonly selectedMenuRole?: string | null;
};

/**
 * @param member The signed-in officer (never the previewed role).
 * @param previewMatrix The honoured preview's matrix, or null when none shows.
 */
export async function loadAdminSidebarMenu(
  member: PrivilegeCheckInput,
  previewMatrix: AdminPermissionMatrix | null,
): Promise<AdminSidebarMenu> {
  if (!ADMIN_HUBS_LIVE) return {};
  if (previewMatrix) return { menuHubKeys: hubsForRoleMatrix(previewMatrix) };
  const menu = resolveAdminMenu(
    member,
    (await cookies()).get(ADMIN_MENU_ROLE_COOKIE)?.value,
  );
  return {
    menuHubKeys: menu.hubKeys,
    menuRoles: menu.roles,
    selectedMenuRole: menu.selected,
  };
}

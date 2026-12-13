/**
 * The one rule for the admin sidebar's menu, shared by the admin layout and
 * the finance workspace's layout (C18 #4815): the hub menu while the hubs are
 * on, the previewed role's own hubs during a preview, and nothing (the legacy
 * panels) after a rollback. The menu-role cookie is read only when it can
 * matter.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_ACCESS_ROLE_DEFINITIONS } from "@/lib/access-role-definitions";
import type { PrivilegeCheckInput } from "@/lib/access-roles";
import { ADMIN_MENU_ROLE_COOKIE, hubsForRoleMatrix } from "@/lib/admin-menu-role";
import {
  emptyAdminPermissionMatrix,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";

const state = vi.hoisted(() => ({
  live: true,
  cookie: undefined as string | undefined,
  cookieReads: 0,
}));

vi.mock("@/lib/admin-hubs/release", () => ({
  get ADMIN_HUBS_LIVE() {
    return state.live;
  },
}));

vi.mock("next/headers", () => ({
  cookies: async () => {
    state.cookieReads += 1;
    return {
      get: (name: string) =>
        name === ADMIN_MENU_ROLE_COOKIE && state.cookie !== undefined
          ? { name, value: state.cookie }
          : undefined,
    };
  },
}));

import { loadAdminSidebarMenu } from "@/lib/admin-sidebar-menu";

afterEach(() => {
  state.live = true;
  state.cookie = undefined;
  state.cookieReads = 0;
});

function seeded(systemRole: string) {
  const definition = DEFAULT_ACCESS_ROLE_DEFINITIONS.find((row) => row.systemRole === systemRole);
  if (!definition) throw new Error(`no seeded definition for ${systemRole}`);
  return { role: definition.systemRole, roleDefinition: definition };
}

// A Treasurer who is also a Content Manager: two menu roles.
const twoRoles: PrivilegeCheckInput = {
  canLogin: true,
  accessRoles: [seeded("FINANCE_ADMIN"), seeded("ADMIN_CONTENT")],
};

const contentOnly: AdminPermissionMatrix = {
  ...emptyAdminPermissionMatrix(),
  overview: "view",
  content: "edit",
};

describe("loadAdminSidebarMenu", () => {
  it("offers both roles and the union of their hubs with no choice saved", async () => {
    const menu = await loadAdminSidebarMenu(twoRoles, null);
    expect(menu.menuRoles?.map((role) => role.token)).toEqual(["FINANCE_ADMIN", "ADMIN_CONTENT"]);
    expect(menu.selectedMenuRole).toBeNull();
    expect(menu.menuHubKeys).toEqual(expect.arrayContaining(["finance", "website"]));
  });

  it("narrows to the saved role", async () => {
    state.cookie = "ADMIN_CONTENT";
    const menu = await loadAdminSidebarMenu(twoRoles, null);
    expect(menu.selectedMenuRole).toBe("ADMIN_CONTENT");
    expect(menu.menuHubKeys).not.toContain("finance");
  });

  it("shows the previewed role's own hubs, with no switcher and no cookie read", async () => {
    state.cookie = "FINANCE_ADMIN";
    const menu = await loadAdminSidebarMenu(twoRoles, contentOnly);
    expect(menu).toEqual({ menuHubKeys: hubsForRoleMatrix(contentOnly) });
    expect(state.cookieReads).toBe(0);
  });

  it("leaves the legacy panels after a rollback, without reading the cookie", async () => {
    state.live = false;
    state.cookie = "ADMIN_CONTENT";
    expect(await loadAdminSidebarMenu(twoRoles, null)).toEqual({});
    expect(await loadAdminSidebarMenu(twoRoles, contentOnly)).toEqual({});
    expect(state.cookieReads).toBe(0);
  });
});

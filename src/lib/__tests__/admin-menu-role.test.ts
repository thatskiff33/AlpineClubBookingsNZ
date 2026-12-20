/**
 * The role-to-hubs rule (epic #4468, C14 #4811).
 *
 * Pinned against the seeded definitions, not the legacy bundles: a club that
 * edits a definition changes that role's menu, and this table is the default
 * before any edit. Full Admin is not a definition; its matrix is the hardcoded
 * bundle.
 */
import { describe, expect, it } from "vitest";

import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import { DEFAULT_ACCESS_ROLE_DEFINITIONS } from "@/lib/access-role-definitions";
import type { PrivilegeCheckInput } from "@/lib/access-roles";
import { ADMIN_HUBS } from "@/lib/admin-hubs";
import { hubMenuModel } from "@/lib/admin-hub-menu";
import {
  emptyAdminPermissionMatrix,
  getAdminPermissionMatrix,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";
import {
  hubsForRoleMatrix,
  parseMenuRoleCookie,
  resolveAdminMenu,
} from "@/lib/admin-menu-role";
import { requireCalendarDate } from "@/lib/club-time";
import { ZERO_ADMIN_PENDING_COUNTS } from "@/lib/admin-work-queues";
import {
  SEEDED_ROLE_DRAWN_HUB_LABELS,
  SEEDED_ROLE_HUB_LABELS,
} from "./support/admin-menu-role-hubs";

function labels(keys: readonly string[]): string[] {
  const byKey = new Map<string, string>(
    ADMIN_HUBS.map((hub) => [hub.key, hub.label]),
  );
  return keys.map((key) => byKey.get(key) ?? key);
}

function memberWith(
  roles: PrivilegeCheckInput["accessRoles"],
): PrivilegeCheckInput {
  return { canLogin: true, accessRoles: roles };
}

function definedRole(systemRole: string) {
  const definition = DEFAULT_ACCESS_ROLE_DEFINITIONS.find(
    (row) => row.systemRole === systemRole,
  );
  if (!definition) throw new Error(`no seeded definition for ${systemRole}`);
  return memberWith([{ role: definition.systemRole, roleDefinition: definition }]);
}

describe("hubs for each seeded admin role", () => {
  it("gives Full Admin every hub", () => {
    const menu = resolveAdminMenu(
      memberWith([{ role: "ADMIN" }]),
      null,
    );
    expect(labels(menu.hubKeys)).toEqual(SEEDED_ROLE_HUB_LABELS.ADMIN);
    expect(menu.roles.map((role) => role.label)).toEqual(["Full Admin"]);
  });

  it.each(DEFAULT_ACCESS_ROLE_DEFINITIONS.map((row) => row.systemRole))(
    "pins the %s menu to the seeded table",
    (systemRole) => {
      const menu = resolveAdminMenu(definedRole(systemRole), null);
      expect(labels(menu.hubKeys)).toEqual(SEEDED_ROLE_HUB_LABELS[systemRole]);
    },
  );

  // What the sidebar draws: the role's hubs less those whose root it cannot
  // open. `e2e/admin-hubs.spec.ts` checks the signed-in sidebar against the
  // same table, so the browser and this rule cannot drift apart unseen.
  it.each(["ADMIN", ...DEFAULT_ACCESS_ROLE_DEFINITIONS.map((row) => row.systemRole)])(
    "draws the %s menu as the seeded drawn table",
    (systemRole) => {
      const member =
        systemRole === "ADMIN" ? memberWith([{ role: "ADMIN" }]) : definedRole(systemRole);
      const allModulesOn = Object.fromEntries(
        MODULE_KEYS.map((key) => [key, true]),
      ) as FeatureFlags;
      const model = hubMenuModel(
        resolveAdminMenu(member, null).hubKeys,
        allModulesOn,
        getAdminPermissionMatrix(member),
        systemRole === "ADMIN",
        requireCalendarDate("2026-07-01"),
        ZERO_ADMIN_PENDING_COUNTS,
        "ok",
      );
      expect(model.rows.map((row) => row.label)).toEqual(
        SEEDED_ROLE_DRAWN_HUB_LABELS[systemRole],
      );
    },
  );

  it("leaves Home out when overview is none, even if something is editable", () => {
    const matrix: AdminPermissionMatrix = {
      ...emptyAdminPermissionMatrix(),
      finance: "edit",
    };
    expect(labels(hubsForRoleMatrix(matrix))).toEqual([
      "Fees & booking rules",
      "Finance",
      "Club settings",
    ]);
  });

  it("uses the view fallback when the role can edit nothing", () => {
    const matrix: AdminPermissionMatrix = {
      ...emptyAdminPermissionMatrix(),
      finance: "view",
    };
    expect(labels(hubsForRoleMatrix(matrix))).toEqual(
      SEEDED_ROLE_HUB_LABELS.FINANCE_USER,
    );
    expect(labels(hubsForRoleMatrix(emptyAdminPermissionMatrix()))).toEqual([]);
  });
});

describe("no choice, a stale choice, and a Full Admin's cookie", () => {
  const bookingsAssignment = {
    role: "ADMIN_BOOKINGS",
    roleDefinition: DEFAULT_ACCESS_ROLE_DEFINITIONS.find(
      (row) => row.systemRole === "ADMIN_BOOKINGS",
    ),
  };
  const financeAssignment = {
    role: "FINANCE_ADMIN",
    roleDefinition: DEFAULT_ACCESS_ROLE_DEFINITIONS.find(
      (row) => row.systemRole === "FINANCE_ADMIN",
    ),
  };
  const both = memberWith([
    bookingsAssignment,
    financeAssignment,
    { role: "USER" },
    { role: "LODGE" },
  ]);

  const union = [
    "Home",
    "Bookings",
    "Fees & booking rules",
    "Finance",
    "Lodge",
    "Club settings",
  ];

  it("unions the menus when nothing is chosen, and drops roles that edit and view nothing", () => {
    const menu = resolveAdminMenu(both, null);
    expect(labels(menu.hubKeys)).toEqual(union);
    expect(menu.selected).toBeNull();
    expect(menu.roles.map((role) => role.token)).toEqual([
      "ADMIN_BOOKINGS",
      "FINANCE_ADMIN",
    ]);
  });

  it("keeps the union for a stale, forged or empty cookie", () => {
    for (const cookie of [undefined, "", "ADMIN_CONTENT", "not-a-role", ";;;"]) {
      const menu = resolveAdminMenu(both, cookie);
      expect(labels(menu.hubKeys)).toEqual(union);
      expect(menu.selected).toBeNull();
    }
    expect(parseMenuRoleCookie("ADMIN_CONTENT", ["FINANCE_ADMIN"])).toBeNull();
    expect(parseMenuRoleCookie("FINANCE_ADMIN", ["FINANCE_ADMIN"])).toBe(
      "FINANCE_ADMIN",
    );
  });

  it("keeps the union for a cookie holding Full Admin that the member does not hold", () => {
    const menu = resolveAdminMenu(both, "ADMIN");
    expect(labels(menu.hubKeys)).toEqual(union);
    expect(menu.selected).toBeNull();
    expect(parseMenuRoleCookie("ADMIN", ["ADMIN_BOOKINGS", "FINANCE_ADMIN"])).toBeNull();
  });

  it("shows the chosen role's hubs, and a custom role under its own label", () => {
    const menu = resolveAdminMenu(both, "FINANCE_ADMIN");
    expect(labels(menu.hubKeys)).toEqual(SEEDED_ROLE_HUB_LABELS.FINANCE_ADMIN);
    expect(menu.selected).toBe("FINANCE_ADMIN");

    const roleDefinition = {
      id: "ardef_custom",
      label: "Hut editor",
      contentLevel: "EDIT" as const,
      overviewLevel: "VIEW" as const,
    };
    const custom = resolveAdminMenu(
      memberWith([
        { role: null, roleDefinitionId: "ardef_custom", roleDefinition },
      ]),
      null,
    );
    expect(custom.roles).toEqual([
      { token: "ardef_custom", label: "Hut editor" },
    ]);
    expect(labels(custom.hubKeys)).toEqual(["Home", "Website"]);
  });

  it("falls back to the union for a role saved earlier and since removed", () => {
    expect(resolveAdminMenu(both, "FINANCE_ADMIN").selected).toBe("FINANCE_ADMIN");

    const bookingsOnly = resolveAdminMenu(
      memberWith([bookingsAssignment, { role: "USER" }]),
      "FINANCE_ADMIN",
    );
    expect(bookingsOnly.selected).toBeNull();
    expect(labels(bookingsOnly.hubKeys)).toEqual(SEEDED_ROLE_HUB_LABELS.ADMIN_BOOKINGS);
    expect(bookingsOnly.hubKeys).not.toContain("finance");
  });

  it("falls back to the union for a role still held but showing no menu", () => {
    // A custom role whose definition gives every area `none` is held, but it
    // is not offered as a menu role, so naming it selects nothing.
    const noMenuDefinition = {
      id: "ardef_none",
      label: "Retired",
      overviewLevel: "NONE" as const,
      bookingsLevel: "NONE" as const,
      membershipLevel: "NONE" as const,
      financeLevel: "NONE" as const,
      lodgeLevel: "NONE" as const,
      contentLevel: "NONE" as const,
      supportLevel: "NONE" as const,
    };
    const member = memberWith([
      bookingsAssignment,
      financeAssignment,
      { role: null, roleDefinitionId: "ardef_none", roleDefinition: noMenuDefinition },
      { role: "USER" },
      { role: "LODGE" },
    ]);
    for (const cookie of ["ardef_none", "LODGE", "USER"]) {
      const menu = resolveAdminMenu(member, cookie);
      expect(menu.selected).toBeNull();
      expect(labels(menu.hubKeys)).toEqual(union);
      expect(menu.roles.map((role) => role.token)).toEqual([
        "ADMIN_BOOKINGS",
        "FINANCE_ADMIN",
      ]);
    }
  });

  it("keeps the union for another officer's role, and does not add that role's hubs", () => {
    const menu = resolveAdminMenu(both, "ADMIN_CONTENT");
    expect(menu.selected).toBeNull();
    expect(labels(menu.hubKeys)).toEqual(union);
    expect(labels(menu.hubKeys)).not.toContain("Website");
  });

  it("ignores the cookie for a Full Admin and still shows every hub", () => {
    const menu = resolveAdminMenu(
      memberWith([{ role: "ADMIN" }, { role: "FINANCE_ADMIN" }]),
      "FINANCE_ADMIN",
    );
    expect(labels(menu.hubKeys)).toEqual(SEEDED_ROLE_HUB_LABELS.ADMIN);
    expect(menu.selected).toBeNull();
  });
});

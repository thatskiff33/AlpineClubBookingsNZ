/**
 * The hubs each seeded admin role's menu shows, by hub label (epic #4468, C14
 * #4811), before a club edits any definition. Full Admin (`ADMIN`) is the
 * hardcoded bundle, not a definition.
 *
 * `admin-menu-role.test.ts` proves `resolveAdminMenu` gives each role this
 * list. It is the role's choice of hubs, not what the sidebar draws: the hub
 * menu (C13 #4810) then leaves out a hub whose root the officer cannot open.
 */
export const SEEDED_ROLE_HUB_LABELS: Readonly<Record<string, readonly string[]>> = {
  ADMIN: [
    "Home",
    "Bookings",
    "Fees & booking rules",
    "Finance",
    "Members",
    "Lodge",
    "Website",
    "Messages & email",
    "Help & system",
    "Club settings",
  ],
  ADMIN_READONLY: [
    "Home",
    "Bookings",
    "Fees & booking rules",
    "Finance",
    "Members",
    "Lodge",
    "Website",
    "Messages & email",
    "Help & system",
    "Club settings",
  ],
  ADMIN_BOOKINGS: ["Home", "Bookings", "Fees & booking rules", "Lodge"],
  ADMIN_MEMBERSHIP: ["Home", "Members", "Lodge", "Messages & email"],
  ADMIN_CONTENT: ["Home", "Website"],
  FINANCE_ADMIN: ["Home", "Fees & booking rules", "Finance", "Club settings"],
  FINANCE_USER: ["Fees & booking rules", "Finance", "Club settings"],
};

/**
 * The hubs the sidebar draws for each seeded role, with every module on: the
 * table above, less each hub whose root the role cannot open (`hubMenuModel`,
 * C13 #4810). A switched-off module can leave out more (a hub needs one page
 * still on for the role). Only the Finance Viewer differs: finance view opens
 * the fee console and the finance setup pages in Club settings, but not those
 * hubs' roots, so its menu is Finance alone and the palette finds the rest.
 *
 * Written by hand, not computed with the menu's own filter.
 * `admin-menu-role.test.ts` proves `hubMenuModel` draws exactly this for each
 * seeded role, and `e2e/admin-hubs.spec.ts` proves the signed-in sidebar does.
 */
export const SEEDED_ROLE_DRAWN_HUB_LABELS: Readonly<Record<string, readonly string[]>> = {
  ...SEEDED_ROLE_HUB_LABELS,
  FINANCE_USER: ["Finance"],
};

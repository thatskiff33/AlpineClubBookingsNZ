import type { Page } from "@playwright/test";

import { expect } from "./accessibility";
import { adminHref, adminUrlPattern } from "./admin-url";
import type { ROLE_PERSONAS } from "./fixtures";
import {
  ADMIN_RETIRED_PAGES,
  getAdminPage,
  retiredAdminPageHref,
  type AdminPageId,
} from "@/lib/admin-hubs";

type PalettePersona = "ADMIN" | Exclude<keyof typeof ROLE_PERSONAS, "LODGE">;

interface PaletteCoverage {
  landing: AdminPageId;
  destination: AdminPageId;
  absent: readonly AdminPageId[];
  familySuggestions?: boolean;
}

// Explicit permission expectations, independent of the palette's own filter.
// Labels and addresses still come from the registry, including retired tabs.
export const PALETTE_PERSONAS = {
  ADMIN: {
    landing: "system-landing",
    destination: "page-content",
    absent: [],
    familySuggestions: true,
  },
  ADMIN_READONLY: {
    landing: "system-landing",
    destination: "payments",
    absent: [],
    familySuggestions: true,
  },
  ADMIN_BOOKINGS: {
    landing: "bookings-landing",
    destination: "bookings",
    absent: ["website-landing", "page-content", "finance-landing", "payments"],
  },
  ADMIN_MEMBERSHIP: {
    landing: "members-landing",
    destination: "family-groups",
    absent: ["website-landing", "page-content", "finance-landing", "payments"],
    familySuggestions: true,
  },
  ADMIN_CONTENT: {
    landing: "website-landing",
    destination: "page-content",
    absent: ["finance-landing", "payments", "bookings-landing", "family-groups"],
  },
  FINANCE_ADMIN: {
    landing: "finance-landing",
    destination: "payments",
    absent: ["website-landing", "page-content", "bookings-landing", "family-groups"],
  },
  FINANCE_USER: {
    landing: "finance-landing",
    destination: "payments",
    absent: ["website-landing", "page-content", "bookings-landing", "family-groups"],
  },
} satisfies Record<PalettePersona, PaletteCoverage>;

export async function openPalette(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Search admin features" });
  // The shortcut listener attaches on hydration; retry until it answers.
  await expect(async () => {
    if (!(await dialog.isVisible())) {
      await page.keyboard.press("ControlOrMeta+k");
    }
    await expect(dialog).toBeVisible({ timeout: 1_000 });
  }).toPass();
  return dialog;
}

/** Use the palette itself for navigation, and keep query-bearing expectations. */
export async function openPaletteDestination(
  page: Page,
  destination: { label: string; href: string },
) {
  const dialog = await openPalette(page);
  await dialog.getByPlaceholder("Search admin features…").fill(destination.label);
  await dialog.getByRole("option", { name: destination.label, exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(adminUrlPattern(destination.href));
}

export async function checkPalettePersona(page: Page, coverage: PaletteCoverage) {
  const dialog = await openPalette(page);
  for (const id of [coverage.landing, coverage.destination]) {
    await expect(
      dialog.getByRole("option", { name: getAdminPage(id).label, exact: true }),
    ).toBeVisible();
  }
  for (const id of coverage.absent) {
    const label = getAdminPage(id).label;
    await expect(dialog.getByRole("option", { name: label, exact: true })).toHaveCount(0);
    // Searching must not reveal a destination denied in the unfiltered list.
    await dialog.getByPlaceholder("Search admin features…").fill(label);
    await expect(dialog.getByRole("option", { name: label, exact: true })).toHaveCount(0);
  }

  for (const id of [coverage.landing, coverage.destination]) {
    await openPaletteDestination(page, {
      label: getAdminPage(id).label,
      href: adminHref(id),
    });
  }
  if (coverage.familySuggestions) {
    const retired = ADMIN_RETIRED_PAGES.find((entry) => entry.mergedInto === "family-groups");
    if (!retired) throw new Error("Missing retired Family Suggestions entry");
    await openPaletteDestination(page, {
      label: retired.label,
      href: retiredAdminPageHref(retired),
    });
    await expect(page.getByRole("tab", { name: "Suggestions", exact: true }))
      .toHaveAttribute("aria-selected", "true");
  }
}

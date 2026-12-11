/**
 * How the app names an admin page in words (C18 #4815, `INV-SSOT`): the menu
 * path an instruction gives is built from the hub registry, and no rendered
 * instruction names a group of the legacy sidebar, which officers no longer see
 * once `ADMIN_HUBS_LIVE` is on.
 *
 * Neither half keeps its own list: the expected paths are composed from
 * `ADMIN_HUBS` and `getAdminPage`, and the legacy groups are read from the
 * legacy sidebar itself (kept for rollback), less any name a hub still uses.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import { getVisibleAdminNavSections } from "@/components/admin-sidebar";
import { ADMIN_HUBS, ADMIN_PAGES, getAdminPage, type AdminPageId } from "@/lib/admin-hubs";
import { isAdminMenuDestination, isHubRootLanding } from "@/lib/admin-hubs/define";
import { adminMenuPath } from "@/lib/admin-menu-path";
import { requireCalendarDate } from "@/lib/club-time";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";
import { UNSUPPORTED_CHARGE_CURRENCY_ADMIN_MESSAGE } from "@/lib/stripe-charge-currency";
import { PRIVACY_RECIPIENTS } from "@/lib/privacy-recipient-classification";
import { stripComments } from "./support/strip-comments";

const ROOT = process.cwd();

/** `Admin → <hub> → <page>`, from the registry alone. */
function expectedPath(id: AdminPageId): string {
  const page = getAdminPage(id);
  const hub = ADMIN_HUBS.find((candidate) => candidate.key === page.hub)!;
  return ["Admin", hub.label, page.label].join(" → ");
}

describe("adminMenuPath — a menu path from the hub registry", () => {
  it("names every page the menu offers by its hub and its label", () => {
    const offered = ADMIN_PAGES.filter(isAdminMenuDestination);
    expect(offered.length).toBeGreaterThan(50);
    for (const page of offered) {
      if (page.id === "hut-leaders") continue;
      expect(adminMenuPath(page.id as AdminPageId), page.id).toBe(expectedPath(page.id as AdminPageId));
    }
  });

  it("names a hub landing by its hub alone, then the steps within", () => {
    const landing = ADMIN_PAGES.find(isHubRootLanding)!;
    const hub = ADMIN_HUBS.find((candidate) => candidate.key === landing.hub)!;
    expect(adminMenuPath(landing.id as AdminPageId)).toBe(`Admin → ${hub.label}`);
    expect(adminMenuPath("club-identity", { within: ["A card"] })).toBe(`${expectedPath("club-identity")} → A card`);
  });

  it("uses the club's plural hut-leader term", () => {
    expect(adminMenuPath("hut-leaders", { hutLeaderLabel: "Custodian" })).toMatch(/ → Custodians$/);
    expect(adminMenuPath("hut-leaders")).toMatch(/ → Hut Leaders$/);
  });

  it("refuses a page the menu does not offer, which no officer can follow", () => {
    const hidden = ADMIN_PAGES.find((page) => !isAdminMenuDestination(page) && !isHubRootLanding(page))!;
    expect(() => adminMenuPath(hidden.id as AdminPageId)).toThrow(/is not in the menu/);
  });

  it("is what the rendered instructions say", () => {
    expect(UNSUPPORTED_CHARGE_CURRENCY_ADMIN_MESSAGE).toContain(`${expectedPath("club-format")}.`);
    expect(PRIVACY_RECIPIENTS.hosting.processing).toContain(
      `${expectedPath("club-identity")} → Where members' data is held.`,
    );
  });
});

// --- the guard: no rendered instruction names a legacy sidebar group ---------

const CLUB_DAY = requireCalendarDate("2026-07-01");
const allOn = Object.fromEntries(MODULE_KEYS.map((key) => [key, true])) as FeatureFlags;

/** The legacy sidebar's group names that no hub carries. */
const LEGACY_GROUPS = (() => {
  const hubLabels = new Set<string>(ADMIN_HUBS.map((hub) => hub.label));
  return getVisibleAdminNavSections(CLUB_DAY, allOn, undefined, true)
    .map((section) => section.label)
    .filter((label): label is string => Boolean(label) && !hubLabels.has(label!));
})();

const STEP = String.raw`\s*(?:→|-?>|&rarr;|-?&gt;)\s*`;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/&/g, "(?:&|&amp;)");

/** "Admin → <group>" or "<group> → …": a direction, not an area's name. */
function legacyDirection(group: string): RegExp {
  return new RegExp(String.raw`Admin${STEP}${escape(group)}\b|${escape(group)}${STEP}\S`);
}

/**
 * The legacy sidebar itself (kept for rollback) and the palette keywords that
 * let an officer find a page by the group name learned there are inputs, not
 * instructions, and never write a direction.
 */
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

function legacyDirectionsIn(source: string): string[] {
  const code = stripComments(source);
  return LEGACY_GROUPS.flatMap((group) => code.match(legacyDirection(group))?.[0] ?? []);
}

describe("no rendered instruction names a legacy sidebar group", () => {
  it("reads the legacy groups from the legacy sidebar", () => {
    expect(LEGACY_GROUPS).toEqual(expect.arrayContaining(["Setup & Configuration", "Monitoring & Support"]));
    expect(LEGACY_GROUPS).not.toContain("Finance");
  });

  it("finds none in the app's source", () => {
    const offenders = sourceFiles(path.join(ROOT, "src")).flatMap((file) =>
      legacyDirectionsIn(fs.readFileSync(file, "utf8")).map(
        (hit) => `${path.relative(ROOT, file)}: ${hit}`,
      ),
    );
    expect(offenders).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("catches one, in any spelling, and leaves an area's name and a comment alone", () => {
    expect(legacyDirectionsIn(`const a = "Set it at Admin → Setup & Configuration → Club";`)).toHaveLength(1);
    expect(legacyDirectionsIn(`const a = "under Admin > Monitoring & Support > Email";`)).toHaveLength(1);
    expect(legacyDirectionsIn(`<p>Admin -&gt; Setup &amp; Configuration</p>`)).toHaveLength(1);
    expect(legacyDirectionsIn(`const a = "Lodge Operations edit admins";`)).toEqual([]);
    expect(legacyDirectionsIn(`// Admin → Setup & Configuration → Club`)).toEqual([]);
  });
});

/**
 * How the app names an admin page in words (C18 #4815, ALP-896; `INV-SSOT`): the
 * menu path an instruction gives is built from the hub registry, and no rendered
 * source writes an "Admin → …" direction by hand. A hand-written direction names
 * a page loosely, without its hub, and nothing ties it to the registry, so a
 * page that is renamed or moved leaves it stale and no test notices; one built
 * by `adminMenuPath` cannot go stale. The same guard keeps a group of the legacy
 * sidebar, which officers no longer see once `ADMIN_HUBS_LIVE` is on, out of any
 * instruction.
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
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";
import { requireCalendarDate } from "@/lib/club-time";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";
import { UNSUPPORTED_CHARGE_CURRENCY_ADMIN_MESSAGE } from "@/lib/stripe-charge-currency";
import { PRIVACY_RECIPIENTS } from "@/lib/privacy-recipient-classification";
import { stripComments } from "./support/strip-comments";

const ROOT = process.cwd();

/** `Admin → <hub> → <page>` while live (`Admin → <page>` were the switch off), from the registry alone. */
function expectedPath(id: AdminPageId, live: boolean = ADMIN_HUBS_LIVE): string {
  const page = getAdminPage(id);
  const hub = ADMIN_HUBS.find((candidate) => candidate.key === page.hub)!;
  return ["Admin", ...(live ? [hub.label] : []), page.label].join(" → ");
}

describe("adminMenuPath — a menu path from the hub registry", () => {
  it("names every page the menu offers by its hub and its label", () => {
    const offered = ADMIN_PAGES.filter(isAdminMenuDestination);
    expect(offered.length).toBeGreaterThan(50);
    for (const page of offered) {
      if (page.id === "hut-leaders") continue;
      expect(adminMenuPath(page.id as AdminPageId, { live: true }), page.id).toBe(
        expectedPath(page.id as AdminPageId, true),
      );
    }
  });

  it("names a hub landing by its hub alone, then the steps within", () => {
    const landing = ADMIN_PAGES.find(isHubRootLanding)!;
    const hub = ADMIN_HUBS.find((candidate) => candidate.key === landing.hub)!;
    expect(adminMenuPath(landing.id as AdminPageId, { live: true })).toBe(`Admin → ${hub.label}`);
    expect(adminMenuPath("club-identity", { live: true, within: ["A card"] })).toBe(
      `${expectedPath("club-identity", true)} → A card`,
    );
  });

  it("uses the club's plural hut-leader term", () => {
    expect(adminMenuPath("hut-leaders", { hutLeaderLabel: "Custodian" })).toMatch(/ → Custodians$/);
    expect(adminMenuPath("hut-leaders", { live: true })).toMatch(/ → Lodge → Hut Leaders$/);
    expect(adminMenuPath("hut-leaders")).toMatch(/ → Hut Leaders$/);
  });

  it("refuses a page the menu does not offer, which no officer can follow", () => {
    const hidden = ADMIN_PAGES.find((page) => !isAdminMenuDestination(page) && !isHubRootLanding(page))!;
    expect(() => adminMenuPath(hidden.id as AdminPageId)).toThrow(/is not in the menu/);
  });

  it("leaves the hub out while the hubs are off, as the legacy sidebar shows none", () => {
    const page = getAdminPage("club-format");
    expect(adminMenuPath("club-format", { live: false })).toBe(`Admin → ${page.label}`);
    expect(adminMenuPath("club-identity", { live: false, within: ["A card"] })).toBe(
      `Admin → ${getAdminPage("club-identity").label} → A card`,
    );
    expect(adminMenuPath("hut-leaders", { live: false, hutLeaderLabel: "Custodian" })).toBe(
      "Admin → Custodians",
    );
    // A hub landing is Not Found while off: its path is the portal, and it never throws.
    const landing = ADMIN_PAGES.find(isHubRootLanding)!;
    expect(adminMenuPath(landing.id as AdminPageId, { live: false })).toBe("Admin");
    expect(adminMenuPath(landing.id as AdminPageId, { live: false, within: ["A card"] })).toBe(
      "Admin → A card",
    );
    // Every page the menu offers is `Admin → <page>` then, so a rollback build loads.
    for (const offered of ADMIN_PAGES.filter(isAdminMenuDestination)) {
      expect(adminMenuPath(offered.id as AdminPageId, { live: false }).split(" → ")).toHaveLength(2);
    }
  });

  it("follows the switch by default", () => {
    expect(adminMenuPath("club-format")).toBe(adminMenuPath("club-format", { live: ADMIN_HUBS_LIVE }));
  });

  it("is what the rendered instructions say", () => {
    expect(UNSUPPORTED_CHARGE_CURRENCY_ADMIN_MESSAGE).toContain(`${expectedPath("club-format")}.`);
    expect(PRIVACY_RECIPIENTS.hosting.processing).toContain(
      `${expectedPath("club-identity")} → Where members' data is held.`,
    );
  });
});

// --- the guard: no rendered instruction writes a direction by hand ----------

const CLUB_DAY = requireCalendarDate("2026-07-01");
const allOn = Object.fromEntries(MODULE_KEYS.map((key) => [key, true])) as FeatureFlags;

/** The legacy sidebar's group names that no hub carries. */
const LEGACY_GROUPS = (() => {
  const hubLabels = new Set<string>(ADMIN_HUBS.map((hub) => hub.label));
  return getVisibleAdminNavSections(CLUB_DAY, allOn, undefined, true)
    .map((section) => section.label)
    .filter((label): label is string => Boolean(label) && !hubLabels.has(label!));
})();

const STEP = String.raw`\s*(?:→|›|-?>|&rarr;|&rsaquo;|-?&gt;)\s*`;
/** A group name as written: `&` or `&amp;`, and any run of whitespace, a line break too, between words. */
const escape = (text: string) =>
  text
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/&/g, "(?:&|&amp;)")
    .replace(/\s+/g, String.raw`\s+`);

/**
 * "Admin → <group>" or "<group> → …": a direction, not an area's name.
 *
 * What it still cannot see: a direction assembled by concatenation or from
 * variables (`"Admin → " + group`), a group name shortened or reworded
 * ("Setup", "Monitoring"), and a step marker it does not list.
 */
function legacyDirection(group: string): RegExp {
  return new RegExp(String.raw`Admin${STEP}${escape(group)}\b|${escape(group)}${STEP}\S`);
}

/**
 * A direction written by hand: the word "Admin" (not the end of another word,
 * so `isFullAdmin>` is not one) then a step marker, in any of the spellings a
 * string or JSX text takes: `→`, `›`, `->`, `>`, and `&rarr;`, `&rsaquo;`,
 * `-&gt;`, `&gt;`. The marker may sit on the next line. A bare `>` or `&gt;`
 * counts only after a space, so a type argument such as `Array<Admin>` is not
 * one. What follows the marker is not read: whether it names a real menu label
 * is `adminMenuPath`'s business, and the point of this rule is that no direction
 * is written by hand at all.
 *
 * What it still cannot see (the known blind spots): a direction split across
 * two literals or built by concatenation (`"Admin" + " → Lodges"`), one that
 * names a page without the word "Admin" ("Settings → Lodges", "Display →
 * Templates") or abbreviates it ("Admin menu"), a marker it does not list, and
 * any file outside `src` (scripts, prisma, docs).
 */
const HAND_WRITTEN_DIRECTION =
  /(?<![A-Za-z])Admin(?:\s*(?:→|›|->|&rarr;|&rsaquo;|-&gt;)|\s+(?:>|&gt;))/;

/** Every app source file under `dir`: not a test, and not a `__tests__` folder. No file is exempt from the rules below. */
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

/** Each hand-written direction in `source`, comments left out: a comment is never shown to anyone. */
function handWrittenDirectionsIn(source: string): string[] {
  const code = stripComments(source);
  const found = new RegExp(HAND_WRITTEN_DIRECTION.source, "g");
  return [...code.matchAll(found)].map((hit) => code.slice(hit.index, hit.index + 40).replace(/\s+/g, " "));
}

describe("no rendered instruction writes an admin direction by hand", () => {
  it("finds none in the app's source", () => {
    const offenders = sourceFiles(path.join(ROOT, "src")).flatMap((file) =>
      handWrittenDirectionsIn(fs.readFileSync(file, "utf8")).map(
        (hit) => `${path.relative(ROOT, file)}: ${hit}`,
      ),
    );
    expect(offenders).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("catches one in every spelling, on one line or across two", () => {
    for (const direction of [
      `const a = "Set it at Admin → Lodges";`,
      `const a = "Set it at Admin > Lodges";`,
      `const a = "Set it at Admin -> Lodges";`,
      `const a = "Set it at Admin › Lodges";`,
      `<p>Set it at Admin &rarr; Lodges</p>`,
      `<p>Set it at Admin &gt; Lodges</p>`,
      `<p>Set it at Admin -&gt; Lodges</p>`,
      `<p>Set it at Admin &rsaquo; Lodges</p>`,
      `<p>Set it at Admin →\n          Lodges</p>`,
      `<p>assign it from Admin &gt;\n          Members.</p>`,
      `const a = "Set it at Admin -> " + page;`,
      "const a = `Set it at Admin → ${hub}`;",
    ]) {
      expect(handWrittenDirectionsIn(direction), direction).toHaveLength(1);
    }
  });

  it("leaves what is not a direction alone: a comment, a type argument, a longer word, a built path", () => {
    for (const fine of [
      `// Admin → Lodges is where it is set`,
      `/* Admin > Lodges */ const a = 1;`,
      `type Rows = Array<Admin>;`,
      `const ok = isFullAdmin> 0;`,
      `const total = canAdmin -> 0;`,
      `const a = Admin => 1;`,
      "const a = `Set it at ${adminMenuPath(\"lodges\")}`;",
      `const a = "Admin dashboard";`,
    ]) {
      expect(handWrittenDirectionsIn(fine), fine).toEqual([]);
    }
  });
});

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
    expect(legacyDirectionsIn(`const a = "Admin › Setup & Configuration › Club";`)).toHaveLength(1);
    expect(legacyDirectionsIn(`<p>Admin &rsaquo; Monitoring &amp; Support</p>`)).toHaveLength(1);
    expect(legacyDirectionsIn(`<p>Admin &rarr; Setup &amp;\n            Configuration</p>`)).toHaveLength(1);
    expect(legacyDirectionsIn(`const a = "Lodge Operations edit admins";`)).toEqual([]);
    expect(legacyDirectionsIn(`// Admin → Setup & Configuration → Club`)).toEqual([]);
  });
});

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
 * `ADMIN_HUBS` and `getAdminPage`, the label-led rule reads its labels from the
 * registry too, and the legacy groups are read from the legacy sidebar itself
 * (kept for rollback), less any name a hub still uses. The blind spots are
 * stated beside the rules, below.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MODULE_DEFINITIONS, MODULE_KEYS, resolveModuleDependencies } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import { getVisibleAdminNavSections } from "@/components/admin-sidebar";
import { ADMIN_HUBS, ADMIN_PAGES, ADMIN_RETIRED_PAGES, getAdminPage, type AdminPageId } from "@/lib/admin-hubs";
import { isAdminMenuDestination, isHubRootLanding } from "@/lib/admin-hubs/define";
import { adminMenuPath } from "@/lib/admin-menu-path";
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";
import { requireCalendarDate } from "@/lib/club-time";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";
import { UNSUPPORTED_CHARGE_CURRENCY_ADMIN_MESSAGE } from "@/lib/stripe-charge-currency";
import { PRIVACY_RECIPIENTS } from "@/lib/privacy-recipient-classification";
import { stripComments } from "./support/strip-comments";
import { ANTHROPIC_API_KEY_CARD_HEADING } from "@/lib/anthropic-key-slots";
import { DIAGNOSTICS_ASK_BLOCKED_COPY } from "@/lib/diagnostics/answer/contract";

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

  // ALP-908: three places send an officer to AI Diagnostics' dedicated key, and
  // for a while none of them named a screen that had a field for it. They now
  // name one place, the card's own heading, and the card renders that heading.
  it("sends every pointer to the AI Diagnostics key to the one card that saves it", () => {
    const keyCard = `${expectedPath("ai-diagnostics")} → ${ANTHROPIC_API_KEY_CARD_HEADING}`;
    const moduleCard = resolveModuleDependencies(
      MODULE_DEFINITIONS.aiDiagnostics,
      { currencyCode: "NZD", locale: "en-NZ" },
      adminMenuPath,
    ).join("\n");
    expect(moduleCard).toContain(`in ${keyCard} (`);
    expect(DIAGNOSTICS_ASK_BLOCKED_COPY.not_configured.nextStep).toBe(`A Full Admin can add it in ${keyCard}.`);
    const guide = fs.readFileSync(path.join(ROOT, "docs/ai-diagnostics/deployment.md"), "utf8");
    expect(guide).toContain(`**${keyCard}**`);
    expect(guide).not.toMatch(/API key\*\* in \*\*Admin → Club settings → Integrations/);
    const cardSource = fs.readFileSync(
      path.join(ROOT, "src/components/admin/anthropic-api-key-card.tsx"),
      "utf8",
    );
    expect(cardSource).toContain("<CardTitle headingLevel={2}>{ANTHROPIC_API_KEY_CARD_HEADING}</CardTitle>");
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

/**
 * The one definition of a step marker, which every rule below is built from.
 * `GAP` is what may sit between a word and its marker: a space, a line break,
 * a non-breaking space (typed, or as `&nbsp;`, `&#160;`, `&#xA0;`). `MARKER` is
 * the glyph in every spelling a string or JSX text takes: `→`, `›`, `->`, and
 * `&rarr;`, `&rsaquo;`, `&#8594;`, `&#x2192;`, `&#8250;`, `&#x203A;`, `&gt;`,
 * `-&gt;`. A bare `>` is not in it: it is also the end of a type argument or of
 * a tag, so a rule takes it only after a space (`BARE`), never straight after
 * a word.
 */
const GAP = String.raw`(?:\s|&nbsp;|&#160;|&#[xX][aA]0;)`;
const MARKER = String.raw`(?:→|›|->|&rarr;|&rsaquo;|&#8594;|&#[xX]2192;|&#8250;|&#[xX]203[aA];|-?&gt;)`;
const BARE = ">";
const STEP = String.raw`${GAP}*(?:${MARKER}|${BARE})${GAP}*`;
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
 * so `isFullAdmin>` is not one) then a step marker, with or without a gap, on
 * the same line or the next. A bare `>` counts only after a gap, so a type
 * argument such as `Array<Admin>` is not one. What follows the marker is not
 * read: whether it names a real menu label is `adminMenuPath`'s business, and
 * the point of this rule is that no direction is written by hand at all.
 */
const HAND_WRITTEN_DIRECTION = new RegExp(String.raw`(?<![A-Za-z])Admin(?:${GAP}*${MARKER}|${GAP}+${BARE})`);

/**
 * A direction that names a page without the word "Admin": a hub's or a page's
 * label, as the registry holds it, then a step marker ("Fees → Hut Fees"). The
 * labels are read from `ADMIN_HUBS`, `ADMIN_PAGES` and `ADMIN_RETIRED_PAGES`
 * (the name each merged page had, ALP-909), so this rule keeps no list of its
 * own, follows a renamed page, and refuses a direction to a page the menu no
 * longer has. A bare `>` is left out: after a one-word label such as "Members"
 * or "Setup" it is too often not a direction.
 */
const LABELLED_DIRECTION = (() => {
  const labels = new Set<string>([
    ...ADMIN_HUBS.map((hub) => hub.label),
    ...ADMIN_PAGES.map((page) => page.label),
    ...ADMIN_RETIRED_PAGES.map((page) => page.label),
  ]);
  const longestFirst = [...labels].sort((a, b) => b.length - a.length).map(escape);
  return new RegExp(String.raw`(?<![A-Za-z])(?:${longestFirst.join("|")})${GAP}*${MARKER}`);
})();

/*
 * What both rules still cannot see (the known blind spots):
 *  - a direction split across two literals or built by concatenation
 *    (`"Admin" + " → Lodges"`);
 *  - one that names a page by part of its name, or by an old name the registry
 *    does not record ("Feature modules": only a page merged away keeps its
 *    name, in `ADMIN_RETIRED_PAGES`, and that rule does read it), or without a
 *    registry label before the marker, or in lower case ("admin → lodges": the rules are case-sensitive,
 *    so ordinary words such as "admin" and "fees" stay clear of them);
 *  - markup between the word and the marker (`<b>Admin</b> →`);
 *  - a direction hidden by `stripComments`, which reads a `//` inside JSX text
 *    as the start of a comment, so text after it on that line is not read;
 *  - a registry label then a bare `>` ("Members > Lodges"): the label rule
 *    leaves a bare `>` out, for the reason given beside it;
 *  - a marker spelling not listed above; and
 *  - any file outside `src` and the TypeScript files in `scripts` (`.mjs` and `.sh` scripts, prisma, docs, e2e).
 */

/** Where the rules below read: the app, and the TypeScript scripts (ALP-909: a trial scan of both found no direction in `scripts`). */
const SCANNED_ROOTS = ["src", "scripts"];

/** Every scanned source file: not a test, and not a `__tests__` folder. No file is exempt from the rules below. */
function scannedFiles(): string[] {
  return SCANNED_ROOTS.flatMap((root) => sourceFiles(path.join(ROOT, root)));
}

/** Every source file under `dir`, by the same rule. */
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
  return directionsIn(code, HAND_WRITTEN_DIRECTION);
}

/** Each label-led direction in `source` ("Fees → Hut Fees"), comments left out. */
function labelledDirectionsIn(source: string): string[] {
  return directionsIn(stripComments(source), LABELLED_DIRECTION);
}

function directionsIn(code: string, rule: RegExp): string[] {
  const found = new RegExp(rule.source, "g");
  return [...code.matchAll(found)].map((hit) => code.slice(hit.index, hit.index + 40).replace(/\s+/g, " "));
}

describe("no rendered instruction writes an admin direction by hand", () => {
  it("reads the app's source and the TypeScript scripts", () => {
    const scanned = scannedFiles().map((file) => path.relative(ROOT, file).split(path.sep).join("/"));
    expect(scanned.some((file) => file.startsWith("src/"))).toBe(true);
    expect(scanned.some((file) => file.startsWith("scripts/"))).toBe(true);
  });

  it("finds none in the app's or the scripts' source", () => {
    const offenders = scannedFiles().flatMap((file) =>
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
      // The marker numerically: decimal and hex references to → and ›.
      `<p>Set it at Admin &#8594; Lodges</p>`,
      `<p>Set it at Admin &#x2192; Lodges</p>`,
      `<p>Set it at Admin &#8250; Lodges</p>`,
      `<p>Set it at Admin &#x203A; Lodges</p>`,
      // No gap before the marker.
      `<p>Set it at Admin&gt; Lodges</p>`,
      `<p>Set it at Admin→ Lodges</p>`,
      // A non-breaking space before the marker: typed, and as a reference.
      `<p>Set it at Admin\u00A0→ Lodges</p>`,
      `<p>Set it at Admin&nbsp;→ Lodges</p>`,
      `<p>Set it at Admin&nbsp;&rarr; Lodges</p>`,
      `<p>Set it at Admin&#160;&gt; Lodges</p>`,
      `<p>Set it at Admin&#xA0;&rarr; Lodges</p>`,
      // A line break after the marker, and before it.
      `<p>Set it at Admin →\n          Lodges</p>`,
      `<p>assign it from Admin &gt;\n          Members.</p>`,
      `<p>Set it at Admin\n          → Lodges</p>`,
      `<p>Set it at Admin\n          &gt; Lodges</p>`,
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
      `const el = <Admin>text</Admin>;`,
      `const ok = isFullAdmin> 0;`,
      `const total = canAdmin -> 0;`,
      `const a = Admin => 1;`,
      "const a = `Set it at ${adminMenuPath(\"lodges\")}`;",
      `const a = "Admin dashboard";`,
      // Lower case is another word ("an admin > 0 ..."): the rule is case-sensitive on purpose.
      `const a = "the admin → lodges";`,
    ]) {
      expect(handWrittenDirectionsIn(fine), fine).toEqual([]);
    }
  });

  it("states its blind spots: what still gets past it", () => {
    for (const blind of [
      `const a = "Admin" + " → Lodges";`,
      `<p><b>Admin</b> → Lodges</p>`,
      `const a = "admin → lodges";`,
      `<p>Set it at Admin // → Lodges</p>`,
    ]) {
      expect(handWrittenDirectionsIn(blind), blind).toEqual([]);
    }
  });
});

describe("no rendered instruction names an admin page by label and a step", () => {
  it("finds none in the app's or the scripts' source", () => {
    const offenders = scannedFiles().flatMap((file) =>
      labelledDirectionsIn(fs.readFileSync(file, "utf8")).map((hit) => `${path.relative(ROOT, file)}: ${hit}`),
    );
    expect(offenders).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("reads its labels from the registry, and catches a hub or a page label then a marker", () => {
    const hub = ADMIN_HUBS[0]!.label;
    const page = ADMIN_PAGES[0]!.label;
    // A label with "&" in it, so the `&amp;` spelling of a label is really exercised.
    const ampersand = [...ADMIN_HUBS, ...ADMIN_PAGES].map((entry) => entry.label).find((label) => label.includes("&"))!;
    expect(ampersand).toBeTruthy();
    for (const direction of [
      `const a = "Go to ${hub} → somewhere";`,
      `const a = "Go to ${page} -> somewhere";`,
      `const a = "Go to ${ampersand} → somewhere";`,
      `<p>Go to ${ampersand.replaceAll("&", "&amp;")} &rarr; somewhere</p>`,
      `<p>Go to ${page}&#xA0;&rarr; somewhere</p>`,
      `<p>Go to ${page}\n  › somewhere</p>`,
    ]) {
      expect(labelledDirectionsIn(direction), direction).toHaveLength(1);
    }
  });

  it("catches the name of a page that was merged away, which the registry keeps", () => {
    expect(ADMIN_RETIRED_PAGES.length).toBeGreaterThan(0);
    for (const retired of ADMIN_RETIRED_PAGES) {
      expect(labelledDirectionsIn(`const a = "Go to ${retired.label} → somewhere";`), retired.label).toHaveLength(1);
    }
  });

  it("states its blind spot: a label then a bare `>` still gets past it", () => {
    const page = ADMIN_PAGES[0]!.label;
    expect(labelledDirectionsIn(`const a = "Go to ${page} > somewhere";`)).toEqual([]);
  });

  it("leaves a label with no marker, a comment, and a longer word alone", () => {
    const page = ADMIN_PAGES[0]!.label;
    for (const fine of [
      `const a = "Open ${page} now";`,
      `// ${page} → somewhere`,
      `const a = "x${page} → y";`,
    ]) {
      expect(labelledDirectionsIn(fine), fine).toEqual([]);
    }
  });
});

describe("no rendered instruction names a legacy sidebar group", () => {
  it("reads the legacy groups from the legacy sidebar", () => {
    expect(LEGACY_GROUPS).toEqual(expect.arrayContaining(["Setup & Configuration", "Monitoring & Support"]));
    expect(LEGACY_GROUPS).not.toContain("Finance");
  });

  it("finds none in the app's or the scripts' source", () => {
    const offenders = scannedFiles().flatMap((file) =>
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

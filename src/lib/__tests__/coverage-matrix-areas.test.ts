import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getAdminRouteRequirement } from "@/lib/admin-permissions";
import { ADMIN_HUBS, ADMIN_PAGES } from "@/lib/admin-hubs";
import { pathCovers } from "@/lib/admin-hubs/define";

// docs/COVERAGE_MATRIX.md keeps one row per admin route area (#4577). Its
// Summary count and rows drifted: it said 69 while the table had 81 rows and
// four areas had none, and four rows named a permission area the route map
// does not. The areas come from the hub registry's old paths (#4799), never a
// second directory listing of our own (INV-SSOT): the registry's suite ties
// each entry to its page on disk, and an old path does not change when its
// page moves under a hub, where the top-level directory on disk would.

const DOCS = path.join(process.cwd(), "docs");
const read = (relative: string) => fs.readFileSync(path.join(DOCS, relative), "utf8");

const MATRIX = read("COVERAGE_MATRIX.md");
const SCREEN_MAP = read("UX_FLOW_MAP.md");

const ROW = /^\| `([a-z0-9-]+)` \| ([^|]+) \|/;

const rows = MATRIX.split("\n").flatMap((line) => {
  if (!ROW.test(line)) return [];
  const [area, permission, hub, , guide] = line
    .slice(1, -1)
    .split(" | ")
    .map((cell) => cell.trim());
  return [{ area: area.slice(1, -1), permission, hub, guide }];
});

/** Each registered page's old top-level directory, including each hub root, which is a landing. */
const registeredAreas = Array.from(
  new Set(
    ADMIN_PAGES.map((page) => page.oldPath.slice("/admin/".length).split("/")[0]),
  ),
).sort();

/** The page an area opens on: the registered page with the shortest old path under `/admin/<area>`. */
function areaEntry(area: string) {
  const [entry] = ADMIN_PAGES.filter((page) => pathCovers(`/admin/${area}`, page.oldPath)).sort(
    (a, b) => a.oldPath.length - b.oldPath.length,
  );
  return entry;
}

/**
 * Where each redirect stub sends an officer, read from its `page.tsx`. A guide
 * for a stub's area documents the page it lands on, at that page's hub path.
 */
const STUB_TARGETS: Record<string, string> = {
  "booking-approvals": "booking-requests",
  "booking-change-requests": "booking-requests",
  "fee-configuration": "fees",
  "display-settings": "display-devices",
};

/**
 * Whether `text` gives `address` as a whole URL path: not inside a source path
 * such as `src/app/(admin)/admin/system/...`, and not as the prefix of a
 * longer path.
 */
function givesAddress(text: string, address: string): boolean {
  const escaped = address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w/)-])${escaped}(?![\\w-]|/\\w)`).test(text);
}

const hubLabel = (key: string) => ADMIN_HUBS.find((hub) => hub.key === key)?.label;
const screenPaths = new Set(
  [...SCREEN_MAP.matchAll(/^Screen: `(\/admin\/[^`]+)`\./gm)].map((match) => match[1]),
);

describe("COVERAGE_MATRIX.md admin areas (#4577)", () => {
  it("has exactly one row for every admin area directory, and no others", () => {
    const rowAreas = rows.map((row) => row.area);
    expect(new Set(rowAreas).size).toBe(rowAreas.length);
    expect([...rowAreas].sort()).toEqual(registeredAreas);
  });

  it("states the area count the table actually has", () => {
    const stated = /- \*\*(\d+)\*\* admin route areas/.exec(MATRIX);
    expect(stated, "the Summary's area-count bullet").not.toBeNull();
    expect(Number(stated?.[1])).toBe(rows.length);
  });

  it("names the permission area the route map resolves for each row", () => {
    const mismatches = rows.flatMap(({ area, permission }) => {
      const resolved = getAdminRouteRequirement(`/admin/${area}`)?.area;
      return resolved && permission.startsWith(resolved)
        ? []
        : [`${area}: matrix says "${permission}", route map says ${resolved}`];
    });
    expect(mismatches).toEqual([]);
  });
});

describe("admin areas at their hub addresses (#4813)", () => {
  it("names the hub each area's pages belong to", () => {
    const mismatches = rows.flatMap(({ area, hub }) => {
      const expected = hubLabel(areaEntry(area).hub);
      return hub === expected ? [] : [`${area}: matrix says "${hub}", registry says "${expected}"`];
    });
    expect(mismatches).toEqual([]);
  });

  it("gives each area a screen-map section at its entry page's hub path", () => {
    const missing = rows.flatMap(({ area }) => {
      const { hubPath } = areaEntry(area);
      return screenPaths.has(hubPath) ? [] : [`${area}: no "Screen: \`${hubPath}\`." in UX_FLOW_MAP.md`];
    });
    expect(missing).toEqual([]);
  });

  it("knows where every redirect stub lands", () => {
    const stubs = ADMIN_PAGES.filter((page) => page.kind === "stub").map((page) => page.id);
    expect(Object.keys(STUB_TARGETS).sort()).toEqual(stubs.sort());
  });

  it("gives each linked operator guide the hub path of the page it documents", () => {
    const missing = rows.flatMap(({ area, guide }) => {
      const link = /\]\(([^)#]+\.md)(?:#[^)]*)?\)/.exec(guide);
      if (guide.startsWith("—") || !link) return [];
      const entry = areaEntry(area);
      const page =
        entry.kind === "stub"
          ? ADMIN_PAGES.find((candidate) => candidate.id === STUB_TARGETS[entry.id])
          : entry;
      const { hubPath } = page ?? entry;
      return givesAddress(read(link[1]), hubPath) ? [] : [`${area}: ${link[1]} never gives ${hubPath}`];
    });
    expect(missing).toEqual([]);
  });
});

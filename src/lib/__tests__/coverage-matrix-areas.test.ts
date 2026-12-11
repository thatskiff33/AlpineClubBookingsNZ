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

const SRC = path.join(process.cwd(), "src");

/** The function body of `name` in `source`: from its declaration to the next top-level `}`. */
function functionBody(source: string, name: string): string | undefined {
  const start = source.search(new RegExp(`function ${name}\\b`));
  if (start === -1) return undefined;
  const end = source.indexOf("\n}", start);
  return source.slice(start, end === -1 ? undefined : end);
}

/**
 * Where a redirect stub sends an officer, read from its own `page.tsx` rather
 * than a hand-held copy (INV-SSOT): the registry id its `redirect(...)` names,
 * either as `adminHref("<id>")` or inside the helper it calls, followed one
 * import deep. Undefined when the stub names no registered page that way.
 */
function stubTarget(stubHubPath: string): string | undefined {
  const file = path.join(SRC, "app/(admin)", stubHubPath, "page.tsx");
  const source = fs.readFileSync(file, "utf8");
  const call = /redirect\(\s*(\w+)\(\s*(?:"([\w-]+)")?/.exec(source);
  if (!call) return undefined;
  const [, helper, literal] = call;
  if (helper === "adminHref") return literal;
  const from = new RegExp(`import \\{[^}]*\\b${helper}\\b[^}]*\\} from "@/([^"]+)"`).exec(source);
  if (!from) return undefined;
  const helperSource = fs.readFileSync(path.join(SRC, `${from[1]}.ts`), "utf8");
  const ids = [...(functionBody(helperSource, helper) ?? "").matchAll(/adminHref\("([\w-]+)"\)/g)];
  return ids.length === 1 ? ids[0][1] : undefined;
}

const STUB_TARGETS: ReadonlyMap<string, string | undefined> = new Map(
  ADMIN_PAGES.filter((page) => page.kind === "stub").map((page) => [
    page.id,
    stubTarget(page.hubPath),
  ]),
);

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

  it("reads where every redirect stub lands from its page.tsx", () => {
    const unresolved = [...STUB_TARGETS].flatMap(([id, target]) =>
      target && ADMIN_PAGES.some((page) => page.id === target && page.kind !== "stub")
        ? []
        : [`${id}: its page.tsx names no registered page (${target ?? "none"})`],
    );
    expect(STUB_TARGETS.size).toBeGreaterThan(0);
    expect(unresolved).toEqual([]);
  });

  it("gives each linked operator guide the hub path of the page it documents", () => {
    const missing = rows.flatMap(({ area, guide }) => {
      const link = /\]\(([^)#]+\.md)(?:#[^)]*)?\)/.exec(guide);
      if (guide.startsWith("—") || !link) return [];
      const entry = areaEntry(area);
      const page =
        entry.kind === "stub"
          ? ADMIN_PAGES.find((candidate) => candidate.id === STUB_TARGETS.get(entry.id))
          : entry;
      const { hubPath } = page ?? entry;
      return givesAddress(read(link[1]), hubPath) ? [] : [`${area}: ${link[1]} never gives ${hubPath}`];
    });
    expect(missing).toEqual([]);
  });
});

/*
 * Every "Admin → …" menu path in an operator guide, a root guide or a reference
 * doc listed below names the hub menu the
 * registry builds (#4813), so a guide cannot keep an old sidebar group, or a
 * hub the page is not in, beside its new address. A path is read with its line
 * breaks folded, because a wrapped path is the one a substitution misses.
 */
const GUIDES = path.join(DOCS, "guides");
const operatorDocs = [
  ...fs.readdirSync(GUIDES).filter((name) => name.endsWith(".md")).map((name) => `docs/guides/${name}`),
  "docs/COVERAGE_MATRIX.md",
  "docs/UX_FLOW_MAP.md",
  "README.md",
  "CONFIGURATION.md",
  "DEPLOYMENT.md",
  "docs/ARCHITECTURE.md",
  "docs/AUTHORITATIVE_FEES.md",
  "docs/CONCURRENCY_AND_LOCKING.md",
  "docs/END_TO_END_TEST_MATRIX.md",
  "docs/INDUCTION_BASELINE_RUNBOOK.md",
  "docs/PRIVACY_RETENTION.md",
  "docs/PUBLIC_PAGE_CONTENT_TOKENS.md",
  "docs/SECURITY-ATTACK-SURFACE.md",
  "docs/STAGING_ACCESSIBILITY.md",
  "docs/STATE_MACHINES.md",
  "docs/ai-diagnostics/audit-admin-category-review.md",
  "docs/ai-diagnostics/deployment.md",
  "docs/ai-diagnostics/threat-model.md",
  "docs/ai-diagnostics/tool-pack-booking-membership.md",
  "docs/ai-diagnostics/tool-pack-finance.md",
  "docs/ai-diagnostics/tool-pack-support.md",
  "docs/ai-diagnostics/tools.md",
  "docs/ai-diagnostics/ux.md",
  "docs/config-transfer/decisions/ADR-003-install-seed-integration.md",
  "docs/design/booking-import.md",
  "docs/invariants/adult-member-hosting.md",
  "docs/invariants/analytics-and-privacy.md",
  "docs/invariants/booking-modifications.md",
  "docs/invariants/operations.md",
  "docs/invariants/subscription-lockout-pricing.md",
  "docs/lobby-display/README.md",
  "docs/lobby-display/config-transfer-workflow.md",
  "docs/lobby-display/design.md",
  "docs/lobby-display/operating.md",
  "docs/lobby-display/seeds/README.md",
  "docs/xero/ARCHITECTURE.md",
  "docs/IMPLEMENTATION_GUIDE.md",
  "docs/PRODUCTION_UPGRADE_RUNBOOK.md",
  "docs/config-transfer/README.md",
  "docs/MAINTENANCE.md",
  "docs/adopters/configure-or-fork.md",
  "docs/SECURITY.md",
].map((name) => ({ name, text: fs.readFileSync(name, "utf8").replace(/\s+/g, " ") }));

const ARROW = String.raw`\s*(?:→|->| > )\s*`;
const byLength = (labels: readonly string[]) => [...labels].sort((a, b) => b.length - a.length);
const startsWithLabel = (text: string, labels: readonly string[]) =>
  byLength(labels).find((label) => new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(text));

/** One "Admin → …" path's fault, or undefined when it starts with a hub and that hub's page. */
function menuPathFault(after: string): string | undefined {
  const hub = startsWithLabel(after, ADMIN_HUBS.map((candidate) => candidate.label));
  if (!hub) return `"${after.slice(0, 40)}" does not start with a hub`;
  const rest = after.slice(hub.length);
  const step = new RegExp(`^${ARROW}`).exec(rest);
  if (!step) return undefined;
  const key = ADMIN_HUBS.find((candidate) => candidate.label === hub)?.key;
  const pages = ADMIN_PAGES.filter((page) => page.hub === key).map((page) => page.label);
  const next = rest.slice(step[0].length).replace(/^(?:\*\*\s*|\[)+/, "");
  return startsWithLabel(next, pages) ? undefined : `"${after.slice(0, 60)}": no ${hub} page starts "${next.slice(0, 25)}"`;
}

describe("operator guides' admin menu paths (#4813)", () => {
  it("start every Admin → path with a hub and one of that hub's pages", () => {
    const faults = operatorDocs.flatMap(({ name, text }) =>
      [...text.matchAll(new RegExp(`Admin${ARROW}`, "g"))].flatMap((match) => {
        const fault = menuPathFault(text.slice((match.index ?? 0) + match[0].length));
        return fault ? [`${name}: ${fault}`] : [];
      }),
    );
    expect(faults).toEqual([]);
  });

  it("give each address the hub and page labels the registry gives it", () => {
    const pageAt = new Map(ADMIN_PAGES.map((page) => [page.hubPath, page]));
    const lines = operatorDocs.flatMap(({ name, text }) =>
      [...text.matchAll(/\*\*Admin\s*(?:→|->)\s*([^*]+?)\*\*[\s,(]*`(\/admin\/[^`?#\s]*)/g)].map(
        (match) => ({ name, labels: match[1].split(/\s*(?:→|->)\s*/), address: match[2] }),
      ),
    );
    expect(lines.length).toBeGreaterThan(50);
    const mismatches = lines.flatMap(({ name, labels, address }) => {
      const page = pageAt.get(address);
      if (!page) return [`${name}: ${address} is not a registered hub address`];
      const hub = hubLabel(page.hub);
      const expected = page.kind === "landing" ? [hub] : [hub, page.label];
      const given = labels.slice(0, expected.length);
      return given.join(" → ") === expected.join(" → ")
        ? []
        : [`${name}: ${address} is "${labels.join(" → ")}", registry says "${expected.join(" → ")}"`];
    });
    expect(mismatches).toEqual([]);
  });
});

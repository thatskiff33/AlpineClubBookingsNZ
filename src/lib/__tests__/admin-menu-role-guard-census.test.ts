/**
 * The menu preference never reaches a permission guard (C14 #4811).
 *
 * Walks each guard's import graph, including re-exports and dynamic imports,
 * and fails if `admin-menu-role` is reachable. A hardcoded cookie name in a
 * guard, or in any file it reaches, would be the same leak, so their source is
 * checked for that too.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { ADMIN_MENU_ROLE_COOKIE } from "@/lib/admin-menu-role";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

import { relative, walk } from "./support/provider-mount-census";
import { stripComments } from "./support/strip-comments";

const ROOT = process.cwd();
const SRC = path.join(ROOT, "src");
const SWITCHER = path.join(SRC, "lib/admin-menu-role.ts");
const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs"];

/** Guards that decide access. None of them may reach the menu preference. */
const GUARDS = [
  "src/lib/session-guards.ts",
  "src/lib/admin-layout-guard.ts",
  "src/lib/admin-permissions.ts",
  "src/lib/finance-api-auth.ts",
  "src/lib/finance-auth.ts",
  "src/proxy.ts",
  "src/lib/admin-hubs/security-map.ts",
  "src/lib/two-factor-gate.ts",
];

const RUNTIME_IMPORT =
  /^[ \t]*(?:import|export)\s+(?!type[\s{])(?:[^;'"]*?\bfrom\s+)?["']([^"']+)["']/gm;
const DYNAMIC_IMPORT = /(?:\bimport|\brequire)\s*\(\s*(["'`])([^"'`$]+)\1\s*[,)]/g;

function specifiers(text: string): string[] {
  return [
    ...[...text.matchAll(RUNTIME_IMPORT)].map((match) => match[1]),
    ...[...stripComments(text).matchAll(DYNAMIC_IMPORT)].map((match) => match[2]),
  ];
}

function resolveSpecifier(fromFile: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith("@/")) {
    base = path.join(SRC, specifier.slice(2));
  } else if (specifier.startsWith(".")) {
    base = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return null;
  }
  for (const ext of ["", ...EXTENSIONS]) {
    const candidate = base + ext;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  for (const ext of EXTENSIONS) {
    const candidate = path.join(base, `index${ext}`);
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Every file reachable from `start`, including `start`. */
function reachableFrom(start: string): string[] {
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const specifier of specifiers(source)) {
      const next = resolveSpecifier(file, specifier);
      if (next && !seen.has(next)) queue.push(next);
    }
  }
  return [...seen];
}

describe("permission guards do not import the menu-role switcher", () => {
  it("the switcher module exists, so an empty walk cannot pass", () => {
    expect(existsSync(SWITCHER)).toBe(true);
  });

  it.each(GUARDS)("%s does not reach admin-menu-role", (relative) => {
    const start = path.join(ROOT, relative);
    const reached = reachableFrom(start);
    expect(reached.length).toBeGreaterThan(1);
    expect(reached).not.toContain(SWITCHER);
    // The cookie name spelled out anywhere the guard reaches, not only in the
    // guard itself, would read the preference without importing the module.
    const naming = reached
      .filter((file) => stripComments(readFileSync(file, "utf8")).includes(ADMIN_MENU_ROLE_COOKIE))
      .map((file) => path.relative(ROOT, file));
    expect(naming).toEqual([]);
  });

  it("the layout guard's graph still reaches the permission matrix, so the walk is not blind", () => {
    const reached = reachableFrom(path.join(ROOT, "src/lib/admin-layout-guard.ts"));
    expect(reached).toContain(path.join(SRC, "lib/admin-permissions.ts"));
  });
});

describe("the staff layouts read the menu only through the shared rule", () => {
  // `loadAdminSidebarMenu` (C18 #4815) is the one place the menu cookie is
  // read; `admin-sidebar-menu.test.ts` proves it is not read while hubs are
  // off or during a preview. Each layout only calls it and hands the result to
  // the sidebar.
  const helper = stripComments(
    readFileSync(path.join(ROOT, "src/lib/admin-sidebar-menu.ts"), "utf8"),
  );
  // Every file under src/app that renders the sidebar, found on disk so a new
  // staff layout cannot draw the menu without being checked here.
  const LAYOUTS = walk(path.join(SRC, "app"), (name) => /\.(?:tsx|jsx)$/.test(name))
    .filter((file) => stripComments(readFileSync(file, "utf8")).includes("<AdminSidebar"))
    .map(relative)
    .sort();

  it("finds every layout that renders the sidebar, the admin and finance ones among them", () => {
    expect(LAYOUTS.length).toBeGreaterThan(0);
    expect(LAYOUTS).toEqual(
      expect.arrayContaining([
        "src/app/(admin)/layout.tsx",
        "src/app/(finance)/finance/layout.tsx",
      ]),
    );
  }, CENSUS_TIMEOUT_MS);

  it("reads the cookie once, after the hubs-off and preview returns", () => {
    expect(helper.match(/resolveAdminMenu\(/g)).toEqual(["resolveAdminMenu("]);
    expect(helper.match(/cookies\(\)/g)).toEqual(["cookies()"]);
    const offAt = helper.indexOf("if (!ADMIN_HUBS_LIVE) return {};");
    const previewAt = helper.indexOf("if (previewMatrix) return");
    const cookieAt = helper.indexOf("cookies()");
    expect(offAt).toBeGreaterThan(-1);
    expect(previewAt).toBeGreaterThan(offAt);
    expect(cookieAt).toBeGreaterThan(previewAt);
  });

  for (const layout of LAYOUTS) {
    const source = stripComments(readFileSync(path.join(ROOT, layout), "utf8"));

    it(`${layout} takes the menu from the shared rule and never reads the cookie itself`, () => {
      expect(source.match(/loadAdminSidebarMenu\(/g)).toEqual(["loadAdminSidebarMenu("]);
      expect(source).not.toContain("resolveAdminMenu(");
      expect(source).not.toContain("ADMIN_MENU_ROLE_COOKIE");
    });

    it(`${layout} passes the menu to the sidebar and not to the command palette`, () => {
      const sidebarAt = source.indexOf("<AdminSidebar");
      expect(source.slice(sidebarAt, source.indexOf("/>", sidebarAt))).toContain(
        "{...sidebarMenu}",
      );
      const paletteAt = source.indexOf("<AdminCommandPalette");
      const palette = source.slice(paletteAt, source.indexOf("/>", paletteAt));
      expect(palette).not.toContain("sidebarMenu");
      expect(palette).not.toContain("menuHubKeys");
      expect(palette).not.toContain("menuRoles");
      expect(palette).not.toContain("selectedMenuRole");
    });
  }
});

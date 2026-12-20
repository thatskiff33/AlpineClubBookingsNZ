/**
 * The menu preference never reaches a permission guard (C14 #4811).
 *
 * Walks each guard's import graph, including re-exports and dynamic imports,
 * and fails if `admin-menu-role` is reachable. A hardcoded cookie name in a
 * guard, or in any file it reaches, would be the same leak, so their source is
 * checked for that too.
 *
 * A route, page or action outside those graphs could still read the cookie, so
 * a second census walks every tracked non-test file under `src` and holds the
 * files that touch the preference to a closed list.
 */
import { execFileSync } from "node:child_process";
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
/** The one reader of the cookie. Whatever calls it holds the menu preference. */
const READER = path.join(SRC, "lib/admin-sidebar-menu.ts");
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

/**
 * Every non-test source file that touches the menu preference, with why. A file
 * touches it when its code (comments stripped) names `ADMIN_MENU_ROLE_COOKIE`,
 * spells the cookie name (in a string, a template or a regular expression), or
 * has a run-time import of the switcher module or of the sidebar reader that
 * calls it. A type-only import does not count: it carries no value.
 */
const MENU_ROLE_TOUCHERS: Readonly<Record<string, string>> = {
  "src/lib/admin-menu-role.ts": "defines the cookie name, its options and the parser",
  "src/lib/admin-sidebar-menu.ts": "the one reader: chooses which hubs the sidebar lists",
  "src/app/api/admin/menu-role/route.ts": "the one writer: saves only a role the caller holds",
  "src/app/(admin)/layout.tsx": "calls the shared reader; passes the result to the sidebar only",
  "src/app/(finance)/finance/layout.tsx":
    "calls the shared reader; passes the result to the sidebar only",
};

/**
 * Module paths in `from "..."`, `import "..."`, `import("...")` and
 * `require("...")`, blanked before the name is matched, so a path ending in
 * the switcher's file name (`@/lib/admin-menu-role`) is not read as the cookie.
 */
const MODULE_PATH = /(\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'`])[^"'`]*\2/g;

/**
 * The cookie name as written in a string, a template or a regular expression
 * (`/admin-menu-role=([^;]*)/`, `/\badmin-menu-role=/`, `/;\sadmin-menu-role=/`:
 * any escaped letter may come just before it). A longer name
 * (`admin-menu-role-guard`) is not the cookie. A name built at run time
 * (`"admin-menu-" + "role"`) is not seen.
 */
const COOKIE_NAME = new RegExp(
  `(?:(?<=\\\\[A-Za-z])|(?<![\\w.$-]))${ADMIN_MENU_ROLE_COOKIE}(?![\\w-])`,
);

function namesCookie(code: string): boolean {
  return COOKIE_NAME.test(code.replace(MODULE_PATH, "$1$2$2"));
}

/** Tracked files only, so an untracked probe needs `git add -N` to be seen. */
function trackedSourceFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z", "src"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    .filter((file) => !/(^|\/)__tests__\//.test(file))
    .filter((file) => !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file))
    .filter((file) => !file.startsWith("src/test/"))
    .filter((file) => existsSync(path.join(ROOT, file)));
}

function touchesMenuRole(file: string): boolean {
  const absolute = path.join(ROOT, file);
  const source = readFileSync(absolute, "utf8");
  if (
    !source.includes(ADMIN_MENU_ROLE_COOKIE) &&
    !source.includes("ADMIN_MENU_ROLE_COOKIE") &&
    !source.includes(path.basename(SWITCHER, ".ts")) &&
    !source.includes(path.basename(READER, ".ts"))
  ) return false;
  const code = stripComments(source);
  if (code.includes("ADMIN_MENU_ROLE_COOKIE") || namesCookie(code)) return true;
  return specifiers(code).some((specifier) => {
    const resolved = resolveSpecifier(absolute, specifier);
    return resolved === SWITCHER || resolved === READER;
  });
}

describe("the cookie-name match", () => {
  it.each([
    `cookies().get("admin-menu-role")`,
    "const name = 'admin-menu-role';",
    "header.includes(`admin-menu-role=`)",
    String.raw`const re = /(?:^|;\s*)admin-menu-role=([^;]*)/;`,
    String.raw`const role = raw.match(/admin-menu-role=([^;]*)/)?.[1];`,
    String.raw`const role = /\badmin-menu-role=([^;]*)/.exec(raw)?.[1];`,
    String.raw`const role = /;\sadmin-menu-role=([^;]*)/.exec(raw)?.[1];`,
  ])("flags %s", (code) => {
    expect(namesCookie(code)).toBe(true);
  });

  it.each([
    `import { x } from "@/lib/admin-menu-role";`,
    `import { x } from "./admin-menu-role";`,
    `import("../lib/admin-menu-role.ts")`,
    `export { x } from "./admin-menu-role";`,
    `const m = require("./admin-menu-role");`,
    `import "admin-menu-role-guard";`,
    "const key = ADMIN_MENU_ROLE_COOKIE;",
  ])("ignores %s", (code) => {
    expect(namesCookie(code)).toBe(false);
  });
});

describe("only the listed files touch the menu-role cookie", () => {
  const touching = () => trackedSourceFiles().filter(touchesMenuRole).sort();

  it("no unlisted file names the cookie or imports the switcher or its reader at run time", () => {
    const unlisted = touching().filter((file) => !(file in MENU_ROLE_TOUCHERS));
    expect(unlisted).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("every listed file still touches it, so the list cannot go stale", () => {
    const found = touching();
    const stale = Object.keys(MENU_ROLE_TOUCHERS).filter((file) => !found.includes(file));
    expect(stale).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("the scan saw the source tree, so an empty walk cannot pass", () => {
    expect(trackedSourceFiles().length).toBeGreaterThan(100);
  }, CENSUS_TIMEOUT_MS);
});

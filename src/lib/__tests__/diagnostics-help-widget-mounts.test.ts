/**
 * Every admin-shaped Help bubble offers the Diagnostics tab, and only to someone the
 * ask route would admit (ALP-947).
 *
 * The tab appears when `HelpWidgetAdmin` is given a `diagnostics` prop, and its PRESENCE
 * is the permission: nothing on the widget side re-checks. So the rule has to be held
 * where the widget is mounted. There are exactly two mounts — the admin layout, which
 * `guardAdminLayout` has admitted, and the finance layout, which `requireFinanceViewer`
 * has admitted — and a third mount that forgot the prop would silently give its officers
 * no Diagnostics tab, while one that passed it without a guard would grant the tab
 * unchecked.
 *
 * A finance viewer holds `finance:view`, so holds an admin area, which is exactly the
 * admission `POST /api/admin/ai-diagnostics/ask` applies (`permission: "any-admin"`):
 * the two sets cannot differ. `hasFinanceViewerAccessFromMatrix` below is what pins it.
 */

import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { stripComments } from "@/lib/__tests__/support/strip-comments";
import {
  ADMIN_PERMISSION_AREAS,
  hasAnyAdminAreaFromMatrix,
  hasFinanceViewerAccessFromMatrix,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const MOUNTS = [
  { file: "src/app/(admin)/layout.tsx", scope: "admin", guard: "guardAdminLayout" },
  { file: "src/app/(finance)/finance/layout.tsx", scope: "finance", guard: "requireFinanceViewer" },
] as const;

function read(file: string): string {
  return stripComments(fs.readFileSync(path.join(process.cwd(), file), "utf8"));
}

function sourcesMounting(tag: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".tsx") && read(path.relative(process.cwd(), full)).includes(tag)) {
        found.push(path.relative(process.cwd(), full).split(path.sep).join("/"));
      }
    }
  };
  walk(path.join(process.cwd(), "src/app"));
  return found.sort();
}

describe("the Help bubble's Diagnostics tab is granted where the surface is guarded (ALP-947)", { timeout: CENSUS_TIMEOUT_MS }, () => {
  it("mounts HelpWidgetAdmin in exactly the admin and finance layouts", () => {
    expect(sourcesMounting("<HelpWidgetAdmin")).toEqual(
      MOUNTS.map((mount) => mount.file).sort(),
    );
  });

  it.each(MOUNTS)("$file passes the module flag as `diagnostics` and sits behind $guard", ({ file, scope, guard }) => {
    const source = read(file);
    const mount = source.slice(source.indexOf("<HelpWidgetAdmin"));
    expect(mount).toContain(`scope="${scope}"`);
    expect(mount).toMatch(
      /diagnostics=\{\{\s*moduleEnabled:\s*effectiveModules\.aiDiagnostics\s*\}\}/,
    );
    expect(source).toContain(guard);
  });

  it("admits a finance viewer to the ask route's any-admin rule, so no officer sees a tab the route refuses", () => {
    const matrix = Object.fromEntries(
      ADMIN_PERMISSION_AREAS.map((area) => [area.key, "none"]),
    ) as AdminPermissionMatrix;
    expect(hasFinanceViewerAccessFromMatrix(matrix)).toBe(false);
    const financeOnly = { ...matrix, finance: "view" } as AdminPermissionMatrix;
    expect(hasFinanceViewerAccessFromMatrix(financeOnly)).toBe(true);
    expect(hasAnyAdminAreaFromMatrix(financeOnly)).toBe(true);
  });
});

/**
 * Admin and finance screens show controls for the previewed role during a
 * role preview (C15 #4812), never for the Full Admin behind it.
 *
 * A screen that reads the session itself (`auth()` on the server,
 * `useSession()` on the client) and passes it to a role helper decides from
 * the actor's real roles. Those screens use `effectiveAdminPermission` and its
 * siblings in `src/lib/effective-admin-permission.ts`, or the hooks in
 * `src/hooks/use-admin-area-edit-access.ts`. Run by name: this census reads
 * source from disk, outside the import graph.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const SURFACES = ["src/app/(admin)", "src/app/(finance)", "src/components/admin"];

// Every helper that answers "what may this person do as an admin".
const ROLE_HELPERS = [
  "isFullAdmin",
  "hasAdminAreaAccess",
  "hasAdminAccess",
  "hasAdminPortalAccess",
  "hasFinanceViewerAccess",
  "hasFinanceManagerAccess",
  "canOpenAdminPath",
  "getAdminPermissionMatrix",
  "authorizationRoleFromAccessRoles",
  "hasAccessRole",
  "hasLodgeAccess",
  "getFirstAccessibleAdminHref",
];
const HELPER_CALL = new RegExp(`\\b(${ROLE_HELPERS.join("|")})\\(\\s*([A-Za-z_$][\\w$.?]*)`, "g");
const READS_SESSION = /\buseSession\(|\bauth\(\)/;

/**
 * Files that derive the matrix themselves and already apply the preview,
 * each with its reason.
 */
const PREVIEW_AWARE = new Map([
  [
    "src/app/(finance)/finance/layout.tsx",
    "reads the honoured preview and uses its matrix in place of the member's",
  ],
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) {
      if (name !== "__tests__") walk(file, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(file);
    }
  }
  return out;
}

describe("admin screens follow the role preview", () => {
  const files = SURFACES.flatMap((dir) => walk(path.join(ROOT, dir)));

  it("finds the admin screens, so an empty walk cannot pass", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it("never passes the session's own roles to a role helper", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const relative = path.relative(ROOT, file).split(path.sep).join("/");
      if (PREVIEW_AWARE.has(relative)) continue;
      const source = readFileSync(file, "utf8");
      if (!READS_SESSION.test(source)) continue;
      for (const match of source.matchAll(HELPER_CALL)) {
        const argument = match[2];
        if (argument.startsWith("effective")) continue;
        offenders.push(`${relative}: ${match[1]}(${argument}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("derives a page's matrix only through the preview-aware helper", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const relative = path.relative(ROOT, file).split(path.sep).join("/");
      if (PREVIEW_AWARE.has(relative)) continue;
      if (/\bgetAdminPermissionMatrix\(/.test(readFileSync(file, "utf8"))) {
        offenders.push(relative);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps each preview-aware exemption true", () => {
    for (const relative of PREVIEW_AWARE.keys()) {
      expect(readFileSync(path.join(ROOT, relative), "utf8")).toContain("preview");
    }
  });
});

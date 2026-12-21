import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { TOKEN_LINK_PATHS } from "@/lib/email-token-links";
import { APP_DIR, appRouteFiles } from "@/lib/__tests__/support/app-route-files";

const NOT_A_PAGE = new Map([
  ["/api/booking-calendar/", "A signed .ics file under Disallow: /api/"],
]);

const pages = [...appRouteFiles()].filter(({ file }) => basename(file) === "page.tsx");

function resolvePages(path: string) {
  return pages.filter(({ pattern }) => {
    if (!path.endsWith("/")) return pattern === path;
    return pattern.startsWith(path) && /^\[[\w-]+\]$/.test(pattern.slice(path.length));
  });
}

function* metadataFiles(page: string) {
  yield page;
  for (let dir = dirname(page); ; dir = dirname(dir)) {
    const layout = join(dir, "layout.tsx");
    if (existsSync(layout)) yield layout;
    if (dir === APP_DIR) break;
  }
}

function staticFields(value: ts.Expression | undefined, file: string) {
  if (!value || !ts.isObjectLiteralExpression(value)) throw new Error(`Expected static metadata in ${file}`);
  const fields = new Map<string, ts.Expression>();
  for (const property of value.properties) {
    if (
      !ts.isPropertyAssignment(property) ||
      !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ||
      fields.has(property.name.text)
    ) {
      throw new Error(`Cannot verify indirect or duplicate metadata in ${file}`);
    }
    fields.set(property.name.text, property.initializer);
  }
  return fields;
}

function robotsDeclaration(file: string) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (!clause || (ts.isNamedExports(clause) && clause.elements.some(
        ({ name }) => name.text === "metadata" || name.text === "generateMetadata",
      ))) {
        throw new Error(`Cannot verify re-exported metadata in ${file}`);
      }
      continue;
    }
    if (!ts.isVariableStatement(statement) && !ts.isFunctionDeclaration(statement)) continue;
    if (!statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isFunctionDeclaration(statement)) {
      if (statement.name?.text === "generateMetadata") {
        throw new Error(`Cannot verify dynamic robots metadata in ${file}`);
      }
      continue;
    }
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (name.getText(source) === "generateMetadata") {
        throw new Error(`Cannot verify dynamic robots metadata in ${file}`);
      }
      if (name.getText(source) === "metadata") return staticFields(initializer, file).get("robots");
    }
  }
}

describe("emailed token pages stay out of search results", () => {
  it("resolves every registered path except the signed calendar file", () => {
    expect(TOKEN_LINK_PATHS.filter((path) => !resolvePages(path).length)).toEqual([...NOT_A_PAGE.keys()]);
  });

  const pagePaths = TOKEN_LINK_PATHS.filter((path) => !NOT_A_PAGE.has(path));
  it.each([...pagePaths, "/register"])("%s has noindex on the nearest robots declaration", (path) => {
    const matches = resolvePages(path);
    expect(matches).toHaveLength(1);
    const [page] = matches;
    if (!page) throw new Error(`No page found for ${path}`);
    for (const candidate of metadataFiles(page.file)) {
      const robots = robotsDeclaration(candidate);
      if (robots === undefined) continue;
      if (ts.isStringLiteralLike(robots)) {
        expect(robots.text.split(",").map((part) => part.trim()).sort(), candidate).toEqual(["nofollow", "noindex"]);
      } else {
        const fields = staticFields(robots, candidate);
        for (const field of ["index", "follow"]) {
          expect(fields.get(field)?.kind, `${candidate}: ${field} must be false`).toBe(ts.SyntaxKind.FalseKeyword);
        }
      }
      return;
    }
    expect.fail(`No robots metadata found for ${path}`);
  });
});

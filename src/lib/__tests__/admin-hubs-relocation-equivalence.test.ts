import { describe, expect, it } from "vitest";
import { ADMIN_PAGES, canonicalAdminPathname, servedAdminPathname } from "@/lib/admin-hubs";
import type { AdminHubPage } from "@/lib/admin-hubs/define";

/**
 * C18 (#4815) review: `relocateAdminPathname` now parses each moved page's
 * paths once per registry array instead of on every call, which every
 * `adminHref` reaches while the hubs are live. This pins the rewrite to the
 * algorithm it replaced, kept here verbatim as the oracle: the longest moved
 * page at or above the path wins, the earlier page on a tie, dynamic segments
 * carried across by name, the rest kept, anything uncovered unchanged.
 *
 * The oracle is frozen. A deliberate change to how paths relocate deletes this
 * test and pins the new rule directly; it never edits the copy to match.
 */
const DYNAMIC_PATH_SEGMENT = /^\[([^\]/]+)\]$/;
type RelocatedPath = "oldPath" | "hubPath";

function previousRelocation(
  pathname: string,
  pages: readonly AdminHubPage[],
  from: RelocatedPath,
  to: RelocatedPath,
): string {
  const segments = pathname.split("/");
  let best: { page: AdminHubPage; params: Map<string, string>; length: number } | null = null;
  for (const page of pages) {
    if (!page.moved || page.hubPath === page.oldPath) continue;
    const pattern = page[from].split("/");
    if (pattern.length > segments.length) continue;
    if (best && pattern.length <= best.length) continue;
    const params = new Map<string, string>();
    const matches = pattern.every((segment, index) => {
      const value = segments[index]!;
      const dynamic = DYNAMIC_PATH_SEGMENT.exec(segment);
      if (!dynamic) return segment === value;
      params.set(dynamic[1]!, value);
      return value !== "";
    });
    if (matches) best = { page, params, length: pattern.length };
  }
  if (!best) return pathname;
  const { page, params, length } = best;
  const head = page[to].split("/").map((segment) => {
    const dynamic = DYNAMIC_PATH_SEGMENT.exec(segment);
    return dynamic ? params.get(dynamic[1]!)! : segment;
  });
  return [...head, ...segments.slice(length)].join("/");
}

/** Every page's two paths as templates, filled in, nested beneath, emptied and trailing. */
function corpus(pages: readonly AdminHubPage[]): string[] {
  const paths = new Set<string>(["/", "/admin", "/dashboard", "/finance", "/admin/no-such-page"]);
  for (const page of pages) {
    for (const template of [page.oldPath, page.hubPath]) {
      const filled = template.replace(/\[[^\]/]+\]/g, "x123");
      for (const base of [template, filled, template.replace(/\[[^\]/]+\]/g, "")]) {
        paths.add(base);
        paths.add(`${base}/`);
        paths.add(`${base}/beneath`);
        paths.add(`${base}/x9/deeper`);
        paths.add(`${base}x`);
      }
    }
  }
  return [...paths];
}

describe("relocating an admin path (C18 #4815: parsed once, same answers)", () => {
  const registries: Array<[string, readonly AdminHubPage[]]> = [
    ["the registry", ADMIN_PAGES],
    ["every page moved", ADMIN_PAGES.map((page) => ({ ...page, moved: true }))],
    [
      "only the Finance hub moved",
      ADMIN_PAGES.map((page) => ({ ...page, moved: page.hub === "finance" })),
    ],
  ];

  it.each(registries)("answers as before, in both directions, for %s", (_name, pages) => {
    const paths = corpus(pages);
    expect(paths.length).toBeGreaterThan(1000);
    const differ = paths.flatMap((pathname) => {
      const oldForm = previousRelocation(pathname, pages, "hubPath", "oldPath");
      const hubForm = previousRelocation(oldForm, pages, "oldPath", "hubPath");
      const got = [
        canonicalAdminPathname(pathname, pages),
        servedAdminPathname(pathname, false, pages),
        servedAdminPathname(pathname, true, pages),
      ];
      const want = [oldForm, oldForm, hubForm];
      return got.every((value, index) => value === want[index])
        ? []
        : [`${pathname}: ${got.join(" | ")} != ${want.join(" | ")}`];
    });
    expect(differ).toEqual([]);
  });

  it("lets the longest moved page win, and the earlier page on a tie", () => {
    // The registry moves whole directories, so its nested pages relocate alike
    // whichever is read first; these pages do not, so the order decides.
    const base = ADMIN_PAGES.find((page) => page.kind === "page")!;
    const page = (id: string, oldPath: string, hubPath: string): AdminHubPage =>
      ({ ...base, id, oldPath, hubPath, moved: true }) as AdminHubPage;
    const pages = [
      page("zz-outer", "/admin/zz", "/admin/hub-a/zz"),
      page("zz-inner", "/admin/zz/inner", "/admin/hub-b/inner"),
      page("zz-any", "/admin/zz/inner/[id]", "/admin/hub-c/[id]"),
      page("zz-new", "/admin/zz/inner/new", "/admin/hub-d/new"),
    ];
    const cases: Array<[string, string]> = [
      ["/admin/zz/other", "/admin/hub-a/zz/other"],
      ["/admin/zz/inner/x", "/admin/hub-c/x"],
      ["/admin/zz/inner/new", "/admin/hub-c/new"],
      ["/admin/zz/inner/x/beneath", "/admin/hub-c/x/beneath"],
    ];
    for (const [oldUrl, hubUrl] of cases) {
      expect(servedAdminPathname(oldUrl, true, pages)).toBe(hubUrl);
      expect(previousRelocation(oldUrl, pages, "oldPath", "hubPath")).toBe(hubUrl);
    }
    expect(canonicalAdminPathname("/admin/hub-b/inner/x", pages)).toBe("/admin/zz/inner/x");
    expect(canonicalAdminPathname("/admin/hub-d/new/x", pages)).toBe("/admin/zz/inner/new/x");
  });

  it("is not vacuous: the corpus relocates nested and dynamic paths both ways", () => {
    const moved = ADMIN_PAGES.map((page) => ({ ...page, moved: true }));
    const dynamic = moved.find(
      (page) => page.oldPath !== page.hubPath && /\[[^\]/]+\]/.test(page.oldPath),
    )!;
    expect(dynamic).toBeDefined();
    const oldUrl = dynamic.oldPath.replace(/\[[^\]/]+\]/g, "x123");
    const hubUrl = dynamic.hubPath.replace(/\[[^\]/]+\]/g, "x123");
    expect(oldUrl).not.toBe(hubUrl);
    expect(canonicalAdminPathname(`${hubUrl}/beneath`, moved)).toBe(`${oldUrl}/beneath`);
    expect(servedAdminPathname(`${oldUrl}/beneath`, true, moved)).toBe(`${hubUrl}/beneath`);
    expect(servedAdminPathname("/admin/no-such-page", true, moved)).toBe("/admin/no-such-page");
  });
});

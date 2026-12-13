/**
 * Relocating an admin pathname between a moved page's old path and its hub
 * path (C3 #4800), split out of `index.ts` by the C18 (#4815) review, which
 * made it parse each page's paths once. Relative imports only, as everywhere
 * under `src/lib/admin-hubs/`: `next.config.ts` loads the registry.
 */
import type { AdminHubPage } from "./define";

/** One whole `[name]` path segment. */
export const DYNAMIC_PATH_SEGMENT = /^\[([^\]/]+)\]$/;

type RelocatedPath = "oldPath" | "hubPath";

/** A path segment parsed once: a literal, or the name of a `[name]` parameter. */
type PathSegment = { readonly literal: string } | { readonly param: string };

interface RelocationEntry {
  readonly oldPath: readonly PathSegment[];
  readonly hubPath: readonly PathSegment[];
}

function parsePath(path: string): readonly PathSegment[] {
  return path.split("/").map((segment) => {
    const dynamic = DYNAMIC_PATH_SEGMENT.exec(segment);
    return dynamic ? { param: dynamic[1]! } : { literal: segment };
  });
}

/**
 * Each MOVED page's two paths, parsed once per `pages` array and kept per
 * direction, longest `from` path first and in registry order within a length.
 * The first entry that matches is therefore the one the rule names: the
 * longest moved page at or above the path, the earlier page on a tie.
 */
const RELOCATION_ENTRIES = new WeakMap<
  readonly AdminHubPage[],
  Readonly<Record<RelocatedPath, readonly RelocationEntry[]>>
>();

function relocationEntries(
  pages: readonly AdminHubPage[],
  from: RelocatedPath,
): readonly RelocationEntry[] {
  let entries = RELOCATION_ENTRIES.get(pages);
  if (!entries) {
    const parsed = pages
      .filter((page) => page.moved && page.hubPath !== page.oldPath)
      .map((page) => ({ oldPath: parsePath(page.oldPath), hubPath: parsePath(page.hubPath) }));
    // Array.prototype.sort is stable, so registry order survives within a length.
    const longestFirst = (key: RelocatedPath) =>
      [...parsed].sort((a, b) => b[key].length - a[key].length);
    entries = { oldPath: longestFirst("oldPath"), hubPath: longestFirst("hubPath") };
    RELOCATION_ENTRIES.set(pages, entries);
  }
  return entries[from];
}

/** The parameters `pattern` binds at the head of `segments`, or null when it does not match. */
function matchHead(
  pattern: readonly PathSegment[],
  segments: readonly string[],
): Map<string, string> | null {
  for (let index = 0; index < pattern.length; index += 1) {
    const segment = pattern[index]!;
    const value = segments[index]!;
    if ("literal" in segment ? segment.literal !== value : value === "") return null;
  }
  const params = new Map<string, string>();
  pattern.forEach((segment, index) => {
    if ("param" in segment) params.set(segment.param, segments[index]!);
  });
  return params;
}

/**
 * `pathname` relocated from one of a MOVED page's two paths to the other: the
 * longest moved page whose `from` path is at or above it decides, its dynamic
 * segments carried across by name, whatever lies beneath kept. Anything no
 * moved page covers comes back unchanged. Only moved pages are read: an unmoved
 * page's hub path is served by nothing, so no browser can be at it.
 */
export function relocateAdminPathname(
  pathname: string,
  pages: readonly AdminHubPage[],
  from: RelocatedPath,
  to: RelocatedPath,
): string {
  const segments = pathname.split("/");
  for (const entry of relocationEntries(pages, from)) {
    const pattern = entry[from];
    if (pattern.length > segments.length) continue;
    const params = matchHead(pattern, segments);
    if (!params) continue;
    const head = entry[to].map((segment) =>
      "literal" in segment ? segment.literal : params.get(segment.param)!,
    );
    return [...head, ...segments.slice(pattern.length)].join("/");
  }
  return pathname;
}

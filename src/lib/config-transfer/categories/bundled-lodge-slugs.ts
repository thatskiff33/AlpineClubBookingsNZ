import type { PlanContext } from "../import-types";
import { folderLodgeSlug, lodgeFolderSegments } from "./lodge-config";

/** Lodges the bundle itself creates, when the import takes them too. */
export function bundledLodgeSlugs(ctx: PlanContext): Set<string> {
  if (!ctx.selectedCategories?.includes("lodge-config")) return new Set();
  return new Set(
    lodgeFolderSegments(ctx.files)
      .map((segment) => folderLodgeSlug(ctx.files, segment))
      .filter((slug): slug is string => slug !== null),
  );
}

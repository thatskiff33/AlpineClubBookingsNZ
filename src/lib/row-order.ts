import { compareOrdinal } from "@/lib/ordinal-order";

/** Oldest row first, and by id on a tie, so nothing counted over the rows depends on the order they were read in. */
export const oldestFirst = (a: { id: string; createdAt: Date }, b: { id: string; createdAt: Date }): number =>
  a.createdAt.getTime() - b.createdAt.getTime() || compareOrdinal(a.id, b.id);

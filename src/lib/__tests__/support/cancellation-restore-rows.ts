import { vi } from "vitest";

import { RESTORED_CREDIT_PREFIX } from "@/lib/member-credit-booking-rows";
import { matchesWhere } from "./prisma-where";

/**
 * A cancellation's restore row as a fake `memberCredit` store holds it
 * (ALP-916). `marked` is the row `restoreCreditFromBooking` has written since
 * 8 Jul 2026 (#1636); unmarked is one written before then, which carries no
 * `restoredFromBookingId` and was never backfilled. Every column a reader's
 * `where` can touch is present, so `matchesWhere` answers rather than throws.
 */
export function cancellationRestoreRow(input: {
  bookingId: string;
  marked: boolean;
  amountCents?: number;
  memberId?: string;
  id?: string;
  createdAt?: Date;
}) {
  return {
    id: input.id ?? `restore-${input.bookingId}`,
    memberId: input.memberId ?? "member-1",
    type: "CANCELLATION_REFUND",
    amountCents: input.amountCents ?? 3_000,
    description: `${RESTORED_CREDIT_PREFIX} ${input.bookingId.slice(0, 8)}`,
    sourceBookingId: input.bookingId,
    restoredFromBookingId: input.marked ? input.bookingId : null,
    appliedToBookingId: null,
    xeroCreditNoteId: null,
    outsideSpendConvergedAt: null,
    createdAt: input.createdAt ?? new Date("2026-06-01T00:00:00.000Z"),
  };
}

type OrderClause = Record<string, "asc" | "desc" | { sort: "asc" | "desc"; nulls?: "first" | "last" }>;

/**
 * Rows sorted as PostgreSQL would by a Prisma `orderBy`: each clause's field,
 * `asc` or `desc`, with `{ sort, nulls }` placing nulls where asked and the
 * default otherwise (last ascending, first descending). Dates compare by instant.
 */
function ordered<T extends Record<string, unknown>>(rows: T[], orderBy: OrderClause | OrderClause[] | undefined): T[] {
  const clauses = orderBy === undefined ? [] : Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((left, right) => {
    for (const clause of clauses) {
      const [field, spec] = Object.entries(clause)[0]!;
      const sort = typeof spec === "string" ? spec : spec.sort;
      const nulls = (typeof spec === "string" ? undefined : spec.nulls) ?? (sort === "asc" ? "last" : "first");
      const a = left[field] instanceof Date ? (left[field] as Date).getTime() : left[field];
      const b = right[field] instanceof Date ? (right[field] as Date).getTime() : right[field];
      if (a === b) continue;
      if (a === null || a === undefined) return nulls === "first" ? -1 : 1;
      if (b === null || b === undefined) return nulls === "first" ? 1 : -1;
      const cmp = (a as never) < (b as never) ? -1 : 1;
      return sort === "desc" ? -cmp : cmp;
    }
    return 0;
  });
}

/**
 * The `memberCredit` reads answered as PostgreSQL would over `rows`, through
 * the one `where` evaluator, so a reader that asks the wrong question gets the
 * wrong answer here too. `findFirst` honours `orderBy`, so a reader that orders
 * the wrong way picks the wrong row. `select` is not applied: each read returns
 * whole rows.
 */
export function memberCreditReads(rows: ReadonlyArray<Record<string, unknown>>) {
  const matching = (where: Record<string, unknown>) => rows.filter((row) => matchesWhere(row, where));
  return {
    findUnique: vi.fn(async ({ where }: { where: Record<string, unknown> }) => matching(where)[0] ?? null),
    findFirst: vi.fn(
      async ({ where, orderBy }: { where: Record<string, unknown>; orderBy?: OrderClause | OrderClause[] }) =>
        ordered(matching(where), orderBy)[0] ?? null,
    ),
    findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => matching(where)),
  };
}

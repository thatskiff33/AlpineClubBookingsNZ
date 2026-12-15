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
  };
}

/**
 * The `memberCredit` reads answered as PostgreSQL would over `rows`, through
 * the one `where` evaluator, so a reader that asks the wrong question gets the
 * wrong answer here too. `select` is not applied: each read returns whole rows.
 */
export function memberCreditReads(rows: ReadonlyArray<Record<string, unknown>>) {
  const matching = (where: Record<string, unknown>) => rows.filter((row) => matchesWhere(row, where));
  return {
    findUnique: vi.fn(async ({ where }: { where: Record<string, unknown> }) => matching(where)[0] ?? null),
    findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => matching(where)[0] ?? null),
    findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => matching(where)),
  };
}

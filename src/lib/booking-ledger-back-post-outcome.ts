/**
 * HOW ONE BOOKING'S BACK-POST ENDS (#3583 PR 2; split from
 * `booking-ledger-back-post.ts` for size, #4521): a refusal with what the census
 * would still say, the rollback that carries an outcome out of a transaction,
 * and how an error is read. Pure; the report's wording is `-report.ts`'s.
 */
import type { BackPostRefusal, BackPostStaleAcknowledgement, BookingBackPostOutcome } from "@/lib/booking-ledger-back-post-report";
import type { BookingLedgerEvaluation } from "@/lib/booking-ledger-projection-census";

export type CannotPost = Extract<BookingBackPostOutcome, { kind: "CANNOT_POST" }>;

export function cannotPost(bookingId: string, reason: BackPostRefusal, detail: string, evaluation?: BookingLedgerEvaluation, stale: BackPostStaleAcknowledgement[] = []): CannotPost {
  return {
    bookingId,
    kind: "CANNOT_POST",
    reason,
    detail,
    disagreements: (evaluation?.identities ?? [])
      .filter((identity) => identity.status === "DISAGREE")
      .map(({ identity, columnCents, ledgerCents, deltaCents }) => ({ identity, columnCents, ledgerCents, deltaCents })),
    coverage: evaluation?.coverage ?? [],
    integrity: (evaluation?.integrity ?? []).map((finding) => `${finding.kind} on line ${finding.lineId}: ${finding.detail}`),
    staleAcknowledgements: stale,
  };
}

/** Thrown to end a booking's transaction without committing it: a refusal, or any dry run. */
export class BackPostRollback extends Error {
  constructor(readonly outcome: BookingBackPostOutcome) {
    super("booking ledger back-post: rolled back");
    this.name = "BackPostRollback";
  }
}

export function namedClasses(evaluation: BookingLedgerEvaluation): string[] {
  const names = new Set<string>();
  for (const identity of evaluation.identities) {
    if (identity.status === "CLASSIFIED") for (const component of identity.explainedBy) names.add(component.name);
  }
  for (const instance of evaluation.bookingInstances) names.add(instance.name);
  return [...names].sort();
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * PostgreSQL's `lock_not_available` (SQLSTATE 55P03), read from the error's code
 * fields — through the driver adapter, Prisma reports it as P2010 with
 * `meta.driverAdapterError.cause.originalCode` — never from its message text.
 */
export function isLockTimeout(error: unknown, depth = 0): boolean {
  if (typeof error !== "object" || error === null || depth > 4) return false;
  const fields = error as { code?: unknown; originalCode?: unknown; meta?: unknown; driverAdapterError?: unknown; cause?: unknown };
  if (fields.code === "55P03" || fields.originalCode === "55P03") return true;
  return [fields.meta, fields.driverAdapterError, fields.cause].some((inner) => isLockTimeout(inner, depth + 1));
}

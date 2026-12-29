/**
 * WHAT EVERY "RESOLVE" THAT ASKS FOR SOMETHING SHARES (`INV-SSOT-001`): the shape
 * of its answer to the resolve route, and the audit entry it leaves either way.
 * Used by a failed refund's reversal, a member credit's note, a booking invoice and an extra invoice.
 */
import type { XeroSyncOperation } from "@prisma/client";

import { ApiError } from "@/lib/api-error";
import { isPostgresLockNotAvailable } from "@/lib/prisma-errors";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import type { ResolveRefusal } from "@/lib/xero-resolve-refund-note";

export type ResolveAnswer = { refused: ResolveRefusal } | { message: string; metadata: Record<string, unknown> };

export const refusedAnswer = (status: number, message: string): ResolveAnswer => ({ refused: { status, message } });

/** Refused because the row is no longer as it was read; nothing was sent or recorded. */
export const RESOLVE_ROW_CHANGED_MESSAGE = "This Xero operation changed while it was being resolved. Reload it and check before resolving.";

/** What the resolve route hands each kind of answer: the row as it read it, and what the officer sent. */
export interface ResolveAnswerInput<Offered> {
  operation: XeroSyncOperation;
  offered: Offered;
  readAt: Date;
  reason: string;
  resolvedById: string;
}

/** The resolve route's own audit writers. */
export type ResolveAudit = {
  audit: (entry: { outcome: "success"; summary: string; details: string; metadata: Record<string, unknown> }) => Promise<unknown>;
  auditFailure: (summary: string, details: string, metadata: Record<string, unknown>) => Promise<unknown>;
};

/** The refusal an expected error stands for, in the officer's words; anything else is thrown on. */
export function refusalOfResolveError(error: unknown, busyMessage: string): ResolveAnswer {
  if (error instanceof ManualBookingPaymentError || error instanceof ApiError) return refusedAnswer(error.status, error.message);
  if (isPostgresLockNotAvailable(error)) return refusedAnswer(409, busyMessage);
  throw error;
}

/** Audits the answer, refused or recorded, and hands it back. `offered` is what the officer gave. */
export async function auditResolveAnswer(
  result: ResolveAnswer,
  { operation, reason }: Pick<ResolveAnswerInput<unknown>, "operation" | "reason">,
  words: { refused: string; recorded: string; offered: Record<string, unknown> },
  { audit, auditFailure }: ResolveAudit,
): Promise<ResolveAnswer> {
  if ("refused" in result) {
    const { status, message } = result.refused;
    await auditFailure(words.refused, message, { operationId: operation.id, ...words.offered, status });
    return result;
  }
  await audit({
    outcome: "success",
    summary: words.recorded,
    details: reason,
    metadata: { operationId: operation.id, localModel: operation.localModel, localId: operation.localId, previousStatus: operation.status, ...result.metadata },
  });
  return result;
}

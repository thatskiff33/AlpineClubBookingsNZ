import { cashCreditProblemsForBooking, type XeroCashCreditProblem } from "@/lib/xero-cash-credit-problems";
import { XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE } from "@/lib/xero-cash-credit-return-payload";
import type {
  BookingClassificationContext,
  BookingXeroRepairAction,
  MutableFinding,
  XeroOperationRecord,
} from "./xero-booking-repair-types";
import { getBlockingOperation, toRetryableOperationMatch } from "./xero-booking-repair-object-resolution";
import { addAction, addFinding, buildRetryAction } from "./xero-booking-repair-findings";
import { getOperationQueueTypeHint } from "@/lib/xero-operation-queue-type-hint";

/**
 * #5204 (`INV-PAY-168`): the booking's overpayment- or prepayment-backed
 * credit that Xero does not hold the way the app records it, by the one
 * judgement the finance queue shows too (`cashCreditProblemsForBooking`). No
 * Xero call. Retrying the failed operation is the only action, and it is
 * never auto-applied after a refusal finance has to act on first
 * (`buildRetryAction`); nothing here raises a credit note in the
 * overpayment's place.
 *
 * - `CASH_CREDIT_RETURN_FAILED`: a cancel's, hold expiry's or give-back's
 *   return failed. The summary is the operation's stored message, the owner's
 *   exact words for a locked or closed period. The invoice stays uncleared.
 * - `CASH_CREDIT_SPEND_UNCONFIRMED`: cents the booking holds were never
 *   confirmed in Xero, and the allocation failed (the document is on another
 *   contact, or was used up in Xero first) or a later refresh shows the
 *   document short.
 * - `CASH_CREDIT_XERO_ALLOCATION_UNRESOLVED`: report-only. Cents are returning
 *   with no return left to run, or a returned slice still records an
 *   allocation, so Xero may hold an allocation the app has handed back.
 */
export function addCashCreditFindings(
  findings: MutableFinding[],
  actionMap: Map<string, BookingXeroRepairAction>,
  context: BookingClassificationContext,
): void {
  const slices = context.cashCreditSlices ?? [];
  if (slices.length === 0) return;
  const operationsById = new Map<string, XeroOperationRecord>(context.paymentOperations.map((operation) => [operation.id, operation]));
  const problems = cashCreditProblemsForBooking(
    slices,
    context.paymentOperations.map((operation) => ({ ...operation, queueType: getOperationQueueTypeHint(operation) })),
  );
  const retryKeysFor = (problem: XeroCashCreditProblem): { keys: string[]; safeToAutoApply: boolean } => {
    const operation = problem.operation ? operationsById.get(problem.operation.id) : undefined;
    const match = operation ? toRetryableOperationMatch(operation) : null;
    if (!match) return { keys: [], safeToAutoApply: false };
    const action = addAction(actionMap, buildRetryAction(context.booking.id, match));
    return { keys: [action.key], safeToAutoApply: action.safeToAutoApply };
  };
  // One finding per failed operation, or per slice where no operation is to blame.
  const reported = new Set<string>();
  for (const problem of problems) {
    const key = `${problem.kind}:${problem.operation?.id ?? problem.sliceId}`;
    if (reported.has(key)) continue;
    reported.add(key);
    const together = problems.filter((other) => `${other.kind}:${other.operation?.id ?? other.sliceId}` === key);
    const details = {
      problem: problem.kind,
      cents: together.reduce((sum, other) => sum + other.cents, 0),
      cashAllocationIds: together.map((other) => other.sliceId),
      xeroCashCreditIds: [...new Set(together.map((other) => other.xeroCashCreditId))],
      ...(problem.operation
        ? { operationId: problem.operation.id, operationStatus: problem.operation.status, lastErrorCode: problem.operation.lastErrorCode }
        : {}),
    };
    if (problem.kind === "RETURN_FAILED" || problem.kind === "SPEND_FAILED") {
      const retry = retryKeysFor(problem);
      addFinding(findings, {
        code: problem.kind === "RETURN_FAILED" ? "CASH_CREDIT_RETURN_FAILED" : "CASH_CREDIT_SPEND_UNCONFIRMED",
        severity: "critical",
        summary: problem.message,
        safeToAutoApply: retry.safeToAutoApply,
        details,
        actionKeys: retry.keys,
      });
      continue;
    }
    addFinding(findings, {
      code: problem.kind === "DOCUMENT_SHORT" ? "CASH_CREDIT_SPEND_UNCONFIRMED" : "CASH_CREDIT_XERO_ALLOCATION_UNRESOLVED",
      severity: "warning",
      summary: problem.message,
      safeToAutoApply: false,
      details,
      actionKeys: [],
    });
  }
}

/**
 * A cancelled booking's clearing note is sized net of the overpayment cents
 * still held (`INV-PAY-017`), and a return moves that figure. The return that
 * has not finished, as the cancelled-open-invoice arm waits on it.
 */
export function unfinishedCashReturnOperation(context: BookingClassificationContext) {
  return getBlockingOperation(context.paymentOperations, "ALLOCATION", "DELETE", {
    payloadQueueType: XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE,
  });
}

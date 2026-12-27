import type { ManualRefundTaskDismissalOutcome } from "@prisma/client";

/**
 * #5355 (`INV-PAY-175`, `INV-SSOT`): THE FOUR-WAY DISMISS'S STATE ON A TASK ROW, and the one place each closure and
 * reopen claim reads what it clears.
 *
 * - `CLEARED_SET_ASIDE`: a "not now" (`setAsideAt`, `setAsideNote`, `setAsideByMemberId`) describes an OPEN task an
 *   officer deferred. Every claim that closes the task (completion, dismissal) and every reopen clears it, so a row
 *   never reads as both closed and set aside; the set-aside audit entry keeps what it said.
 * - `CLEARED_FOUR_WAY_STATE`: also the dismissal's outcome (`dismissalOutcome`), which only a DISMISSED row carries.
 *   A completion and a reopen clear it; a dismissal writes its own. With it goes `neverArrivedReceiptCents`, which a
 *   late bank transfer's dismissal as money that never arrived sets (ALP-1136, `late-cash-never-arrived.ts`).
 *
 * AN UNFINISHED REOPEN (review MEDIUM 2). During a blue-green deploy the old colour's reopen knows nothing of
 * `dismissalOutcome`: it sets the task OPEN and leaves the outcome set, and for a kept hand-back (`CLUB_KEEPS`) it
 * leaves the close-out live, so the journal still says the club kept money the queue says is owed. One that knows
 * nothing of `neverArrivedReceiptCents` (ALP-1136) clears the outcome and leaves that set, with the receipt still at 0:
 * either one left on an OPEN task marks the reopen unfinished. Every closure door
 * (`resolveManualRefundTask` for Mark paid and Dismiss, the "not now" set-aside, the dispute reduction and the
 * imported booking's credit) asks `assertNoUnfinishedReopen` under its own locks, before its claim. The error rolls the
 * door back; `finishingUnfinishedReopen` (`manual-refund-task-reopen.ts`) then finishes the reopen under the reopen's
 * own locks (or closes again a late transfer's task a newer one replaced) and runs the door once more. A second finding is a 409 asking the officer to refresh, never a retry loop.
 */
export const CLEARED_SET_ASIDE = { setAsideAt: null, setAsideNote: null, setAsideByMemberId: null } as const;

export const CLEARED_FOUR_WAY_STATE = { dismissalOutcome: null, neverArrivedReceiptCents: null, ...CLEARED_SET_ASIDE } as const;

/** What a dismissal recorded (#5355): Prisma's enum under the name the client-safe label map, the queue and the UI import. */
export type HandBackDismissalOutcome = ManualRefundTaskDismissalOutcome;

/** #5355: what four-way dismissals closed on a booking, as its member's page reads them (`CardShortfallTaskStatuses`). */
export type FourWayDismissedParts = { bankPart: boolean; handBackCents: number };

type DismissalState = { status: string; dismissalOutcome: HandBackDismissalOutcome | null; neverArrivedReceiptCents: number | null };

/** An OPEN task still carrying what a dismissal recorded: a reopen the old colour made and did not finish. */
export function hasUnfinishedReopen(task: DismissalState): boolean {
  return task.status === "OPEN" && (Boolean(task.dismissalOutcome) || task.neverArrivedReceiptCents != null);
}

/** Thrown by a closure door before its claim; never shown to an officer (the door finishes the reopen and retries). */
export class UnfinishedReopenError extends Error {
  constructor(readonly taskId: string) {
    super(`Refund task ${taskId} was put back on the queue by an older server, which did not finish undoing its dismissal.`);
    this.name = "UnfinishedReopenError";
  }
}

export function assertNoUnfinishedReopen(task: DismissalState & { id: string }): void {
  if (hasUnfinishedReopen(task)) throw new UnfinishedReopenError(task.id);
}

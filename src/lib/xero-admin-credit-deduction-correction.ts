import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { lockMemberCreditLedger } from "@/lib/member-credit";
import { correctXeroCreditNote } from "@/lib/xero-credit-note-correction";
import { adminCreditDeductionReference, type AdminCreditDeductionPayload } from "@/lib/admin-credit-deduction-payload";
import { recordDeductionCorrectionCompleted } from "@/lib/admin-credit-deduction-completion";
import { ownRunningClaim, type XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { completeXeroSyncOperation, failXeroSyncOperation } from "@/lib/xero-sync";
import { clubFormatValues } from "@/lib/club-format-server";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";

/** The member who holds the correction now; {@link underCorrectionOwner} updates it when a merge moves it. */
type CorrectionOwner = { correctionId: string; memberId: string };

/** Whether this run still holds its operation: a stale run can be failed and retried by an officer while it waits on Xero. */
const stillRunning = async (tx: Prisma.TransactionClient, syncOperation: XeroOperationClaim) =>
  (await tx.xeroSyncOperation.findFirst({ where: { id: syncOperation.id, ...ownRunningClaim(syncOperation) }, select: { id: true } })) !== null;

/**
 * The fence says "a write may have landed without a reply". Lift it only when this
 * run ended on a definite answer: Xero refused a request
 * outright (a 4xx other than a timeout or rate limit), a call was refused before
 * anything was sent (`preHttp`), or Xero's own state refused the correction before
 * this run wrote anything. Otherwise a correction that can never finish could never
 * be cancelled either. Cancel still reads Xero itself before restoring any cents,
 * and refuses if this operation ran since it looked. A line already completed does
 * not hold the fence: cancel leaves it done and restores only the others (#5551).
 * A run that lost its claim lifts nothing: the fence may by then be a newer run's.
 */
async function releaseFenceAfterRefusal(owner: CorrectionOwner, syncOperation: XeroOperationClaim, error: unknown, wroteThisRun: boolean): Promise<void> {
  const status = getXeroErrorStatusCode(error);
  const refusedByXero = status !== undefined && status >= 400 && status <= 499 && status !== 408 && status !== 429;
  const neverSent = (error as { preHttp?: unknown } | null)?.preHttp === true;
  const refusedOnRead = error instanceof Error && error.name === "XeroCreditNoteCorrectionRefusal" && !wroteThisRun;
  if (!refusedByXero && !neverSent && !refusedOnRead) return;
  await underCorrectionOwner(owner, async (tx) => {
    if (!(await stillRunning(tx, syncOperation))) return;
    await tx.adminCreditDeductionCorrection.updateMany({
      where: { id: owner.correctionId, status: "RESERVED", providerMutationStartedAt: { not: null } },
      data: { providerMutationStartedAt: null },
    });
  }).catch(() => undefined);
}

/** Thrown by the preflight's fence in place of a write: every check Xero's state allows has passed. */
class PreflightPassed extends Error {}

const OWNER_LOCK_ATTEMPTS = 3;

/**
 * Runs `work` in one transaction, under the credit-ledger key of the member who holds the correction now.
 * A member merge can move the correction between Xero calls. Merge holds both members' keys until it commits,
 * so a holder that still matches when read again under their own key cannot change before this transaction ends.
 * A holder that did change ends the transaction with nothing written, and a new one starts on the new holder's
 * key: the second key is never taken while the first is held (`INV-LOCK-002`). `owner` keeps the new holder
 * for the caller's later transactions.
 */
async function underCorrectionOwner<T>(
  owner: CorrectionOwner,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < OWNER_LOCK_ATTEMPTS; attempt += 1) {
    const outcome = await prisma.$transaction(async (tx): Promise<{ movedTo: string } | { movedTo: null; result: T }> => {
      await lockMemberCreditLedger(owner.memberId, tx);
      const current = await tx.adminCreditDeductionCorrection.findUnique({ where: { id: owner.correctionId }, select: { memberId: true } });
      if (!current) throw new Error("Credit deduction correction not found");
      if (current.memberId !== owner.memberId) return { movedTo: current.memberId };
      return { movedTo: null, result: await work(tx) };
    });
    if (outcome.movedTo === null) return outcome.result;
    owner.memberId = outcome.movedTo;
  }
  throw new Error("The member who holds this credit kept changing; retry the correction");
}

/** Provider work is outside transactions; the fence, line and completion writes use the existing ledger key of the credit's current holder. */
export async function completeAdminCreditDeductionCorrection(input: {
  syncOperation: XeroOperationClaim;
  payload: AdminCreditDeductionPayload;
}): Promise<void> {
  const { syncOperation, payload } = input;
  let completed: Awaited<ReturnType<typeof completeXeroSyncOperation>> = null;
  let wroteThisRun = false;
  let holder: CorrectionOwner | null = null;
  try {
    const correction = await prisma.adminCreditDeductionCorrection.findUnique({
      where: { id: payload.correctionId }, include: { lines: true, request: true },
    });
    if (!correction) throw new Error("Credit deduction correction not found");
    // Set by both ways a cancel ends one: in full, and with its corrected lines kept (COMPLETED, #5551).
    if (correction.cancelledAt) throw new Error("This credit deduction correction was cancelled");
    const operation = await prisma.xeroSyncOperation.findUnique({ where: { id: syncOperation.id } });
    if (!operation?.idempotencyKey) throw new Error("Credit correction has no durable idempotency key");
    if (operation.status !== "RUNNING" || operation.startedAt?.getTime() !== syncOperation.startedAt?.getTime()) return;
    const owner: CorrectionOwner = { correctionId: correction.id, memberId: correction.memberId };
    holder = owner;
    const format = await clubFormatValues();
    const keyBase = operation.idempotencyKey;
    const pending = correction.lines.filter((line) => !line.completedAt);
    const lineInput = (line: (typeof pending)[number]) => ({
      noteId: line.xeroCreditNoteId, cents: line.amountCents, mode: line.mode,
      reference: adminCreditDeductionReference(correction.requestId, line.xeroCreditNoteId), keyBase,
    });
    // Several notes: ask Xero about every one before the first write. A note that can never be
    // corrected (mixed lines, voided, spent) then fails the correction while cancel can still
    // restore all of it, not only the notes still uncorrected when it failed (#5551).
    if (pending.length > 1 && pending.length === correction.lines.length && !correction.providerMutationStartedAt) {
      for (const line of pending) {
        await correctXeroCreditNote({ ...lineInput(line), beforeMutation: async () => { throw new PreflightPassed(); } })
          .catch((error) => { if (!(error instanceof PreflightPassed)) throw error; });
      }
    }
    for (const line of pending) {
      const result = await correctXeroCreditNote({
        ...lineInput(line),
        beforeMutation: async () => {
          await underCorrectionOwner(owner, async (tx) => {
            if (!(await stillRunning(tx, syncOperation))) throw new Error("Credit correction worker lost its claim; retry the correction");
            const marked = await tx.adminCreditDeductionCorrection.updateMany({
              where: { id: correction.id, status: "RESERVED" },
              data: { providerMutationStartedAt: new Date() },
            });
            if (marked.count !== 1) throw new Error("Credit correction is no longer reserved");
          });
          wroteThisRun = true;
        },
      });
      await underCorrectionOwner(owner, async (tx) => {
        const current = await tx.adminCreditDeductionCorrection.findUnique({ where: { id: correction.id }, select: { status: true } });
        if (current?.status !== "RESERVED") throw new Error("Credit correction is no longer reserved");
        await tx.adminCreditDeductionCorrectionLine.update({ where: { id: line.id }, data: { ...result, completedAt: new Date() } });
      });
    }
    completed = await underCorrectionOwner(owner, async (tx) => {
      const claimed = await tx.adminCreditDeductionCorrection.updateMany({
        where: { id: correction.id, status: "RESERVED", lines: { every: { completedAt: { not: null } } } },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
      if (claimed.count === 1) {
        await recordDeductionCorrectionCompleted(tx, {
          correctionId: correction.id, requestId: correction.requestId, memberId: owner.memberId, format,
          lines: await tx.adminCreditDeductionCorrectionLine.findMany({ where: { correctionId: correction.id } }),
          deducted: correction.request,
          details: "Approved credit deduction completed in Xero.",
        });
      }
      return completeXeroSyncOperation(syncOperation, {}, { store: tx });
    });
  } catch (error) {
    if (holder) await releaseFenceAfterRefusal(holder, syncOperation, error, wroteThisRun);
    await failXeroSyncOperation(syncOperation, error);
    throw error;
  }
  // #4374 (INV-INT-029): a success on a row already resolved in Xero alerts after this commit, not inside it.
  await completed?.deferredPostCommit?.();
}

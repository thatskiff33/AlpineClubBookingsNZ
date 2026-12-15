/**
 * #5204 (`INV-PAY-167`): the LEDGER SIDE of overpayment- and prepayment-backed
 * credit spent on a booking invoice. Database reads and writes only, made
 * under the member's credit-ledger lock; the Xero calls are the workers' in
 * `xero-cash-credit-allocation.ts`, outside every transaction.
 *
 * A backed lot (`MemberCredit.xeroCashCreditId`) is spent as slices of its own
 * document, one `MemberCreditCashAllocation` per (lot, booking):
 *
 * - `heldCents` is allocated in Xero, or about to be. It is the invoice's
 *   cover in the clearing formula (`INV-PAY-017`).
 * - `returningCents` is on its way back to the document after a cancel, a hold
 *   expiry or a give-back. It is neither cover nor free credit: it cannot be
 *   allocated again, nor minted as a credit note, until the return worker has
 *   removed it from the invoice in Xero and confirmed that by reading back.
 * - `generation` rises each time Xero confirms a change, and keys every
 *   allocation request ({@link cashSliceIdempotencyKey}), so allocating the same
 *   amount again after a return is a new request, never a replay of the old one.
 *
 * The restoration that hands cents back (a positive credit row) records which
 * slice it took them from (`MemberCreditCashReturn`). Those cents are the
 * backed lot's again once returned, so the restoration row does not count them
 * as its own free credit: the money is counted once ({@link cashCentsDrawnByLot}).
 */
import type { Prisma } from "@prisma/client";
import type { ClubFormat } from "@/lib/club-format";
import { loadCashCoveredAppliedCents } from "@/lib/invoice-clearing-amount";
import { formatCents } from "@/lib/utils";
import { cancellationCreditRestoreWhere } from "@/lib/member-credit-booking-rows";
import { buildXeroIdempotencyKey, startXeroSyncOperation } from "@/lib/xero-sync";
import { XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE } from "@/lib/xero-cash-credit-return-payload";
import { XERO_RERUNNABLE_OPERATION_STATUSES } from "@/lib/xero-active-operation-statuses";
import { XeroAppliedCreditOperationBusyError } from "@/lib/xero-applied-credit-operation-serialization";
import { fillLotsInOrder, usableLots, type AppliedCreditLot, type AppliedCreditPlan, type PlannedCashSlice, type UnbackedLotsOnly } from "@/lib/xero-applied-credit-plan";

/**
 * The Xero idempotency key of one allocation of a slice: its id, the cents
 * allocated and the generation. A remove-and-recreate at the same amount is a
 * new generation, so Xero never answers it with the allocation it removed.
 */
export function cashSliceIdempotencyKey(sliceId: string, heldCents: number, generation: number): string {
  return buildXeroIdempotencyKey("cash-slice", sliceId, "allocate", heldCents, `g${generation}`, "v1");
}

/**
 * What each credit row has already given to cash slices, for the free-credit
 * loader (`loadFreeCreditLots`): a backed lot's held and returning cents, and a
 * restoration's cents handed back to a slice. `exceptBookingId` sets that
 * booking's own HELD cents aside, as the engine's retry re-plans them; its
 * returning cents are never free. Three grouped reads at most.
 */
export async function cashCentsDrawnByLot(
  db: Pick<Prisma.TransactionClient, "memberCreditCashAllocation" | "memberCreditCashReturn">,
  creditIds: readonly string[],
  options: { exceptBookingId?: string } = {},
): Promise<Map<string, number>> {
  const drawn = new Map<string, number>();
  if (creditIds.length === 0) return drawn;
  const add = (id: string, cents: number | null) => drawn.set(id, (drawn.get(id) ?? 0) + Math.max(0, cents ?? 0));
  const ids = [...creditIds];
  const [held, returning, returned] = await Promise.all([
    db.memberCreditCashAllocation.groupBy({
      by: ["memberCreditId"],
      where: {
        memberCreditId: { in: ids },
        ...(options.exceptBookingId === undefined ? {} : { appliedToBookingId: { not: options.exceptBookingId } }),
      },
      _sum: { heldCents: true },
    }),
    db.memberCreditCashAllocation.groupBy({
      by: ["memberCreditId"],
      where: { memberCreditId: { in: ids }, returningCents: { gt: 0 } },
      _sum: { returningCents: true },
    }),
    db.memberCreditCashReturn.groupBy({
      by: ["restorationCreditId"],
      where: { restorationCreditId: { in: ids } },
      _sum: { amountCents: true },
    }),
  ]);
  for (const row of held) add(row.memberCreditId, row._sum.heldCents);
  for (const row of returning) add(row.memberCreditId, row._sum.returningCents);
  for (const row of returned) add(row.restorationCreditId, row._sum.amountCents);
  return drawn;
}

/** Why cents are handed back: with {@link CashReturnClearing}, it decides who clears the reopened invoice. */
export type CashReturnCause = "restore" | "give-back";

/**
 * Whether the restore's caller raises its own clearing note, sized after the
 * hand-back so it already counts the returned cents: the never-captured cancel
 * and the hold expiry only. Any other restore (a capacity cancel, a captured or
 * part-paid cancel) raises none, so the return clears what it reopens.
 */
export type CashReturnClearing = { callerClearsInvoice: boolean };

/**
 * THE HAND-BACK (`INV-PAY-019`, `INV-PAY-167`): called in the same transaction,
 * under the member's ledger lock, right after `creditRowId` (a positive credit
 * row worth `cents`) restored credit applied to `bookingId`. Moves up to
 * `cents` of the booking's held overpayment cents to returning, oldest slice
 * first, records which slice each came from, and queues ONE durable return
 * operation for the worker. Cents the club keeps (a cancellation fee) are not
 * handed back, so they stay allocated and pay the fee; a zero restore hands
 * back nothing. Returns the cents moved.
 *
 * Applied credit backed by an overpayment is returned first: the cancel
 * removes no credit-note allocation, so every restored cent up to what the
 * slices hold comes from them.
 *
 * `clearReturnedCents` on the operation: removing an allocation reopens the
 * invoice by that much, and the return queues a clearing note for it once Xero
 * confirms, unless something else clears it. A restore whose caller sizes its
 * own clearing note after this call (held cents only) already includes them
 * ({@link CashReturnClearing}). A give-back on a live booking reopens nothing
 * the member owes; on a cancelled one it comes after any clearing note.
 */
export async function markCashSlicesReturning(
  tx: Prisma.TransactionClient,
  input: { bookingId: string; cents: number; creditRowId: string; cause: CashReturnCause } & Partial<CashReturnClearing>,
): Promise<number> {
  const { bookingId, creditRowId } = input;
  if (input.cents <= 0) return 0;
  const slices = await tx.memberCreditCashAllocation.findMany({
    where: { appliedToBookingId: bookingId, heldCents: { gt: 0 } },
    select: { id: true, heldCents: true, returningCents: true, generation: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  let outstanding = input.cents;
  let moved = 0;
  for (const slice of slices) {
    if (outstanding <= 0) break;
    const take = Math.min(slice.heldCents, outstanding);
    // Under the ledger lock nothing else moves the slice; the guard makes that a checked fact.
    const updated = await tx.memberCreditCashAllocation.updateMany({
      where: { id: slice.id, heldCents: slice.heldCents, returningCents: slice.returningCents },
      data: { heldCents: slice.heldCents - take, returningCents: slice.returningCents + take },
    });
    if (updated.count !== 1) {
      throw new Error(`Overpayment slice ${slice.id} changed while booking ${bookingId}'s credit was being handed back`);
    }
    await tx.memberCreditCashReturn.create({
      data: { restorationCreditId: creditRowId, cashAllocationId: slice.id, amountCents: take, generation: slice.generation },
    });
    outstanding -= take;
    moved += take;
  }
  if (moved === 0) return 0;

  const booking = await tx.booking.findUnique({
    where: { id: bookingId },
    select: { status: true, payment: { select: { id: true } } },
  });
  if (!booking?.payment) {
    // A slice is only written against a raised invoice, which hangs off the payment.
    throw new Error(`Booking ${bookingId} holds overpayment slices but has no payment to return them through`);
  }
  const clearReturnedCents =
    input.cause === "restore" ? !input.callerClearsInvoice : booking.status === "CANCELLED";
  const key = buildXeroIdempotencyKey("credit", creditRowId, "cash-credit-return", "v1");
  await startXeroSyncOperation({
    direction: "OUTBOUND",
    entityType: "ALLOCATION",
    operationType: "DELETE",
    localModel: "Payment",
    localId: booking.payment.id,
    status: "PENDING",
    idempotencyKey: key,
    correlationKey: key,
    requestPayload: {
      queueType: XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE,
      bookingId,
      restorationCreditId: creditRowId,
      clearReturnedCents,
    },
    store: tx,
  });
  return moved;
}

/**
 * {@link markCashSlicesReturning} for a cancel's or hold expiry's restore, which
 * inserts with `skipDuplicates` and so has no id in hand: its row is the one
 * keyed by `restoredFromBookingId`. Without a transaction there is no ledger
 * lock to write under, and every caller that restores credit passes one.
 */
export async function handBackRestoredCashCredit(
  tx: Prisma.TransactionClient | undefined,
  bookingId: string,
  cents: number,
  clearing: CashReturnClearing = { callerClearsInvoice: false },
): Promise<number> {
  if (!tx || cents <= 0) return 0;
  // Marker-only on purpose: the restore this call follows was just written by
  // `restoreCreditFromBooking`, which always sets the marker. A pre-marker row
  // on the same booking is an earlier cancel's, not this one's.
  const row = await tx.memberCredit.findUnique({ where: { restoredFromBookingId: bookingId }, select: { id: true } });
  if (!row) return 0;
  return markCashSlicesReturning(tx, { bookingId, cents, creditRowId: row.id, cause: "restore", ...clearing });
}

/**
 * The booking's cancellation restore row, marked or written before the marker
 * (`cancellationCreditRestoreWhere`, `INV-SSOT`; Sekreton ALP-916). One booking
 * carries both only if it were cancelled twice, which cannot happen while
 * `CANCELLED` is terminal (`booking-ledger-posting-keys.ts`). Were it to, the
 * marked row is the latest cancel's (`restoreCreditFromBooking` always sets the
 * marker), so it is read first, then the newest.
 */
function latestCancellationRestore(tx: Prisma.TransactionClient, bookingId: string) {
  return tx.memberCredit.findFirst({
    where: cancellationCreditRestoreWhere(bookingId),
    select: { id: true },
    orderBy: [{ restoredFromBookingId: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }, { id: "desc" }],
  });
}

/**
 * Money on its way back cannot be spent (#5204): the member's overpayment
 * cents still returning, and the return operations moving them. The allocation
 * engine asks before it plans a draw these cents would have to fund.
 */
export async function memberCashReturnsInFlight(
  db: Pick<Prisma.TransactionClient, "memberCreditCashAllocation" | "booking" | "xeroSyncOperation">,
  memberId: string,
): Promise<{ returningCents: number; operations: Array<{ id: string; status: string; lastErrorMessage: string | null }> }> {
  const slices = await db.memberCreditCashAllocation.findMany({
    where: { returningCents: { gt: 0 }, memberCredit: { memberId } },
    select: { appliedToBookingId: true, returningCents: true },
  });
  if (slices.length === 0) return { returningCents: 0, operations: [] };
  const payments = await db.booking.findMany({
    where: { id: { in: [...new Set(slices.map((slice) => slice.appliedToBookingId))] } },
    select: { payment: { select: { id: true } } },
  });
  const operations = await db.xeroSyncOperation.findMany({
    where: {
      localModel: "Payment",
      localId: { in: payments.flatMap((booking) => (booking.payment ? [booking.payment.id] : [])) },
      queueType: XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE,
      status: { in: [...XERO_RERUNNABLE_OPERATION_STATUSES] },
    },
    select: { id: true, status: true, lastErrorMessage: true },
    orderBy: { createdAt: "asc" },
  });
  return { returningCents: slices.reduce((sum, slice) => sum + slice.returningCents, 0), operations };
}

/**
 * Refuse a draw that only the cents on their way back could fund. While the
 * return is PENDING or RUNNING the allocation waits (PENDING again); once it
 * has FAILED, only finance and an operator's retry move it, so the allocation
 * fails too, naming it, rather than wait for ever.
 */
export async function assertCashReturnsLeaveEnough(
  tx: Prisma.TransactionClient,
  memberId: string,
  lots: readonly AppliedCreditLot[],
  appliedCents: number,
  format: ClubFormat,
  options: UnbackedLotsOnly = {},
): Promise<void> {
  if (fillLotsInOrder(usableLots(lots, options), appliedCents).outstanding <= 0) return;
  const inFlight = await memberCashReturnsInFlight(tx, memberId);
  if (inFlight.returningCents === 0) return;
  const failed = inFlight.operations.find((operation) => operation.status === "FAILED" || operation.status === "PARTIAL");
  if (failed) {
    throw new Error(
      `This allocation needs credit that is still being returned to its overpayment by Xero operation ${failed.id}, which failed: ${failed.lastErrorMessage ?? "no reason recorded"}. Retry that operation once finance has resolved it, then retry this one.`,
    );
  }
  throw new XeroAppliedCreditOperationBusyError(
    `This allocation waits for ${formatCents(inFlight.returningCents, format)} of overpayment-backed credit still on its way back in Xero`,
    inFlight.operations[0]?.status ?? "PENDING",
  );
}

/**
 * What is left for the engine to plan on a booking whose credit a cancel
 * restored while its payment stood captured (#5204). A cancel with nothing
 * captured is settled by its clearing note and never asks. The owner's 18 Nov
 * 2026 decision returns the overpayment on a cancel, so the cents the
 * booking's slices still hold (what the club keeps) and the cents the restore
 * handed back are answered for already, by the allocation that stays and by
 * the return's clearing note: they are not planned again
 * (`loadCashCoveredAppliedCents`). What is left was never an overpayment's, so
 * it is planned only from lots no overpayment backs (`unbackedOnly`): the
 * returned overpayment is free credit again, and a plan given it would spend
 * it on the cancelled invoice, or move the cents a slice already holds.
 *
 * `answeredFor` is the booking's slices: they stamp the applied rows when no
 * note covers any of them. It is null, and the cents and lots unchanged, for a
 * booking with no slice (`hasSlices` false) or that no restore names.
 */
export async function leftToPlanAfterCapturedRestore(
  tx: Prisma.TransactionClient,
  bookingId: string,
  appliedCents: number,
): Promise<{ appliedCents: number; unbackedOnly: boolean; answeredFor: PlannedCashSlice[] | null; hasSlices: boolean }> {
  const slices = await tx.memberCreditCashAllocation.findMany({
    where: { appliedToBookingId: bookingId },
    select: { memberCreditId: true, xeroCashCreditId: true, heldCents: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (slices.length === 0) return { appliedCents, unbackedOnly: false, answeredFor: null, hasSlices: false };
  const restore = await latestCancellationRestore(tx, bookingId);
  if (!restore) return { appliedCents, unbackedOnly: false, answeredFor: null, hasSlices: true };
  return {
    appliedCents: Math.max(0, appliedCents - (await loadCashCoveredAppliedCents(tx, bookingId))),
    unbackedOnly: true,
    answeredFor: slices.map((slice) => ({ memberCreditId: slice.memberCreditId, xeroCashCreditId: slice.xeroCashCreditId, amountCents: slice.heldCents })),
    hasSlices: true,
  };
}

/**
 * THE LATE HAND-BACK (#5204; owner, 18 Nov 2026: a cancel removes the
 * allocation, and nothing keeps it applied instead). A captured booking's
 * cancel that lands before the engine's first plan finds no slice, so its
 * restore hands nothing back; the plan made afterwards would then allocate the
 * overpayment to the cancelled invoice and leave the restored credit backed by
 * nothing. Called in the plan transaction right after that first plan's slices
 * are written, this hands back what the cancel would have, as a restore that
 * clears nothing itself. Never more than the restoration row still has free
 * once this plan's own draws on it are taken off, so the row is not drawn
 * twice. The spend then leaves the returning slices alone; the return finds
 * nothing to remove, allocates what the club keeps and queues the clearing
 * note for the rest.
 */
export async function handBackRestoreAheadOfFirstPlan(
  tx: Prisma.TransactionClient,
  bookingId: string,
  hasSlices: boolean,
  lots: readonly AppliedCreditLot[],
  planned: AppliedCreditPlan,
): Promise<number> {
  if (hasSlices || planned.cashSlices.length === 0) return 0;
  const restore = await latestCancellationRestore(tx, bookingId);
  if (!restore) return 0;
  const plannedFromRestore = [...planned.noteAllocations, ...planned.cashSlices, ...planned.mintSlices]
    .filter((slice) => slice.memberCreditId === restore.id)
    .reduce((sum, slice) => sum + slice.amountCents, 0);
  const freeCents = (lots.find((lot) => lot.memberCreditId === restore.id)?.remainingCents ?? 0) - plannedFromRestore;
  return markCashSlicesReturning(tx, { bookingId, cents: freeCents, creditRowId: restore.id, cause: "restore", callerClearsInvoice: false });
}

/** The booking's overpayment slices that still hold cents, as `assertPlanKeepsCommittedSlices` reads a committed slice. */
export async function committedCashSlices(
  tx: Pick<Prisma.TransactionClient, "memberCreditCashAllocation">,
  bookingId: string,
): Promise<Array<{ memberCreditId: string; xeroCreditNoteId: string; amountCents: number }>> {
  const rows = await tx.memberCreditCashAllocation.findMany({
    where: { appliedToBookingId: bookingId, heldCents: { gt: 0 } },
    select: { memberCreditId: true, xeroCashCreditId: true, heldCents: true },
  });
  return rows.map((row) => ({ memberCreditId: row.memberCreditId, xeroCreditNoteId: row.xeroCashCreditId, amountCents: row.heldCents }));
}

/**
 * Write the plan's overpayment slices, one per (lot, booking). A retry finds
 * its own rows at the planned cents and writes nothing. A slice the booking
 * handed back in full is spent again on the same row: its generation was
 * raised when Xero confirmed the return, so the new allocation's key is new
 * even at the same amount. `assertPlanKeepsCommittedSlices` has already
 * refused a plan that would move cents a slice still holds.
 */
export async function recordPlannedCashSlices(
  tx: Prisma.TransactionClient,
  bookingId: string,
  slices: readonly PlannedCashSlice[],
): Promise<void> {
  for (const slice of slices) {
    const key = { memberCreditId_appliedToBookingId: { memberCreditId: slice.memberCreditId, appliedToBookingId: bookingId } };
    const existing = await tx.memberCreditCashAllocation.findUnique({ where: key, select: { id: true, heldCents: true, returningCents: true } });
    if (!existing) {
      await tx.memberCreditCashAllocation.create({
        data: { memberCreditId: slice.memberCreditId, xeroCashCreditId: slice.xeroCashCreditId, appliedToBookingId: bookingId, heldCents: slice.amountCents },
      });
    } else if (existing.heldCents === 0 && existing.returningCents === 0) {
      await tx.memberCreditCashAllocation.updateMany({
        where: { id: existing.id, heldCents: 0, returningCents: 0 },
        data: { heldCents: slice.amountCents, xeroAllocationId: null },
      });
    } else if (existing.heldCents !== slice.amountCents || existing.returningCents > 0) {
      throw new XeroAppliedCreditOperationBusyError(
        `Overpayment slice ${existing.id} is still being returned or holds other cents; booking ${bookingId}'s allocation waits for it`,
      );
    }
  }
}

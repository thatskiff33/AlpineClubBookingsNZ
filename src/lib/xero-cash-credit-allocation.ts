/**
 * #5204 (`INV-PAY-164`, `INV-PAY-165`): the XERO SIDE of overpayment- and
 * prepayment-backed credit spent on a booking invoice. The ledger side, and
 * what each slice column means, is `xero-cash-credit-slices.ts`.
 *
 * Two workers, both outside every transaction:
 *
 * SPEND ({@link spendCashSlicesForBooking}), a step of the applied-credit
 * allocation (`allocateAppliedCreditForBooking`). For each slice not yet
 * allocated it reads the document by id first, then allocates it to the
 * invoice under {@link cashSliceIdempotencyKey} and records the allocation id.
 * It refuses, pushing nothing, when the document's contact is not the
 * invoice's (Xero refuses that since 8 Oct 2026) or the document no longer
 * holds the cents (spent, voided or removed in Xero first); a request Xero
 * itself refuses is recorded the same way. A refusal fails the operation for
 * finance with a named code; no credit note is ever minted in its place
 * (owner decision, 17 Nov 2026).
 *
 * RETURN ({@link returnCashCreditForBooking}), the `APPLIED_CREDIT_CASH_RETURN`
 * operation a cancel, hold expiry or give-back queued with its restoration
 * (owner decision, 18 Nov 2026: the allocation is REMOVED in Xero, so the
 * overpayment balance comes back and the member's credit stays backed by it).
 * Per slice, each step resumable after a crash:
 *   1. re-read the document (one Xero no longer returns fails the return:
 *      nothing can be confirmed against it);
 *   2. delete the slice's allocation: the recorded one by its id, listed or
 *      not, since a read can trail the write that made it; an unrecorded one
 *      only if the read lists it (DELETE takes no idempotency key, and Xero
 *      answering "not found" for one already gone is not a refusal);
 *   3. read again to confirm it is gone (a stale read waits, PENDING);
 *   4. if cents stay held (a kept cancellation fee), allocate them again under
 *      the NEXT generation's key, so the same amount is a new request;
 *   5. under the member's ledger lock, a guarded update clears the returning
 *      cents, raises the generation and records the new allocation.
 * Xero refusing the delete or the re-allocation fails the operation: a locked
 * or closed period with the owner's exact words, anything else with Xero's
 * own reason. Every clearing note on the booking waits until it succeeds
 * (`xero-modification-credit-notes.ts`).
 */
import type { XeroCashCreditKind } from "@prisma/client";
import { prisma } from "./prisma";
import { getClubFormat } from "./club-format-settings";
import { formatCents } from "./utils";
import { callXeroApi, getAuthenticatedXeroClient } from "./xero-api-client";
import { completeXeroSyncOperation } from "./xero-sync";
import { getXeroErrorStatusCode } from "./xero-error-shape";
import { providerAmountToCents } from "./money-provider-amount";
import { xeroDocumentDateForClubToday } from "./xero-provider-dates";
import { readClubTimeZoneOutsideRequest } from "./club-time-zone-runtime";
import { lockMemberCreditLedger } from "./member-credit";
import { bookingOwner } from "./booking-owner";
import { cashSliceIdempotencyKey } from "./xero-cash-credit-slices";
import { cashReturnNoteScope } from "./xero-review-task-key";
import {
  cashCreditReturnRefusal,
  cashCreditSpendRefusal,
  isXeroValidationRefusal,
  XERO_CASH_CREDIT_REFUSAL_CODES,
  XeroCashCreditRefusalError,
} from "./xero-cash-credit-refusal";
import {
  XERO_APPLIED_CREDIT_LEDGER_QUEUE_TYPES,
  XeroAppliedCreditDeallocationEventualConsistencyError,
  XeroAppliedCreditOperationBusyError,
} from "./xero-applied-credit-operation-serialization";
import { XERO_OUTBOX_BOOKING_INVOICE_TYPE } from "./xero-operation-outbox-payload";
import type { XeroOperationClaim } from "./xero-operation-outcome-guard";
import logger from "./logger";

const WORKFLOW = "xeroCashCreditAllocation";

/** One document's allocations as Xero lists them; a deleted one is not live. */
interface CashDocumentRead {
  contactId: string | null;
  status: string;
  remainingCents: number;
  allocations: Array<{ allocationId: string; invoiceId: string | null; amountCents: number }>;
}

/** The document a slice draws on: its kind and Xero id, from the snapshot row. */
interface SliceDocument {
  kind: XeroCashCreditKind;
  xeroDocumentId: string;
}

async function readCashDocument(document: SliceDocument): Promise<CashDocumentRead | null> {
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const options = { resourceType: document.kind, workflow: WORKFLOW, context: `read ${document.kind} ${document.xeroDocumentId}` };
  let raw;
  try {
    raw = document.kind === "OVERPAYMENT"
      ? (await callXeroApi(() => xero.accountingApi.getOverpayment(tenantId, document.xeroDocumentId), { ...options, operation: "getOverpayment" })).body.overpayments?.[0]
      : (await callXeroApi(() => xero.accountingApi.getPrepayment(tenantId, document.xeroDocumentId), { ...options, operation: "getPrepayment" })).body.prepayments?.[0];
  } catch (error) {
    // Xero's definite "no such document": removed, or another organisation connected.
    if (getXeroErrorStatusCode(error) === 404) return null;
    throw error;
  }
  if (!raw) return null;
  return {
    contactId: raw.contact?.contactID ?? null,
    status: String(raw.status ?? ""),
    remainingCents: providerAmountToCents(raw.remainingCredit) ?? 0,
    allocations: (raw.allocations ?? [])
      .filter((allocation) => allocation.allocationID && allocation.isDeleted !== true)
      .map((allocation) => ({
        allocationId: allocation.allocationID!,
        invoiceId: allocation.invoice?.invoiceID ?? null,
        amountCents: providerAmountToCents(allocation.amount) ?? 0,
      })),
  };
}

async function readInvoiceContactId(invoiceId: string): Promise<string | null> {
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const response = await callXeroApi(() => xero.accountingApi.getInvoice(tenantId, invoiceId), {
    operation: "getInvoice",
    resourceType: "INVOICE",
    workflow: WORKFLOW,
    context: `invoice contact ${invoiceId}`,
  });
  return response.body.invoices?.[0]?.contact?.contactID ?? null;
}

/** One allocation of `cents` from the document to the invoice; returns Xero's allocation id. */
async function createCashAllocation(document: SliceDocument, invoiceId: string, cents: number, idempotencyKey: string): Promise<string> {
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  // The club's calendar day, like every document date (INV-DATE-019).
  const date = xeroDocumentDateForClubToday(await readClubTimeZoneOutsideRequest());
  const body = { allocations: [{ invoice: { invoiceID: invoiceId }, amount: cents / 100, date }] };
  const options = { resourceType: "ALLOCATION", workflow: WORKFLOW, context: `allocate ${document.kind} ${document.xeroDocumentId} to ${invoiceId}` };
  const response = document.kind === "OVERPAYMENT"
    ? await callXeroApi(() => xero.accountingApi.createOverpaymentAllocations(tenantId, document.xeroDocumentId, body, undefined, idempotencyKey), { ...options, operation: "createOverpaymentAllocations" })
    : await callXeroApi(() => xero.accountingApi.createPrepaymentAllocations(tenantId, document.xeroDocumentId, body, undefined, idempotencyKey), { ...options, operation: "createPrepaymentAllocations" });
  const allocationId = response.body.allocations?.[0]?.allocationID;
  if (!allocationId) throw new Error(`Xero answered the ${document.kind.toLowerCase()} allocation without an allocation id`);
  return allocationId;
}

/**
 * Xero's DELETE of one allocation. Returns Xero's 400 rather than throwing it:
 * the same answer covers a refusal (a locked period) and an allocation that
 * is already gone, and only the read back tells them apart.
 */
async function deleteCashAllocation(document: SliceDocument, allocationId: string): Promise<unknown> {
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const options = { resourceType: "ALLOCATION", workflow: WORKFLOW, context: `remove ${document.kind} ${document.xeroDocumentId} allocation ${allocationId}` };
  try {
    if (document.kind === "OVERPAYMENT") {
      await callXeroApi(() => xero.accountingApi.deleteOverpaymentAllocations(tenantId, document.xeroDocumentId, allocationId), { ...options, operation: "deleteOverpaymentAllocations" });
    } else {
      await callXeroApi(() => xero.accountingApi.deletePrepaymentAllocations(tenantId, document.xeroDocumentId, allocationId), { ...options, operation: "deletePrepaymentAllocations" });
    }
  } catch (error) {
    // Gone already: the read back is what confirms it.
    if (getXeroErrorStatusCode(error) === 404) return null;
    if (isXeroValidationRefusal(error)) return error;
    throw error;
  }
  return null;
}

/** The document, for a return: without it nothing about the slice's allocation can be confirmed. */
async function readCashDocumentForReturn(document: SliceDocument): Promise<CashDocumentRead> {
  const read = await readCashDocument(document);
  if (!read) {
    throw new Error(
      `Xero no longer returns ${document.kind.toLowerCase()} ${document.xeroDocumentId}, so the return of this credit cannot be confirmed. Finance needs to check it in Xero, then retry. The invoice has not been cleared.`,
    );
  }
  return read;
}

/**
 * Another applied-credit operation on this payment is mid-flight. Two workers
 * changing one invoice's allocations at once could each act on a read the
 * other has made stale, so this one goes back to PENDING (`INV-INT-025`).
 */
async function assertNoOtherAppliedCreditWorkRunning(
  paymentId: string,
  ownOperationId: string | undefined,
  alsoWaitFor: readonly string[] = [],
): Promise<void> {
  const running = await prisma.xeroSyncOperation.findFirst({
    where: {
      ...(ownOperationId ? { id: { not: ownOperationId } } : {}),
      localModel: "Payment",
      localId: paymentId,
      queueType: { in: [...XERO_APPLIED_CREDIT_LEDGER_QUEUE_TYPES, ...alsoWaitFor] },
      status: "RUNNING",
    },
    select: { id: true },
  });
  if (running) {
    throw new XeroAppliedCreditOperationBusyError(`Applied-credit operation ${running.id} is still running on payment ${paymentId}; the overpayment work waits for it`);
  }
}

const SLICE_SELECT = {
  id: true,
  heldCents: true,
  returningCents: true,
  generation: true,
  xeroAllocationId: true,
  xeroCashCredit: { select: { kind: true, xeroDocumentId: true } },
} as const;

/**
 * A live allocation of this slice in Xero: the one it recorded, or, when a
 * crash came between Xero's answer and the record, one to the same invoice
 * for exactly `cents` that no other slice has recorded.
 */
async function findLiveAllocation(
  read: CashDocumentRead,
  slice: { id: string; xeroAllocationId: string | null },
  invoiceId: string,
  cents: number,
): Promise<string | null> {
  if (slice.xeroAllocationId) {
    return read.allocations.some((allocation) => allocation.allocationId === slice.xeroAllocationId) ? slice.xeroAllocationId : null;
  }
  const candidates = read.allocations.filter((allocation) => allocation.invoiceId === invoiceId && allocation.amountCents === cents);
  if (candidates.length === 0) return null;
  const recorded = new Set(
    (await prisma.memberCreditCashAllocation.findMany({
      where: { xeroAllocationId: { in: candidates.map((candidate) => candidate.allocationId) }, id: { not: slice.id } },
      select: { xeroAllocationId: true },
    })).map((row) => row.xeroAllocationId),
  );
  return candidates.find((candidate) => !recorded.has(candidate.allocationId))?.allocationId ?? null;
}

// ---------------------------------------------------------------------------
// Spend
// ---------------------------------------------------------------------------

/** Whether any of the booking's slices still waits to be allocated in Xero. */
export async function hasUnallocatedCashSlices(bookingId: string): Promise<boolean> {
  return (await prisma.memberCreditCashAllocation.count({
    where: { appliedToBookingId: bookingId, heldCents: { gt: 0 }, returningCents: 0, xeroAllocationId: null },
  })) > 0;
}

/**
 * Allocate every slice of the booking that Xero does not hold yet. A slice with
 * cents on their way back is the return worker's, and is left to it. Throws on
 * the first refusal, having pushed nothing for that slice.
 */
export async function spendCashSlicesForBooking(params: {
  bookingId: string;
  paymentId: string;
  invoiceId: string;
  syncOperationId?: string;
}): Promise<number> {
  const { bookingId, paymentId, invoiceId } = params;
  const slices = await prisma.memberCreditCashAllocation.findMany({
    where: { appliedToBookingId: bookingId, heldCents: { gt: 0 }, returningCents: 0, xeroAllocationId: null },
    select: SLICE_SELECT,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (slices.length === 0) return 0;
  await assertNoOtherAppliedCreditWorkRunning(paymentId, params.syncOperationId);
  const invoiceContactId = await readInvoiceContactId(invoiceId);
  for (const slice of slices) {
    const document = slice.xeroCashCredit;
    const read = await readCashDocument(document);
    let allocationId = read ? await findLiveAllocation(read, slice, invoiceId, slice.heldCents) : null;
    if (!allocationId) {
      const kind = document.kind.toLowerCase();
      if (!read) {
        throw new XeroCashCreditRefusalError(
          XERO_CASH_CREDIT_REFUSAL_CODES.exhausted,
          `Xero no longer returns the ${kind} ${document.xeroDocumentId} this booking's credit is backed by (it was removed in Xero). Finance needs to resolve this in Xero; nothing was sent and no credit note was raised.`,
        );
      }
      if (!invoiceContactId || read.contactId !== invoiceContactId) {
        throw new XeroCashCreditRefusalError(
          XERO_CASH_CREDIT_REFUSAL_CODES.contactMismatch,
          `The ${kind} ${document.xeroDocumentId} is not on the same Xero contact as invoice ${invoiceId}, so Xero would refuse to apply it. Finance needs to check the member's Xero contact; nothing was sent and no credit note was raised.`,
        );
      }
      if (read.status !== "AUTHORISED" || read.remainingCents < slice.heldCents) {
        throw new XeroCashCreditRefusalError(
          XERO_CASH_CREDIT_REFUSAL_CODES.exhausted,
          `The ${kind} ${document.xeroDocumentId} no longer holds the ${formatCents(slice.heldCents, await getClubFormat())} this booking needs from it (it was used or voided in Xero). Finance needs to resolve this in Xero; nothing was sent and no credit note was raised.`,
        );
      }
      try {
        allocationId = await createCashAllocation(document, invoiceId, slice.heldCents, cashSliceIdempotencyKey(slice.id, slice.heldCents, slice.generation));
      } catch (error) {
        throw isXeroValidationRefusal(error) ? cashCreditSpendRefusal(error) : error;
      }
    }
    // Recorded against the generation it was made for; a return that ran in
    // between raised it and finds this allocation by its id next time.
    const stamped = await prisma.memberCreditCashAllocation.updateMany({
      where: { id: slice.id, generation: slice.generation, xeroAllocationId: null },
      data: { xeroAllocationId: allocationId },
    });
    if (stamped.count !== 1) {
      throw new XeroAppliedCreditOperationBusyError(`Overpayment slice ${slice.id} changed while it was being allocated; the allocation reads it again`);
    }
  }
  logger.info({ bookingId, invoiceId, slices: slices.length }, "Allocated overpayment-backed credit against the booking invoice (#5204)");
  return slices.length;
}

// ---------------------------------------------------------------------------
// Return
// ---------------------------------------------------------------------------

/**
 * The `APPLIED_CREDIT_CASH_RETURN` operation. Handles every slice the
 * restoration took cents from; a slice already returned (by this operation's
 * earlier run, or another restoration's) has nothing returning and is passed.
 */
export async function returnCashCreditForBooking(
  payload: { bookingId: string; restorationCreditId: string; clearReturnedCents: boolean },
  options: { syncOperation?: XeroOperationClaim; createdByMemberId?: string } = {},
): Promise<void> {
  const { bookingId, restorationCreditId } = payload;
  const booking = await prisma.booking.findUnique({ where: { id: bookingId }, include: { payment: true } });
  const payment = booking?.payment;
  const memberId = booking ? bookingOwner(booking).memberId : null;
  if (!payment?.xeroInvoiceId || !memberId) {
    // A slice is only written against a member's raised invoice; nothing here can hold one.
    throw new Error(`Booking ${bookingId} has no member invoice to return overpayment cents from`);
  }
  // A card booking's invoice operation allocates the slices itself, under no
  // allocation operation of its own. A return beside it could read the document
  // before that allocation lands and leave it in Xero, so it waits for that too.
  await assertNoOtherAppliedCreditWorkRunning(payment.id, options.syncOperation?.id, [XERO_OUTBOX_BOOKING_INVOICE_TYPE]);
  const handedBack = await prisma.memberCreditCashReturn.findMany({
    where: { restorationCreditId },
    select: { cashAllocationId: true, amountCents: true },
    orderBy: { cashAllocationId: "asc" },
  });
  let returnedSlices = 0;
  for (const sliceId of [...new Set(handedBack.map((row) => row.cashAllocationId))]) {
    if (await returnOneSlice(sliceId, payment.xeroInvoiceId, memberId)) returnedSlices += 1;
  }
  const returnedCents = handedBack.reduce((sum, row) => sum + row.amountCents, 0);
  let clearing: { queueOperationId: string | null; message: string } | null = null;
  if (payload.clearReturnedCents && returnedCents > 0) {
    // Imported here: the outbox module imports this one to dispatch it.
    const { enqueueXeroModificationCreditNoteOperation } = await import("./xero-operation-outbox");
    clearing = await enqueueXeroModificationCreditNoteOperation(
      // Scoped to this restoration: the booking's own clearing note may already be linked, and a rerun must find this one by key.
      { bookingId, refundAmountCents: returnedCents, clearsUnpaidInvoice: true, reviewTaskId: cashReturnNoteScope(restorationCreditId) },
      { createdByMemberId: options.createdByMemberId },
    );
  }
  if (options.syncOperation) {
    await completeXeroSyncOperation(options.syncOperation, {
      responsePayload: { bookingId, restorationCreditId, returnedCents, returnedSlices, clearingNote: clearing },
    });
  }
}

/** Steps 1-5 for one slice. Returns whether this run moved it. */
async function returnOneSlice(sliceId: string, invoiceId: string, memberId: string): Promise<boolean> {
  const slice = await prisma.memberCreditCashAllocation.findUnique({ where: { id: sliceId }, select: SLICE_SELECT });
  if (!slice || slice.returningCents === 0) return false;
  const document = slice.xeroCashCredit;

  // 1-2. Remove what Xero still holds for the slice.
  let settled = await readCashDocumentForReturn(document);
  const live = slice.xeroAllocationId ?? (await findLiveAllocation(settled, slice, invoiceId, slice.heldCents + slice.returningCents));
  if (live) {
    const refused = await deleteCashAllocation(document, live);
    // 3. Confirm by reading back; Xero's reads can trail its writes.
    settled = await readCashDocumentForReturn(document);
    if (settled.allocations.some((allocation) => allocation.allocationId === live)) {
      if (refused) throw cashCreditReturnRefusal(refused);
      throw new XeroAppliedCreditDeallocationEventualConsistencyError(
        `Xero still lists allocation ${live} on ${document.kind.toLowerCase()} ${document.xeroDocumentId} after removing it; reading again shortly`,
      );
    }
  }

  // 4. Cents the club keeps stay allocated, under the next generation's key.
  const nextGeneration = slice.generation + 1;
  let recreated: string | null = null;
  if (slice.heldCents > 0) {
    // A run that died after this step left the recreated allocation in Xero
    // unrecorded; adopt it rather than trust a key Xero may have forgotten.
    recreated = await findLiveAllocation(settled, { id: slice.id, xeroAllocationId: null }, invoiceId, slice.heldCents);
    try {
      recreated ??= await createCashAllocation(document, invoiceId, slice.heldCents, cashSliceIdempotencyKey(slice.id, slice.heldCents, nextGeneration));
    } catch (error) {
      throw isXeroValidationRefusal(error) ? cashCreditReturnRefusal(error, "keep") : error;
    }
  }

  // 5. Record it, guarded on what was read. A hand-back that landed meanwhile
  // leaves the slice for the next run, which removes `recreated` by its id. The
  // generation rises with it: its key is used, so the next allocation of the
  // same amount must be a new request, never a replay of one about to be removed.
  const recorded = await prisma.$transaction(async (tx) => {
    await lockMemberCreditLedger(memberId, tx);
    const done = await tx.memberCreditCashAllocation.updateMany({
      where: { id: slice.id, generation: slice.generation, returningCents: slice.returningCents, heldCents: slice.heldCents },
      data: { returningCents: 0, generation: nextGeneration, xeroAllocationId: recreated },
    });
    if (done.count === 1) return true;
    await tx.memberCreditCashAllocation.updateMany({
      where: { id: slice.id, generation: slice.generation },
      data: { xeroAllocationId: recreated, ...(recreated ? { generation: nextGeneration } : {}) },
    });
    return false;
  });
  if (!recorded) {
    throw new XeroAppliedCreditOperationBusyError(`Overpayment slice ${slice.id} changed while its cents were being returned; the return reads it again`);
  }
  return true;
}

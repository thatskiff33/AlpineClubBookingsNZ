/**
 * Modification credit notes for negative booking modifications.
 *
 * When a booking modification reduces the total (guests removed, shorter
 * stay, rate change downward), `createXeroCreditNoteForModification`
 * creates a credit note for the reduction and allocates it against the
 * original invoice when possible.
 */

import { CreditNote, type LineItem } from "xero-node";
import { prisma } from "./prisma";
import logger from "./logger";
import { bookingOwner } from "@/lib/booking-owner";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import {
  buildXeroIdempotencyKey,
  completeXeroSyncOperation,
  failXeroSyncOperation,
  sanitizeForJson,
  startXeroSyncOperation,
} from "@/lib/xero-sync";
import {
  callXeroApi,
  getAuthenticatedXeroClient,
} from "./xero-api-client";
import { getResolvedAccountMapping } from "./xero-mappings";
import { retryXeroWriteWithContactRepair } from "./xero-contacts";
import {
  findOrCreateXeroContactForInvoicedParty,
  invoicedPartyContactRepair,
} from "@/lib/organisation-xero-contacts";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { hutFeeMappingLineCodes } from "@/lib/xero-hut-fee-account-rule";
import { xeroLineTax } from "@/lib/xero-tax-rendering";
import { resolveXeroTaxRendering } from "@/lib/xero-tax-anchors";
import { xeroDocumentDateForClubToday } from "@/lib/xero-provider-dates";
import { buildSyntheticAllocationId } from "./xero-invoice-helpers";
import {
  buildRefundDocumentDescription,
  buildRefundDocumentReference,
  modificationNoteWording,
  settledModificationNoteWording,
  type ModificationNoteWording,
} from "@/lib/xero-refund-method";
import { resolveModificationDocumentLineItems } from "@/lib/xero-modification-line-items";
import { XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { honouredNoteScope, isUnpaidAskBilledOffsetNoteScope, reviewTaskKeyParts } from "@/lib/xero-review-task-key";
import {
  awaitsMissingOwnNote,
  BILLED_OFFSET_AWAITING_OWN_NOTE_CODE,
  BILLED_OFFSET_OWN_NOTE_MISSING_MESSAGE,
  BILLED_OFFSET_OWN_NOTE_WAIT_MS,
  isOwnModificationNoteOperation,
  queuedOwnNoteExpected,
} from "@/lib/unpaid-ask-billed-offset-order";
import {
  findUnconvergedAppliedCreditDeallocation,
  findUnfinishedCashCreditReturn,
  needsOperatorXeroRetry,
  XeroAppliedCreditOperationBusyError,
} from "@/lib/xero-applied-credit-operation-serialization";
import {
  findBookingSupplementaryInvoiceIds,
  planClearingAllocations,
  readInvoiceAmountsDue,
  type ClearingAllocationTarget,
} from "@/lib/xero-clearing-allocations";
import {
  ModificationNoteExceedsInvoiceDueError,
  ModificationNoteMayAlreadyExistError,
  modificationNoteCreateWasSent,
} from "@/lib/xero-modification-note-refusal";
import type { ClubFormat } from "@/lib/club-format";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { planModificationCreditNoteLines, recordModificationCreditNoteManifest } from "@/lib/member-money/doors";
import { readEarlierSentLines, readXeroTaxOverridePause, recordXeroTaxOverrideMismatch } from "@/lib/xero-tax-override-safeguard";

/**
 * `refundMethod` is how the reduction went back to the member (`INV-PAY-101`,
 * #3529) — the wording on the note. This note is allocated against the
 * original invoice rather than settled by a payment, so the method changes no
 * account here; it is what the treasurer reads. Absent on rows queued before
 * the field existed, which were all card refunds by this builder's own history.
 * `clearsUnpaidInvoice` instead says the invoice is closed because nobody paid
 * it (`INV-PAY-017`, #3535) — the same allocation, no refund named.
 */
export async function createXeroCreditNoteForModification(params: {
  bookingId: string;
  refundAmountCents: number;
  bookingModificationId?: string;
  createdByMemberId?: string;
  repairExistingLink?: boolean;
  syncOperation?: XeroOperationClaim;
  /**
   * #3791: one review task's share of the edit, which scopes the note's Xero
   * idempotency keys to that task (`reviewTaskKeyParts`) and is kept on the
   * operation so an operator retry rebuilds the same keys.
   */
  reviewTaskId?: string;
  /**
   * #3993: an operator retry of a row whose earlier attempt already sent this
   * note's create to Xero. An outbox run reads the same from its own row.
   */
  earlierCreateSent?: boolean;
  /**
   * The club's format (#3565), for any amount a line description renders (a
   * promotion delta reads "reduced by $20.00" on the Xero line). Resolved once
   * by the job or request that raised this document, never here.
   */
  format: ClubFormat;
} & ModificationNoteWording): Promise<string | null> {
  const {
    bookingId,
    refundAmountCents,
    bookingModificationId,
    createdByMemberId,
    repairExistingLink,
    syncOperation,
  } = params;
  const reviewTaskId = honouredNoteScope(bookingModificationId, params.reviewTaskId);
  const recordedReviewTask = reviewTaskId ? { reviewTaskId } : {};
  const wording = modificationNoteWording(params);
  // Recorded on the operation so the treasurer's audit trail and any repair
  // read the same choice the note was built with.
  const recordedWording = settledModificationNoteWording(params);

  if (refundAmountCents <= 0) {
    if (syncOperation) {
      await completeXeroSyncOperation(syncOperation, {
        responsePayload: {
          skipped: true,
          reason: "Refund amount is zero or negative.",
        },
      });
    }
    return null;
  }

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    // #3369: the owner may be an Organisation; bookingOwner() reads both.
    include: { payment: true, member: true, organisation: { select: { name: true, email: true } } },
  });

  if (!booking?.payment?.xeroInvoiceId) {
    if (syncOperation) {
      await completeXeroSyncOperation(syncOperation, {
        responsePayload: {
          skipped: true,
          reason: "No original Xero invoice exists for this booking.",
        },
      });
    }
    return null;
  }
  const originalInvoiceId = booking.payment.xeroInvoiceId;

  // #3791: a review's note follows the give-back's deallocation of the same
  // payment, and since #3809 so does an edit's: a credit-paid booking's
  // reduction gives back through the same give-back. Run first, it would meet an
  // invoice the applied credit still covers and end PARTIAL. While that
  // deallocation is on its way it waits, and the outbox returns it to PENDING (a
  // busy error is transient). One that FAILED only an operator's retry moves, so
  // waiting would spin for ever: the note fails instead, naming the
  // deallocation, and is retried after it.
  if (bookingModificationId) {
    const deallocation = await findUnconvergedAppliedCreditDeallocation(booking.payment.id, prisma);
    if (deallocation) {
      const fence = new XeroAppliedCreditOperationBusyError(
        `Modification credit note waits for applied-credit deallocation ${deallocation.id} (${deallocation.status}) on payment ${booking.payment.id}`,
        deallocation.status,
      );
      if (!needsOperatorXeroRetry(fence)) throw fence;
      const failed = new Error(
        `Modification credit note held: applied-credit deallocation ${deallocation.id} is ${deallocation.status}. Retry that Xero operation first, then retry this note.`,
      );
      if (syncOperation) await failXeroSyncOperation(syncOperation, failed);
      throw failed;
    }
  }

  // #5204 (`INV-PAY-167`): no note gets past an overpayment return that has not succeeded.
  await holdNoteForUnfinishedCashReturn(booking.payment.id, syncOperation);

  // #3954 round 6: a reduction's billed-offset note is raised AFTER the edit's
  // own note on the same anchor, never before it: while that note is still
  // queued or running, this one waits and the outbox returns it to PENDING.
  // Round 7: and while the edit expects one that is not queued yet, up to an
  // age limit (`unpaid-ask-billed-offset-order.ts`).
  if (bookingModificationId && isUnpaidAskBilledOffsetNoteScope(reviewTaskId)) {
    const ownNote = await findQueuedOwnModificationNote(bookingModificationId);
    if (ownNote) {
      throw new XeroAppliedCreditOperationBusyError(
        `Billed-offset credit note waits for modification ${bookingModificationId}'s own credit note ${ownNote.id} (${ownNote.status})`,
        ownNote.status,
      );
    }
    if (syncOperation) await waitForExpectedOwnNote(bookingModificationId, syncOperation);
  }

  const { xero, tenantId } = await getAuthenticatedXeroClient();
  // #3993: an edit's note targets the original invoice for the whole amount.
  // Read what it still owes before creating anything. A card-paid invoice owes
  // nothing, and creating first used to leave an unallocated note behind. A
  // give-back has already waited for its deallocation, so this read sees the
  // reopened amount. A partial row that already has a note is retried by
  // allocating only, and does not enter here.
  if (bookingModificationId) {
    const [due] = await readInvoiceAmountsDue(xero, tenantId, [originalInvoiceId]);
    const owed = due?.amountDueCents ?? 0;
    if (owed < refundAmountCents) {
      // An earlier attempt that reached the create (then died before
      // completing) may have left this very note in Xero, allocated but not
      // linked. That is not "nothing was created" (#3993 review M1).
      const earlierCreateSent =
        params.earlierCreateSent === true ||
        (syncOperation
          ? modificationNoteCreateWasSent(
              (await prisma.xeroSyncOperation.findUnique({
                where: { id: syncOperation.id },
                select: { requestPayload: true },
              }))?.requestPayload,
            )
          : false);
      const error = earlierCreateSent
        ? new ModificationNoteMayAlreadyExistError(refundAmountCents, owed, params.format)
        : new ModificationNoteExceedsInvoiceDueError(refundAmountCents, owed, params.format);
      if (syncOperation) await failXeroSyncOperation(syncOperation, error);
      throw error;
    }
  }
  // The INVOICED PARTY, not the booking's member (#3368; #3367's leftover).
  // A modification credit note on a school booking belongs against the
  // school's own Xero customer, exactly as the original invoice was. Where no
  // organisation is linked, this is the same member resolved the same way.
  const contactId = await findOrCreateXeroContactForInvoicedParty(booking, {
    createdByMemberId,
    repairExistingLink,
  });
  const refundMapping = await getResolvedAccountMapping("hutFeeRefunds");
  // #4632: a note returns money under the treatment the booking was charged under.
  const taxRendering = await resolveXeroTaxRendering({ kind: "booking", bookingId });

  /**
   * #3530 (`INV-MOD-058`): the lines the edit stored, inverted for a credit
   * note, when they explain exactly what this note returns - which they do
   * not when policy retained part of the reduction (`INV-PAY-019`), or the
   * row stores none. Then the single line below, exactly as before, with the
   * reason recorded on the operation. The method wording (`INV-PAY-101`)
   * stays on the note's reference either way.
   */
  const itemised = bookingModificationId
    ? await resolveModificationDocumentLineItems({
        bookingId,
        bookingModificationId,
        document: "MODIFICATION_CREDIT_NOTE",
        billedCents: refundAmountCents,
        taxRendering,
      }, params.format)
    : // A legacy row anchored on the booking has no edit behind it; nothing
      // to itemise and nothing to record, as the account-credit note does.
      null;

  const modRefundLineItem: LineItem = {
    description: buildRefundDocumentDescription({
      method: wording,
      bookingId,
      modificationId: bookingModificationId ?? null,
    }),
    quantity: 1,
    unitAmount: refundAmountCents / 100,
    ...xeroLineTax(taxRendering),
    ...hutFeeMappingLineCodes(refundMapping),
  };

  // The credit note and the allocation that settles it are both dated on the
  // club's calendar, not the UTC day, which is still yesterday for roughly the
  // first half of every New Zealand day (INV-DATE-019, #2834). Read once so the
  // recorded payload, every contact-repair attempt and the allocation all agree.
  const modificationCreditNoteDate = xeroDocumentDateForClubToday(await readClubTimeZoneOutsideRequest());

  const localModel = bookingModificationId ? "BookingModification" : "Booking";
  const localId = bookingModificationId ?? bookingId;
  const creditNoteIdempotencyKey = buildXeroIdempotencyKey(
    bookingModificationId ? "booking-mod" : "booking",
    localId,
    ...reviewTaskKeyParts(reviewTaskId),
    "mod-credit-note",
    refundAmountCents,
    "v1"
  );
  // #5473: an edit's note is planned against the journal before it is sent; a booking-anchored clearing note is not.
  const noteSend = await planEditNoteSend(bookingModificationId ? {
    bookingId, modificationId: bookingModificationId, reviewTaskId, legacyKey: creditNoteIdempotencyKey, lines: itemised?.lineItems ?? [modRefundLineItem],
    taxRendering, priceLines: itemised?.record ?? null, itemisedShareTaskIds: itemised?.itemisedShareTaskIds ?? [],
  } : null, itemised?.lineItems ?? [modRefundLineItem]);

  const buildCreditNote = (resolvedContactId: string): CreditNote => ({
    type: CreditNote.TypeEnum.ACCRECCREDIT,
    contact: { contactID: resolvedContactId },
    date: modificationCreditNoteDate,
    lineAmountTypes: taxRendering.lineAmountTypes,
    lineItems: noteSend.lines,
    reference: buildRefundDocumentReference({ method: wording, bookingId }),
    status: CreditNote.StatusEnum.AUTHORISED,
  });

  // Where the note is allocated. An edit's reduction goes against the original
  // invoice, as it always has. A booking-anchored note clears an unpaid
  // booking's whole invoicing (INV-PAY-017), so it is spread across the
  // primary and any supplementary invoice, each up to what it still owes, and
  // is not created at all when they owe less than it (#3535,
  // `xero-clearing-allocations.ts`).
  let allocationTargets: ClearingAllocationTarget[];
  if (bookingModificationId) {
    allocationTargets = [{ invoiceId: originalInvoiceId, amountCents: refundAmountCents }];
  } else {
    try {
      allocationTargets = planClearingAllocations({
        format: params.format,
        noteCents: refundAmountCents,
        invoices: await readInvoiceAmountsDue(xero, tenantId, [
          originalInvoiceId,
          ...(await findBookingSupplementaryInvoiceIds(bookingId)).filter(
            (invoiceId) => invoiceId !== originalInvoiceId
          ),
        ]),
      });
    } catch (planError) {
      if (syncOperation) {
        await failXeroSyncOperation(syncOperation, planError);
      }
      throw planError;
    }
  }
  // Recorded only for the booking-anchored note: an edit's single target is
  // the `invoiceId` it has always recorded.
  const recordedAllocations = bookingModificationId ? {} : { allocations: allocationTargets };

  let operationClaim = syncOperation ?? null;
  let operationId = operationClaim?.id ?? null;
  const requestPayload = {
    creditNotes: [buildCreditNote(contactId)],
    invoiceId: originalInvoiceId,
    refundAmountCents,
    ...recordedReviewTask,
    ...recordedWording,
    ...recordedAllocations,
    ...(itemised ? { priceLines: itemised.record } : {}),
  };

  if (operationId) {
    await prisma.xeroSyncOperation.update({
      where: { id: operationId },
      data: {
        requestPayload: sanitizeForJson(requestPayload),
      },
    });
  } else {
    const operation = await startXeroSyncOperation({
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel,
      localId,
      idempotencyKey: creditNoteIdempotencyKey,
      correlationKey: creditNoteIdempotencyKey,
      requestPayload,
      // #3535: a retry of a FAILED clearing note opens its row here; stamping
      // the column is what lets the hold-clearing audit and the late-cash
      // alert (which select clearing rows by it) see the retry and its note.
      ...(bookingModificationId ? {} : { queueType: XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE }),
      createdByMemberId: createdByMemberId ?? null,
    });
    operationId = operation.id;
    operationClaim = operation;
  }

  try {
    const response = await retryXeroWriteWithContactRepair({
      memberId: bookingOwner(booking).memberId,
      currentContactId: contactId,
      // The repair entity matches the invoiced party (#3368, `INV-INT-019`) —
      // the default repair searches Xero by email and would adopt a teacher's
      // personal contact for a school's credit note.
      repairContactLink: invoicedPartyContactRepair(booking),
      workflow: "createXeroCreditNoteForModification",
      operationId: operationId!,
      repairExistingLink,
      createdByMemberId,
      buildRequestPayload: (resolvedContactId) => ({
        creditNotes: [buildCreditNote(resolvedContactId)],
        invoiceId: originalInvoiceId,
        refundAmountCents,
        ...recordedReviewTask,
        ...recordedWording,
        ...recordedAllocations,
        ...(itemised ? { priceLines: itemised.record } : {}),
      }),
      run: ({ contactId: resolvedContactId }) =>
        callXeroApi(
          () =>
            xero.accountingApi.createCreditNotes(
              tenantId,
              { creditNotes: [buildCreditNote(resolvedContactId)] },
              undefined,
              undefined,
              creditNoteIdempotencyKey
            ),
          {
            operation: "createCreditNotes",
            resourceType: "CREDIT_NOTE",
            workflow: "createXeroCreditNoteForModification",
            context: `createCreditNotes(modification ${localId})`,
          }
        ),
    });

    const created = response.body.creditNotes?.[0];
    if (!created?.creditNoteID) throw new Error("Failed to create modification credit note");
    const createdCreditNoteId = created.creditNoteID;
    // #5473: Xero must keep the GST sent on each line of an edit's note; a difference pauses the overrides. Never throws.
    if (noteSend.request) {
      await recordXeroTaxOverrideMismatch({ xeroSyncOperationId: operationId!, bookingId, documentRole: "MODIFICATION_CREDIT_NOTE", providerInvoiceId: createdCreditNoteId,
        invoiceNumber: created.creditNoteNumber ?? null, documentKind: "CREATE", sent: noteSend.lines, returned: created.lineItems ?? [], earlierSent: noteSend.earlierSentLines });
    }

    // One allocation call per target, each with its own Xero idempotency key.
    // A single target (every edit's note, and a clearing note with no
    // supplementary invoice) keeps the key it always had.
    const noteLink = {
      localModel,
      localId,
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: createdCreditNoteId,
      xeroObjectNumber: created.creditNoteNumber ?? null,
      role: "MODIFICATION_CREDIT_NOTE",
      // #3809: the scope travels to the links, so the repair pass can tell a
      // give-back note beside the edit's own from the edit's own.
      ...(reviewTaskId ? { metadata: { reviewTaskId } } : {}),
    };
    const allocated: ClearingAllocationTarget[] = [];
    const allocationResponses: unknown[] = [];
    let allocationError: unknown = null;
    for (const target of allocationTargets) {
      const allocationIdempotencyKey = buildXeroIdempotencyKey(
        bookingModificationId ? "booking-mod" : "booking",
        localId,
        ...reviewTaskKeyParts(reviewTaskId),
        "mod-credit-note-allocation",
        ...(allocationTargets.length > 1 ? [target.invoiceId] : []),
        target.amountCents,
        "v1"
      );
      try {
        const allocationResponse = await callXeroApi(
          () =>
            xero.accountingApi.createCreditNoteAllocation(
              tenantId,
              createdCreditNoteId,
              {
                allocations: [
                  {
                    invoice: { invoiceID: target.invoiceId },
                    amount: target.amountCents / 100,
                    date: modificationCreditNoteDate,
                  },
                ],
              },
              undefined,
              allocationIdempotencyKey
            ),
          {
            operation: "createCreditNoteAllocation",
            resourceType: "ALLOCATION",
            workflow: "createXeroCreditNoteForModification",
            context: `createCreditNoteAllocation(modification ${localId} -> ${target.invoiceId})`,
          }
        );
        allocated.push(target);
        allocationResponses.push(allocationResponse.body);
      } catch (error) {
        allocationError = error;
        break;
      }
    }

    const allocationLinks = allocated.map((target) => ({
      localModel,
      localId,
      xeroObjectType: "ALLOCATION",
      xeroObjectId: buildSyntheticAllocationId(
        createdCreditNoteId,
        target.invoiceId,
        target.amountCents
      ),
      xeroObjectUrl: buildXeroInvoiceUrl(target.invoiceId),
      role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
      metadata: {
        creditNoteId: createdCreditNoteId,
        invoiceId: target.invoiceId,
        amountCents: target.amountCents,
        ...(reviewTaskId ? { reviewTaskId } : {}),
      },
    }));
    const allocationBody =
      allocationResponses.length === 1 ? allocationResponses[0] : allocationResponses;

    await completeXeroSyncOperation(operationClaim!, {
      ...(allocationError ? { status: "PARTIAL" as const } : {}),
      responsePayload: allocationError
        ? {
            creditNote: response.body,
            allocationError,
            ...(allocationResponses.length > 0 ? { allocation: allocationBody } : {}),
          }
        : { creditNote: response.body, allocation: allocationBody },
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: createdCreditNoteId,
      xeroObjectNumber: created.creditNoteNumber ?? null,
      extraLinks: [noteLink, ...allocationLinks],
    });
    await recordSentNoteManifest(noteSend, created.lineItems ?? [], createdCreditNoteId);

    return createdCreditNoteId;
  } catch (error) {
    await failXeroSyncOperation(operationClaim!, error);
    throw error;
  }
}

/**
 * #5204 (`INV-PAY-167`): an overpayment return on this payment removes cents
 * from the invoice, and every note on the booking - a clearing note above all
 * - is sized on the invoice that return leaves. While it is on its way the
 * note waits (PENDING again); once Xero has refused it, the note fails, held,
 * with the return's reason, and is retried after it. No clearing attempt
 * gets past a return that has not succeeded.
 */
async function holdNoteForUnfinishedCashReturn(paymentId: string, syncOperation: XeroOperationClaim | undefined): Promise<void> {
  const cashReturn = await findUnfinishedCashCreditReturn(paymentId, prisma);
  if (!cashReturn) return;
  if (cashReturn.status !== "FAILED" && cashReturn.status !== "PARTIAL") {
    throw new XeroAppliedCreditOperationBusyError(
      `Credit note waits for overpayment return ${cashReturn.id} (${cashReturn.status}) on payment ${paymentId}`,
      cashReturn.status,
    );
  }
  const held = new Error(
    `Credit note held: overpayment return ${cashReturn.id} is ${cashReturn.status}${cashReturn.lastErrorMessage ? ` (${cashReturn.lastErrorMessage})` : ""}. Retry that Xero operation once finance has resolved it, then retry this note.`,
  );
  if (syncOperation) await failXeroSyncOperation(syncOperation, held);
  throw held;
}

type EditNotePlanRequest = Omit<Parameters<typeof planModificationCreditNoteLines>[0], "taxOverrides">;

/** What an edit's note was sent with (#5473): the lines, the overrides mode its plan used, and the lines earlier attempts under its key stored. */
interface EditNoteSend {
  /** Null for a booking-anchored clearing note: no edit behind it, so no plan, no GST check and no manifest. */
  request: EditNotePlanRequest | null;
  lines: LineItem[];
  /** Null when no plan was made: the builders' lines went. */
  taxOverrides: "ON" | "PAUSED" | null;
  earlierSentLines: LineItem[][];
}

/**
 * #5473: plan an edit's note before it is sent, as the primary invoice is
 * (#5208). The pause is read outside any transaction (`INV-LOCK-004`), and a
 * read that fails throws, so the note is not sent this run. The earlier
 * attempts' lines are read before this one stores its own request.
 */
async function planEditNoteSend(request: EditNotePlanRequest | null, builtLines: LineItem[]): Promise<EditNoteSend> {
  if (!request) return { request, lines: builtLines, taxOverrides: null, earlierSentLines: [] };
  const taxOverrides = await readXeroTaxOverridePause();
  const plan = await planModificationCreditNoteLines({ ...request, taxOverrides });
  return { request, lines: plan?.lines ?? builtLines, taxOverrides: plan ? taxOverrides : null, earlierSentLines: await readEarlierSentLines(request.legacyKey) };
}

/**
 * #4525 (ALP-753): what an edit's note returns of the journal, recorded once
 * its row has completed, or gone PARTIAL (the note is in Xero either way). A
 * booking-anchored clearing note has no edit behind it and records none. Never
 * throws, so nothing about the note or its row changes. #5473: re-planned
 * under the mode the send used and held to the lines sent and returned.
 */
async function recordSentNoteManifest(send: EditNoteSend, billedLines: LineItem[], providerCreditNoteId: string): Promise<void> {
  if (!send.request) return;
  try {
    await recordModificationCreditNoteManifest({ ...send.request, taxOverrides: send.taxOverrides, sentLines: send.lines, billedLines,
      earlierSentLines: send.earlierSentLines, providerCreditNoteId });
  } catch (error) {
    logger.error({ err: error, bookingId: send.request.bookingId, creditNoteId: providerCreditNoteId }, "Could not record the edit's credit note's export manifest; the note is unchanged");
  }
}

/**
 * The edit's OWN (unscoped) modification credit note, while it is still queued
 * or running (#3954 round 6) - either kind, by the one definition
 * (`isOwnModificationNoteOperation`, round 8).
 */
async function findQueuedOwnModificationNote(
  bookingModificationId: string,
): Promise<{ id: string; status: string } | null> {
  const operations = await prisma.xeroSyncOperation.findMany({
    where: {
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "BookingModification",
      localId: bookingModificationId,
      status: { in: ["PENDING", "RUNNING"] },
    },
    select: { id: true, status: true, entityType: true, operationType: true, queueType: true, requestPayload: true },
  });
  return operations.find(isOwnModificationNoteOperation) ?? null;
}

/**
 * #3954 round 7: a billed-offset note whose edit expects an own note waits
 * until an own-note operation or link exists - returned to PENDING by the
 * outbox - and, past `BILLED_OFFSET_OWN_NOTE_WAIT_MS`, fails for a person
 * (`awaitsMissingOwnNote`). Only the outbox's own run waits: an operator's
 * retry carries no operation of its own here and raises the note.
 */
async function waitForExpectedOwnNote(bookingModificationId: string, syncOperation: XeroOperationClaim): Promise<void> {
  const queued = await prisma.xeroSyncOperation.findUnique({
    where: { id: syncOperation.id },
    select: { requestPayload: true, createdAt: true },
  });
  if (!queued || !queuedOwnNoteExpected(queued)) return;
  const [operations, links] = await Promise.all([
    prisma.xeroSyncOperation.findMany({
      where: { localModel: "BookingModification", localId: bookingModificationId, entityType: "CREDIT_NOTE", operationType: "CREATE" },
      select: { entityType: true, operationType: true, queueType: true, status: true, requestPayload: true },
    }),
    prisma.xeroObjectLink.findMany({
      where: { localModel: "BookingModification", localId: bookingModificationId, xeroObjectType: "CREDIT_NOTE", active: true },
      select: { xeroObjectType: true, role: true, active: true, metadata: true },
    }),
  ]);
  if (!awaitsMissingOwnNote(queued, { operations, links })) return;
  if (Date.now() - queued.createdAt.getTime() < BILLED_OFFSET_OWN_NOTE_WAIT_MS) {
    // Round 8: coded, so the outbox looks at it again only every few minutes.
    throw new XeroAppliedCreditOperationBusyError(
      `Billed-offset credit note waits for modification ${bookingModificationId}'s own credit note, which is not queued yet`,
      "PENDING",
      BILLED_OFFSET_AWAITING_OWN_NOTE_CODE,
    );
  }
  const failed = new Error(BILLED_OFFSET_OWN_NOTE_MISSING_MESSAGE);
  await failXeroSyncOperation(syncOperation, failed);
  throw failed;
}

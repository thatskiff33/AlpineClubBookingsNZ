/**
 * Supplementary Xero invoices for positive booking modifications.
 *
 * When a booking modification increases the total (extra guests, longer
 * stay, switch to a higher rate), `createXeroSupplementaryInvoice`
 * creates a small invoice for the delta and records the matching Stripe
 * payment if one has already settled.
 */

import {
  Invoice,
  LineItem,
  Payment as XeroPayment,
} from "xero-node";
import { prisma } from "./prisma";
import { storedShortBookingId } from "@/lib/booking-reference";
import { resolveOrganiserBilling, resolveOrganiserXeroContact } from "@/lib/organiser-billing";
import { sendSupplementaryInvoiceNotices } from "@/lib/xero-supplementary-invoice-notices";
import { bookingOwner } from "@/lib/booking-owner";
import logger from "@/lib/logger";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import { asRecord, markXeroErrorAfterUnansweredTry, storedInvoiceRequestLines } from "@/lib/xero-json";
import { invoicePaymentLinkMetadata } from "@/lib/xero-payment-link-metadata";
import { billedChangeIdsOfPayload, CREATE_SENDING_KEY, supplementaryRetryFields, XERO_CREATE_TIME_LIMIT_MS, type CreateSendingStamp } from "@/lib/xero-supplementary-invoice-attempts";
import { buildXeroSupplementaryInvoiceKey } from "@/lib/xero-supplementary-invoice-key";
import { sendThroughSupplementaryInvoiceGate, stopIfOwnSendIsTooOld, storedSendOfQueuedRow, unsentStamp, withInvoicesStoredAsSent } from "@/lib/xero-supplementary-invoice-send-gate";
import type { SupplementaryRetryClaim } from "@/lib/xero-supplementary-invoice-retry-claim";
import { withXeroRequestTimeLimit } from "@/lib/xero-request-time-limit";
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
import {
  getAccountMapping,
  getResolvedAccountMapping,
} from "./xero-mappings";
import { retryXeroWriteWithContactRepair } from "./xero-contacts";
import {
  findOrCreateXeroContactForInvoicedParty,
  invoicedPartyContactRepair,
} from "@/lib/organisation-xero-contacts";
import { readStripeCaptureDocumentDate } from "@/lib/stripe-capture-date";
import { queueWaitingPaidAnotherWayNote } from "@/lib/paid-another-way-receipt-note";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { isCalendarDate } from "@/lib/club-time";
import { hutFeeMappingLineCodes } from "@/lib/xero-hut-fee-account-rule";
import { xeroLineTax } from "@/lib/xero-tax-rendering";
import { resolveXeroTaxRendering } from "@/lib/xero-tax-anchors";
import {
  xeroDocumentDateForClubToday,
  xeroDocumentDateFromInstant,
} from "@/lib/xero-provider-dates";
import {
  changeFeeLineItem,
  MODIFICATION_DOCUMENT_LINES_SELECT,
  resolveModificationDocumentLineItems,
} from "@/lib/xero-modification-line-items";
import type { ClubFormat } from "@/lib/club-format";
import { ownRunningClaim, type XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { planSupplementaryInvoiceLines, recordCaptureReceiptManifest, recordSupplementaryInvoiceManifest } from "@/lib/member-money/doors";
import { recordXeroTaxOverrideMismatch } from "@/lib/xero-tax-override-safeguard";
import { planXeroLineTaxSend, storedXeroLineTaxSend } from "@/lib/xero-line-tax-send";

/**
 * Fails the claimed row and gives back the error to throw. After a send Xero
 * never answered, an error from a later call, a contact repair most often, is
 * not Xero's answer to it, so it is marked: even where the stamp could not be
 * stored on the row, nothing may read it as a refusal (ALP-1154).
 */
async function failSend(claim: XeroOperationClaim, stamp: CreateSendingStamp, caught: unknown): Promise<unknown> {
  const error = stamp.earlierSendUnanswered ? markXeroErrorAfterUnansweredTry(caught) : caught;
  await failXeroSyncOperation(claim, error);
  return error;
}

export async function createXeroSupplementaryInvoice(params: {
  bookingId: string;
  priceDiffCents: number;
  changeFeeCents: number;
  bookingModificationId?: string;
  /**
   * THE SECOND ASK (#3193, epic #2797): the review task whose settled share this
   * invoice bills, when this is not the booking change's own supplementary
   * invoice but a small follow-on for a share that invoice had already gone out
   * without.
   *
   * ONE FLAG, THREE EFFECTS, deliberately inseparable. It anchors the
   * `XeroObjectLink` on the task instead of the `BookingModification`, so the
   * change's own "is an invoice already going out?" reads cannot see it and
   * cannot raise it to the combined total; it scopes the Xero idempotency key to
   * the task, so Xero does not answer this create with the earlier invoice; and
   * it changes what the member reads on the document. A caller able to take one
   * without the others could bill the same money twice, so the three arrive
   * together or not at all (`INV-SSOT`).
   *
   * WHAT THAT DOES AND DOES NOT PREVENT, stated exactly (#3193 fix round - the
   * previous wording claimed "there is no way to ask for one", which was true of
   * the three effects and not of who may set the flag). This parameter is
   * reachable: it is public, and a caller passing it with an edit's COMBINED
   * total would get a task-anchored invoice for the whole amount on top of one
   * already sent. What is closed is the route by which such a row could be
   * QUEUED - `shortfallReviewTaskId` is no longer an option on the exported
   * enqueue, only on the module-private implementation the second-ask wrapper
   * calls, AND that exported entry forwards its options field by field. The
   * second half is the load-bearing one: narrowing the type alone did not close
   * anything, because TypeScript's excess-property check fires only on a fresh
   * object literal, so a caller assembling its options into a variable first
   * compiled clean and the key was read (#3193 fix round, second pass). The two
   * callers here are the outbox handler, which reads the value off a payload
   * only that wrapper mints, and `xero-operation-retry.ts`, which sets it only
   * from a payload that already carried it.
   */
  shortfallReviewTaskId?: string;
  createdByMemberId?: string;
  recordPayment?: boolean;
  repairExistingLink?: boolean;
  syncOperation?: XeroOperationClaim;
  /**
   * ALP-1125: the RUNNING row an officer's retry claimed for this call, and
   * what it replays (`claimSupplementaryInvoiceRetry`). Not `syncOperation`: it
   * was never queued, so nothing that reads the queued request may read it. The
   * retry closes it where this throws before the invoice's own steps do.
   */
  retryClaim?: SupplementaryRetryClaim;
  /** ALP-1179: each write to Xero is tried once, with no wait on its rate limit: an officer's request is waiting on it. */
  tryOnce?: boolean;
  /**
   * #4525 review: the card capture the payment records, for a call with no
   * outbox row to read it from (an officer's inline retry of a FAILED row
   * passes its queued payload's `paymentIntentId`). It names the capture
   * receipt's capture only; the queued payload's own intent wins, and the
   * late-capture note step below still reads the queued payload alone.
   */
  captureIntentId?: string;
  /**
   * The club's format (#3565), for any amount a line description renders (a
   * promotion delta reads "reduced by $20.00" on the Xero line). Resolved once
   * by the job or request that raised this invoice, never here.
   */
  format: ClubFormat;
}): Promise<string | null> {
  const {
    bookingId,
    priceDiffCents,
    changeFeeCents,
    bookingModificationId,
    shortfallReviewTaskId,
    createdByMemberId,
    recordPayment: requestedRecordPayment = true,
    repairExistingLink,
    syncOperation,
    retryClaim,
    tryOnce,
  } = params;
  const givenClaim = syncOperation ?? retryClaim;
  /** Nothing to raise. A retry fails instead: a finished row under its request's key would read as the repair, and take the money off the failures list. */
  const endUnraised = async (reason: string): Promise<null> => {
    if (retryClaim) throw new Error(reason);
    if (syncOperation) await completeXeroSyncOperation(syncOperation, { responsePayload: { skipped: true, reason } });
    return null;
  };

  // A supplementary invoice is always for a specific booking MODIFICATION, so it
  // must carry a distinct bookingModificationId. Without one the Xero idempotency
  // key would fall back to bookingId and two same-amount deltas on one booking
  // would share a key, letting Xero dedup the second createInvoices call and
  // under-invoice. Both callers always pass it; throwing surfaces any misuse
  // instead of silently collapsing the key (invariant (c), #1234).
  if (!bookingModificationId) {
    throw new Error(
      "Supplementary invoice requires a bookingModificationId for a distinct Xero idempotency key"
    );
  }

  // A supplementary invoice only exists to bill a positive NET (#1356): the
  // components are signed (a mixed-sign edit carries its price reduction as a
  // negative line), and Xero rejects a negative-total ACCREC invoice. A
  // non-positive net belongs to the credit-note paths, so complete the
  // operation as skipped rather than billing a gross fee the member never paid.
  const netAmountCents = priceDiffCents + changeFeeCents;
  // #5749 (`INV-MONEY-001`): refused before anything is sent. The payment link's builder refuses a fraction of a cent, and by then Xero holds the payment.
  if (!Number.isSafeInteger(netAmountCents)) throw new Error(`Supplementary invoice net amount must be whole cents, got ${netAmountCents}`);
  if (netAmountCents <= 0) {
    return endUnraised("Supplementary invoice net amount is not positive; a reduction settles via a modification credit note instead.");
  }

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    // #3369: the owner may be an Organisation; bookingOwner() reads both.
    include: { payment: true, member: true, organisation: { select: { name: true, email: true } } },
  });

  const organiserBilling = booking ? await resolveOrganiserBilling(prisma, booking) : null;
  const originalInvoiceId = organiserBilling?.combinedInvoiceId ?? booking?.payment?.xeroInvoiceId;
  let recordPayment = organiserBilling ? false : requestedRecordPayment;

  if (!booking || !originalInvoiceId) {
    return endUnraised("No original Xero invoice exists for this booking.");
  }

  // #3635 round-3 R2: a KEPT LATE CAPTURE's change invoice is its card
  // receipt, dated the day Stripe took the money; every other supplementary
  // invoice is unchanged. Read on the outbox path only, stored on the row
  // before the Xero call so a retry never drifts.
  const queuedRequest = await readQueuedRequestWithChargeDay(syncOperation);
  const { keptCaptureOn } = queuedRequest;
  let queuedRequestPayload = queuedRequest.payload;
  // #3193: a second ask is anchored on the review task whose share it bills, so
  // the link it writes cannot be mistaken for the booking change's own invoice
  // by any of the reads that decide whether one is already going out.
  const localModel = shortfallReviewTaskId
    ? ("ManualRefundTask" as const)
    : ("BookingModification" as const);
  const localId = shortfallReviewTaskId ?? bookingModificationId;
  // The same mint the outbox uses for the row's correlation key, so the key sent
  // to Xero and the key stored beside it can never describe different documents.
  const invoiceIdempotencyKey = buildXeroSupplementaryInvoiceKey({
    localModel,
    localId,
    priceDiffCents,
    changeFeeCents,
  });
  // ALP-1125: what this row bills. ALP-1154: an earlier send of this row that Xero never answered is not repeated once
  // Xero may have forgotten its key, nor under another key. Asked before any Xero call, whose refusal would read as Xero's answer to that send.
  const billedChangeIds = retryClaim ? retryClaim.retry.billedChangeIds : billedChangeIdsOfPayload(localId, queuedRequestPayload);
  const asked = { billedChangeIds, recordPayment, key: invoiceIdempotencyKey, localModel };
  if (syncOperation) stopIfOwnSendIsTooOld(syncOperation.id, queuedRequestPayload, asked);
  // ALP-1179: a send Xero never answered goes again exactly as it was stored. Its contact, date and lines are not looked up, repaired or built again.
  const repeats = syncOperation ? await storedSendOfQueuedRow(syncOperation.id, asked) : (retryClaim?.repeats ?? null);

  const { xero, tenantId } = await getAuthenticatedXeroClient();
  // The INVOICED PARTY, not the booking's member (#3368; #3367's leftover).
  // A supplementary invoice bills the same customer the original invoice did,
  // and on a returning school that customer is the school. Where no
  // organisation is linked, this is the same member resolved the same way.
  const contactOptions = { createdByMemberId, repairExistingLink };
  const contactId = repeats
    ? "" // The stored request names its own.
    : organiserBilling
    ? await resolveOrganiserXeroContact(organiserBilling, contactOptions)
    : await findOrCreateXeroContactForInvoicedParty(booking, contactOptions);
  const incomeMapping = await getResolvedAccountMapping("hutFeesIncome");
  // #4632: the booking's treatment; a group place's is its organiser's
  // booking's (`booking-tax-anchor.ts`), as its combined invoice and journal split are.
  const taxRendering = await resolveXeroTaxRendering({ kind: "booking", bookingId });
  // A negative price adjustment is a give-back, so it posts to the
  // hutFeeRefunds mapping like the standalone-reduction credit-note path
  // (owner decision on #1356). Which account that is, is the club's choice:
  // the hutFeesIncome account, another revenue account or an expense one (#5235).
  const refundMapping =
    priceDiffCents < 0 ? await getResolvedAccountMapping("hutFeeRefunds") : null;

  const bookingModification = await prisma.bookingModification.findUnique({
    where: { id: bookingModificationId },
    select: { createdAt: true, modificationType: true, ...MODIFICATION_DOCUMENT_LINES_SELECT },
  });

  /**
   * #3530 (`INV-MOD-058`): the lines the edit stored, when they explain
   * exactly what this invoice bills - one Xero line per stored line and the
   * fee line. Otherwise the single price-adjustment line below, exactly as
   * before, with the reason recorded on the operation. The figures passed are
   * THIS invoice's (a restate raises them past the row's lines, which is one
   * of the ways the fallback is reached); a second ask never itemises.
   */
  const itemised = await resolveModificationDocumentLineItems({
    bookingId,
    row: bookingModification,
    bookingModificationId,
    document: "SUPPLEMENTARY_INVOICE",
    billedCents: netAmountCents,
    billedFigures: { priceDiffCents, changeFeeCents },
    secondAsk: Boolean(shortfallReviewTaskId),
    taxRendering,
  }, params.format);

  const lineItems: LineItem[] = itemised.lineItems ?? [];

  // The price-adjustment line is SIGNED (#1356): a mixed-sign edit emits a
  // negative price line next to the positive fee line so the line items sum
  // exactly to the net charge by construction (the #1163 exact-total rule).
  if (!itemised.lineItems && priceDiffCents !== 0) {
    const lineMapping = refundMapping ?? incomeMapping;
    const li: LineItem = {
      /**
       * #3193: WHY THE MEMBER IS BEING ASKED TWICE, on the document itself.
       *
       * A second small invoice for a booking change they have already been
       * invoiced for reads as a mistake unless it says otherwise, and by the
       * time it arrives nobody is standing next to them to explain. Plain
       * English, no internal vocabulary, and it says what it is FOR rather than
       * how the system produced it. Deliberately says nothing about how the club
       * prices or reviews a change: this is the generic product, and a club's
       * policy is not a hard-coded string (`INV-CONFIG-001`).
       */
      description: shortfallReviewTaskId
        ? `Further amount for a booking change (Booking ${storedShortBookingId(bookingId)}). The invoice for this change had already been sent when this part of it was finalised, so this covers the remainder rather than replacing it.`
        : `Booking modification - price adjustment (Booking ${storedShortBookingId(bookingId)})`,
      quantity: 1,
      unitAmount: priceDiffCents / 100,
      ...xeroLineTax(taxRendering),
      ...hutFeeMappingLineCodes(lineMapping),
    };
    lineItems.push(li);
  }

  if (!itemised.lineItems && changeFeeCents > 0) {
    lineItems.push(changeFeeLineItem(changeFeeCents, incomeMapping, taxRendering));
  }

  // Both halves of this are real instants — `BookingModification.createdAt` is a
  // `DateTime @default(now())`, and the fallback is the clock itself — so both
  // land on the previous UTC day for roughly the first half of every New Zealand
  // day. The club's calendar is the only correct one here (INV-DATE-019, #2834).
  const supplementaryInvoiceDueDate = xeroDocumentDateFromInstant(
    bookingModification?.createdAt ?? new Date(),
    await readClubTimeZoneOutsideRequest(),
  );
  // #4494 (`INV-ADDPAY-046`): a gap invoice queued before the fix, or by the
  // previous colour, may pay from cash overlapping the credit-release sweep's
  // share. Raised unpaid instead; the payload is stored below before the Xero call.
  if (recordPayment && queuedRequestPayload && syncOperation) {
    const { unpaidGapPayloadIfOverlapping } = await import("@/lib/credit-release-xero-payment");
    const unpaid = await unpaidGapPayloadIfOverlapping({ operationId: syncOperation.id, bookingId, payload: queuedRequestPayload });
    if (unpaid) [recordPayment, queuedRequestPayload] = [false, unpaid];
  }
  // Read the club day ONCE. `buildInvoices` is called for the recorded
  // `requestPayload` and again for each contact-repair attempt, so a per-call
  // clock read could record one date and send another across midnight.
  const supplementaryInvoiceIssueDate =
    keptCaptureOn ?? xeroDocumentDateForClubToday(await readClubTimeZoneOutsideRequest());

  // #5473: planned against the journal before it is sent, as the primary invoice is (#5208): a COVERED plan's lines carry the journal's GST unless paused.
  // ALP-1179: a repeat bills the lines it was stored with, so what is recorded of it is read from those.
  const lines = repeats ? (storedInvoiceRequestLines(repeats).storedLines ?? []) : lineItems;
  const priceLines = repeats ? repeats.priceLines : itemised.record;
  const itemisedShareTaskIds = repeats?.itemisedShareTaskIds ?? itemised.itemisedShareTaskIds;
  const manifestRequest = { bookingId, legacyKey: invoiceIdempotencyKey, lines, taxRendering, priceLines, itemisedShareTaskIds,
    anchor: shortfallReviewTaskId ? { kind: "SECOND_ASK" as const, modificationId: bookingModificationId, taskId: shortfallReviewTaskId } : { kind: "MODIFICATION" as const, modificationId: bookingModificationId } };
  const send = repeats
    ? await storedXeroLineTaxSend(invoiceIdempotencyKey, lines)
    : await planXeroLineTaxSend(invoiceIdempotencyKey, lines, (taxOverrides) => planSupplementaryInvoiceLines({ ...manifestRequest, taxOverrides }));
  const buildInvoices = (resolvedContactId: string): Invoice[] => repeats ? (repeats.invoices as Invoice[]) : [{
    type: Invoice.TypeEnum.ACCREC,
    contact: { contactID: resolvedContactId },
    lineItems: send.lines,
    date: supplementaryInvoiceIssueDate,
    dueDate: supplementaryInvoiceDueDate,
    reference: organiserBilling
      ? `Group place ${storedShortBookingId(bookingId)} extra (combined invoice: ${originalInvoiceId})`
      : shortfallReviewTaskId
      ? `Further supplementary for booking ${storedShortBookingId(bookingId)}${booking.payment?.xeroInvoiceId ? ` (original: ${booking.payment.xeroInvoiceId})` : ""}`
      : `Supplementary for booking ${storedShortBookingId(bookingId)}${booking.payment?.xeroInvoiceId ? ` (original: ${booking.payment.xeroInvoiceId})` : ""}`,
    status: Invoice.StatusEnum.AUTHORISED,
    lineAmountTypes: taxRendering.lineAmountTypes,
  }];

  /**
   * EVERY QUEUED SUPPLEMENTARY INVOICE KEEPS ITS QUEUED PAYLOAD (#3193 fix
   * round for a second ask; #3641 review round for all of them).
   *
   * This function records the Xero invoice body on the operation BEFORE the
   * create call. It used to REPLACE the queued payload with that body for the
   * booking change's own invoice, which erased three things other code reads:
   *   - `paymentIntentId`, which the late-capture release matches to see that
   *     an invoice for the same payment request is already on its way or sent
   *     (without it, a sent invoice read as "already linked" and an officer was
   *     alerted about a correct booking), and which
   *     `hasReleasedXeroSupplementaryInvoiceOperationsForPaymentIntent` counts;
   *   - the queued amounts and `recordPayment`, which the retry replays first
   *     (#1356) so the Xero idempotency key stays identical to the first
   *     attempt - on this row, or (ALP-1119) from the retry's own row, which
   *     never holds them, back to this one (`planSupplementaryInvoiceRetry`);
   *   - for a SECOND ASK, the only record of the share it bills, so a Xero
   *     rejection left the `ManualRefundTask` replay branch unreachable.
   *
   * PRESERVED, NOT REBUILT. The queued row is re-read and the Xero body added
   * beside it, rather than the queued fields being re-derived from `params`
   * here. A re-derivation would be a second copy of the payload shape that goes
   * stale the day a field is added to it (`INV-SSOT`); "keep what was queued"
   * cannot. Re-reading is safe without a lock because the outbox has already
   * committed `status: RUNNING`, which is outside the restatable set, so nothing
   * else may write this row. `readQueuedOutboxPayload` reads named keys and
   * ignores the extra `invoices`, so the row stays both a diagnosable Xero
   * request and a replayable instruction; a legacy row already flattened by an
   * earlier attempt merges to exactly what it holds today, so this is a no-op
   * for anything already on disk.
   *
   * Only on the OUTBOX path. A direct call mints its row below through
   * `startXeroSyncOperation`, which denormalises `queueType` out of the payload
   * into the indexed column the pending scan and the booking-vs-Xero repair pass
   * read - so writing a queued shape onto a row that was never queued would make
   * it look queued to both.
   */
  let operationClaim = givenClaim ?? null;
  let operationId = operationClaim?.id ?? null;
  // ALP-1125: what this row bills, and that it is not in Xero yet. Every write
  // of the payload carries both; the send gate alone says when it was sent.
  const createSending = unsentStamp(queuedRequestPayload, { claim: operationClaim, key: invoiceIdempotencyKey, cents: netAmountCents, billedChangeIds });
  const buildStoredPayload = (resolvedContactId: string) => withInvoicesStoredAsSent({
    ...(queuedRequestPayload ?? {}),
    ...(retryClaim ? supplementaryRetryFields(retryClaim.retry) : {}),
    [CREATE_SENDING_KEY]: createSending,
    invoices: buildInvoices(resolvedContactId),
    // #3530: whether the lines above are the edit's stored lines or the
    // single fallback line, and why - beside the document they describe.
    priceLines, itemisedShareTaskIds, // ALP-1179: which shares, for a repeat: another may have settled by then.
  });
  const requestPayload = buildStoredPayload(contactId);

  // Only on this claim's own row: a run whose claim ended writes nothing, and its send gate stops it.
  const storePayload = async (payload: unknown) => {
    await prisma.xeroSyncOperation.updateMany({
      where: { id: operationClaim!.id, ...ownRunningClaim(operationClaim!) },
      data: { requestPayload: sanitizeForJson(payload) },
    });
  };
  if (operationClaim) {
    await storePayload(requestPayload);
  } else {
    const operation = await startXeroSyncOperation({
      direction: "OUTBOUND",
      entityType: "INVOICE",
      operationType: "CREATE",
      localModel,
      localId,
      idempotencyKey: invoiceIdempotencyKey,
      correlationKey: invoiceIdempotencyKey,
      requestPayload,
      createdByMemberId: createdByMemberId ?? null,
    });
    operationId = operation.id;
    operationClaim = operation;
  }

  let createdInvoiceId: string;
  let billedLines: LineItem[] = [];
  let sentPayment: { paymentId: string; key: string; reference: string; bankCode: string } | null = null; // #4525: once Xero returns its id
  try {
    const sendCreate = (resolvedContactId: string, eachTry: <T>(attempt: () => Promise<T>) => Promise<T>) =>
      callXeroApi(
        () =>
          eachTry(() => withXeroRequestTimeLimit(XERO_CREATE_TIME_LIMIT_MS, () =>
            xero.accountingApi.createInvoices(tenantId, { invoices: buildInvoices(resolvedContactId) }, undefined, undefined, invoiceIdempotencyKey)
          )),
        {
          operation: "createInvoices",
          resourceType: "INVOICE",
          workflow: "createXeroSupplementaryInvoice",
          context: `createInvoices(supplementary ${localId})`,
          ...(tryOnce ? { maxRetries: 0 } : {}),
        }
      );
    const response = await retryXeroWriteWithContactRepair({
      memberId: organiserBilling?.organiserMemberId ?? bookingOwner(booking).memberId,
      currentContactId: contactId,
      // The repair entity matches the invoiced party (#3368, `INV-INT-019`): the
      // organiser is a member, repaired by the default member-keyed repair.
      repairContactLink: organiserBilling ? undefined : invoicedPartyContactRepair(booking),
      workflow: "createXeroSupplementaryInvoice",
      operationId: operationId!,
      // ALP-1179: read once a send has failed. Never repaired once one went unanswered, in this call or before it, on this row or another:
      // the repair would write another body over the one Xero may hold, and send it under the same key.
      get repairExistingLink() { return repairExistingLink || createSending.earlierSendUnanswered || repeats !== null; },
      createdByMemberId,
      // The contact-repair rewrite carries the same preserved payload: a repair
      // that then failed in Xero would otherwise re-open the hole above.
      buildRequestPayload: (resolvedContactId) =>
        buildStoredPayload(resolvedContactId),
      persistUpdatedOperation: ({ requestPayload: repairedPayload }) => storePayload(repairedPayload),
      // ALP-1125 (`INV-PAY-183`): asked again before every send, a repeat after
      // a contact repair included. #4299 S1 (`INV-PAY-148`): a waiver may have
      // retired this organiser extra whole since its row was queued or minted;
      // such a row is closed SKIPPED there and raises nothing.
      run: ({ contactId: resolvedContactId }) =>
        sendThroughSupplementaryInvoiceGate(
          { claim: operationClaim!, key: invoiceIdempotencyKey, bookingId, localModel, billedChangeIds, recordPayment, organiserExtraChangeId: organiserBilling && localModel === "BookingModification" ? localId : null },
          { create: (eachTry) => sendCreate(resolvedContactId, eachTry), unsent: createSending },
        ),
    });
    if (!response) return null; // Waived.

    const created = response.body.invoices?.[0];
    if (!created?.invoiceID) {
      throw new Error("Failed to create supplementary Xero invoice");
    }
    createdInvoiceId = created.invoiceID;
    billedLines = created.lineItems ?? [];
    // #5473: Xero must keep the GST sent on each line; a difference pauses the overrides. Never throws.
    await recordXeroTaxOverrideMismatch({ xeroSyncOperationId: operationId!, bookingId, documentRole: "SUPPLEMENTARY_BOOKING_INVOICE", providerInvoiceId: created.invoiceID,
      invoiceNumber: created.invoiceNumber ?? null, documentKind: "CREATE", sent: send.lines, returned: billedLines, earlierAttempts: send.earlierAttempts });

    let paymentResponseBody: XeroPayment | null = null;
    let paymentError: unknown = null;
    const paymentSkipped = !recordPayment;
    const paymentSkipReason = paymentSkipped
      ? "Supplementary invoice payment recording is deferred until an additional Stripe payment succeeds or an admin records payment."
      : null;

    if (recordPayment) {
      try {
        const stripeBankCode = (await getAccountMapping("stripeBankAccount")) ?? "606";
        const paymentReference = `Stripe payment for booking modification ${storedShortBookingId(bookingId)}`;
        // The recorded payment is the NET — exactly what the additional
        // Stripe PaymentIntent captured (#1356). Recording anything larger
        // than the capture overstates the Stripe clearing account.
        // The prefix travels with the ANCHOR (#3193). A second ask never
        // records a payment - it is raised unpaid, because the card that could
        // have paid it was taken at the earlier figure - so this is unreachable
        // there today; hard-coding `booking-mod` beside a task-anchored
        // `localId` would leave that dead branch describing an anchor it does
        // not have, which is the same defect #3170 fixed in the restate.
        const paymentIdempotencyKey = buildXeroIdempotencyKey(
          shortfallReviewTaskId ? "review-task" : "booking-mod",
          localId,
          "supplementary-payment",
          netAmountCents,
          "v1"
        );
        // Bank-reconciliation input: the club's calendar day, not the UTC one
        // (INV-DATE-019, #2834). Read ONCE, outside the closure, for the same
        // reason as the issue date above — `callXeroApi` re-invokes this
        // callback on every retry attempt, so a read inside it could send a
        // different date on a retry that crossed club midnight.
        const supplementaryPaymentDate =
          keptCaptureOn ?? xeroDocumentDateForClubToday(await readClubTimeZoneOutsideRequest());
        const paymentResponse = await callXeroApi(
          () =>
            xero.accountingApi.createPayments(
              tenantId,
              {
                payments: [{
                  invoice: { invoiceID: created.invoiceID },
                  account: { code: stripeBankCode },
                  amount: netAmountCents / 100,
                  date: supplementaryPaymentDate,
                  reference: paymentReference,
                }],
              },
              undefined,
              paymentIdempotencyKey
            ),
          {
            operation: "createPayments",
            resourceType: "PAYMENT",
            workflow: "createXeroSupplementaryInvoice",
            context: `createPayments(supplementary ${localId})`,
            ...(tryOnce ? { maxRetries: 0 } : {}),
          }
        );
        paymentResponseBody = paymentResponse.body.payments?.[0] ?? null;
        if (paymentResponseBody?.paymentID) sentPayment = { paymentId: paymentResponseBody.paymentID, key: paymentIdempotencyKey, reference: paymentReference, bankCode: stripeBankCode };
      } catch (error) {
        paymentError = error;
        // Non-fatal: invoice exists, payment recording is for reconciliation convenience
        logger.warn({ err: error, invoiceId: created.invoiceID }, "Failed to record Xero payment for supplementary invoice");
      }
    } else {
      logger.info(
        { bookingId, invoiceId: created.invoiceID },
        "Skipping Xero payment recording for supplementary invoice"
      );
    }

    // Who is told this invoice's number: the organiser (#4299) or an Internet Banking member (#5528).
    await sendSupplementaryInvoiceNotices({ booking, organiserBilling, bookingModificationId, bookingModification, netAmountCents,
      invoice: { invoiceID: createdInvoiceId, invoiceNumber: created.invoiceNumber }, requestedRecordPayment }, params.format);
    await completeXeroSyncOperation(operationClaim!, {
      status: paymentError ? "PARTIAL" : "SUCCEEDED",
      responsePayload: {
        invoice: response.body,
        payment: paymentResponseBody,
        paymentError,
        paymentSkipped,
        paymentSkipReason,
      },
      xeroObjectType: "INVOICE",
      xeroObjectId: created.invoiceID,
      xeroObjectNumber: created.invoiceNumber ?? null,
      xeroObjectUrl: buildXeroInvoiceUrl(created.invoiceID),
      extraLinks: [
        {
          localModel,
          localId,
          xeroObjectType: "INVOICE",
          xeroObjectId: created.invoiceID,
          xeroObjectNumber: created.invoiceNumber ?? null,
          xeroObjectUrl: buildXeroInvoiceUrl(created.invoiceID),
          role: "SUPPLEMENTARY_INVOICE",
          ...(organiserBilling ? { metadata: {
            organiserBilling: true,
            priceDiffCents,
            changeFeeCents,
            combinedInvoiceId: organiserBilling.combinedInvoiceId,
            bookingId,
          } } : {}),
        },
        ...(paymentResponseBody?.paymentID
          ? [
              {
                localModel,
                localId,
                xeroObjectType: "PAYMENT",
                xeroObjectId: paymentResponseBody.paymentID,
                xeroObjectNumber: paymentResponseBody.invoiceNumber ?? null,
                role: "SUPPLEMENTARY_INVOICE_PAYMENT",
                metadata: invoicePaymentLinkMetadata({ invoiceId: created.invoiceID, amountCents: netAmountCents }),
              },
            ]
          : []),
      ],
    });
  } catch (error) {
    throw await failSend(operationClaim!, createSending, error);
  }

  // #4525 (ALP-436): what this invoice bills of the journal, recorded once the
  // operation has completed. Never throws; nothing about the send changes.
  // #5473: re-planned under the mode the send used (none when no plan was made), held to what was sent and returned.
  await recordSupplementaryInvoiceManifest({ ...manifestRequest, taxOverrides: send.taxOverrides, sentLines: send.lines, billedLines,
    earlierAttempts: send.earlierAttempts, providerInvoiceId: createdInvoiceId });

  // #3924 round 8 (owner, 8 Oct 2026: "Raise a refund note for all";
  // `INV-PAY-122`): this invoice may be the receipt of a late card charge
  // whose approved refund was closed as paid another way while it was still
  // on its way to Xero. That close's bank-transfer note waits for it, and is
  // queued now that it is here. After the row completes, never failing it: the
  // invoice is in Xero. A failure is logged; the nightly credit check runs the
  // step again (`queueWaitingPaidAnotherWayNotesForPayment`, round 9),
  // and the repair tool raises the note (`PAID_ANOTHER_WAY_REFUND_NOTE_NOT_QUEUED`).
  // Read off this row's queued payload, so only the outbox path runs it - an
  // officer's retry of a FAILED one goes back through the outbox (round 9).
  const releasedForIntent = queuedRequestPayload?.paymentIntentId;
  // #4525 (Ledger M13): the payment's capture receipt, after the row stored its link; a capture neither the queued payload nor the caller names is a conflict.
  if (sentPayment) await recordCaptureReceiptManifest({ bookingId, paymentIntentId: (typeof releasedForIntent === "string" && releasedForIntent) || params.captureIntentId || null,
    paymentKey: sentPayment.key, amountCents: netAmountCents, providerPaymentId: sentPayment.paymentId, invoiceId: createdInvoiceId, reference: sentPayment.reference, bankCode: sentPayment.bankCode });
  if (typeof releasedForIntent === "string" && releasedForIntent) {
    await queueWaitingPaidAnotherWayNote(releasedForIntent).catch((error: unknown) =>
      logger.error(
        { err: error, bookingId, paymentIntentId: releasedForIntent, invoiceId: createdInvoiceId },
        "Sent a late card charge's change invoice but could not queue the refund note a paid-another-way close waits for",
      ),
    );
  }
  return createdInvoiceId;
}

/**
 * Create a Xero credit note when a booking modification decreases the price.
 *
 * Fire-and-forget: caller should catch errors and log them.
 */

/**
 * The payload a queued row holds, with the charge day of a kept late capture
 * stored on it, and that day. ALP-1125: stored only while the row is still this
 * claim's. Stripe is asked in between, and a run held up there past the stale
 * reset would write over the stamp of the run that replaced it.
 */
async function readQueuedRequestWithChargeDay(claim: XeroOperationClaim | undefined): Promise<{ payload: Record<string, unknown> | null; keptCaptureOn: string | null }> {
  const row = claim ? await prisma.xeroSyncOperation.findUnique({ where: { id: claim.id }, select: { requestPayload: true } }) : null;
  const queued = asRecord(row?.requestPayload);
  const keptCaptureOn = await readKeptLateCaptureChargeDate(queued);
  if (!claim || !queued || !keptCaptureOn || queued.keptLateCaptureDay === keptCaptureOn) return { payload: queued, keptCaptureOn };
  const payload = { ...queued, keptLateCaptureDay: keptCaptureOn };
  await prisma.xeroSyncOperation.updateMany({ where: { id: claim.id, ...ownRunningClaim(claim) }, data: { requestPayload: sanitizeForJson(payload) } });
  return { payload, keptCaptureOn };
}

/**
 * #3635 round-3 R2: the charge day of a KEPT late capture this queued
 * supplementary invoice records (its task DISMISSED), or null for every other
 * supplementary invoice. Stored on the row once read (`keptLateCaptureDay`),
 * so a retry reuses it; read from the Stripe charge otherwise, with today as
 * the fallback when Stripe cannot say.
 */
async function readKeptLateCaptureChargeDate(
  queuedRequestPayload: Record<string, unknown> | null,
): Promise<string | null> {
  const stored = queuedRequestPayload?.keptLateCaptureDay;
  // Strict on purpose: a stored non-day is corruption, and falling through
  // re-reads the real day from Stripe instead of sending it to Xero.
  if (typeof stored === "string" && isCalendarDate(stored)) return stored;
  const paymentIntentId = queuedRequestPayload?.paymentIntentId;
  if (typeof paymentIntentId !== "string" || !paymentIntentId) return null;
  const task = await prisma.manualRefundTask.findUnique({
    where: { lateCaptureApprovalIntentId: paymentIntentId },
    select: { status: true },
  });
  if (task?.status !== "DISMISSED") return null;
  return readStripeCaptureDocumentDate(paymentIntentId, await readClubTimeZoneOutsideRequest());
}

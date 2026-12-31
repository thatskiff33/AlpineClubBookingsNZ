/**
 * The outbox worker for a mid-season age-up CREDIT (#5190 PR 3, owner decision
 * 27 Nov 2026, `INV-MONEY-053`). The billing confirm writes the adjustment and
 * queues one `AGE_UP_CREDIT` operation; this settles it, through Xero only
 * (`INV-PAY-013/014`: no PaymentIntent, no Stripe refund):
 *
 *  1. It waits until the member's season invoice exists: the invoice of the
 *     season charge the adjustment was measured from (`seasonChargeId`), never
 *     another. A season paid with no invoice of this app's (closed as already
 *     paid, or marked paid by hand) has none to wait for, and goes straight to
 *     the lot. When that charge was voided the credit is never settled against
 *     a re-raised invoice: it is refused at once if another charge now covers
 *     the season, and otherwise waits until the season ends and is then
 *     refused. A refusal is a FAILED operation, so it shows under Stuck States
 *     for Finance to settle in Xero, and the billing preview names it too.
 *  2. It reads that invoice's `amountDue` from Xero. When the invoice is issued
 *     and owes anything, the invoice and the part of the credit it can take,
 *     the lesser of the credit and what it owes, are RESERVED on the adjustment
 *     (`creditInvoiceId`, `creditInvoiceAmountCents`) before anything is sent.
 *     Then ONE credit note for that part, on the `ageUpCredit` mapping (owner
 *     decision 29 Nov 2026; Subscription Income while unset), is raised and
 *     allocated to it (`subscription-credit-note.ts`, the helper the
 *     cancellation credit shares). The adjustment ends CREDITED_ON_INVOICE,
 *     and any remainder becomes a credit lot in the same write
 *     (`settleAgeUpCreditOnInvoice`). A retry of a reserved credit sends the
 *     reserved part to the reserved invoice, whatever it owes by then: Xero
 *     may hold a note this app never recorded, so the retry looks there for the
 *     note, and for its allocation, before it sends either (ALP-1198). A balance Xero did not send is
 *     an error, never read as nothing owed; and an invoice Xero holds voided,
 *     deleted or not yet approved owes nothing without having been paid, so
 *     the credit goes on waiting (step 1).
 *  3. Otherwise (the invoice is paid) the whole credit becomes a positive
 *     member credit lot with its own Xero note queued (`postAgeUpCreditLot`),
 *     spent later through `applyCreditToBooking`, which already keeps Stripe
 *     and Xero settlement apart. The adjustment ends CREDITED_TO_ACCOUNT.
 *
 * Never twice. The operation's correlation key is the adjustment's own
 * (`ageUpCreditIdempotencyKey`), so one is active at a time; the note's Xero
 * idempotency key is the same key; the two routes claim the PENDING adjustment
 * with guarded writes that exclude each other (`reserveAgeUpCreditInvoice`,
 * `creditAgeUpAdjustmentToAccount`), and the settle after a note claims the
 * reserved adjustment the same way; a lot is written only after its claim, under
 * `lockMemberCreditLedger(memberId)` (`INV-LOCK-003` site). The lot route takes
 * that key alone; the settle takes `lock(1)` before it, because it also takes
 * the invoiced part off the season charge's revenue (#4519, `INV-LOCK-001`).
 * The provider call is never inside that transaction.
 */
import { Invoice } from "xero-node";
import type { AgeUpCreditPayload } from "@/lib/age-up-credit-payload";
import { AGE_UP_ADJUSTMENT_LOCAL_MODEL, buildAgeUpCreditPayload } from "@/lib/age-up-credit-payload";
import { clubFormatValues } from "@/lib/club-format-server";
import { clubToday, compareCalendarDates } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import logger from "@/lib/logger";
import { refreshFinancialYearConfig } from "@/lib/financial-year-server";
import { lockMemberCreditLedger } from "@/lib/member-credit";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { lockSubscriptionCharges, resolveBookingMoneyPostingContext, resolveSubscriptionMoneyPostingContext, waiveSubscriptionCharge } from "@/lib/member-money/doors";
import { postAgeUpCreditLot } from "@/lib/member-credit-age-up";
import { getSeasonEndCalendarDate } from "@/lib/policies/subscription";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { prisma } from "@/lib/prisma";
import { ageUpCreditIdempotencyKey } from "@/lib/subscription-age-up-billing";
import {
  allocateSubscriptionCreditNote,
  buildSubscriptionCreditNote,
  findSubscriptionCreditNoteInXero,
  subscriptionCreditLineItem,
} from "@/lib/subscription-credit-note";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { AGE_UP_CREDIT_MAPPING_KEY } from "@/lib/xero-account-mapping-keys";
import { XeroAppliedCreditOperationBusyError } from "@/lib/xero-applied-credit-operation-serialization";
import { requireContainedXeroContactForInvoiceOperation } from "@/lib/xero-contact-containment-proof";
import { buildXeroCreditNoteUrl, buildXeroInvoiceUrl } from "@/lib/xero-links";
import { AGE_UP_CREDIT_AWAITING_SEASON_INVOICE_CODE } from "@/lib/xero-operation-error-codes";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { xeroDocumentDateForClubToday } from "@/lib/xero-provider-dates";
import {
  buildXeroIdempotencyKey,
  completeXeroSyncOperation,
  failXeroSyncOperation,
  sanitizeForJson,
  upsertXeroObjectLink,
} from "@/lib/xero-sync";
import { resolveXeroTaxRendering } from "@/lib/xero-tax-anchors";
import { creditNoteAllocationAlreadyInXero } from "@/lib/xero-unrecorded-allocation";
import { scanSpacesWaitCode } from "@/lib/xero-operation-wait-spacing";

/** `XeroObjectLink.role` of the credit note an adjustment raised. */
export const AGE_UP_CREDIT_NOTE_ROLE = "AGE_UP_CREDIT_NOTE";

/** How often a credit waiting for its season invoice is looked at again. */
export const AGE_UP_CREDIT_SEASON_INVOICE_RECHECK_MS = 15 * 60 * 1000;

/** The outbox scan's spacing for a credit waiting on its season invoice. */
export function scanSpacesAgeUpCreditsAwaitingSeasonInvoice(now: Date) {
  return scanSpacesWaitCode(AGE_UP_CREDIT_AWAITING_SEASON_INVOICE_CODE, AGE_UP_CREDIT_SEASON_INVOICE_RECHECK_MS, now);
}

/** What the worker found the adjustment's season to be. */
type SeasonInvoice =
  | { kind: "invoice"; invoiceId: string }
  | { kind: "paid-without-invoice" }
  | { kind: "wait" }
  /** Never settled here: Finance settles it in Xero (`message` says why). */
  | { kind: "refuse"; message: string };

/**
 * Where the credit goes, from the season charge it was measured from. Pure:
 * `seasonEnded` is whether the club's today is past the season's last day.
 */
function seasonInvoiceOf(input: {
  seasonCharge: { id: string; xeroInvoiceId: string | null; status: string };
  subscription: { status: string; chargeCoverage: Array<{ chargeId: string }> };
  seasonEnded: boolean;
}): SeasonInvoice {
  const { seasonCharge, subscription } = input;
  if (seasonCharge.status === "VOIDED") {
    const replacement = subscription.chargeCoverage.find((cover) => cover.chargeId !== seasonCharge.id);
    if (replacement) {
      // Crediting the re-raised invoice would take the difference off a bill
      // that may already be priced at the new age group.
      return {
        kind: "refuse",
        message: "This age-group change credit was measured from a season invoice that was voided and billed again. It is not credited against the new invoice. Settle it in Xero.",
      };
    }
    if (input.seasonEnded) {
      return {
        kind: "refuse",
        message: "This age-group change credit's season invoice was voided and the season has ended without it being billed again. Settle it in Xero.",
      };
    }
    return { kind: "wait" };
  }
  if (seasonCharge.xeroInvoiceId) return { kind: "invoice", invoiceId: seasonCharge.xeroInvoiceId };
  if (subscription.status === "PAID") return { kind: "paid-without-invoice" };
  return { kind: "wait" };
}

/**
 * The allocate route's claim: name the season invoice, and the part of the
 * credit it takes, on the PENDING adjustment before a note is sent to Xero. The lot route's claim requires no reserved
 * invoice, so once this wins a note Xero accepted without this app recording it
 * can never be joined by a lot. False when the adjustment is no longer free to
 * reserve. One guarded statement, no lock (`INV-LOCK-001`: it moves no money).
 * Exported for the realdb race.
 */
export async function reserveAgeUpCreditInvoice(adjustmentId: string, invoiceId: string, amountCents: number): Promise<boolean> {
  const reserved = await prisma.memberSubscriptionAgeUpAdjustment.updateMany({
    where: {
      id: adjustmentId,
      kind: "CREDIT",
      status: "PENDING",
      creditInvoiceId: null,
      memberCreditId: null,
      xeroCreditNoteId: null,
      amountCents: { gte: amountCents },
    },
    data: { creditInvoiceId: invoiceId, creditInvoiceAmountCents: amountCents },
  });
  return reserved.count === 1;
}

/**
 * The lot route: claim the PENDING adjustment, then write the lot, link it and
 * queue its note, in one transaction under the member's credit-ledger lock. A
 * lost claim writes nothing and returns null. Exported for the realdb race.
 */
export async function creditAgeUpAdjustmentToAccount(adjustmentId: string): Promise<{ memberCreditId: string } | null> {
  // Before the transaction and its lock (#3565, `INV-LOCK-004`).
  const format = await clubFormatValues();
  const journal = await resolveBookingMoneyPostingContext();
  const adjustment = await prisma.memberSubscriptionAgeUpAdjustment.findUnique({
    where: { id: adjustmentId },
    select: { amountCents: true, description: true, memberSubscription: { select: { memberId: true } } },
  });
  if (!adjustment) return null;
  // The subscription's member, which follows a member merge; the adjustment's
  // own `memberId` is a snapshot.
  const memberId = adjustment.memberSubscription.memberId;
  return prisma.$transaction(async (tx) => {
    await lockMemberCreditLedger(memberId, tx);
    const claimed = await tx.memberSubscriptionAgeUpAdjustment.updateMany({
      where: { id: adjustmentId, kind: "CREDIT", status: "PENDING", creditInvoiceId: null, memberCreditId: null, xeroCreditNoteId: null },
      data: { status: "CREDITED_TO_ACCOUNT" },
    });
    if (claimed.count === 0) return null;
    const credit = await postAgeUpCreditLot(tx, {
      adjustmentId,
      memberId,
      amountCents: adjustment.amountCents,
      description: adjustment.description,
      format,
      journal,
    });
    await tx.memberSubscriptionAgeUpAdjustment.update({
      where: { id: adjustmentId },
      data: { memberCreditId: credit.id },
    });
    return { memberCreditId: credit.id };
  });
}

/**
 * The allocate route's settle, once its note is allocated: claim the reserved
 * adjustment as CREDITED_ON_INVOICE and, when the invoice took only part of the
 * credit, write the remainder as a credit lot in the same transaction, under
 * the member's credit-ledger lock. A lost claim writes nothing and returns
 * false. Exported for the realdb test.
 *
 * #4519 (`INV-MONEY-061`): the part the invoice took also comes off the season
 * charge in the money journal, once, named by this adjustment. The remainder is
 * the lot's own grant (R11), so the two together are the credit and neither is
 * given twice. Letting revenue go needs `lock(1)`, taken before the member's
 * credit key (`INV-LOCK-002`).
 */
export async function settleAgeUpCreditOnInvoice(adjustmentId: string, creditNoteId: string): Promise<boolean> {
  // Before the transaction and its lock (#3565, `INV-LOCK-004`).
  const format = await clubFormatValues();
  const journal = await resolveBookingMoneyPostingContext();
  const adjustment = await prisma.memberSubscriptionAgeUpAdjustment.findUnique({
    where: { id: adjustmentId },
    select: {
      amountCents: true,
      creditInvoiceAmountCents: true,
      seasonChargeId: true,
      description: true,
      memberSubscription: { select: { memberId: true } },
    },
  });
  if (!adjustment || adjustment.creditInvoiceAmountCents === null) return false;
  const onInvoiceCents = adjustment.creditInvoiceAmountCents;
  const subscriptionJournal = await resolveSubscriptionMoneyPostingContext();
  const memberId = adjustment.memberSubscription.memberId;
  const remainderCents = adjustment.amountCents - onInvoiceCents;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    // The charge, then the credit key, then the adjustment: a member merge's order.
    await lockSubscriptionCharges(tx, [adjustment.seasonChargeId]);
    await lockMemberCreditLedger(memberId, tx);
    const claimed = await tx.memberSubscriptionAgeUpAdjustment.updateMany({
      where: { id: adjustmentId, kind: "CREDIT", status: "PENDING", creditInvoiceId: { not: null }, memberCreditId: null },
      data: { status: "CREDITED_ON_INVOICE", xeroCreditNoteId: creditNoteId },
    });
    if (claimed.count === 0) return false;
    await waiveSubscriptionCharge(tx, subscriptionJournal, { chargeId: adjustment.seasonChargeId, waiver: { kind: "age-up-credit", adjustmentId }, cents: onInvoiceCents });
    if (remainderCents > 0) {
      const credit = await postAgeUpCreditLot(tx, {
        adjustmentId,
        memberId,
        amountCents: remainderCents,
        description: adjustment.description,
        format,
        journal,
      });
      await tx.memberSubscriptionAgeUpAdjustment.update({
        where: { id: adjustmentId },
        data: { memberCreditId: credit.id },
      });
    }
    return true;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

export async function createAgeUpCredit(input: {
  syncOperation: XeroOperationClaim;
  payload: AgeUpCreditPayload;
  createdByMemberId?: string;
}): Promise<void> {
  const { syncOperation, payload } = input;
  const adjustment = await prisma.memberSubscriptionAgeUpAdjustment.findUnique({
    where: { id: payload.adjustmentId },
    select: {
      id: true,
      kind: true,
      status: true,
      amountCents: true,
      creditInvoiceId: true,
      creditInvoiceAmountCents: true,
      description: true,
      seasonYear: true,
      seasonCharge: { select: { id: true, xeroInvoiceId: true, status: true } },
      memberSubscription: {
        select: {
          id: true,
          memberId: true,
          status: true,
          member: { select: { xeroContactId: true } },
          chargeCoverage: { where: { releasedAt: null }, select: { chargeId: true } },
        },
      },
    },
  });
  if (!adjustment || adjustment.kind !== "CREDIT") {
    await failXeroSyncOperation(syncOperation, new Error(`Age-up credit ${payload.adjustmentId} does not name a credit adjustment.`));
    return;
  }
  if (adjustment.status !== "PENDING") {
    await completeXeroSyncOperation(syncOperation, { responsePayload: { skipped: true, reason: adjustment.status } });
    return;
  }
  const subscription = adjustment.memberSubscription;
  const season: SeasonInvoice = adjustment.creditInvoiceId
    ? { kind: "invoice", invoiceId: adjustment.creditInvoiceId }
    : seasonInvoiceOf({
        seasonCharge: adjustment.seasonCharge,
        subscription,
        seasonEnded:
          compareCalendarDates(
            clubToday(await readClubTimeZoneOutsideRequest()),
            // Resolved, not the process cache (#5604): this worker may be the
            // first thing its process runs. Only reached with no credit invoice
            // yet, and outside any transaction.
            getSeasonEndCalendarDate(adjustment.seasonYear, await refreshFinancialYearConfig()),
          ) > 0,
      });
  if (season.kind === "refuse") {
    // Ends the retries: FAILED, so Stuck States shows it to Finance.
    await failXeroSyncOperation(syncOperation, new Error(season.message));
    return;
  }
  // Returned to PENDING by the outbox and looked at again later; nothing was sent.
  const awaitingSeasonInvoice = () =>
    new XeroAppliedCreditOperationBusyError(
      "This age-group change credit waits until the member's season invoice is raised in Xero.",
      null,
      AGE_UP_CREDIT_AWAITING_SEASON_INVOICE_CODE,
    );
  if (season.kind === "wait") throw awaitingSeasonInvoice();

  let route: SeasonInvoiceRoute = "lot";
  try {
    if (season.kind === "invoice") {
      route = await creditOnSeasonInvoice({
        adjustment: { ...adjustment, memberId: subscription.memberId, subscriptionId: subscription.id },
        invoiceId: season.invoiceId,
        memberXeroContactId: subscription.member.xeroContactId,
        syncOperation,
      });
    }
  } catch (error) {
    await failXeroSyncOperation(syncOperation, error);
    throw error;
  }
  if (route === "credited") return;
  if (route === "wait") throw awaitingSeasonInvoice();

  try {
    const lot = await creditAgeUpAdjustmentToAccount(adjustment.id);
    await completeXeroSyncOperation(syncOperation, {
      responsePayload: lot
        ? { route: "credit-lot", memberCreditId: lot.memberCreditId, amountCents: adjustment.amountCents }
        : { skipped: true, reason: "claimed-by-another-worker" },
    });
    if (lot) {
      void import("@/lib/xero-operation-outbox")
        .then(({ kickQueuedXeroOutboxOperationsIfConnected }) => kickQueuedXeroOutboxOperationsIfConnected())
        .catch((error: unknown) => logger.error({ err: error, adjustmentId: adjustment.id }, "Failed to kick the Xero outbox after an age-up credit lot"));
    }
  } catch (error) {
    await failXeroSyncOperation(syncOperation, error);
    throw error;
  }
}

/**
 * What the season invoice in Xero makes of the credit: `credited` when the
 * note was raised (or found) and allocated to it; `lot` when the invoice is
 * paid or owes less than the credit, so the caller takes the lot route; `wait`
 * when Xero does not hold it as an issued invoice. Nothing has been raised or
 * reserved for `lot` and `wait`.
 */
type SeasonInvoiceRoute = "credited" | "lot" | "wait";

/**
 * Whether Xero holds the invoice issued, so its balance says what was paid. A
 * voided, deleted, draft or unapproved invoice owes nothing, or everything,
 * with no payment behind the figure.
 */
function isIssuedInvoiceStatus(status: Invoice.StatusEnum | undefined): boolean {
  return status === Invoice.StatusEnum.AUTHORISED || status === Invoice.StatusEnum.PAID;
}

/** The allocate route; see {@link SeasonInvoiceRoute}. */
async function creditOnSeasonInvoice(input: {
  adjustment: {
    id: string;
    amountCents: number;
    description: string;
    seasonYear: number;
    memberId: string;
    subscriptionId: string;
    creditInvoiceId: string | null;
    creditInvoiceAmountCents: number | null;
  };
  invoiceId: string;
  memberXeroContactId: string | null;
  syncOperation: XeroOperationClaim;
}): Promise<SeasonInvoiceRoute> {
  const { adjustment, invoiceId } = input;
  const existingNote = await prisma.xeroObjectLink.findFirst({
    where: {
      localModel: AGE_UP_ADJUSTMENT_LOCAL_MODEL,
      localId: adjustment.id,
      xeroObjectType: "CREDIT_NOTE",
      role: AGE_UP_CREDIT_NOTE_ROLE,
      active: true,
    },
    select: { xeroObjectId: true, xeroObjectNumber: true },
  });
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const invoiceResponse = await callXeroApi(() => xero.accountingApi.getInvoice(tenantId, invoiceId), {
    operation: "getInvoice",
    resourceType: "INVOICE",
    workflow: "createAgeUpCredit",
    context: `getInvoice(${invoiceId})`,
  });
  const invoice = invoiceResponse.body.invoices?.[0];
  if (!invoice?.invoiceID) throw new Error(`Xero season invoice not found: ${invoiceId}`);
  const amountDueCents = providerAmountToCents(invoice.amountDue);
  if (amountDueCents === null) throw new Error(`Xero returned no valid balance for season invoice ${invoiceId}.`);
  // A reserved credit is allocated its reserved part whatever is owed now: a
  // second note, or a different split, would credit twice.
  let onInvoiceCents = adjustment.creditInvoiceAmountCents;
  if (onInvoiceCents === null) {
    if (existingNote) throw new Error(`Age-group change credit ${adjustment.id} has a credit note but no reserved invoice.`);
    if (!invoice.status) throw new Error(`Xero returned no status for season invoice ${invoiceId}.`);
    // The membership sync voids the charge of a voided invoice, and the
    // credit then waits (step 1).
    if (!isIssuedInvoiceStatus(invoice.status)) return "wait";
    // Paid: the whole credit goes to the member's account.
    if (amountDueCents <= 0) return "lot";
    // What is still owed takes the credit first; only the rest is a lot.
    onInvoiceCents = Math.min(amountDueCents, adjustment.amountCents);
  }

  // Every check that can refuse without writing to Xero runs BEFORE the
  // reservation: a refusal here leaves the credit free to take either route on
  // the retry, where a reserved one could only ever be allocated.
  const contactId = invoice.contact?.contactID ?? input.memberXeroContactId;
  if (!contactId) throw new Error(`No Xero contact for season invoice ${invoiceId}.`);
  // The note lands on the invoice's contact; prove that contact is contained
  // on a restored copy, as the cancellation credit does (`INV-CONFIG-005`).
  await requireContainedXeroContactForInvoiceOperation({
    resolveXeroContactId: async () => contactId,
    memberId: adjustment.memberId,
    workflow: "createAgeUpCredit",
    xero,
    tenantId,
  });
  const taxRendering = existingNote
    ? null
    : await resolveXeroTaxRendering({
        kind: "subscription-invoice",
        invoiceId,
        subscriptionId: adjustment.subscriptionId,
      });
  // Built here because it refuses when no account code resolves.
  const lineItem = taxRendering
    ? await subscriptionCreditLineItem({
        mappingKey: AGE_UP_CREDIT_MAPPING_KEY,
        description: adjustment.description,
        amountCents: onInvoiceCents,
        taxRendering,
      })
    : null;
  if (!adjustment.creditInvoiceId && !(await reserveAgeUpCreditInvoice(adjustment.id, invoiceId, onInvoiceCents))) {
    throw new Error("Another worker claimed this age-group credit; recheck its outcome.");
  }

  const documentDate = xeroDocumentDateForClubToday(await readClubTimeZoneOutsideRequest());
  // The id's tail: its head is a timestamp, the same for one run's credits.
  const reference = `MEMSUB-AGEUP-${adjustment.id.slice(-8)}`;
  let creditNoteId = existingNote?.xeroObjectId ?? null;
  let creditNoteNumber = existingNote?.xeroObjectNumber ?? null;
  const recordNote = async (id: string, number: string | null) => {
    creditNoteId = id;
    creditNoteNumber = number;
    await upsertXeroObjectLink({
      localModel: AGE_UP_ADJUSTMENT_LOCAL_MODEL,
      localId: adjustment.id,
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: id,
      xeroObjectNumber: number,
      xeroObjectUrl: buildXeroCreditNoteUrl(id),
      role: AGE_UP_CREDIT_NOTE_ROLE,
      metadata: { invoiceId, amountCents: onInvoiceCents, seasonYear: adjustment.seasonYear },
    });
  };
  // ALP-1198 (`INV-INT-058`): already reserved, so an earlier run may have sent the note and never heard back.
  if (!existingNote && adjustment.creditInvoiceId) {
    const found = await findSubscriptionCreditNoteInXero({ xero, tenantId, reference, contactId, amountCents: onInvoiceCents, workflow: "createAgeUpCredit" });
    if (found) await recordNote(found.creditNoteId, found.creditNoteNumber);
  }
  const heldBeforeThisRun = creditNoteId !== null;
  // Resolved above exactly when no note was recorded.
  if (!heldBeforeThisRun && taxRendering && lineItem) {
    const creditNote = buildSubscriptionCreditNote({
      contactId,
      date: documentDate,
      taxRendering,
      lineItem,
      reference,
    });
    await prisma.xeroSyncOperation.update({
      where: { id: input.syncOperation.id },
      // The queued request rides on the execution request, so a retry still claims the row (#5228).
      data: { requestPayload: sanitizeForJson({ ...buildAgeUpCreditPayload(adjustment.id), creditNotes: [creditNote], allocation: { invoiceId, amountCents: onInvoiceCents } }) },
    });
    const response = await callXeroApi(
      () => xero.accountingApi.createCreditNotes(tenantId, { creditNotes: [creditNote] }, undefined, undefined, ageUpCreditIdempotencyKey(adjustment.id)),
      {
        operation: "createCreditNotes",
        resourceType: "CREDIT_NOTE",
        workflow: "createAgeUpCredit",
        context: `createCreditNotes(age-up adjustment ${adjustment.id})`,
      },
    );
    const created = response.body.creditNotes?.[0];
    if (!created?.creditNoteID) throw new Error("Xero did not return a credit note for this age-group change credit.");
    await recordNote(created.creditNoteID, created.creditNoteNumber ?? null);
  }

  if (!creditNoteId) throw new Error(`Age-group change credit ${adjustment.id} has no credit note to allocate.`);
  // ALP-1198: Xero may have allocated a note from an earlier run, and refuses to allocate it again.
  if (!heldBeforeThisRun || !(await creditNoteAllocationAlreadyInXero({ creditNoteId, invoiceId, cents: onInvoiceCents, localId: adjustment.id }))) {
    await allocateSubscriptionCreditNote({
      xero,
      tenantId,
      creditNoteId,
      invoiceId,
      amountCents: onInvoiceCents,
      date: documentDate,
      idempotencyKey: buildXeroIdempotencyKey("credit-note", creditNoteId, "age-up", "invoice", invoiceId, onInvoiceCents, "v1"),
      workflow: "createAgeUpCredit",
    });
  }
  const settled = await settleAgeUpCreditOnInvoice(adjustment.id, creditNoteId);
  if (!settled) {
    // Only reachable if a second operation for this adjustment raced this one
    // into the lot route: say so loudly rather than finish quietly.
    logger.error({ adjustmentId: adjustment.id, creditNoteId }, "Age-up credit note allocated after the adjustment was already settled");
  }
  await completeXeroSyncOperation(input.syncOperation, {
    status: settled ? "SUCCEEDED" : "PARTIAL",
    responsePayload: {
      route: "credit-note",
      invoiceId,
      amountCents: adjustment.amountCents,
      onInvoiceCents,
      toAccountCents: adjustment.amountCents - onInvoiceCents,
      amountDueCents,
    },
    xeroObjectType: "CREDIT_NOTE",
    xeroObjectId: creditNoteId,
    xeroObjectNumber: creditNoteNumber,
    xeroObjectUrl: buildXeroCreditNoteUrl(creditNoteId),
    extraLinks: [
      {
        localModel: AGE_UP_ADJUSTMENT_LOCAL_MODEL,
        localId: adjustment.id,
        xeroObjectType: "INVOICE",
        xeroObjectId: invoiceId,
        xeroObjectUrl: buildXeroInvoiceUrl(invoiceId),
        role: "AGE_UP_CREDITED_INVOICE",
      },
    ],
  });
  return "credited";
}

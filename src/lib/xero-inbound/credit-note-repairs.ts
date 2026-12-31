import { APPLIED_CREDIT_ALLOCATION_ROLE } from "@/lib/xero-applied-credit-link-roles";
import { storedShortBookingId } from "@/lib/booking-reference";
import { CreditType, PaymentStatus, type Prisma } from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { syncBookingLedgerCredits } from "@/lib/booking-ledger-credit-sync";
import { prisma } from "@/lib/prisma";
import { lockPaymentForRefundedTotal, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS } from "@/lib/payment-transactions";
import logger from "@/lib/logger";
import { type AccountCreditAllocationRepairResult, type AccountCreditAllocationTarget, type RecountedPaymentsListener, type RefundedPaymentBusinessStateRepairResult, type RefundedPaymentRepairInput } from "./types";
import { getCreditNoteAmountCents, getJsonRecord } from "./amounts";
import { isIncludedRefundCreditNoteStatus } from "@/lib/xero-refund-note-status";
import { accountCreditNoteReadingIsCurrent, type CountedNoteRow, countedNoteRowsCount, readCountedNoteRows } from "@/lib/xero-account-credit-note-reading";
import { findActiveXeroObjectLinks } from "./object-links";
import { notifyXeroSyncError } from "@/lib/xero-error-alert";
import { type DecidedFloorAlerts, decideXeroRefundedColumns, sendLastDecisionFloorAlerts } from "./xero-refunded-columns";
import { decideUnprovenUnrefund } from "./unproven-unrefund";
import { lowersBankTransferRefundedTotal, recordUncountedNoteExcess } from "./uncounted-note-excess";
import { createAuditLog } from "@/lib/audit";
import { lockMemberCreditLedger } from "@/lib/member-credit";
import { postMemberCreditApplication, postMemberCreditGiveBack, resolveBookingMoneyPostingContext, type BookingJournalContext } from "@/lib/member-money/doors";
import { buildBookingAppliedCreditDescription, CANCELLED_BOOKING_STATUS, cancellationCreditRestoreWhere, isBookingAppliedCreditDescription, keptAppliedCreditCents } from "@/lib/member-credit-booking-rows";
import { repairLegacyAppliedCreditNoteAllocationsForBooking } from "@/lib/xero-applied-credit-allocation-repair";
import { bookingNoteAllocatedCents, loadCashCoveredAppliedCents } from "@/lib/invoice-clearing-amount";
import { appliedCreditSettledByCancel, UNSTAMPED_APPLIED_CREDIT } from "@/lib/xero-applied-credit-ledger-state";
import { assertNoAppliedCreditDeallocationFence } from "@/lib/xero-applied-credit-operation-serialization";
import type { ClubFormat } from "@/lib/club-format";
import { getClubFormat } from "@/lib/club-format-settings";
import { formatCents } from "@/lib/utils";
import { decideLinkedRefundedTotalsOfSync, type LinkedRefundedTotal } from "./linked-refunded-total";
import { invoiceCorrectionNoteIds } from "./account-credit-modification-notes";
import { anchorDecisionOfSync, countedNoteRowsCents, countsByAllocation, countsSyncedNoteDirectly, readEditNoteIdsOfBookings, readNoteOwners, readPaymentsReachedByNotes } from "./shared-note-owner";

/** #3792: the operator alert, and the audit action, for a refused change. */
const RESTORED_BOOKING_ALLOCATION_CHANGE_ERROR_TYPE =
  "applied-credit-restored-booking-allocation-change";
const RESTORED_BOOKING_ALLOCATION_CHANGE_AUDIT_ACTION =
  "xero.allocation.restored-booking-change-refused";

/**
 * #3792: the durable record of a refused change. The email alert is throttled
 * to one per hour across every Xero error type (`notifyXeroSyncError`), so it
 * can be suppressed by an unrelated alert; this critical `xero` audit row, the
 * category the inbound reconcile already writes, is what an officer can always
 * find (the audit log, filtered to `xero`). One row per change: the sync that
 * records it is the only one to see it, so a replay adds none and a second cut
 * of the same amount has its own (ALP-1294). Best-effort, as the inbound audit
 * writes are: a failed write is logged and never undoes the refusal.
 */
async function recordRestoredBookingAllocationRefusal(
  creditNoteId: string,
  refused: RefusedAllocationChange,
  errorMessage: string,
): Promise<void> {
  try {
    await createAuditLog({
      action: RESTORED_BOOKING_ALLOCATION_CHANGE_AUDIT_ACTION,
      targetId: refused.bookingId,
      // No subject member: the row is for officers, and a subject would put
      // its summary on the member's own timeline (INV-PRIV-018).
      entityType: "Booking",
      entityId: refused.bookingId,
      category: "xero",
      severity: "critical",
      outcome: "failure",
      summary: "Xero allocation change refused on a cancelled booking whose applied credit was already settled",
      details: errorMessage,
      metadata: {
        source: "xero-inbound-credit-note",
        xeroCreditNoteId: creditNoteId,
        xeroInvoiceId: refused.invoiceId,
        direction: refused.direction,
        refusedCents: refused.refusedCents,
        restoredCents: refused.restoredCents,
      },
    });
  } catch (err) {
    logger.error(
      { err, creditNoteId, bookingId: refused.bookingId },
      "Failed to record a refused Xero allocation change on a restored booking (#3792)",
    );
  }
}

const APPLIED_CREDIT_ALLOCATION_ROLES = [APPLIED_CREDIT_ALLOCATION_ROLE, "APPLIED_CREDIT_REMAINDER_ALLOCATION"] as const;

async function includeDeletedAppliedCreditAllocationTargets(
  creditNoteId: string,
  allocationTargets: AccountCreditAllocationTarget[],
): Promise<AccountCreditAllocationTarget[]> {
  const activeHistoricalLinks = await prisma.xeroObjectLink.findMany({
    where: {
      xeroObjectType: "ALLOCATION",
      role: { in: [...APPLIED_CREDIT_ALLOCATION_ROLES] },
      active: true,
      metadata: { path: ["creditNoteId"], equals: creditNoteId },
    },
    select: { metadata: true },
  });
  const targetsByInvoiceId = new Map(
    allocationTargets.map((target) => [target.invoiceId, target]),
  );

  for (const link of activeHistoricalLinks) {
    const metadata = getJsonRecord(link.metadata);
    const invoiceId = typeof metadata?.invoiceId === "string"
      ? metadata.invoiceId
      : null;
    if (invoiceId && !targetsByInvoiceId.has(invoiceId)) {
      // Xero omits zero-valued allocations entirely. An active local link proves
      // this note was previously allocated to the invoice, so absence from the
      // provider response is an observed target of zero, not "no information".
      targetsByInvoiceId.set(invoiceId, { invoiceId, amountCents: 0 });
    }
  }

  return [...targetsByInvoiceId.values()];
}

/**
 * #5714 (`INV-ADDPAY-021`): one floor alert per payment per recount. Its main, retry and spill passes record each decision,
 * and each payment's LAST decision's alerts are sent once at the end (`sendLastDecisionFloorAlerts`), returned or thrown.
 */
export async function repairRefundedPaymentBusinessState(input: RefundedPaymentRepairInput): Promise<RefundedPaymentBusinessStateRepairResult> {
  const decidedFloorAlerts: DecidedFloorAlerts[] = [];
  try {
    return await repairRefundedPaymentsDeciding(input, decidedFloorAlerts);
  } finally {
    await sendLastDecisionFloorAlerts(decidedFloorAlerts);
  }
}

/** The recount; its retry and spill passes call it again with the same `decidedFloorAlerts`. */
async function repairRefundedPaymentsDeciding(input: RefundedPaymentRepairInput, decidedFloorAlerts: DecidedFloorAlerts[]): Promise<RefundedPaymentBusinessStateRepairResult> {
  const directPaymentIds = Array.from(
    new Set(
      input.directPaymentIds.filter(
        (paymentId): paymentId is string => typeof paymentId === "string" && paymentId.trim().length > 0
      )
    )
  );
  // #5466 (`INV-PAY-126`, `shared-note-owner.ts`): which payment the note being synced counts on when another payment
  // shares it. An edit's note of one booking with a payment (its anchor) is counted from its links, as every later
  // recount reads it (`decideLinkedRefundedTotalCents`): this sync wrote them before this recount. The anchor counts it by
  // its allocations on another payment's invoice too (D1), so it is recounted too, last, when the sync names another
  // payment, or when what is stored says so (`anchorDecisionOfSync` "recount": an allocation link, on or off, on another
  // payment's invoice, or the note cancelled). Read from what is stored, never from what this attempt changed, so a retried
  // event still decides the anchor after a removal or a void that committed before a failed recount. A switched-off link on
  // the anchor's own invoice ("follow-spills") recounts only what the anchor's other notes spill into; a live note only on
  // its anchor's own invoice (a correction against a payment never paid, #3979) decides none.
  // This owner only chooses which payments to recount; the note is judged below by its owner as the links' own reading found
  // it (`decideLinkedRefundedTotalsOfSync`), so the owner is never read apart from the rows it judges.
  const currentNoteAnchorPaymentId =
    input.creditNoteId === null ? undefined : (await readNoteOwners([input.creditNoteId], prisma)).get(input.creditNoteId)?.anchorPaymentId;
  const namedPaymentIds = Array.from(new Set([...directPaymentIds, ...Array.from(input.modificationRefundAmountsByPaymentId.keys())]));
  const anchorDecision =
    input.retryPaymentIds !== undefined || input.creditNoteId === null || currentNoteAnchorPaymentId === undefined
      ? "none"
      : namedPaymentIds.some((paymentId) => paymentId !== currentNoteAnchorPaymentId)
        ? "recount"
        : await anchorDecisionOfSync(input.creditNoteId, currentNoteAnchorPaymentId, prisma);
  const paymentIds =
    input.retryPaymentIds ??
    (anchorDecision === "recount" ? [...namedPaymentIds.filter((paymentId) => paymentId !== currentNoteAnchorPaymentId), currentNoteAnchorPaymentId!] : namedPaymentIds);
  // "follow-spills" with no payment named: nothing is decided here, and the anchor's spill recipients are recounted at the
  // end, after every send below. An anchor the sync names is decided, once, and its own D2 step follows its spills.
  const followsAnchorSpills = anchorDecision === "follow-spills" && paymentIds.length === 0;
  if (paymentIds.length === 0 && !followsAnchorSpills) {
    return {
      matchedPayments: 0,
      updatedPayments: 0,
    };
  }
  if (!input.retryPaymentIds && paymentIds.length > 0) input.onRecount?.(paymentIds);

  const payments = paymentIds.length === 0 ? [] : await prisma.payment.findMany({
    where: {
      id: {
        in: paymentIds,
      },
    },
    select: {
      id: true, bookingId: true, // #4230: the bank-transfer floor's alert names the booking
      amountCents: true,
      refundedAmountCents: true,
      status: true,
      // F5 (#1353): Stripe payments get a raise-only ledger floor below.
      source: true,
      xeroInvoiceId: true,
      // #3979: the claim below is on the whole row as read.
      updatedAt: true,
      booking: { select: { organiserSettled: true } },
    },
  });
  if (payments.length === 0 && !followsAnchorSpills) return { matchedPayments: 0, updatedPayments: 0 };

  // #4449 (`INV-PAY-126`): what each payment's links record, less the note being synced (`decideLinkedRefundedTotalCents`),
  // read AFTER the payment rows, so a request paid back in between (#4215, `INV-PAY-118`) loses the claim below.
  // #4288: the note's own refund-note row too; its void may move no Payment column, so `repairOne` re-reads it locked.
  // #4347: and its account-credit row, the same way.
  // #5466: and the note's owner in that same reading (`syncedNoteOwner`): an edit's note its reading finds anchored counts
  // from the links, any other note is left out of them and added here. With no payment (only an anchor's spills to
  // follow), nothing is read.
  const [{ totals: linkedRefundedCentsByPaymentId, syncedNoteOwner: currentNoteOwner }, currentNoteRows, currentNoteIsCorrection] = await Promise.all([
    payments.length === 0 ? { totals: new Map<string, LinkedRefundedTotal>(), syncedNoteOwner: undefined } : decideLinkedRefundedTotalsOfSync(prisma, payments, { syncedCreditNoteId: input.creditNoteId }),
    // #5466: the direct payments' rows too, on a retry that leaves them out.
    input.creditNoteId === null || payments.length === 0 ? new Map<string, CountedNoteRow[]>() : readCountedNoteRows(input.creditNoteId, [...new Set([...paymentIds, ...directPaymentIds])], prisma),
    // #5289 D: whether the note being synced is an invoice correction, whose contribution the floor adds to the detail.
    input.creditNoteId !== null && input.modificationRefundAmountsByPaymentId.size > 0
      ? invoiceCorrectionNoteIds([input.creditNoteId]).then((ids) => ids.has(input.creditNoteId!))
      : false,
  ]);

  // #4288, #4347: each payment's current note as its own refund-note and account-credit rows hold it NOW (read above, after
  // the payment rows), never the reading or a remembered verdict (`countedNoteRowsCount`), its amount from the first row;
  // no row, the reading; no note being synced (#4095), nothing.
  const includesCurrentCreditNoteContribution = (paymentId: string, rows = currentNoteRows.get(paymentId)) =>
    input.creditNoteId !== null && (countedNoteRowsCount(rows) ?? isIncludedRefundCreditNoteStatus(input.creditNote.status));
  const currentCreditNoteAmountCents = (paymentId: string, rows = currentNoteRows.get(paymentId)) =>
    !includesCurrentCreditNoteContribution(paymentId, rows) ? null : rows ? countedNoteRowsCents(rows) : getCreditNoteAmountCents(input.creditNote);
  // #4444, #5466 (`INV-PAY-126`): any other note counts directly by the one rule (`countsSyncedNoteDirectly`): on every
  // payment whose own rows count it, or with none, by the reading on the one payment the sync matched. Counted directly, it
  // is added by no allocation; otherwise an allocation adds it only where its owner allows (`countsByAllocation`).
  const countedFromLinks = currentNoteOwner?.anchorPaymentId !== undefined;
  const countsCurrentNoteDirectly = (paymentId: string) =>
    !countedFromLinks && countsSyncedNoteDirectly(currentNoteOwner, paymentId, directPaymentIds);
  const currentNoteCountedDirectly = paymentIds.some((id) => countsCurrentNoteDirectly(id) && currentCreditNoteAmountCents(id) !== null);

  if (!currentNoteOwner && directPaymentIds.length > 1 && directPaymentIds.some((paymentId) => currentCreditNoteAmountCents(paymentId) !== null)) {
    logger.warn(
      {
        creditNoteId: input.creditNoteId,
        matchedPayments: directPaymentIds.length,
      },
      "Skipping direct refunded-payment repair contribution because the Xero credit note resolved to multiple local payments"
    );
  }

  let updatedPayments = 0;
  type RepairedPayment = (typeof payments)[number];
  const repairOne = async (payment: RepairedPayment): Promise<"updated" | "unchanged" | "lost" | "recount"> => {
    const currentDirectRefundContributionCents = (countsCurrentNoteDirectly(payment.id) ? currentCreditNoteAmountCents(payment.id) : null) ?? 0;
    const currentModificationRefundContributionCents = // #4444, #5466: a note counted directly is not counted again by an allocation
      !countedFromLinks && includesCurrentCreditNoteContribution(payment.id) && !currentNoteCountedDirectly && countsByAllocation(currentNoteOwner)
        ? input.modificationRefundAmountsByPaymentId.get(payment.id) ?? 0
        : 0;

    const linked = linkedRefundedCentsByPaymentId.get(payment.id);
    const rawRefundedTotalCents =
      (linked?.cents ?? 0) +
      currentDirectRefundContributionCents +
      currentModificationRefundContributionCents;
    // #5289 D: the corrections counted, the note being synced's own when it is one, for the bank-transfer floor.
    const correctionCents = (linked?.correctionCents ?? 0) + (currentNoteIsCorrection ? currentModificationRefundContributionCents : 0);
    if (rawRefundedTotalCents > payment.amountCents) {
      logger.warn(
        {
          creditNoteId: input.creditNoteId,
          paymentId: payment.id,
          paymentAmountCents: payment.amountCents,
          rawRefundedTotalCents,
        },
        "Clamping refunded payment state because the derived Xero refund total exceeded the local payment amount"
      );
    }

    // #4449 (`INV-SSOT`), #5289 E: the one step every writer from Xero takes. The Xero-derived figure
    // is clamped, and only it; then a card ledger is never lowered (F5 #1353's raise-only floor, its
    // alert returned) and capped at Stripe's refunds (#3653, #4444, `INV-PAY-126`); a bank
    // transfer is held at its own refund detail plus the corrections counted (#4162, `INV-ADDPAY-021`);
    // then the status rule (F5: never un-refund a card payment; #3979: a total falling to nothing on a
    // payment never captured returns it to its uncaptured state; #3911: with no proof of capture, no status here).
    const decided = await decideXeroRefundedColumns(prisma, {
      payment,
      decidedCents: rawRefundedTotalCents,
      correctionCents,
      creditNoteId: input.creditNoteId,
      creditNoteNumber: input.creditNote.creditNoteNumber ?? null,
    });
    // #5714: sent once, after the whole recount, with this payment's last decision.
    const decision: DecidedFloorAlerts = { paymentId: payment.id, floorAlert: decided.floorAlert, cardFloorAlert: decided.cardFloorAlert };
    decidedFloorAlerts.push(decision);
    const effectiveRefundedTotalCents = decided.refundedAmountCents;
    const nextStatus = decided.status;
    const updates: {
      refundedAmountCents?: number;
      status?: PaymentStatus;
    } = {};

    if (payment.refundedAmountCents !== effectiveRefundedTotalCents) {
      updates.refundedAmountCents = effectiveRefundedTotalCents;
    }
    if (nextStatus && payment.status !== nextStatus) {
      updates.status = nextStatus;
    }

    // #3979: a claim on the row as read, so a concurrent writer is never
    // overwritten with a figure derived from the row before it wrote. The
    // inbound settle touches the payment at every transition, even when it
    // keeps the stored figure and leaves status and refunded total alone, so
    // `updatedAt` is what catches it.
    const asRead = { id: payment.id, status: payment.status, refundedAmountCents: payment.refundedAmountCents, amountCents: payment.amountCents, updatedAt: payment.updatedAt };
    const hasNoteRows = currentNoteRows.has(payment.id);
    // #5561 (`INV-PAY-180`): a bank transfer's lowered total may leave it above its booking; that alert is written with it, below.
    const mayLeaveExcess = lowersBankTransferRefundedTotal(payment, decided);
    if (!hasNoteRows && !decided.unprovenUnrefund && !mayLeaveExcess) {
      if (Object.keys(updates).length === 0) return "unchanged";
      return (await prisma.payment.updateMany({ where: asRead, data: updates })).count === 1 ? "updated" : "lost";
    }
    // #4288, #4347: with the note's own refund-note or account-credit row on this payment, decide under the Payment row lock - the claim alone cannot
    // see a void's link write - re-reading that row there (a plain read; no provider call, no other lock). It no longer
    // counting writes nothing ("recount"); an unchanged verdict also checks the row as read, so a recount that waited on this
    // lock sees the write it waited for. Every outcome is then some serial order of the claim and the void. The budget is
    // the Payment row's (`PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS`), not Prisma's 2s/5s: the nightly bank-void follow-up holds it for up to 30s.
    const noteStoppedCounting = async (tx: Prisma.TransactionClient) => {
      const now = input.creditNoteId === null ? undefined : (await readCountedNoteRows(input.creditNoteId, [payment.id], tx)).get(payment.id);
      return includesCurrentCreditNoteContribution(payment.id) && !(now && includesCurrentCreditNoteContribution(payment.id, now));
    };
    // #3911 (`INV-PAY-126`): a total falling to nothing with no proof of capture (a group joiner the organiser paid for, or no
    // payment records) is decided under lock(1) then the Payment row (`decideUnprovenUnrefund`), the note's rows re-read there
    // too. Its alert is recorded only once that transaction has committed, so a lost claim alerts nothing.
    if (decided.unprovenUnrefund) {
      const restored = await decideUnprovenUnrefund({
        asRead,
        reason: decided.unprovenUnrefund,
        refundedAmountCents: effectiveRefundedTotalCents,
        creditNoteId: input.creditNoteId,
        creditNoteNumber: input.creditNote.creditNoteNumber ?? null,
        noteStoppedCounting: hasNoteRows ? noteStoppedCounting : undefined,
      });
      decision.paidStatusAlert = restored.alert;
      return restored.outcome;
    }
    return prisma.$transaction(async (tx) => {
      await lockPaymentForRefundedTotal(tx, payment.id);
      if (hasNoteRows && (await noteStoppedCounting(tx))) return "recount" as const;
      if (Object.keys(updates).length === 0) return (await tx.payment.findFirst({ where: asRead, select: { id: true } })) ? ("unchanged" as const) : ("lost" as const);
      if ((await tx.payment.updateMany({ where: asRead, data: updates })).count !== 1) return "lost" as const;
      if (mayLeaveExcess) await recordUncountedNoteExcess(tx, { payment, decided, creditNoteId: input.creditNoteId });
      return "updated" as const;
    }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
  };

  const lostPaymentIds: string[] = [];
  let unsettledPaymentIds: string[] = [];
  for (const payment of payments) {
    const outcome = await repairOne(payment);
    if (outcome === "updated") updatedPayments += 1; // #4288: a "recount" wrote nothing; its retry counts its own write
    if (outcome === "lost" || outcome === "recount") lostPaymentIds.push(payment.id);
  }

  // One retry at most, for a lost claim or (#4288) a counted note that no longer counts; a second fails the inbound event, retried after its backoff (#4095).
  if (lostPaymentIds.length > 0) {
    if (input.retryPaymentIds) {
      logger.warn(
        { creditNoteId: input.creditNoteId, paymentIds: lostPaymentIds },
        "Refunded-payment repair lost its claim twice to a concurrent writer; the caller fails its event so it is retried (#3979, #4095)"
      );
      unsettledPaymentIds = lostPaymentIds;
    } else {
      // Decide once more from scratch for those payments: every input is read
      // again - the rows, the links, which notes count, and the current note's
      // own contribution - from what the other writer left (#3979).
      const amounts = input.recomputeModificationRefundAmounts
        ? await input.recomputeModificationRefundAmounts()
        : input.modificationRefundAmountsByPaymentId;
      const retry = await repairRefundedPaymentsDeciding({
        ...input,
        modificationRefundAmountsByPaymentId: new Map(
          [...amounts].filter(([paymentId]) => lostPaymentIds.includes(paymentId)),
        ),
        retryPaymentIds: lostPaymentIds,
      }, decidedFloorAlerts);
      updatedPayments += retry.updatedPayments;
      unsettledPaymentIds = retry.unsettledPaymentIds ?? [];
    }
  }

  // #5466 D2: what a payment has given back (a card), or its figure (a bank transfer), decides what of the edit notes it anchors spills into the payments whose invoices carry
  // them, so those are recounted after it, once (they follow no further). A lost claim there is returned like this one's.
  if (input.followSpills !== false && !input.retryPaymentIds) {
    const spillNoteIds = [...new Set([...linkedRefundedCentsByPaymentId.values()].flatMap((linked) => linked.spillNoteIds ?? []))];
    const spill = await recountSpillRecipients(spillNoteIds, paymentIds, input.onRecount, decidedFloorAlerts);
    unsettledPaymentIds = [...new Set([...unsettledPaymentIds, ...spill.unsettledPaymentIds])];
  }
  if (followsAnchorSpills) {
    const spill = await recountAnchorSpillRecipients(currentNoteAnchorPaymentId!, input.onRecount, decidedFloorAlerts);
    unsettledPaymentIds = [...new Set([...unsettledPaymentIds, ...spill.unsettledPaymentIds])];
  }

  return { matchedPayments: payments.length, updatedPayments, ...(unsettledPaymentIds.length > 0 ? { unsettledPaymentIds } : {}) };
}

/** #5466 (sixth review): the payments an anchor's edit notes spill into, recounted without deciding the anchor itself. */
async function recountAnchorSpillRecipients(anchorPaymentId: string, onRecount: RecountedPaymentsListener | undefined, decided: DecidedFloorAlerts[]): Promise<{ unsettledPaymentIds: string[] }> {
  const anchor = await prisma.payment.findUnique({ where: { id: anchorPaymentId }, select: { bookingId: true } });
  return anchor ? recountSpillRecipients(await readEditNoteIdsOfBookings([anchor.bookingId], prisma), [anchorPaymentId], onRecount, decided) : { unsettledPaymentIds: [] };
}

/**
 * #5466 D2: recount the payments whose invoices carry these edit notes, less
 * `decidedPaymentIds` that are the notes' own anchors (just decided). Each
 * follows no further (`followSpills: false`), so a chain of notes never loops.
 * `onRecount` is passed on, so the sync drops the floor alert its writes held
 * for a recipient this recount decides (#4449), and the recount's decisions:
 * a recipient decided again here alerts with this last decision (#5714).
 */
async function recountSpillRecipients(
  spillNoteIds: readonly string[],
  decidedPaymentIds: readonly string[],
  onRecount: RecountedPaymentsListener | undefined,
  decided: DecidedFloorAlerts[],
): Promise<{ unsettledPaymentIds: string[] }> {
  if (spillNoteIds.length === 0) return { unsettledPaymentIds: [] };
  const reached = await readPaymentsReachedByNotes(spillNoteIds);
  const anchors = new Set(reached.anchorPaymentIds.filter((paymentId) => decidedPaymentIds.includes(paymentId)));
  const recipients = reached.recipientPaymentIds.filter((paymentId) => !anchors.has(paymentId));
  if (recipients.length === 0) return { unsettledPaymentIds: [] };
  const repair = await repairRefundedPaymentsDeciding({
    creditNoteId: null,
    creditNote: {},
    directPaymentIds: recipients,
    modificationRefundAmountsByPaymentId: new Map(),
    followSpills: false,
    onRecount,
  }, decided);
  return { unsettledPaymentIds: repair.unsettledPaymentIds ?? [] };
}

export async function resolveAccountCreditPaymentsFromMemberCredits(creditNoteId: string) {
  const credits = await prisma.memberCredit.findMany({
    where: {
      xeroCreditNoteId: creditNoteId,
      type: CreditType.CANCELLATION_REFUND,
      sourceBookingId: {
        not: null,
      },
    },
    select: {
      sourceBookingId: true,
    },
  });

  const bookingIds = Array.from(
    new Set(
      credits
        .map((credit) => credit.sourceBookingId)
        .filter((bookingId): bookingId is string => Boolean(bookingId))
    )
  );

  if (bookingIds.length === 0) {
    return [];
  }

  return prisma.payment.findMany({
    where: {
      bookingId: {
        in: bookingIds,
      },
    },
    select: {
      id: true,
      bookingId: true,
    },
  });
}

/**
 * Fallback resolver (#1925) for applied-credit notes that carry no
 * `CANCELLATION_REFUND` provenance — e.g. an admin-adjustment-minted remainder
 * note (schema: a "freshly minted note for an admin-adjustment (noteless) lot").
 * `resolveAccountCreditPaymentsFromMemberCredits` only recognises
 * `CANCELLATION_REFUND` rows, so such a note whose allocations change or are
 * deleted in Xero would silently skip inbound repair, leaving local slices
 * claiming an allocation Xero no longer has.
 *
 * This derives the payment/member context from unambiguous LOCAL provenance:
 * the precise `MemberCreditNoteAllocation` slices stamped with the note joined
 * to their funding lots, cross-checked against the note's ACTIVE
 * `XeroObjectLink` allocation provenance. It is used ONLY when the
 * `CANCELLATION_REFUND` resolver returns empty and it FAILS CLOSED (returns
 * `[]`, causing the caller to skip repair exactly as today, with a visible
 * warn log) whenever the evidence is missing or ambiguous. When local evidence
 * EXISTS but is contradictory/ambiguous (multiple members, a slice missing its
 * funding lot, conflicting slice-vs-link, a remainder link outside the set, or
 * no resolvable payment) it also raises the deduped operator alert
 * (`notifyXeroSyncError`, #1925 review) so a note that genuinely needs repair is
 * not silently dropped; the benign short-circuits (no stamped slices at all, no
 * active link) stay warn-only "nothing to do". The downstream
 * repair (`repairAccountCreditAllocationBusinessState`) still derives every
 * amount from the provider targets and precise slices, so this resolver never
 * introduces an amount guess of its own.
 *
 * Unambiguity conditions — repair proceeds ONLY when ALL hold:
 *  - at least one `MemberCreditNoteAllocation` slice is stamped with this note;
 *  - at least one ACTIVE applied-credit allocation `XeroObjectLink` references
 *    this note (tombstoned/inactive links never resurrect a repair);
 *  - every stamped slice resolves to a funding lot and a booking;
 *  - the funding lots resolve to exactly ONE member;
 *  - every active MemberCreditNoteAllocation link points at a slice stamped for
 *    this note (a link to a foreign slice is conflicting evidence);
 *  - every active Payment (remainder) link points at a payment inside the
 *    resolved member/booking set;
 *  - the stamped bookings resolve to at least one local payment for the member.
 * Any failure => `[]` (no write).
 */
export async function resolveAppliedCreditPaymentsFromLocalProvenance(
  creditNoteId: string,
): Promise<{ id: string; bookingId: string }[]> {
  // Query slices FIRST and short-circuit on none, so the common no-provenance
  // path adds no extra XeroObjectLink read (keeps ordered link mocks stable).
  const slices = await prisma.memberCreditNoteAllocation.findMany({
    where: { xeroCreditNoteId: creditNoteId },
    select: {
      id: true,
      appliedToBookingId: true,
      memberCredit: { select: { memberId: true } },
    },
  });
  if (slices.length === 0) {
    // No non-refund provenance to prove — skip silently, as the
    // CANCELLATION_REFUND resolver does when it finds nothing.
    return [];
  }

  const activeAllocationLinks = await prisma.xeroObjectLink.findMany({
    where: {
      xeroObjectType: "ALLOCATION",
      role: { in: [...APPLIED_CREDIT_ALLOCATION_ROLES] },
      active: true,
      metadata: { path: ["creditNoteId"], equals: creditNoteId },
    },
    select: { localModel: true, localId: true },
  });
  if (activeAllocationLinks.length === 0) {
    // Precise slices exist but no ACTIVE link proves Xero ever carried this
    // allocation. A note whose links are all tombstoned must never be
    // resurrected into a repair.
    logger.warn(
      { creditNoteId, slices: slices.length },
      "Skipping non-refund applied-credit repair: no active allocation link proves the note was allocated (fail-closed, #1925)",
    );
    return [];
  }

  const memberIds = new Set<string>();
  const bookingIds = new Set<string>();
  const sliceIds = new Set<string>();
  for (const slice of slices) {
    const memberId = slice.memberCredit?.memberId;
    if (!memberId || !slice.appliedToBookingId) {
      logger.warn(
        { creditNoteId, sliceId: slice.id },
        "Skipping non-refund applied-credit repair: a stamped slice is missing its funding lot or booking (fail-closed, #1925)",
      );
      // Ambiguous local evidence (a slice stamped for this note but missing its
      // funding lot/booking) — surface it so an operator can reconcile the note
      // that genuinely needs repair instead of it being silently dropped (#1925
      // review). notifyXeroSyncError dedupes to one alert/hour, so replayed
      // webhooks stay idempotent-safe.
      await notifyXeroSyncError({
        errorType: "applied-credit-repair-ambiguous",
        operation: `inbound-applied-credit-repair:${creditNoteId}`,
        errorMessage: `Non-refund applied-credit repair skipped (fail-closed) for credit note ${creditNoteId}: stamped slice ${slice.id} is missing its funding lot or booking. Local provenance is ambiguous; the note may need manual reconciliation.`,
      });
      return [];
    }
    memberIds.add(memberId);
    bookingIds.add(slice.appliedToBookingId);
    sliceIds.add(slice.id);
  }

  if (memberIds.size !== 1) {
    logger.warn(
      { creditNoteId, candidateMembers: memberIds.size },
      "Skipping non-refund applied-credit repair: stamped slices resolve to multiple members (fail-closed, #1925)",
    );
    await notifyXeroSyncError({
      errorType: "applied-credit-repair-ambiguous",
      operation: `inbound-applied-credit-repair:${creditNoteId}`,
      errorMessage: `Non-refund applied-credit repair skipped (fail-closed) for credit note ${creditNoteId}: stamped slices resolve to ${memberIds.size} members. Local provenance is ambiguous; the note may need manual reconciliation.`,
    });
    return [];
  }
  const memberId = [...memberIds][0];

  // Cross-check active links against the stamped slices. A link to a
  // MemberCreditNoteAllocation outside this note's stamped set is conflicting
  // slice-vs-link evidence; remainder (Payment) links are verified below.
  const linkPaymentIds = new Set<string>();
  for (const link of activeAllocationLinks) {
    if (link.localModel === "MemberCreditNoteAllocation") {
      if (!sliceIds.has(link.localId)) {
        logger.warn(
          { creditNoteId, linkLocalId: link.localId },
          "Skipping non-refund applied-credit repair: an active allocation link references a slice not stamped for this note (fail-closed, #1925)",
        );
        await notifyXeroSyncError({
          errorType: "applied-credit-repair-ambiguous",
          operation: `inbound-applied-credit-repair:${creditNoteId}`,
          errorMessage: `Non-refund applied-credit repair skipped (fail-closed) for credit note ${creditNoteId}: an active allocation link references slice ${link.localId} not stamped for this note (conflicting slice-vs-link evidence). The note may need manual reconciliation.`,
        });
        return [];
      }
    } else if (link.localModel === "Payment") {
      linkPaymentIds.add(link.localId);
    }
  }

  const payments = await prisma.payment.findMany({
    where: {
      bookingId: { in: [...bookingIds] },
      booking: { memberId },
    },
    select: { id: true, bookingId: true },
  });
  const resolvedPaymentIds = new Set(payments.map((payment) => payment.id));

  for (const paymentId of linkPaymentIds) {
    if (!resolvedPaymentIds.has(paymentId)) {
      logger.warn(
        { creditNoteId, paymentId },
        "Skipping non-refund applied-credit repair: an active remainder link points at a payment outside the stamped member/booking set (fail-closed, #1925)",
      );
      await notifyXeroSyncError({
        errorType: "applied-credit-repair-ambiguous",
        operation: `inbound-applied-credit-repair:${creditNoteId}`,
        errorMessage: `Non-refund applied-credit repair skipped (fail-closed) for credit note ${creditNoteId}: an active remainder link points at payment ${paymentId} outside the stamped member/booking set. Local provenance is ambiguous; the note may need manual reconciliation.`,
      });
      return [];
    }
  }

  if (payments.length === 0) {
    logger.warn(
      { creditNoteId, memberId, bookings: bookingIds.size },
      "Skipping non-refund applied-credit repair: stamped bookings resolve to no local payment for the member (fail-closed, #1925)",
    );
    await notifyXeroSyncError({
      errorType: "applied-credit-repair-ambiguous",
      operation: `inbound-applied-credit-repair:${creditNoteId}`,
      errorMessage: `Non-refund applied-credit repair skipped (fail-closed) for credit note ${creditNoteId}: stamped bookings for member ${memberId} resolve to no local payment. Local provenance is ambiguous; the note may need manual reconciliation.`,
    });
    return [];
  }

  return payments.map((payment) => ({
    id: payment.id,
    bookingId: payment.bookingId,
  }));
}

/**
 * #4517 (M5c): a Xero-mirrored applied-credit row, posted like the app's own (origin XERO): a negative row
 * is an application (R10), a positive one a give-back. Under the member key the repair already holds, and
 * before its Payment write. A door that cannot take the row skips it; the repair still commits.
 */
async function postRepairedAppliedCredit(
  tx: Prisma.TransactionClient,
  journal: BookingJournalContext,
  input: { memberId: string; row: { id: string; amountCents: number }; bookingId: string },
): Promise<void> {
  const door = input.row.amountCents < 0 ? postMemberCreditApplication : postMemberCreditGiveBack;
  await door(tx, journal, {
    memberId: input.memberId, memberCreditId: input.row.id, cents: Math.abs(input.row.amountCents), bookingId: input.bookingId,
    reason: "Xero credit note allocation mirrored", origin: "XERO",
  });
}

async function restoredCreditAtCancel(tx: Prisma.TransactionClient, bookingId: string): Promise<number | null> {
  const rows = await tx.memberCredit.findMany({ where: cancellationCreditRestoreWhere(bookingId), select: { amountCents: true } });
  if (rows.length) return rows.reduce((sum, row) => sum + row.amountCents, 0);
  return (await appliedCreditSettledByCancel(bookingId, tx)) ? 0 : null;
}

/**
 * ALP-1294 (`INV-PAY-194`): what officers are told of a settled booking's note
 * allocations, from their total before this sync recorded Xero's and after. A
 * drop is told whole; a rise only above what the cancel kept, which the treasurer
 * may allocate; no change, and so a replay, is not told.
 */
function settledAllocationChange({ beforeCents, allocatedCents, keptCents }: { beforeCents: number; allocatedCents: number; keptCents: number }) {
  if (allocatedCents <= beforeCents) {
    // The part of a cut that reaches below what the cancel kept: the rest had been given back.
    return { changeCents: allocatedCents - beforeCents, keptCutCents: Math.max(0, Math.min(beforeCents, keptCents) - allocatedCents), aboveKeptCents: null };
  }
  return { changeCents: Math.max(0, allocatedCents - Math.max(keptCents, beforeCents)), keptCutCents: 0, aboveKeptCents: keptCents > beforeCents ? keptCents : null };
}

/** A change in Xero that a settled booking's ledger did not take. */
interface RefusedAllocationChange {
  bookingId: string;
  memberId: string;
  invoiceId: string;
  direction: "reduced" | "increased";
  refusedCents: number;
  restoredCents: number;
  /** Of a cut: the cents taken from what the cancel kept. */
  keptCutCents: number;
  /** Of a rise that passed what the cancel kept: that amount, which `refusedCents` is above. */
  aboveKeptCents: number | null;
}

/** What officers are told of it, and why the member's balance was left alone. */
function refusedAllocationChangeMessage(creditNoteId: string, refused: RefusedAllocationChange, format: ClubFormat): string {
  const { direction, refusedCents, restoredCents, keptCutCents, aboveKeptCents } = refused;
  const above = aboveKeptCents === null ? "" : ` above the ${formatCents(aboveKeptCents, format)} the cancellation kept`;
  const settled = restoredCents === 0
    ? "the cancellation gave none of its applied credit back to the member"
    : keptCutCents > 0
      ? `the credit restored to the member was ${formatCents(restoredCents, format)}`
      : `its applied credit (${formatCents(restoredCents, format)}) was already restored to the member`;
  const why = direction === "increased"
    ? "debiting it would charge the member for a cancelled booking"
    : restoredCents === 0 || keptCutCents === refusedCents
      ? "crediting it would give the member credit the cancellation did not give back"
      : "crediting it would pay the member twice";
  const beyond = keptCutCents > 0 ? ` ${formatCents(keptCutCents, format)} of this is beyond what was restored (the cancellation fee); grant it by hand if the waiver was intended.` : "";
  return `Credit note ${creditNoteId}'s allocation to invoice ${refused.invoiceId} was ${direction} in Xero by ${formatCents(refusedCents, format)}${above}, but booking ${refused.bookingId} is cancelled and ${settled}. The member's balance was left as it is: ${why}.${beyond} Check the credit note and the member's balance in Xero; adjust by hand only if they disagree.`;
}

/** Records the refusal and alerts officers. Called after the target's own commit: the alert reads EmailLog and sends mail. */
async function tellOfRefusedAllocationChange(creditNoteId: string, refused: RefusedAllocationChange, format: ClubFormat): Promise<void> {
  const errorMessage = refusedAllocationChangeMessage(creditNoteId, refused, format);
  logger.warn(
    { creditNoteId, ...refused },
    "Refused to post a Xero applied-credit allocation change to a cancelled booking whose applied credit was already settled (#3792)",
  );
  await recordRestoredBookingAllocationRefusal(creditNoteId, refused, errorMessage);
  await notifyXeroSyncError({
    errorType: RESTORED_BOOKING_ALLOCATION_CHANGE_ERROR_TYPE,
    operation: `inbound-applied-credit-repair:${creditNoteId}`,
    errorMessage,
  });
}

export async function repairAccountCreditAllocationBusinessState(
  creditNoteId: string,
  allocationTargets: AccountCreditAllocationTarget[],
  readingMetadata?: unknown, // #4347: the targets' reading; one the note's account-credit row refuses posts nothing
): Promise<AccountCreditAllocationRepairResult> {
  // Resolve once before the per-target transaction and credit-ledger lock.
  const format = await getClubFormat();
  const providerTargets = await includeDeletedAppliedCreditAllocationTargets(
    creditNoteId,
    allocationTargets,
  );
  if (providerTargets.length === 0) {
    return {
      matchedPayments: 0,
      createdAppliedCredits: 0,
      updatedAppliedCredits: 0,
      updatedAppliedPayments: 0,
      skippedAllocations: 0,
    };
  }

  // #4517 (M5c): the journal's posting context, once, before the per-target transactions (`INV-LOCK-004`).
  const journal = await resolveBookingMoneyPostingContext();

  let matchedPayments = 0;
  let createdAppliedCredits = 0;
  let updatedAppliedCredits = 0;
  let updatedAppliedPayments = 0;
  let skippedAllocations = 0;

  for (const target of providerTargets) {
    const linkedPaymentIds = (
      await findActiveXeroObjectLinks("INVOICE", target.invoiceId)
    )
      .filter((link) => link.localModel === "Payment")
      .map((link) => link.localId);
    const paymentWhere = [
      {
        xeroInvoiceId: target.invoiceId,
      },
      ...(linkedPaymentIds.length > 0
        ? [
            {
              id: {
                in: linkedPaymentIds,
              },
            },
          ]
        : []),
    ];
    const paymentCandidates = await prisma.payment.findMany({
      where: {
        OR: paymentWhere,
      },
      select: {
        id: true,
        bookingId: true,
        creditAppliedCents: true,
        booking: {
          select: {
            memberId: true,
          },
        },
      },
    });

    // "Exactly one local payment" said as a first with no rest: the repair
    // below then holds the payment itself rather than a count that licenses a
    // later read. A no-match and a multi-match are both skipped, exactly as
    // the length check skipped them (#2800).
    const [payment, ...extraPaymentCandidates] = paymentCandidates;
    if (payment === undefined || extraPaymentCandidates.length > 0) {
      skippedAllocations += 1;
      logger.warn(
        {
          creditNoteId,
          invoiceId: target.invoiceId,
          matchedPayments: paymentCandidates.length,
        },
        "Skipping account-credit allocation repair because the allocated invoice did not resolve to exactly one local payment"
      );
      continue;
    }

    matchedPayments += 1;
    const expectedAmountCents = -target.amountCents;
    const expectedDescription = buildBookingAppliedCreditDescription(payment.bookingId);
    // Told once this target has committed, before the next can fail: a retry finds nothing changed (ALP-1294).
    const refusedChanges: RefusedAllocationChange[] = [];
    // The member's ledger lock, not lock(1), excludes spends, restores and other
    // notes until creditAppliedCents mirrors the ledger (#1881, #1234, #3836).
    // Read the settled amount and all note slices under it, never Xero itself.
    await prisma.$transaction(async (tx) => {
      const creditLedgerMemberId = bookingOwner(payment.booking).memberId;
      // #3369: organisations have no member ledger. Never lock a null key.
      if (!creditLedgerMemberId) return;
      await lockMemberCreditLedger(creditLedgerMemberId, tx);
      // #4347: judged on the account-credit row as stored under the lock (a plain read; no new lock).
      if (readingMetadata !== undefined && !(await accountCreditNoteReadingIsCurrent(creditNoteId, readingMetadata, tx))) {
        skippedAllocations += 1;
        return logger.warn({ creditNoteId, invoiceId: target.invoiceId }, "Skipping account-credit allocation repair: the note's stored snapshot refuses this reading (#4347)");
      }
      await assertNoAppliedCreditDeallocationFence(payment.id, tx);
      const restoredCents = await restoredCreditAtCancel(tx, payment.bookingId);

      const existingAppliedCredits = await tx.memberCredit.findMany({
        where: {
          memberId: creditLedgerMemberId,
          appliedToBookingId: payment.bookingId,
          type: CreditType.BOOKING_APPLIED,
          OR: [
            {
              xeroCreditNoteId: creditNoteId,
            },
            {
              xeroCreditNoteId: null,
              amountCents: expectedAmountCents,
            },
          ],
        },
        select: {
          id: true,
          amountCents: true,
          description: true,
          xeroCreditNoteId: true,
          outsideSpendConvergedAt: true,
        },
      });

      const linkedAppliedCredits = existingAppliedCredits.filter(
        (credit) => credit.xeroCreditNoteId === creditNoteId
      );

      // One linked row is a first with no rest; the two multi-row branches
      // below are unchanged (#2800).
      const [onlyLinkedCredit, ...extraLinkedCredits] = linkedAppliedCredits;
      if (onlyLinkedCredit !== undefined && extraLinkedCredits.length === 0) {
        const appliedCredit = onlyLinkedCredit;
        const updates: {
          description?: string;
        } = {};

        if (!isBookingAppliedCreditDescription(appliedCredit.description, payment.bookingId) && appliedCredit.outsideSpendConvergedAt === null) {
          updates.description = expectedDescription;
        }

        if (Object.keys(updates).length > 0) {
          await tx.memberCredit.update({
            where: {
              id: appliedCredit.id,
            },
            data: updates,
          });
          updatedAppliedCredits += 1;
        }
      } else if (extraLinkedCredits.length > 0) {
        // Historical negative rows plus later positive/negative offsets are an
        // intentional append-only record. The precise slice reconciler below,
        // not destructive rewrites of those rows, determines provider truth.
        // #4219: a row the credit-note convergence wrote keeps the description that says why.
        const staleDescriptions = linkedAppliedCredits.filter((credit) => !isBookingAppliedCreditDescription(credit.description, payment.bookingId) && credit.outsideSpendConvergedAt === null);
        if (staleDescriptions.length > 0) {
          await tx.memberCredit.updateMany({
            where: { id: { in: staleDescriptions.map((credit) => credit.id) } },
            data: { description: expectedDescription },
          });
          updatedAppliedCredits += staleDescriptions.length;
        }
      } else {
        const unlinkedExactCredits = existingAppliedCredits.filter(
          (credit) =>
            credit.xeroCreditNoteId === null &&
            credit.amountCents === expectedAmountCents
        );

        const [onlyUnlinkedCredit, ...extraUnlinkedCredits] =
          unlinkedExactCredits;
        if (onlyUnlinkedCredit !== undefined && extraUnlinkedCredits.length === 0) {
          await tx.memberCredit.update({
            where: {
              id: onlyUnlinkedCredit.id,
            },
            data: {
              xeroCreditNoteId: creditNoteId,
              description: isBookingAppliedCreditDescription(onlyUnlinkedCredit.description, payment.bookingId) ? onlyUnlinkedCredit.description : expectedDescription,
            },
          });
          updatedAppliedCredits += 1;
        } else if (extraUnlinkedCredits.length > 0) {
          skippedAllocations += 1;
          logger.warn(
            {
              creditNoteId,
              invoiceId: target.invoiceId,
              bookingId: payment.bookingId,
              appliedCredits: unlinkedExactCredits.length,
            },
            "Skipping account-credit allocation repair because multiple matching unlinked applied-credit rows exist locally"
          );
        } else if (restoredCents === null) {
          const created = await tx.memberCredit.create({
            data: {
              memberId: creditLedgerMemberId,
              amountCents: expectedAmountCents,
              type: CreditType.BOOKING_APPLIED,
              description: expectedDescription,
              appliedToBookingId: payment.bookingId,
              xeroCreditNoteId: creditNoteId,
            },
          });
          await syncBookingLedgerCredits({ bookingId: payment.bookingId, store: tx });
          await postRepairedAppliedCredit(tx, journal, { memberId: creditLedgerMemberId, row: created, bookingId: payment.bookingId });
          createdAppliedCredits += 1;
        }
      }

      const allocatedBeforeCents = restoredCents === null ? 0 : await bookingNoteAllocatedCents(tx, payment.bookingId);
      await repairLegacyAppliedCreditNoteAllocationsForBooking(
        payment.bookingId,
        target.invoiceId,
        tx,
        format,
        {
          providerTarget: {
            xeroCreditNoteId: creditNoteId,
            amountCents: target.amountCents,
          },
        },
      );

      // Provider-aware slice reconciliation is append-only at the credit-ledger
      // layer. Bring the signed ledger total to precise allocated slices plus
      // any genuinely unallocated (net-negative) rows. This preserves original
      // negative applications and positive clamp offsets instead of rewriting
      // history when a Xero user manually increases/decreases an allocation.
      // #5204: overpayment-covered cents are applied credit no note slice holds, never credit Xero released.
      const [preciseCents, unstamped, currentLedger, cashCoveredCents] = await Promise.all([
        bookingNoteAllocatedCents(tx, payment.bookingId),
        tx.memberCredit.aggregate({
          where: {
            memberId: creditLedgerMemberId,
            appliedToBookingId: payment.bookingId,
            type: CreditType.BOOKING_APPLIED,
            ...UNSTAMPED_APPLIED_CREDIT,
          },
          _sum: { amountCents: true },
        }),
        tx.memberCredit.aggregate({
          where: {
            memberId: creditLedgerMemberId,
            appliedToBookingId: payment.bookingId,
            type: CreditType.BOOKING_APPLIED,
          },
          _sum: { amountCents: true },
        }),
        loadCashCoveredAppliedCents(tx, payment.bookingId),
      ]);
      const unallocatedCents = Math.max(0, -(unstamped._sum.amountCents ?? 0));
      const currentAppliedCents = Math.max(
        0,
        -(currentLedger._sum.amountCents ?? 0),
      );
      const providerAwareAppliedCents = preciseCents + unallocatedCents + cashCoveredCents;
      const ledgerDeltaCents = providerAwareAppliedCents - currentAppliedCents;
      if (restoredCents !== null) {
        const { changeCents, ...detail } = settledAllocationChange({
          beforeCents: allocatedBeforeCents, allocatedCents: preciseCents,
          keptCents: keptAppliedCreditCents({ bookingStatus: CANCELLED_BOOKING_STATUS, appliedCreditCents: currentAppliedCents, restoredCreditCents: restoredCents }),
        });
        if (changeCents !== 0) {
          skippedAllocations += 1;
          refusedChanges.push({
            bookingId: payment.bookingId,
            memberId: creditLedgerMemberId,
            invoiceId: target.invoiceId,
            direction: changeCents < 0 ? "reduced" : "increased",
            refusedCents: Math.abs(changeCents),
            restoredCents,
            ...detail,
          });
        }
      } else if (ledgerDeltaCents !== 0) {
        const reconciled = await tx.memberCredit.create({
          data: {
            memberId: creditLedgerMemberId,
            amountCents: -ledgerDeltaCents,
            type: CreditType.BOOKING_APPLIED,
            description: `Xero allocation reconciliation for booking ${storedShortBookingId(payment.bookingId)}`,
            appliedToBookingId: payment.bookingId,
            xeroCreditNoteId: creditNoteId,
          },
        });
        await syncBookingLedgerCredits({ bookingId: payment.bookingId, store: tx });
        await postRepairedAppliedCredit(tx, journal, { memberId: creditLedgerMemberId, row: reconciled, bookingId: payment.bookingId });
        if (ledgerDeltaCents > 0) createdAppliedCredits += 1;
        else updatedAppliedCredits += 1;
      }

      const aggregate = await tx.memberCredit.aggregate({
        where: {
          memberId: creditLedgerMemberId,
          appliedToBookingId: payment.bookingId,
          type: CreditType.BOOKING_APPLIED,
        },
        _sum: {
          amountCents: true,
        },
      });
      // #3836: the ledger's figure, uncapped. A cap at the card amount zeroed a
      // credit-only booking's mirror and clipped a card-and-credit one's; a cap
      // at the booking's worth cut a booking reduced before #3809, which keeps
      // all its credit at a cancel (owner decision, 4 Oct 2026). The worth cap
      // belongs to the cancel alone, for #3809's bookings
      // (`cancelAppliedCreditBaseCents`).
      const appliedCreditTotalCents = Math.max(-(aggregate._sum.amountCents ?? 0), 0);

      // Compare against the payment's current creditAppliedCents read under the
      // lock; the pre-loop snapshot can be stale, so the write only fires on a
      // real change against the freshly-aggregated (and clamped) total.
      const freshPayment = await tx.payment.findUnique({
        where: {
          id: payment.id,
        },
        select: {
          creditAppliedCents: true,
        },
      });

      if (
        freshPayment &&
        freshPayment.creditAppliedCents !== appliedCreditTotalCents
      ) {
        await tx.payment.update({
          where: {
            id: payment.id,
          },
          data: {
            creditAppliedCents: appliedCreditTotalCents,
          },
        });
        updatedAppliedPayments += 1;
      }
    });
    for (const refused of refusedChanges) await tellOfRefusedAllocationChange(creditNoteId, refused, format);
  }

  return {
    matchedPayments,
    createdAppliedCredits,
    updatedAppliedCredits,
    updatedAppliedPayments,
    skippedAllocations,
  };
}

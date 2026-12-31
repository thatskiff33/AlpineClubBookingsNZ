/** Stripe evidence before a charge-backed recovery sends again (INV-PAY-145). */
import { Prisma, type PaymentRecoveryOperation, type PaymentTransaction } from "@prisma/client";
import type Stripe from "stripe";
import { netCollectedCardRefundSelect } from "@/lib/additional-ledger-gap";
import { isSizedOnLedger, leftOnItsCharge } from "@/lib/card-refund-charge-left";
import { closesByBankForLess, DEAD_CARD_REFUND_PAYMENT_SELECT, deadCardRefundStillOwed, foreignRefundsSizingSupersededRow } from "@/lib/card-refund-dead-row";
import { refundsBeyondDebtsOn } from "@/lib/card-refund-debt-still-paid";
import { readDebtsTakenTogether, type DebtsTakenTogether } from "@/lib/card-refund-debts-read";
import { earlierKeyRefundsToHold, madeOutsideApp, refundSpentOnAnotherRow } from "@/lib/card-refund-earlier-key-refund";
import { resendsAnyFailure, rowSendsCents } from "@/lib/card-refund-answer-plan";
import { heldOnBy, type HeldOn } from "@/lib/card-refund-held-on";
import { APP_REFUND_HOLD_REASON, COUNT_EVERYTHING_BEFORE_PAYING, HELD_ROW_NO_BANK_CLOSE_ADVICE, madeOutsideAppSentence, REFUNDS_BEYOND_DEBTS_HOLD_REASON, REFUSED_UNTIL_FAILED_REFUND_IS_BACK, refundsToCheckSentence, unexplainedRefundHoldMessage, unexplainedRefundsToo, type HoldShort, type HoldWords } from "@/lib/card-refund-hold-refunds";
import { HELD_ROW_ALREADY_PAID_ADVICE } from "@/lib/card-refund-repair-copy";
import { OtherCardChargeUnreadError } from "@/lib/card-refund-other-charge-unread";
import { readCardRefundCarriedFrom } from "@/lib/card-refund-still-owed-origin";
import { listRefundsOnCardCharge } from "@/lib/card-refund-stripe-refunds";
import {
  capturedStripeTransactions,
  lockPaymentForRefundedTotal,
  PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS,
  recordStripeRefundsAgainstTransaction,
  type RefundAllocationSlice,
} from "@/lib/payment-transactions";
import { heldPaymentRecoveryClaimWhere } from "@/lib/payment-recovery-constants";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import logger from "@/lib/logger";
import { notifyXeroSyncError } from "@/lib/xero-error-alert";
import { queueRecordedCardRefundNotes } from "@/lib/recorded-card-refund-notes";
import { cardRefundDoorOf } from "@/lib/card-refund-own-note-share";
import { askAboutHandMadeRefunds, liveAnsweredRefundIds, settleListedDashboardRefunds } from "@/lib/card-refund-dashboard-answer-store";
import { prisma } from "@/lib/prisma";
import { onPlanWhere } from "@/lib/card-refund-plan-write";
import { parseRefundAllocationPlan, stripeMadeAt, stripeSecondOf } from "@/lib/open-card-refund-owed";
import { refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import { readHoldWords } from "@/lib/card-refund-hold-words";
import { madeRefundIdsOfPlan, refundOfRequest } from "@/lib/refund-slice-evidence";

/**
 * A hold: the row goes to the guarded terminal failure, audited and alerted
 * (`failPaymentRecoveryOperation`), and nothing is sent. Every hold is this
 * class, so each takes the same path. Its message starts with the Stripe refunds
 * to check (`refundsToCheckSentence`): the officers' email quotes it whole, and
 * Stuck States reads those refunds back from it (`refundsToCheckIn`).
 */
export class UnattributedCardRefundBeforeResendError extends Error {
  constructor(
    readonly stripeRefundIds: string[],
    message = "A refund made outside the app may already have paid this debt (INV-PAY-145). The app sent nothing and stopped automatic retries. Check the Stripe refunds and the booking before paying anything else. If one Stripe refund could have paid more than one debt, record which one paid this debt on Stuck States. If money is still owed, use Paid another way in Stuck States; do not make a new Stripe dashboard refund. If that refund leaves nothing owed, close it with Nothing left owed in Stuck States.",
  ) {
    super(`${refundsToCheckSentence(stripeRefundIds)} ${message}`);
  }
}

/** What both holds below say after the refunds to check: why, what to count, how to settle it, and which refunds the app did not make. */
const countEverythingHoldMessage = (reason: string, outsideAppRefundIds: readonly string[], also = "") =>
  `${reason} ${COUNT_EVERYTHING_BEFORE_PAYING} ${HELD_ROW_ALREADY_PAID_ADVICE}. ${HELD_ROW_NO_BANK_CLOSE_ADVICE}${also}${madeOutsideAppSentence(outsideAppRefundIds)}`;

/** #4858: the hold for another refund on a plan-less superseded row's charge (`holdSupersededRowSizedOnAnotherRefund`). */
export class AnotherRefundSizesSupersededRowError extends UnattributedCardRefundBeforeResendError {
  constructor(stripeRefundIds: string[]) {
    super(
      stripeRefundIds,
      `Another refund on this card charge, which this refund did not make, counts toward what this refund owes (INV-PAY-145, #4858). If that refund failed later, the member could be paid twice, so the app sent nothing and stopped automatic retries. Check the Stripe refunds and the booking before paying anything else. If the refund named here has since failed (it then shows as a refund of its own that Stripe failed later), ${REFUSED_UNTIL_FAILED_REFUND_IS_BACK}. Otherwise, if money is still owed, use Paid another way in Stuck States; do not make a new Stripe dashboard refund.`,
    );
  }
}

/**
 * #5535: the hold for the app's own refund that may already have paid this debt,
 * or another one: made under an earlier key of the debt (`earlierKeyRefundsToHold`),
 * or under the present key and already used by another row (`refundSpentOnAnotherRow`).
 * `outsideAppRefundIds` are refunds made outside the app that hold the row too.
 */
export class AppRefundBeforeResendError extends UnattributedCardRefundBeforeResendError {
  constructor(appRefundIds: readonly string[], outsideAppRefundIds: readonly string[] = []) {
    const outsideOnly = outsideAppRefundIds.filter((id) => !appRefundIds.includes(id));
    super(
      [...appRefundIds, ...outsideOnly],
      countEverythingHoldMessage(APP_REFUND_HOLD_REASON, outsideOnly),
    );
  }
}

/**
 * ALP-1129 (`INV-PAY-186`): the hold for refunds that come to more than the debts they were for, where what is left over falls on this
 * row (`refundsBeyondDebtsOn`), and (ALP-1242) for one made by hand that nobody can explain. Thrown only once the row has been held with
 * these words, so the runner writes nothing more for it.
 */
export class RefundsBeyondDebtsBeforeResendError extends UnattributedCardRefundBeforeResendError {}

/**
 * `INV-SSOT`: that hold, for the runner and for an officer's answer that leaves the row held, on a hold's own transaction: its words, and an
 * open question about each refund made by hand that nobody was asked about, so none is held on without one. A hold for refunds that came to
 * more than their debts names no figure: which debt the money was for is what the officer settles. The caller holds the Payment row and
 * writes the words.
 */
export async function holdOnRefundsBeyondDebts(
  tx: Prisma.TransactionClient,
  operationId: string,
  { on, unexplained, beyondDebts, owedCents, resendsFailure }: HeldOn,
  { payment, listed, words }: { payment: Pick<DebtsTakenTogether["payment"], "id" | "refunds">; listed: readonly Pick<Stripe.Refund, "id" | "metadata">[]; words: HoldWords },
): Promise<RefundsBeyondDebtsBeforeResendError> {
  const byHand = listed.filter((refund) => on.includes(refund.id) && madeOutsideApp(refund)).map((refund) => refund.id);
  await askAboutHandMadeRefunds(tx, payment, byHand);
  const asked = payment.refunds.filter((refund) => unexplained.includes(refund.stripeRefundId)).map((refund) => ({ stripeRefundId: refund.stripeRefundId, amountCents: refund.amountCents, madeAt: stripeMadeAt(refund) }));
  const message = asked.length > 0 && !beyondDebts
    ? unexplainedRefundHoldMessage(asked, { owedCents, short: await heldTooLittleFor(tx, payment.id, operationId), resendsFailure }, words)
    : countEverythingHoldMessage(REFUNDS_BEYOND_DEBTS_HOLD_REASON, byHand, asked.length > 0 ? unexplainedRefundsToo(asked, owedCents, words) : "");
  return new RefundsBeyondDebtsBeforeResendError([...on], message);
}

/** ALP-1242: whether the payment, or the row's own charge, has less left than the row owes; the same figures refuse the send (`tryCardAgainRefusal`). */
async function heldTooLittleFor(tx: Prisma.TransactionClient, paymentId: string, operationId: string): Promise<HoldShort | null> {
  const payment = await tx.payment.findUnique({ where: { id: paymentId }, select: DEAD_CARD_REFUND_PAYMENT_SELECT });
  if (!payment) return null;
  const { ownCents, owedCents } = deadCardRefundStillOwed(payment, operationId);
  const row = payment.recoveryOperations.find(({ id }) => id === operationId);
  if (row && !closesByBankForLess(row) && owedCents > 0) {
    const left = isSizedOnLedger(row) ? leftOnItsCharge(payment, row) : ownCents;
    return left !== null && owedCents >= left ? null : "see-row";
  }
  return owedCents < ownCents ? { heldCents: owedCents } : null;
}

/**
 * The slice's captured charge, read straight from its ledger row. The row
 * stores no Stripe charge id: an intent has at most one succeeded charge, and
 * only a succeeded charge can be refunded, so the intent names the charge.
 */
type Charge = Pick<PaymentTransaction, "id" | "stripePaymentIntentId" | "source" | "status">;

type PreflightInput = {
  operation: Pick<PaymentRecoveryOperation, "id" | "paymentId" | "bookingId" | "createdAt" | "allocationPlan" | "attempts" | "processingStartedAt">;
  plan: readonly RefundAllocationSlice[];
  /** Every charge of the payment: those the plan does not refund can hold a refund that paid its debt (`INV-PAY-186`). */
  transactions: readonly Charge[];
  stripeKeyPrefix: string;
  /** Ends the caller's attempt held with these words, inside the transaction given; false where its claim was lost (`INV-PAY-186`). */
  holdRow: (tx: Prisma.TransactionClient, message: string) => Promise<boolean>;
};

/**
 * No caller transaction: the provider read finishes before the canonical writer
 * opens its own Payment-row-locked transaction. All slices are checked before
 * any is sent, including on a row's first runner attempt after an inline call.
 */
export async function checkCardRefundResend(input: PreflightInput): Promise<RefundAllocationSlice[]> {
  return (await preflightCardRefundResend(input)).plan;
}

/** `checkCardRefundResend`, with what Stripe listed on each charge it read, by transaction id (#4858). */
export async function preflightCardRefundResend({
  operation,
  plan,
  transactions,
  stripeKeyPrefix,
  holdRow,
}: PreflightInput): Promise<{ plan: RefundAllocationSlice[]; listedByTransaction: ReadonlyMap<string, readonly Stripe.Refund[]> }> {
  const listedByTransaction = new Map<string, readonly Stripe.Refund[]>();
  let updatedPlan = [...plan];
  // What the row holds now: the stored plan as read, then each plan written here.
  let storedPlan: Parameters<typeof onPlanWhere>[0] = operation.allocationPlan;
  const hasStoredPlan = parseRefundAllocationPlan(operation.allocationPlan) !== null;
  const unmadeIds = new Set(plan.filter((slice) => !slice.madeRefundId).map((slice) => slice.paymentTransactionId));
  const charges = transactions.filter((row) => unmadeIds.has(row.id));
  if (charges.length !== unmadeIds.size) throw new Error("Refund preflight could not find every planned charge (INV-PAY-145)");
  const otherCharges = capturedStripeTransactions(transactions).filter((row) => !unmadeIds.has(row.id));
  const owesNothing = () => updatedPlan.every((slice) => slice.madeRefundId);
  for (const [index, charge] of [...charges, ...otherCharges].entries()) {
    // The row's own charges showed every slice made: it sends nothing, so nothing else can be paid twice.
    if (index >= charges.length && owesNothing()) break;
    if (!charge.stripePaymentIntentId) throw new Error("Refund preflight charge has no Stripe intent (INV-PAY-145)");
    // One bounded page, the refunds on this charge only (`listRefundsOnCardCharge`, #4368 review F3).
    const intentId = charge.stripePaymentIntentId;
    const onCharge = await listRefundsOnCardCharge(intentId).catch((error: unknown) => {
      throw index < charges.length ? error : new OtherCardChargeUnreadError(intentId, error);
    });
    listedByTransaction.set(charge.id, onCharge);
    if (onCharge.length === 0) continue;
    // The writer deduplicates unseen refunds and refreshes known statuses. Its
    // refusal result prevents a stale Stripe listing reviving a known failure.
    const recorded = await recordStripeRefundsAgainstTransaction({
      paymentId: operation.paymentId,
      paymentTransactionId: charge.id,
      refunds: onCharge,
      fallbackPaymentIntentId: charge.stripePaymentIntentId,
    });
    if (!recorded.payment) throw new Error("Refund preflight could not reconcile the payment (INV-PAY-145)");
    // Exact answers (INV-PAY-176) commit before the slice-key mark and the
    // note, so a dashboard refund that paid this slice is already on the plan.
    // A failure here leaves the old hold in place and still queues the note:
    // the ledger write already committed, and skipping the note would drop it
    // on the webhook retry (nothing new is counted the second time). On a
    // charge this row does not refund there is no such hold: the attempt fails
    // below and is tried again.
    let settled: Awaited<ReturnType<typeof settleListedDashboardRefunds>> = null;
    let settleFailed: { error: unknown } | null = null;
    try {
      settled = await settleListedDashboardRefunds({
        paymentId: operation.paymentId,
        paymentTransactionId: charge.id,
        refunds: onCharge,
        readAsRefused: recorded.readAsRefused,
        inFlightOperationId: operation.id,
      });
    } catch (error) {
      settleFailed = { error };
      logger.error({ err: error, paymentId: operation.paymentId, paymentTransactionId: charge.id }, "Dashboard refund answer could not be recorded; the re-send hold still applies (INV-PAY-176)");
    }
    if (settled) {
      const answeredPlan = settled.plans.get(operation.id);
      if (answeredPlan) {
        updatedPlan = answeredPlan;
        storedPlan = answeredPlan;
      }
    }
    const counted = onCharge.filter((each) => isRecordedRefundStatus(each.status ?? "unknown") && !recorded.readAsRefused.includes(each.id));
    // Found under a present key: this row's own, whether or not the mark is written.
    const matched = new Set<string>();
    let held: readonly string[] = [];
    let markError: Error | undefined;
    // A row without a stored plan has no slice evidence to mark, and its slice
    // never moved to a new key.
    if (hasStoredPlan) {
      try {
        const evidence = await markSlicesMadeUnderTheirKeys({ operation, plan: updatedPlan, storedPlan, stripeKeyPrefix, charge, onCharge, counted, matched });
        held = evidence.hold;
        if (evidence.written) {
          updatedPlan = evidence.plan;
          storedPlan = evidence.plan;
        }
      } catch (error) {
        // The ledger committed already: its accounting correction and any
        // outside-app hold still run, but this attempt must send nothing.
        markError = error instanceof Error ? error : new Error(String(error));
      }
    }
    await queueRecordedCardRefundNotes({
      payment: recorded.payment,
      paymentIntentId: charge.stripePaymentIntentId,
      deltaCents: Math.max(recorded.appliedCents, 0),
      refunds: onCharge,
      newlyCountedRefundIds: recorded.newlyCountedRefundIds,
    }).catch((error: unknown) => {
      // Recording committed already. As in charge.refunded, note failure must
      // not hide the dashboard hold or cause another money movement.
      logger.error({ err: error, paymentId: operation.paymentId }, "Failed to queue preflight refund credit note");
      void notifyXeroSyncError({
        errorType: "CREDIT_NOTE_CREATION",
        operation: `Queue refund credit note for payment ${operation.paymentId}`,
        errorMessage: error instanceof Error ? error.message : String(error),
      }).catch(() => {});
    });
    if (settleFailed && index >= charges.length) throw settleFailed.error;
    const unexpected: string[] = [];
    if (settled) {
      for (const refundId of settled.holdingByOperation.get(operation.id) ?? []) {
        if (!matched.has(refundId)) unexpected.push(refundId);
      }
      for (const adopted of settled.adoptedByOperation.get(operation.id) ?? []) {
        const slice = updatedPlan[adopted.sliceIndex];
        if ((!slice || slice.madeRefundId !== adopted.refundId) && !matched.has(adopted.refundId) && !unexpected.includes(adopted.refundId)) {
          unexpected.push(adopted.refundId);
        }
      }
    } else {
      for (const refund of onCharge) {
        if (isRecordedRefundStatus(refund.status ?? "unknown") &&
          !recorded.readAsRefused.includes(refund.id) &&
          !matched.has(refund.id) &&
          cardRefundDoorOf(refund.metadata) === "outside-app" &&
          refund.created >= stripeSecondOf(operation.createdAt)) {
          unexpected.push(refund.id);
        }
      }
    }
    // An answer another writer recorded before this claim, whose mark is not on
    // the plan this runner is about to send, means the refund already paid a
    // slice this runner would send again (INV-PAY-176). The read is after the
    // settle, so a failed settle still holds on a stored answer.
    for (const refundId of await liveAnsweredRefundIds(prisma, operation.id)) {
      if (!updatedPlan.some((slice) => slice.madeRefundId === refundId) && !unexpected.includes(refundId)) unexpected.push(refundId);
    }
    // Conclusive evidence must hold the row even if another charge's read
    // would fail. No further provider reads are needed to refuse every slice.
    // The app's own refund may be one the money already went on, so its message wins, and says which of them the app did not make.
    if (held.length > 0) throw new AppRefundBeforeResendError(held, unexpected);
    if (unexpected.length > 0) throw new UnattributedCardRefundBeforeResendError(unexpected);
    if (markError) throw markError;
  }
  if (!owesNothing()) await holdRowCoveredByRefundsOfOtherDebts(operation, hasStoredPlan ? updatedPlan : null, [...listedByTransaction.values()].flat(), holdRow);
  await requireClaimStillHeld(operation);
  return { plan: updatedPlan, listedByTransaction };
}

const CLAIM_CHANGED = "Refund preflight plan or claim changed (INV-PAY-147)";

/**
 * ALP-1129 (`INV-PAY-186`): holds the row where the payment's debts, taken together, are already covered by refunds that have gone out
 * and what is left over falls on it (`refundsBeyondDebtsOn`). A refund can have paid a debt twice on any of the payment's charges, so
 * the caller has listed and recorded every one.
 *
 * ONE SHORT TRANSACTION UNDER THE PAYMENT ROW, after every provider read. The refund recorder, an officer's answer, Undo, "Paid another
 * way", a cancellation and the failed-later writer all hold that row, so each has committed and is read here, or waits. It writes on
 * this run's claim alone: the row is held, for this reason (`holdRow`), with an open question about each hand-made refund it is held on. So another worker's reading under the same lock finds the
 * refund already used and does not hold its own row on it too, and a refund that fails next finds a held row to tell of. The email and
 * the audit entry follow the commit. STATED LIMITS: a process that stops between that commit and the email, or loses the commit's reply,
 * leaves the row on Stuck States with nobody emailed and no audit entry, as after any failure. What commits between this and Stripe's reply is not seen, as for every reading above, nor
 * is a send that never asks here (`INV-PAY-186`).
 */
async function holdRowCoveredByRefundsOfOtherDebts(operation: PreflightInput["operation"], plan: RefundAllocationSlice[] | null, listed: readonly Stripe.Refund[], holdRow: PreflightInput["holdRow"]): Promise<void> {
  if (!listed.some((refund) => isRecordedRefundStatus(refund.status ?? "unknown"))) return;
  const words = await readHoldWords(); // before the transaction (INV-LOCK-004)
  const held = await prisma.$transaction(async (tx) => {
    await lockPaymentForRefundedTotal(tx, operation.paymentId);
    const debts = await readDebtsTakenTogether(tx, operation);
    if (!debts) throw new Error("Refund preflight could not read the payment (INV-PAY-186)");
    const falls = refundsBeyondDebtsOn({ ...debts, operationId: operation.id, plan, listed: new Map(listed.map((refund) => [refund.id, refund])) });
    if (falls.cents.size === 0) return null;
    const row = debts.payment.recoveryOperations.find((each) => each.id === operation.id);
    if (!row) throw new Error(CLAIM_CHANGED);
    const heldOn = heldOnBy(falls, debts.payment.dashboardRefundAnswers, { sendsCents: rowSendsCents(row, plan, debts), resendsFailure: resendsAnyFailure(row, plan) });
    const hold = await holdOnRefundsBeyondDebts(tx, row.id, heldOn, { payment: debts.payment, listed, words });
    if (!(await holdRow(tx, hold.message))) throw new Error(CLAIM_CHANGED);
    return hold;
  }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
  if (held) throw held;
}

/**
 * #5535: the row is still this run's when its plan is handed over to send, mark or
 * no mark. A run can stall in the reads above past the stale reaper, and an
 * officer can then close the row as Paid another way: a run that woke and sent
 * would pay the member twice. A plain read of the claim (`heldPaymentRecoveryClaimWhere`),
 * outside every transaction and lock, so a claim lost between it and a request
 * to Stripe is not seen. It is read once for the whole plan: only the first
 * slice's send follows it closely.
 */
async function requireClaimStillHeld(operation: PreflightInput["operation"]): Promise<void> {
  const held = await prisma.paymentRecoveryOperation.findUnique({ where: heldPaymentRecoveryClaimWhere(operation), select: { id: true } });
  if (!held) throw new Error(CLAIM_CHANGED);
}

/**
 * What the app's own refunds on one charge say of this row's unmade slices
 * (INV-PAY-147): each made under its slice's present key marks it, and each the
 * app cannot give to this debt safely holds the row (#5535).
 *
 * ONE SHORT TRANSACTION UNDER THE PAYMENT ROW (`lockPaymentForRefundedTotal`),
 * after the provider read, and no provider call inside. Every writer that closes
 * a row on money already sent (an officer's close, the repair), records a refund
 * or sees one fail holds that row too, so whichever of it and this commits second
 * reads the first. A door's or the runner's close of a row Stripe answered for
 * marks that row's own refunds, which carry its own key. The mark keeps the
 * plan guard of `card-refund-resend-answer`, on the stored plan as read (a later
 * charge's, on the plan written for the one before), and this runner's claim;
 * a lost one sends nothing.
 */
async function markSlicesMadeUnderTheirKeys({
  operation,
  plan,
  storedPlan,
  stripeKeyPrefix,
  charge,
  onCharge,
  counted,
  matched,
}: {
  operation: PreflightInput["operation"];
  plan: RefundAllocationSlice[];
  storedPlan: Parameters<typeof onPlanWhere>[0];
  stripeKeyPrefix: string;
  charge: Charge;
  onCharge: readonly Stripe.Refund[];
  counted: readonly Stripe.Refund[];
  /** Filled with every refund found under a slice's present key. */
  matched: Set<string>;
}): Promise<{ plan: RefundAllocationSlice[]; written: boolean; hold: string[] }> {
  const onPlan = new Set(madeRefundIdsOfPlan(plan));
  // Every refund the app made here is on this plan already: no read and no lock.
  if (!counted.some((refund) => !onPlan.has(refund.id) && !madeOutsideApp(refund))) return { plan, written: false, hold: [] };
  return prisma.$transaction(async (tx) => {
    await lockPaymentForRefundedTotal(tx, operation.paymentId);
    const payment = await tx.payment.findUnique({
      where: { id: operation.paymentId },
      select: {
        ...netCollectedCardRefundSelect,
        recoveryOperations: {
          ...netCollectedCardRefundSelect.recoveryOperations,
          select: { ...netCollectedCardRefundSelect.recoveryOperations.select, stripeKeyPrefix: true, bookingId: true },
        },
      },
    });
    if (!payment) throw new Error("Refund preflight could not read the payment (INV-PAY-147)");
    // Stripe's list can be stale: a refund the ledger knows was refused paid nothing.
    const refused = new Set(payment.refunds.filter((refund) => !isRecordedRefundStatus(refund.status)).map((refund) => refund.stripeRefundId));
    const hold: string[] = [];
    let marked = plan;
    for (const [index, slice] of plan.entries()) {
      if (slice.madeRefundId) continue;
      const key = refundSliceStripeIdempotencyKey(stripeKeyPrefix, slice);
      const refund = refundOfRequest(counted, key);
      if (!refund) continue;
      matched.add(refund.id);
      // It counted when this runner recorded it and has failed since: the next attempt reads it as refused.
      if (refused.has(refund.id)) throw new Error("A refund this row made failed while its evidence was being read (INV-PAY-147)");
      const next = marked.map((each, at) => (at === index ? { ...each, madeRefundId: refund.id } : each));
      if (refundSpentOnAnotherRow({ payment, operationId: operation.id, plan: marked, markedPlan: next, refundId: refund.id })) {
        hold.push(refund.id);
        continue;
      }
      marked = next;
    }
    const earlier = earlierKeyRefundsToHold({
      operationId: operation.id,
      plan: marked,
      paymentTransactionId: charge.id,
      rows: payment.recoveryOperations,
      carriedFrom: await readCardRefundCarriedFrom(tx, payment.recoveryOperations.map((row) => row.idempotencyKey)),
      listed: onCharge,
      counted: counted.filter((refund) => !refused.has(refund.id)),
    });
    if (marked !== plan) {
      const written = await tx.paymentRecoveryOperation.updateMany({
        where: {
          ...heldPaymentRecoveryClaimWhere(operation),
          ...onPlanWhere(storedPlan),
        },
        data: { allocationPlan: marked as unknown as Prisma.InputJsonValue },
      });
      if (written.count !== 1) throw new Error(CLAIM_CHANGED);
    }
    return { plan: marked, written: marked !== plan, hold: [...new Set([...hold, ...earlier])] };
  }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
}

/**
 * #4858 (`INV-PAY-145`): a superseded intent's refund with no stored plan is
 * sized on its charge's ledger, so a refund another door made on that charge
 * since the row was raised is counted as its progress. Should that refund fail
 * later, the failed-later writer owes it on a row of its own while this row,
 * still open, re-sizes with its headroom back: paid twice. So, before sending,
 * the runner holds the row - the outside-app hold above, under its own message -
 * while the owed figure's attribution gives it any refund its own request did
 * not make, by Stripe's listing of the charge (`foreignRefundsSizingSupersededRow`,
 * the rule "Try the card again" refuses a re-arm by). A no-op for a row with a
 * stored plan, and for one whose attributed refunds are all its own.
 *
 * The caller reads the payment AFTER its sizing read of the charge, so every
 * refund the size counted is checked; one recorded in between is checked
 * without being counted, and holds the row conservatively. A plain read
 * outside every transaction, after the preflight's provider read: no lock.
 */
export async function holdSupersededRowSizedOnAnotherRefund({
  operation,
  listed,
}: {
  operation: Pick<PaymentRecoveryOperation, "id" | "type" | "paymentId" | "bookingId" | "idempotencyKey" | "stripeKeyPrefix" | "allocationPlan">;
  /** What the preflight listed on the row's charge. */
  listed: readonly Stripe.Refund[];
}): Promise<void> {
  if (!isSizedOnLedger(operation)) return;
  const payment = await prisma.payment.findUnique({ where: { id: operation.paymentId }, select: netCollectedCardRefundSelect });
  if (!payment) throw new Error("Refund preflight could not read the payment (INV-PAY-145)");
  const foreign = foreignRefundsSizingSupersededRow(payment, operation, listed);
  if (foreign.length > 0) throw new AnotherRefundSizesSupersededRowError(foreign);
}

import { withAdditionalAskQueueTransaction } from "@/lib/additional-ask-queue-transaction";
import type { ModificationLine } from "@/lib/booking-modification-lines";
import { Prisma, PaymentRecoveryOperationStatus, PaymentStatus, PaymentTransactionKind } from "@prisma/client";

import type { AdditionalAsk } from "@/lib/additional-payment-ask";
import type { RetiredAdditionalAsk } from "@/lib/additional-ask-reduction";
import {
  askClosedUnminted,
  cancelRetiredAdditionalAsksNow,
  readReissuedAskRecovery,
  type ReissuedAskRecovery,
} from "@/lib/additional-ask-reissue";
import { asksMemberCard } from "@/lib/additional-ask-email-terms";
import { mintAskUnderItsDoorRecovery } from "@/lib/ask-door-recovery-mint";
import { sweepAskRecoveriesClosedByEdit } from "@/lib/abandoned-ask-intent-sweep";
import { queueFoldedAskInvoices } from "@/lib/reissued-ask-invoice";
import { readAskMintPayment, resolveAskCustomerId } from "@/lib/reissued-ask-mint";
import { mintOrdinaryAskIntent } from "@/lib/ordinary-ask-mint";
import {
  ADDITIONAL_ASK_INTENT_TYPE,
  ordinaryAskDoorRequest,
  planOrdinaryAskMint,
  type OrdinaryAskDoor,
} from "@/lib/ordinary-ask-request";
import {
  cancelSupersededAdditionalIntentsNow,
  queueSupersededAdditionalIntentCancellationRows,
} from "@/lib/booking-payment-cleanup";
import { bookingEndedBeforeAskMint, retireAskOnEndedBooking } from "@/lib/ended-booking-ask-guard";
import logger from "@/lib/logger";
import {
  enqueueAdditionalPaymentIntentRecovery,
  enqueueBookingModificationRefundRecovery,
  markBookingModificationRefundRecoverySucceeded,
  processPaymentRecoveryOperations,
} from "@/lib/payment-recovery";
import { runOrganiserChildRefundDebtNow } from "@/lib/organiser-child-refund-executor";
import type { BookingModifiedRefundDestination } from "@/lib/booking-modified-email-copy";
import {
  buildAdditionalIntentRecoveryIdempotencyKey,
  buildBookingModificationRefundStripeKeyPrefix,
  type BookingModificationRefundDoor,
  bookingModificationRefundReasonForKeyPrefix,
  buildBookingModificationRefundMetadata,
  buildOrganiserChildModificationRefundKey,
} from "@/lib/payment-recovery-keys";
import { prisma } from "@/lib/prisma";
import {
  lockPaymentForRefundedTotal,
  planStripeRefundAllocation,
  type RefundAllocationSlice,
  refundPaymentTransactions,
  upsertPaymentIntentTransaction,
} from "@/lib/payment-transactions";
import { readCardPlanHeldBack } from "@/lib/card-plan-held-back";
import { GlobalLockNotHeldError } from "@/lib/global-lock-held";
import {
  createPaymentIntent,
  findOrCreateCustomer,
} from "@/lib/stripe";
import type { ClubFormat } from "@/lib/club-format";
import { chargeCurrencyRefusal } from "@/lib/stripe-charge-currency";
import { ownCardRefundMade, STRIPE_REFUND_EXCEEDS_CAPTURED_MESSAGE } from "@/lib/payment-transaction-status";
import type { RefundAttempt } from "@/lib/refused-card-refund-retry";
import { inlineCardRefundFailure, settlePrePersistedCardRefundRow } from "@/lib/pre-persisted-refund-settle";
import { reserveOrganiserChildModificationRefund } from "@/lib/organiser-child-refund";

export type BookingModificationPaymentContext = {
  /** #4992: frozen in the edit transaction; null plan means the whole debt awaits planning. */
  /** `waitsOnOwedCash` (ALP-1033): saved without a plan only because other open card refunds owe the cash; expected, logged as a warning. */
  ownCardRefund: { plan: RefundAllocationSlice[] | null; waitsOnOwedCash?: true } | null;
  pendingRefundAmountCents: number;
  /**
   * #5061 follow-up (`INV-PAY-154`): a Stripe dispute holds the member's card
   * payment, so this edit's refund is with the treasurer (a hand-back) and no
   * Stripe refund runs here; the email says so (`with_treasurer`).
   */
  refundHeldForDispute: boolean;
  /**
   * #3653: non-null when the refund comes out of a group organiser's combined
   * card payment; its debt was written under the edit's
   * `BookingModification` key (`reserveOrganiserChildModificationRefund`).
   */
  organiserChildRefund: { amountCents: number } | null;
  paymentId: string | null;
  /**
   * WHAT THIS EDIT ASKS FOR, AND WHAT ASKING FOR IT WILL ABSORB (#3371).
   *
   * A plain `additionalAmountCents: number` used to live here, and it is the
   * shape the money leaked through twice: minting this ask retires every other
   * live one on the payment, so a figure sized without them deletes their unpaid
   * balance. `AdditionalAsk` can only be built by `@/lib/additional-payment-ask`,
   * and every constructor that can return a positive one is handed the payment
   * whose ask is about to be retired - so a future writer cannot hand the minter
   * a bare delta, and cannot record the total without the carried part beside
   * it.
   *
   * Paths that ask for nothing through this instrument - a reduction, a Xero-only
   * edit - pass `NO_ADDITIONAL_ASK`, which is zero and therefore never mints.
   * A caller that also needs a plain number for an email, a response body or the
   * Xero leg keeps its own field for it; those are different figures and the
   * Xero one must NOT carry a superseded Stripe balance.
   */
  additionalAsk: AdditionalAsk;
  /**
   * #3954: the unpaid asks this edit's price reduction retired inside its
   * transaction (`retireUnpaidAskChain`). The minter cancels them at Stripe
   * after commit, before it mints any smaller ask. Empty for every other edit.
   */
  retiredAdditionalAsks: readonly RetiredAdditionalAsk[];
  hasSucceededPayment: boolean;
  /**
   * #3181: whether this booking's PRIMARY Xero invoice had already been issued
   * when this edit dispatched. Read only when the mint FAILS, to freeze the
   * edit's own answer on the recovery row - the replay that later raises the
   * deferred supplementary invoice must bill what the edit decided, not what is
   * true when the cron reaches it. Required rather than optional so a new caller
   * cannot omit it into a silent `false` (`INV-SSOT`).
   *
   * `null` ONLY from the recovery replay's own re-entry, where the recovery row
   * already exists and this value is therefore never written. It is not a third
   * answer to the question; it is "the row that carries the answer is already
   * there". Every ordinary edit path passes the boolean it fed
   * `queueXeroBookingEditSettlement`.
   */
  hasIssuedXeroInvoice: boolean | null;
  paymentCustomerId: string | null;
  memberEmail: string;
  memberName: string;
  /** The owner's first name, as `bookingOwner()` projects it (#3369). */
  memberFirstName: string;
  /**
   * The booking OWNER's member id, or null when the booking is owned by an
   * `Organisation` (#3369). `memberEmail` and `memberName` beside it are the
   * owner's person-shaped projection and are never empty, which is why the
   * settlement email still reaches a school.
   */
  memberId: string | null;
  bookingModificationId: string;
  /**
   * #3530: the itemised lines this edit stored on its modification row, or
   * null when it stored none - carried out so the audit row can list them.
   */
  priceLines: ModificationLine[] | null;
};

/**
 * #4992 / INV-PAY-146: reserve both possible card debts in the edit's transaction.
 * Existing global → lodge → booking → Payment ordering is retained (INV-LOCK-001/002/003).
 * No provider call: planning only reads/backfills the local transaction ledger.
 */
export async function reserveModificationRefundDebts(
  tx: Prisma.TransactionClient,
  args: Parameters<typeof reserveOrganiserChildModificationRefund>[1] & {
    door: BookingModificationRefundDoor;
    pendingRefundAmountCents: number;
  },
): Promise<BookingModificationPaymentContext["ownCardRefund"]> {
  await reserveOrganiserChildModificationRefund(tx, args);
  return reserveBookingModificationCardRefund(tx, {
    ...args,
    paymentId: args.payment?.id ?? null,
    organiserChildRefund: args.plan,
  });
}

/** Persist the member's own-card debt before the edit can commit, even when planning fails. */
async function reserveBookingModificationCardRefund(
  tx: Prisma.TransactionClient,
  { door, bookingId, paymentId, bookingModificationId, pendingRefundAmountCents, organiserChildRefund }: {
    door: BookingModificationRefundDoor;
    bookingId: string;
    paymentId: string | null;
    bookingModificationId: string;
    pendingRefundAmountCents: number;
    organiserChildRefund: { amountCents: number } | null;
  },
): Promise<BookingModificationPaymentContext["ownCardRefund"]> {
  if (pendingRefundAmountCents <= 0 || !paymentId || organiserChildRefund) return null;
  let plan: RefundAllocationSlice[] | null = null;
  let waitsOnOwedCash = false;
  try {
    // #4872 (`INV-PAY-150`): the freeze reads the superseded-capture hold-back
    // under the Payment row. R05 usually took that row already; where it posted
    // nothing (no booking journal or charge yet), this is the edit's first take
    // of it - the documented booking row -> Payment edge, under lock(1).
    await lockPaymentForRefundedTotal(tx, paymentId);
    // ALP-1033: and the cash open card refund rows still owe, one read (`readCardPlanHeldBack`).
    const heldBack = await readCardPlanHeldBack(tx, paymentId);
    const planned = await planStripeRefundAllocation({
      paymentId,
      amountCents: pendingRefundAmountCents,
      store: tx,
      heldBackByTransaction: heldBack.byTransaction,
    });
    if (planned.plannedAmountCents >= pendingRefundAmountCents) plan = planned.slices;
    // ALP-1033: short only by cash other open card refunds owe is expected, not a fault: the runner plans the row once they finish.
    else if (planned.plannedAmountCents + heldBack.owedHeldCents >= pendingRefundAmountCents) {
      waitsOnOwedCash = true;
      logger.warn({ bookingId, paymentId, owedHeldCents: heldBack.owedHeldCents }, "The edit's card refund waits on cash other open card refunds owe; reserving the whole debt for the recovery run");
    }
    else throw new Error(STRIPE_REFUND_EXCEEDS_CAPTURED_MESSAGE);
  } catch (err) {
    // A database error must abort the edit, rather than continue an aborted transaction. ALP-1033: so must a
    // hold-back read refused for want of lock(1) (`INV-LOCK-001`): a caller's fault, not a plan to save unplanned.
    if (err instanceof Prisma.PrismaClientKnownRequestError || err instanceof Prisma.PrismaClientUnknownRequestError || err instanceof GlobalLockNotHeldError) throw err;
    logger.error({ err, bookingId, paymentId }, "Could not plan the edit's card refund; reserving the whole debt (#4992)");
  }
  // #5212 (`INV-PAY-160`): any failure rolls the edit back, a payment with no
  // Stripe intent included (`NoRefundPaymentIntentError`). The settlement sent
  // that payment's reduction to the treasurer instead (`bookingHasCardToRefund`),
  // so a card refund is owed here only where this write can record its debt.
  await enqueueBookingModificationRefundRecovery({
    bookingId, paymentId, bookingModificationId, amountCents: pendingRefundAmountCents,
    stripeKeyPrefix: buildBookingModificationRefundStripeKeyPrefix(door, bookingId, bookingModificationId),
    ...(plan ? { allocationPlan: plan } : {}),
    store: tx,
  });
  return { plan, ...(waitsOnOwedCash ? { waitsOnOwedCash: true as const } : {}) };
}

export async function drainSupersededPrimaryIntents({
  bookingId,
  supersededPrimaryPaymentIntents,
}: {
  bookingId: string;
  supersededPrimaryPaymentIntents: { length: number };
}): Promise<void> {
  if (supersededPrimaryPaymentIntents.length === 0) return;
  try {
    await processPaymentRecoveryOperations({
      limit: supersededPrimaryPaymentIntents.length,
    });
  } catch (err) {
    logger.error(
      { err, bookingId },
      "Failed to immediately process queued Stripe payment recovery operations",
    );
  }
}

/**
 * #4057: what an edit's after-commit refund came to. `refundDestination` is
 * the one answer the "Booking Modified" email names (`bookingModifiedRefundSentence`):
 * an organiser-card refund is `organiser_card` only when its debt says Stripe
 * made it, otherwise `organiser_card_pending`. #4070: an own-card refund is
 * `own` only when `ownCardRefundMade` says so, otherwise `own_card_pending`.
 * #5061 follow-up: `with_treasurer` when a Stripe dispute held the refund.
 */
export type BookingModificationRefundOutcome = {
  stripeRefundId: string | undefined;
  refundDestination: BookingModifiedRefundDestination;
};

export async function executeBookingModificationRefund({
  format,
  bookingId,
  result,
  door,
  failureMessage,
}: {
  format: ClubFormat;
  bookingId: string;
  result: BookingModificationPaymentContext;
  door: BookingModificationRefundDoor;
  failureMessage: string;
}): Promise<BookingModificationRefundOutcome> {
  // #5061 follow-up: never `own_card_pending` - nothing is on its way until the treasurer acts.
  if (result.refundHeldForDispute) return { stripeRefundId: undefined, refundDestination: "with_treasurer" };
  if (result.pendingRefundAmountCents <= 0 || !result.paymentId) {
    // #4057: an organiser child's refund that was not run here is still owed.
    return { stripeRefundId: undefined, refundDestination: result.organiserChildRefund ? "organiser_card_pending" : "own" };
  }

  // #3653: an organiser-settled child's edit wrote its refund debt before it
  // committed (`reserveOrganiserChildModificationRefund`). Run THAT row now; the
  // child has no transaction of its own for the path below to refund. A row
  // that is missing is logged, never replaced by the ordinary path, which would
  // find nothing to refund and close its own recovery as done.
  // #4057: made only once the debt's own status, re-read after the run and
  // outside any transaction, says so (`runOrganiserChildRefundDebtNow`).
  if (result.organiserChildRefund) {
    // #4057: the edit has committed, so a failed read is logged, not thrown, and the debt stays owed.
    const debt = await prisma.paymentRecoveryOperation
      .findUnique({
        where: { idempotencyKey: buildOrganiserChildModificationRefundKey(result.bookingModificationId) },
        select: { id: true },
      })
      .catch((err: unknown) => {
        logger.error({ err, bookingId }, "Could not read the organiser child refund debt after the edit committed (#4057)");
        return undefined;
      });
    if (debt === null) logger.error({ bookingId }, "Organiser child refund debt missing after the edit committed (#3653)");
    const made = debt ? await runOrganiserChildRefundDebtNow(debt.id, format) : false;
    return { stripeRefundId: undefined, refundDestination: made ? "organiser_card" : "organiser_card_pending" };
  }

  if (!result.ownCardRefund) {
    // #5212: no door reaches this - the reserve writes the debt or rolls the
    // edit back. Kept so a caller that skipped the reserve never has Stripe
    // asked for a refund no debt row stands behind.
    logger.error(
      { bookingId, amountCents: result.pendingRefundAmountCents },
      "No card refund debt was reserved for this edit, so Stripe was not asked (#4992, #5212)",
    );
    return { stripeRefundId: undefined, refundDestination: "own_card_pending" };
  }
  const plan = result.ownCardRefund.plan;
  if (!plan) {
    logger[result.ownCardRefund.waitsOnOwedCash ? "warn" : "error"]({ bookingId, amountCents: result.pendingRefundAmountCents }, failureMessage);
    return { stripeRefundId: undefined, refundDestination: "own_card_pending" };
  }
  const stripeKeyPrefix = buildBookingModificationRefundStripeKeyPrefix(door, bookingId, result.bookingModificationId);
  const paymentId = result.paymentId;
  let attempt: RefundAttempt;
  try {
    attempt = await refundPaymentTransactions({
      format,
      paymentId,
      amountCents: result.pendingRefundAmountCents,
      allocation: plan,
      metadata: buildBookingModificationRefundMetadata(bookingId, bookingModificationRefundReasonForKeyPrefix(stripeKeyPrefix)),
      idempotencyKeyPrefix: stripeKeyPrefix,
      obligation: { scope: "modification", id: result.bookingModificationId },
    });
  } catch (err) {
    attempt = { error: err };
  }
  // ALP-1006 (`INV-SSOT`): the one settle every pre-persisted door shares - closed on the plan sent with each slice
  // marked with its refund, kept owed on a refusal, and on a throw the made slices marked and the error recorded.
  const settled = await settlePrePersistedCardRefundRow({
    door: "booking-modification", bookingId, rowKeyOf: result.bookingModificationId, plan, attempt, format,
    amountCents: result.pendingRefundAmountCents, context: { paymentId, bookingModificationId: result.bookingModificationId },
    closeRow: markBookingModificationRefundRecoverySucceeded,
  });
  // `own` only when Stripe's answer says it was made (`ownCardRefundMade`), whatever became of the row's close.
  if ("refunds" in attempt && ownCardRefundMade(attempt.refunds)) return { stripeRefundId: attempt.refunds[0]?.refundId, refundDestination: "own" };
  // A throw or a refusal is the door's failure; no answer at all is the settle's to log (it leaves the row open).
  const err = inlineCardRefundFailure(attempt, settled);
  if (err) logger.error({ err, bookingId, amountCents: result.pendingRefundAmountCents }, failureMessage);
  return { stripeRefundId: undefined, refundDestination: "own_card_pending" };
}

/** What a door's after-commit mint of its additional ask came to. */
export type ModificationAdditionalAskMint = {
  /** Offered only while the minted ask is still live (#3954 round 7). */
  additionalPaymentClientSecret: string | undefined;
  /** Returned even when retired, for the edit's Xero leg (round 8). */
  additionalPaymentIntentId: string | undefined;
  /**
   * #3954 round 9: minted, but a reduction retired it before it was offered -
   * the same liveness that withholds the secret. Nothing is owed on it. Final
   * review: also a re-issue a later reduction netted off before the door
   * minted it (`reissueNotMinted`).
   */
  additionalAskRetired: boolean;
};

const NOTHING_MINTED: ModificationAdditionalAskMint = {
  additionalPaymentClientSecret: undefined,
  additionalPaymentIntentId: undefined,
  additionalAskRetired: false,
};

/** Retired, nothing owed or offered: a netted-off re-issue (#3954), or a booking ended since its edit (#4316). */
const ASK_RETIRED_UNMINTED: ModificationAdditionalAskMint = { ...NOTHING_MINTED, additionalAskRetired: true };

/**
 * #3954 final review: what a door that did not mint its re-issue reports. A
 * later reduction that netted the waiting re-issue off retired it - that
 * reduction's own message told the member - so it is not named as due. A
 * runner that claimed it, or a later increase that folded it in, still asks
 * for that money, so it stays named.
 */
function reissueNotMinted(
  recovery: Pick<ReissuedAskRecovery, "status" | "lastError"> | null,
): ModificationAdditionalAskMint {
  return askClosedUnminted(recovery) === "netted" ? ASK_RETIRED_UNMINTED : NOTHING_MINTED;
}

function mintedAsk(pi: { id: string; client_secret: string | null }, live: boolean): ModificationAdditionalAskMint {
  return {
    additionalPaymentClientSecret: live ? (pi.client_secret ?? undefined) : undefined,
    additionalPaymentIntentId: pi.id,
    additionalAskRetired: !live,
  };
}

/**
 * Mint the additional PaymentIntent that collects a booking edit's price
 * increase, and write the PENDING `ADDITIONAL` PaymentTransaction the club's
 * whole additional-payment machinery keys off - the chase reminders, the resend
 * service, the member's /pay link and the Xero supplementary invoice's
 * wait-for-payment.
 *
 * #3170 RE-ENTERS THIS RATHER THAN ADDING A COLLECTION PATH. A completed
 * `EDIT_FINANCIAL_REVIEW` task whose officer decided the MEMBER owes the club
 * comes through here, so a review charge and an ordinary price increase are the
 * same instrument, chased by the same cron and reconciled the same way. The epic
 * forbids a fourth settlement mechanism, and this is the third's charging half.
 *
 * IT PASSES EDIT-SCOPED KEYS, NOT TASK-SCOPED ONES, and an earlier draft of this
 * docblock said the opposite. The owner's 30 Aug 2026 decision is that one
 * booking edit raises ONE request, so both of a review's two tasks contribute
 * shares to a single ask anchored to the `BookingModification`. Task-scoping
 * these keys would mint a second intent for the second share, and minting queues
 * every other outstanding additional on that payment for cancellation - which is
 * how $230 of debt became a $30 ask. `payment-recovery-keys.ts` holds the full
 * reasoning and both builders.
 *
 * IT TAKES AN `AdditionalAsk`, NOT A NUMBER (#3371). Because minting retires
 * every other live ADDITIONAL intent on the payment, the figure has to include
 * their unpaid balance AND say how much of itself that balance is - this row is
 * the only place that fact survives, since the intents it came from are about to
 * be cancelled. Pairing the two in one value that only
 * `@/lib/additional-payment-ask` can build is what stops a future caller doing
 * one and not the other. `INV-PAY-098` is the rule.
 *
 * IT ASKS NOTHING OF A BOOKING THAT HAS ENDED (#4316, `INV-ADDPAY-044`): it
 * re-reads the booking before the provider call and after its row write, and
 * retires what a cancel committing in between could not see.
 *
 * THE CALLER READS THE RESULT, and must. This function swallows a provider
 * failure by design - the ordinary edit path has to return the member's saved
 * change, and the recovery row it writes is the retry. A caller for whom
 * "minted nothing" is not an acceptable outcome (the review charge's recovery
 * replay is the one such caller) has to test `additionalPaymentIntentId` rather
 * than wait for an exception that never comes.
 */
export async function createModificationAdditionalPaymentIntent(
  params: Parameters<typeof mintModificationAdditionalAsk>[0],
): Promise<ModificationAdditionalAskMint> {
  try {
    return await mintModificationAdditionalAsk(params);
  } finally {
    // #4693 (`INV-PAY-120`): a waiting ask's recovery this edit netted off or folded in is swept
    // for intents an earlier attempt minted and never wrote - AFTER the mint (review of PR #4698),
    // so its bounded Stripe reads never hold the member's own ask past the re-issue's grace.
    await sweepAskRecoveriesClosedByEdit({ bookingId: params.bookingId, bookingModificationId: params.result.bookingModificationId });
  }
}

async function mintModificationAdditionalAsk(
  params: {
    bookingId: string;
    result: BookingModificationPaymentContext;
    failureMessage: string;
    /** The club's format (#3565), resolved before any transaction by the caller. */
    format: ClubFormat;
  } & (
    | {
        /**
         * #4036 review: an ordinary edit's door. Its Stripe key and its reason
         * are both derived from it here (`ordinaryAskDoorRequest`), so a key and
         * a reason from different doors cannot be written.
         */
        door: OrdinaryAskDoor;
        reviewCharge?: never;
      }
    | {
        door?: never;
        /**
         * #3170: a review charge's request, its key and reason built by its
         * own sync. `recoveryIdempotencyKey` is the dedup key for the durable
         * retry: `buildEditFinancialReviewAdditionalIntentRecoveryIdempotencyKey`,
         * EDIT-scoped - a different namespace from the ordinary edit's key over
         * the same `BookingModification`, so the two paths' debts stay separate
         * rows, but deliberately the SAME row for both review tasks of one edit,
         * because they are two shares of one debt. The ordinary doors use the
         * modification-scoped default, one per modification by construction.
         */
        reviewCharge: { reason: string; idempotencyKey: string; recoveryIdempotencyKey: string };
      }
  ),
): Promise<ModificationAdditionalAskMint> {
  const { bookingId, result, failureMessage, format } = params;
  const recoveryIdempotencyKey = params.reviewCharge?.recoveryIdempotencyKey;
  const { reason, idempotencyKey } = params.reviewCharge
    ? params.reviewCharge
    : ordinaryAskDoorRequest(params.door, bookingId, result.bookingModificationId);
  // #3954: the asks this edit's reduction retired are cancelled at Stripe
  // first, whether or not it owes a smaller one: their rows were retired, and
  // their cancellations queued, inside the edit's transaction.
  await cancelRetiredAdditionalAsksNow({
    format,
    bookingId,
    retired: result.retiredAdditionalAsks,
  });

  // #3954: a re-issued ask was already asked of this card, so a credit-paid
  // ($0) booking whose reduction captured nothing still mints it. #4052: the
  // member's email names the method by this same test.
  if (!asksMemberCard(result) || !result.paymentId) return NOTHING_MINTED;

  // #4316: a booking ended since the edit committed is asked nothing, and owes nothing.
  if (await bookingEndedBeforeAskMint(bookingId, result.bookingModificationId)) return ASK_RETIRED_UNMINTED;

  // #3954, #4744: a re-issue, or an increase that folded a waiting retry, wrote
  // its recovery in the edit's transaction. This mint runs under that row's
  // Stripe key and completes it — unless a later edit or the runner moved it.
  // An ordinary increase wrote no such row; looking one up would ask the store
  // for a recovery that does not exist and is not this mint's to complete.
  const wroteDoorRecovery =
    result.additionalAsk.reissuesUnpaidAsk || result.additionalAsk.completesFoldedRecovery;
  const doorRecovery =
    params.reviewCharge || !wroteDoorRecovery
      ? null
      : await readReissuedAskRecovery(result.bookingModificationId);
  if (doorRecovery && doorRecovery.status !== PaymentRecoveryOperationStatus.PENDING) {
    logger.info(
      { bookingId, bookingModificationId: result.bookingModificationId, operationId: doorRecovery.id, status: doorRecovery.status },
      "An additional ask's recovery has moved on since the edit committed; the door's mint leaves it to whoever moved it (#3954, #4744)",
    );
    return reissueNotMinted(doorRecovery);
  }
  const stripeIdempotencyKey = doorRecovery?.paymentIntentId ?? idempotencyKey;

  // Durable retry (#1096): a price increase with no instrument to collect it
  // must never be lost. One spelling for both ways a mint can fail below.
  const paymentId = result.paymentId;
  const keepTheDebt = () =>
    enqueueAdditionalPaymentIntentRecovery({
      bookingId,
      paymentId,
      idempotencyKey:
        recoveryIdempotencyKey ??
        buildAdditionalIntentRecoveryIdempotencyKey(result.bookingModificationId),
      amountCents: result.additionalAsk.amountCents,
      stripeIdempotencyKey,
      // #3181: the EDIT's answer, frozen here because this is the last moment it
      // is known. The replay reads it back rather than re-deriving one.
      hadIssuedXeroInvoice: result.hasIssuedXeroInvoice,
    }).catch((enqueueErr) =>
      logger.error({ err: enqueueErr, bookingId }, "Failed to enqueue additional PaymentIntent recovery"),
    );

  // #3567: refused before the customer lookup and the mint, but the DEBT is kept
  // (re-review): the recovery row is written, and the recovery runner leaves it
  // unclaimed until an administrator sets a currency cards can be charged in.
  const chargeRefusal = chargeCurrencyRefusal(format);
  if (chargeRefusal) {
    logger.error({ bookingId, currencyCode: chargeRefusal.currencyCode }, `${failureMessage}: ${chargeRefusal.message}`);
    await keepTheDebt();
    return NOTHING_MINTED;
  }

  try {
    if (doorRecovery) {
      // #3954, #4744: one request, written only while the recovery is still the
      // state this mint read (`mintAskUnderItsDoorRecovery`).
      const minted = await mintAskUnderItsDoorRecovery({
        format,
        bookingId,
        paymentId,
        bookingModificationId: result.bookingModificationId,
        hasIssuedXeroInvoice: result.hasIssuedXeroInvoice,
        recovery: doorRecovery,
        ask: result.additionalAsk,
        reason,
      });
      if (minted.outcome === "retired") return ASK_RETIRED_UNMINTED;
      if (minted.outcome === "left") return reissueNotMinted(minted.recovery);
      return mintedAsk({ id: minted.intentId, client_secret: minted.clientSecret }, minted.live);
    }

    let customerId: string | undefined;
    let pi: Awaited<ReturnType<typeof createPaymentIntent>>;
    if (recoveryIdempotencyKey) {
      // #3170: a review charge's request. Its replay re-enters this function
      // (`syncEditFinancialReviewChargeRequest`), so both of its minters send
      // this same request.
      customerId = result.paymentCustomerId ?? undefined;
      if (!customerId) {
        const customer = await findOrCreateCustomer({
          email: result.memberEmail,
          name: result.memberName,
          memberId: result.memberId,
        });
        customerId = customer.id;
      }
      pi = await createPaymentIntent({
        format,
        amountCents: result.additionalAsk.amountCents,
        customerId,
        metadata: {
          bookingId,
          type: ADDITIONAL_ASK_INTENT_TYPE,
          reason,
        },
        idempotencyKey: stripeIdempotencyKey,
      });
    } else {
      // #4036: an ordinary increase's request is the one its recovery replays
      // (`planOrdinaryAskMint`) - the same key, amount, metadata and reason, and
      // the customer resolved exactly as the runner resolves it
      // (`resolveAskCustomerId`, the organisation included) - so a lost reply's
      // replay is answered with this intent, never an `idempotency_error`. The
      // stored customer is that rule's first answer, and this edit has just
      // read it; the owner is read only when there is none.
      customerId =
        result.paymentCustomerId ?? (await resolveAskCustomerId(await readAskMintPayment(paymentId)));
      ({ intent: pi } = await mintOrdinaryAskIntent({
        format,
        plan: planOrdinaryAskMint({
          bookingId,
          bookingModificationId: result.bookingModificationId,
          stripeKey: stripeIdempotencyKey,
          frozenAmountCents: result.additionalAsk.amountCents,
          amountCents: result.additionalAsk.amountCents,
        }),
        customerId,
        recovery: null,
      }));
    }

    // THE NEW INTENT'S OWN ROW IS WRITTEN FIRST, AND THE ORDER IS LOAD-BEARING
    // (#3340 fix round). Cancelling a superseded intent reconciles the payment
    // aggregates - both terminal branches of the cancel processor call
    // `reconcilePaymentAggregates` - and that reconcile mirrors the LATEST
    // ADDITIONAL transaction into `Payment.additionalAmountCents` and
    // `additionalPaymentIntentId`. Run with the cancel first, the latest
    // ADDITIONAL row is still the one being retired, so the reconcile writes the
    // OLD, smaller ask back over the payment and points it at an intent that has
    // just been cancelled. The line below normally corrects that a moment later;
    // a process death in between does not, and leaves a booking whose price has
    // risen reading the superseded figure with no live instrument behind it.
    //
    // Writing the row first cannot select itself for cancellation: the
    // `findMany` in `queueSupersededAdditionalIntentCancellationRows` excludes
    // `newPaymentIntentId` explicitly. The cost is one database upsert of
    // latency before the old secret dies, which is far inside the window the
    // synchronous cancel exists to close.
    const queued = await withAdditionalAskQueueTransaction(paymentId, result.additionalAsk, async (store) => {
      await upsertPaymentIntentTransaction({
        paymentId,
        kind: PaymentTransactionKind.ADDITIONAL,
        paymentIntentId: pi.id,
        amountCents: result.additionalAsk.amountCents,
        // #3371: the row records what this ask absorbed from the intents the
        // cancel below is about to retire. Written in the SAME upsert as the
        // amount, from the same value, so the two cannot be sized from different
        // inputs and the provenance cannot be forgotten. Once those rows are
        // cancelled it is not recoverable from anything.
        carriedAskCents: result.additionalAsk.carriedCents,
        status: PaymentStatus.PENDING,
        reason,
        stripeCustomerId: customerId,
        store,
        // #3954 round 7: the edit's own invoice answer, on the row it asks with,
        // so a later reduction knows which invoice billed this money. Round 8:
        // and the edit itself, so a reduction that retires the row names it.
        // A member's price ask only: a review charge is never set against.
        ...(result.hasIssuedXeroInvoice !== null ? { hadIssuedXeroInvoice: result.hasIssuedXeroInvoice } : {}),
        ...(recoveryIdempotencyKey ? {} : { bookingModificationId: result.bookingModificationId }),
      });
      return queueSupersededAdditionalIntentCancellationRows({
        bookingId, paymentId, newPaymentIntentId: pi.id, store,
      });
    });
    await cancelSupersededAdditionalIntentsNow({
      format, bookingId, paymentId, queued, newPaymentIntentId: pi.id,
    });

    // #4316: a cancel that committed while this minted could not see it.
    if (await retireAskOnEndedBooking({ format, bookingId, paymentId, paymentIntentId: pi.id })) return ASK_RETIRED_UNMINTED;

    // #3954 round 6: the re-issues this increase folded in are asked for on
    // this intent now, so their own invoices wait on it. An ordinary edit's ask
    // only: a review charge folds nothing.
    // Round 7: only while this intent is still live - a reduction may have
    // retired it during the cancels above, and then no secret is offered.
    // Round 8: but its id still goes back to the edit's Xero leg, which parks
    // the increase's own invoice on it (retired with the intent) rather than
    // raising it unpaid; the reduction named this edit when it retired the row.
    const live = recoveryIdempotencyKey
      ? true
      : await queueFoldedAskInvoices({
          bookingId,
          increaseModificationId: result.bookingModificationId,
          paymentIntentId: pi.id,
        });

    return mintedAsk(pi, live);
  } catch (piErr) {
    logger.error({ err: piErr, bookingId }, failureMessage);
    // The recovery cron re-creates the intent with this same modification-scoped
    // Stripe idempotency key, so route retry and cron retry never double-mint.
    await keepTheDebt();
    return NOTHING_MINTED;
  }
}

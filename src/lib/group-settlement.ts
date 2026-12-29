/**
 * Group bookings — ORGANISER_PAYS settlement collection.
 *
 * The organiser of an ORGANISER_PAYS group settles every joiner's child booking
 * as one combined bill. Each child booking was created PAYMENT_PENDING and
 * flagged `organiserSettled`, so the joiner is never billed and cannot pay it.
 *
 * Settlement reuses the existing pay-on-account semantics (issue #709):
 *
 *   1. When the organiser starts a settlement, the children are committed to
 *      CONFIRMED under the same advisory lock as every other creation path. A
 *      CONFIRMED booking holds capacity, so the beds are reserved the moment the
 *      organiser commits to pay — exactly like a school group's emailed invoice.
 *      The capacity claim is all-or-nothing: if any child no longer fits, no
 *      child is committed and no money is taken, and the organiser is told who
 *      could not be placed so they can remove them and retry.
 *   2. A single Stripe PaymentIntent for the combined total is created and
 *      recorded on GroupBookingSettlement.
 *   3. On `payment_intent.succeeded` (webhook, type=group_settlement) the
 *      children flip CONFIRMED -> PAID exactly once. Because the beds were
 *      already held at CONFIRMED there is no second capacity race and no refund
 *      path: the combined charge simply settles bookings whose beds are secured.
 *
 * Conventions match group-booking.ts: integer cents, NZ date-only booking dates,
 * Stripe/Xero calls run outside the database transaction.
 */
import {
  BookingEventType,
  BookingStatus,
  GroupBookingPaymentMode,
  GroupBookingStatus,
  PaymentSource,
  PaymentStatus,
  type GroupBookingSettlement,
} from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { openReviewBlocksNewPayment } from "@/lib/booking-review";
import { prisma } from "@/lib/prisma";
import { clubToday, dateOnlyInstantOf, type CalendarDate } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { GROUP_SETTLEMENT_INTENT_TYPE } from "@/lib/stripe-app-intent-metadata";
import { receiptCaptureTime } from "@/lib/stripe-capture-date";
import {
  cancelPaymentIntentIfCancellable,
  createPaymentIntent,
  findOrCreateCustomer,
} from "@/lib/stripe";
import { acquireLodgeCapacityLock, checkCapacityForGuestRanges } from "@/lib/capacity";
import { getCapacityFullNights } from "@/lib/capacity-full-nights";
import { bookingHasCapacityOverride } from "@/lib/booking-status";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { enqueueOwnHostingCoverageReevaluation } from "@/lib/adult-member-hosting-review";
import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";
import { recordBookingEvent } from "@/lib/booking-events";
import { postGroupSettlementLedgerLines } from "@/lib/booking-ledger-group-settlement-sync";
import { resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import {
  enqueueXeroBookingInvoiceOperation,
  kickQueuedXeroOutboxOperationsIfConnected,
} from "@/lib/xero-operation-outbox";
import { enqueueXeroGroupSettlementInvoiceOperation } from "@/lib/xero-group-settlement-invoice-outbox";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";
import {
  checkInternetBankingLeadTime,
  loadInternetBankingPaymentSettings,
} from "@/lib/internet-banking-settings";
import {
  buildGroupSettlementPaymentReference,
  type BookingPaymentMethod,
} from "@/lib/booking-payment-methods";
import { GroupBookingError, normaliseJoinCode } from "@/lib/group-booking";
import {
  sendGroupJoinSettledEmail,
  sendGroupSettlementReceiptEmail,
} from "@/lib/email";
import logger from "@/lib/logger";
import {
  groupSettlementChildWorthCents,
  groupSettlementTotalCents,
  isGroupSettlementBoundToInvoice,
} from "@/lib/group-settlement-invoice-binding";
import { abandonGroupSettlementInvoiceInTx } from "@/lib/xero-group-settlement-void-outbox";
import { clubTodayForStartedStay } from "@/lib/club-today-for-started-stay";
import {
  alertStartedStayJoinersOnce,
  NO_PAYER_SWITCH,
  notifyJoinersReleasedToMemberPays,
  releaseUnpaidJoinersToMemberPaysInTx,
  type JoinerPayerSwitch,
} from "@/lib/group-late-joiner";
import {
  changesBoundInvoice,
  clearBoundInvoiceForReplacement,
  refuseChangeToBoundSettlement,
  type ClearedReplacement,
} from "@/lib/group-settlement-invoice-replacement";
import { clubFormatValues } from "@/lib/club-format-server";
import { BELOW_STRIPE_MINIMUM_CODE, BELOW_STRIPE_MINIMUM_MEMBER_MESSAGE, BelowStripeMinimumError, chargeCurrencyRefusal, localChargeRefusal, UNSUPPORTED_CHARGE_CURRENCY_MEMBER_MESSAGE } from "@/lib/stripe-charge-currency";
import { organiserHasPaidSettlement } from "@/lib/group-organiser-paid";
import {
  cardPaymentSettledBeforeInvoice,
  groupPaidBeforeCardAttach,
  mayHandBackOutstandingPayment,
  readSettlementCardIntent,
  readSettlementCardIntentBeforeInvoice,
  recordPaymentHandedBack,
  refuseClaimBesideUnreadPayment,
  refuseSettleForChangedTotal,
  reusableCardIntent,
  settlementAttempt,
  settlementCaptureHandedBack,
  settlementHasRefundHistory,
} from "@/lib/group-settlement-card-payment";
import type { ClubFormat } from "@/lib/club-format";
import { releaseFailedSettleClaim } from "@/lib/group-settlement-release";
import {
  CHILD_FEE_SELECT,
  SETTLEABLE_CHILD_STATUSES,
  loadConfirmedChildren,
  loadSettleableChildren,
  type SettleableChild,
  organiserBookingPaidByIntent,
} from "@/lib/group-settlement-children";

type GroupSettlementOutcome =
  | "ready"
  | "invoice_sent"
  | "already_settled"
  | "nothing_to_settle"
  // A succeeded intent could not be applied (#1883): the settle route surfaces
  // the real apply outcome instead of masking it as "already_settled".
  | "refunded"
  | "cancelled"
  | "amount_mismatch"
  | "not_found";

export interface GroupSettlementIntentResult {
  outcome: GroupSettlementOutcome;
  /** Combined total for the organiser-settled children, in cents. */
  amountCents: number;
  /** Number of child bookings covered by this settlement. */
  childCount: number;
  /** Present when outcome === "ready": pass to Stripe Elements. */
  clientSecret?: string | null;
  paymentIntentId?: string;
  /**
   * Present when outcome === "invoice_sent": the bank-transfer reference shown
   * to the organiser for the combined Internet Banking invoice.
   */
  reference?: string;
}

/** The settlement fields the binding and card-payment rules read, re-read under `lock(1)`. */
const SETTLEMENT_BINDING_SELECT = {
  id: true,
  source: true,
  status: true,
  amountCents: true,
  xeroInvoiceId: true,
  stripePaymentIntentId: true,
  updatedAt: true,
} as const;

/** Load the group with the fields settlement needs, asserting organiser ownership. */
async function requireOrganiserPaysGroup(rawCode: string, sessionUserId: string) {
  const code = normaliseJoinCode(rawCode);
  const group = code
    ? await prisma.groupBooking.findUnique({
        where: { joinCode: code },
        select: {
          id: true,
          organiserMemberId: true,
          organiserBookingId: true,
          paymentMode: true,
          status: true,
          organiserMember: {
            select: { id: true, email: true, firstName: true, lastName: true },
          },
          organiserBooking: {
            select: { checkIn: true },
          },
          settlement: true,
        },
      })
    : null;

  if (!group) {
    throw new GroupBookingError("Group booking not found", 404);
  }
  if (group.organiserMemberId !== sessionUserId) {
    throw new GroupBookingError("This is not your group booking", 403);
  }
  if (group.paymentMode !== GroupBookingPaymentMode.ORGANISER_PAYS) {
    throw new GroupBookingError(
      "This group is each-pays-own; joiners settle their own bookings",
      409
    );
  }
  if (group.status === GroupBookingStatus.CANCELLED) {
    throw new GroupBookingError("This group booking has been cancelled", 409);
  }
  return group;
}

function refuseBelowCardMinimum(format: ClubFormat, amountCents: number): void {
  if (localChargeRefusal(format, amountCents) instanceof BelowStripeMinimumError) {
    throw new GroupBookingError(BELOW_STRIPE_MINIMUM_MEMBER_MESSAGE, 409, { code: BELOW_STRIPE_MINIMUM_CODE });
  }
}

/**
 * Captured money is reconciled, never charged or invoiced again. The apply path
 * revalidates the capture, settlement, children and total under its own lock,
 * and its real answer is reported: a capture that settled nothing is never
 * called settled (#1883), and the webhook safety net owns refunding it. The count
 * is of the joiners this settled, never of one it left to pay for themselves.
 */
async function reconcileCapturedSettlementIntent(
  intent: Parameters<typeof applyGroupSettlementSucceeded>[0],
  amountCents: number,
  format: ClubFormat
): Promise<GroupSettlementIntentResult> {
  const { outcome, settledBookingIds } = await applyGroupSettlementSucceeded(intent, format);
  return outcome === "settled"
    ? { outcome: "already_settled", amountCents, childCount: settledBookingIds.length }
    : { outcome, amountCents, childCount: 0 };
}

/**
 * Start (or resume) an organiser settlement: commit the children to CONFIRMED
 * (capacity held) and return a Stripe client secret for the combined total.
 *
 * Idempotent: a child already CONFIRMED from a prior attempt is reused, and an
 * outstanding PaymentIntent for the same total is returned rather than charged
 * twice.
 */
export async function createGroupSettlementIntent(
  rawCode: string,
  sessionUserId: string,
  paymentMethod: BookingPaymentMethod = "stripe"
): Promise<GroupSettlementIntentResult> {
  // The club's format (#3565), resolved once, before any transaction or
  // lock below — never per amount and never inside a transaction.
  const format = await clubFormatValues();
  const group = await requireOrganiserPaysGroup(rawCode, sessionUserId);

  // `organiserHasPaidSettlement`: SUCCEEDED, or PARTIALLY_REFUNDED. Since #3653
  // a live group's settlement reads PARTIALLY_REFUNDED once a joiner's
  // reduction is refunded out of it, and the group is still paid for: minting
  // past it would overwrite the combined payment every child's refund comes
  // out of. A fully REFUNDED settlement still owes, and is re-minted below
  // (#1883, #3672 review).
  if (group.settlement && organiserHasPaidSettlement(group.settlement)) {
    return {
      outcome: "already_settled",
      amountCents: group.settlement.amountCents,
      childCount: 0,
    };
  }

  const children = await loadSettleableChildren(group.organiserBookingId);
  if (children.length === 0) {
    return { outcome: "nothing_to_settle", amountCents: 0, childCount: 0 };
  }

  // Internet Banking: raise one combined Xero invoice to the organiser instead
  // of charging a card. Reconciliation flips the children to PAID on payment.
  if (paymentMethod === "internet_banking") {
    // ALP-1108: the card payment the invoice would replace is read first. One
    // that succeeded is reconciled whatever the total now is: the money is
    // taken, so it settles the bill it paid or is refunded, and never sits
    // beside an invoice.
    const cardIntent = await readSettlementCardIntentBeforeInvoice(group.settlement);
    if (group.settlement && cardIntent?.status === "succeeded") {
      return reconcileCapturedSettlementIntent(
        cardIntent,
        group.settlement.amountCents,
        format,
      );
    }
    return createGroupSettlementInvoice(
      group.id,
      group.organiserBooking.checkIn,
      children,
      group.settlement,
      format,
    );
  }

  // #3642: a card attempt on a settlement bound to its emailed invoice is
  // refused before any bed is claimed or intent minted. Re-checked under the
  // lock in the commit and attach transactions below.
  refuseChangeToBoundSettlement(group.settlement, { method: "stripe" });

  // #3567: a card settlement is refused here (Internet Banking, above, charges no
  // card) — before the children are committed to CONFIRMED or a customer exists.
  if (chargeCurrencyRefusal(format)) throw new GroupBookingError(UNSUPPORTED_CHARGE_CURRENCY_MEMBER_MESSAGE, 409);

  const preLockAmountCents = groupSettlementTotalCents(children);

  // #3635: any existing organiser intent is read before anything else, whatever
  // the totals or its currency, so one Stripe is still processing refuses the
  // attempt before any bed is claimed, any lock taken or any intent minted. A
  // settlement with refund history is the exception: its intent is the one
  // captured and refunded, which is never `processing`, and it is never read
  // (#1883).
  const existingIntent = await readSettlementCardIntent(group.settlement);

  // Captured money is reconciled before attempting a new capacity claim, whatever
  // the total now is (ALP-1113): no second card payment is started beside it.
  if (group.settlement && existingIntent?.status === "succeeded") {
    return reconcileCapturedSettlementIntent(
      existingIntent,
      group.settlement.amountCents,
      format,
    );
  }

  // #101: below the card minimum, refused before any child is committed to CONFIRMED.
  refuseBelowCardMinimum(format, preLockAmountCents);

  const outstandingPayment = reusableCardIntent(existingIntent, format);
  // Lock, re-read and claim before deriving provider amount. Repricing writers
  // share lock(1), so this returned snapshot is authoritative for this attempt.
  const claim = await commitChildrenToConfirmed(group.id, children, {
    method: "stripe",
    format,
    settlementRead: group.settlement,
    outstandingPayment,
  });
  if (claim.paidCents !== null) {
    return { outcome: "already_settled", amountCents: claim.paidCents, childCount: 0 };
  }
  try {
    if (claim.hostingCoverageQueued) await settleHostingCoverageAfterCommit({ limit: 25 });
    return await startCardPaymentForClaim({ group, claim, outstandingPayment, format });
  } catch (err) {
    // ALP-1126: no payment was started for the beds this press claimed.
    await releaseFailedSettleClaim({
      groupBookingId: group.id,
      claimedIds: claim.claimedIds,
      settlementAtClaim: claim.settlement,
      format,
    });
    throw err;
  }
}

/**
 * A card settle whose joiners' beds are claimed: hand back the outstanding
 * payment, or start a new one and record it. Whatever this throws, the caller
 * gives the claim back, unless the settlement is on a payment for it by then.
 */
async function startCardPaymentForClaim({
  group,
  claim,
  outstandingPayment,
  format,
}: {
  group: Awaited<ReturnType<typeof requireOrganiserPaysGroup>>;
  claim: ChildrenClaim;
  outstandingPayment: ReturnType<typeof reusableCardIntent>;
  format: ClubFormat;
}): Promise<GroupSettlementIntentResult> {
  const { children: committedChildren } = claim;
  const amountCents = groupSettlementTotalCents(committedChildren);
  if (amountCents <= 0) {
    return { outcome: "nothing_to_settle", amountCents: 0, childCount: 0 };
  }

  // Reuse an outstanding intent for the same total before creating a new one,
  // mirroring the single-booking create-payment-intent route. A settlement with
  // refund history is never reused (#1883, mirroring #1765): it reads as no
  // payment, so a FRESH intent is minted under a key of its own.
  if (outstandingPayment && mayHandBackOutstandingPayment(claim, group.settlement, amountCents)) {
    return {
      outcome: "ready",
      amountCents,
      childCount: committedChildren.length,
      ...outstandingPayment,
    };
  }

  const customer = await findOrCreateCustomer({
    email: group.organiserMember.email,
    name: `${group.organiserMember.firstName} ${group.organiserMember.lastName}`,
    memberId: group.organiserMember.id,
  });

  const paymentIntent = await createPaymentIntent({
    format,
    amountCents,
    customerId: customer.id,
    metadata: {
      type: GROUP_SETTLEMENT_INTENT_TYPE,
      groupBookingId: group.id,
      organiserMemberId: group.organiserMemberId,
    },
    // Discriminated by the attempt being superseded, not amount alone.
    idempotencyKey: `groupsettle_${group.id}_${amountCents}_${settlementAttempt(group.settlement)}`,
  });

  const attached = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const currentGroup = await tx.groupBooking.findUnique({
      where: { id: group.id },
      select: { status: true },
    });
    if (!currentGroup || currentGroup.status === GroupBookingStatus.CANCELLED) {
      return { attached: false as const, refusal: null, paidCents: null };
    }
    // #3642: an Internet Banking invoice may have been bound while this intent
    // was being minted. Refuse; the fresh intent was never handed out, so it is
    // cancelled below exactly like the cancellation fence. A settlement that
    // still points at an invoice it is no longer bound to (one the reaper
    // released before this change shipped) has that invoice retired here,
    // before the card takes over.
    const current = await tx.groupBookingSettlement.findUnique({
      where: { groupBookingId: group.id },
      select: SETTLEMENT_BINDING_SELECT,
    });
    // ALP-1113: likewise a payment applied, or another attached, meanwhile.
    try {
      refuseChangeToBoundSettlement(current, { method: "stripe" });
      if (groupPaidBeforeCardAttach(current, group.settlement, paymentIntent.id)) {
        return { attached: false as const, refusal: null, paidCents: current!.amountCents };
      }
    } catch (refusal) {
      return { attached: false as const, refusal, paidCents: null };
    }
    if (current?.xeroInvoiceId) {
      await abandonGroupSettlementInvoiceInTx(tx, {
        settlementId: current.id,
        xeroInvoiceId: current.xeroInvoiceId,
      });
    }
    await tx.groupBookingSettlement.upsert({
      where: { groupBookingId: group.id },
      create: {
        groupBookingId: group.id,
        stripePaymentIntentId: paymentIntent.id,
        stripeCustomerId: customer.id,
        amountCents,
        status: PaymentStatus.PENDING,
      },
      update: {
        // #3642: a card settlement never keeps the Internet Banking source of
        // an attempt it replaced.
        source: PaymentSource.STRIPE,
        stripePaymentIntentId: paymentIntent.id,
        stripeCustomerId: customer.id,
        amountCents,
        status: PaymentStatus.PENDING,
      },
    });
    // ALP-1113: re-totalled as the apply will. Another window can add a joiner, or
    // one can leave, after this attempt's claim. The row is written even so: the
    // next press's key moves with it, so Stripe never replays this payment.
    const confirmed = await loadConfirmedChildren(tx, group.organiserBookingId);
    return {
      attached: true as const,
      totalChanged: groupSettlementTotalCents(confirmed) !== amountCents,
    };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  if (!attached.attached) {
    await cancelPaymentIntentIfCancellable(paymentIntent.id).catch((err) =>
      logger.error(
        { err, groupBookingId: group.id, paymentIntentId: paymentIntent.id },
        "Failed to cancel a group settlement intent fenced during creation"
      )
    );
    if (attached.paidCents !== null) {
      return { outcome: "already_settled", amountCents: attached.paidCents, childCount: 0 };
    }
    throw (
      attached.refusal ??
      new GroupBookingError("This group booking has been cancelled", 409)
    );
  }

  // The new intent supersedes any prior card attempt (e.g. the total changed).
  // Void the old intent so a retained client_secret in a stale tab can no
  // longer capture money that settles nothing.
  await cancelSupersededSettlementIntent(
    group.settlement?.stripePaymentIntentId ?? null,
    paymentIntent.id,
    group.id,
  );
  // Not cancelled: another press of this attempt may have been given it too, and
  // one that is paid is refunded by the webhook.
  if (attached.totalChanged) refuseSettleForChangedTotal();

  return {
    outcome: "ready",
    amountCents,
    childCount: committedChildren.length,
    clientSecret: paymentIntent.client_secret,
    paymentIntentId: paymentIntent.id,
  };
}

/**
 * Internet Banking settlement: hold the joiners' beds (all-or-nothing, like the
 * Stripe path) then enqueue one combined Xero invoice raised to the organiser.
 * No card is charged; the children stay CONFIRMED until Xero reports the invoice
 * paid, at which point `applyGroupSettlementSucceededFromInvoice` flips them PAID.
 *
 * The module is re-gated here so a server-side IB settlement is impossible when
 * the Internet Banking module is off, even if the UI gate were bypassed.
 */
async function createGroupSettlementInvoice(
  groupBookingId: string,
  checkIn: Date,
  children: SettleableChild[],
  preLockSettlement: {
    id: string;
    source: PaymentSource;
    status: PaymentStatus;
    amountCents: number;
    xeroInvoiceId: string | null;
    stripePaymentIntentId: string | null;
  } | null,
  format: ClubFormat
): Promise<GroupSettlementIntentResult> {
  const staleStripePaymentIntentId = preLockSettlement?.stripePaymentIntentId ?? null;
  const modules = await loadEffectiveModuleFlags();
  if (!modules.xeroIntegration || !modules.internetBankingPayments) {
    throw new GroupBookingError(
      "Internet Banking payments are not available.",
      400
    );
  }
  const internetBankingSettings = await loadInternetBankingPaymentSettings();
  const leadTime = checkInternetBankingLeadTime({
    checkIn,
    settings: internetBankingSettings,
    // #3123 — the club's PERSISTED zone, read here and OUTSIDE the settlement
    // transaction this function's caller opens. The runtime reader rather than
    // the `server-only` binding: this module is instrumentation-reachable
    // (`xero-inbound/invoice.ts` -> `invoice-paid-effects.ts` -> here).
    today: dateOnlyInstantOf(clubToday(await readClubTimeZoneOutsideRequest())),
  });
  if (!leadTime.allowed) {
    throw new GroupBookingError(
      leadTime.unavailableReason ??
        "Internet Banking is not available for this check-in date.",
      400,
      {
        code: "INTERNET_BANKING_CUTOFF",
        details: {
          minimumDaysBeforeCheckIn: leadTime.minimumDaysBeforeCheckIn,
          checkIn: leadTime.checkIn,
        },
      },
    );
  }

  // #3642: a settle that changes a bound settlement first reads its invoice in
  // Xero, outside every lock; only an invoice with no money on it is replaced.
  const replacement = await clearBoundInvoiceForReplacement(
    preLockSettlement,
    children,
    format
  );

  const {
    children: committedChildren,
    hostingCoverageQueued,
    claimedIds,
    settlement: settlementAtClaim,
    paidCents,
  } = await commitChildrenToConfirmed(groupBookingId, children, {
    method: "internet_banking",
    replacement,
    cardIntentRead: staleStripePaymentIntentId,
  });
  if (paidCents !== null) {
    return { outcome: "already_settled", amountCents: paidCents, childCount: 0 };
  }
  if (hostingCoverageQueued) {
    await settleHostingCoverageAfterCommit({ limit: 25 });
  }
  const claimedNewChild = claimedIds.length > 0;
  const amountCents = groupSettlementTotalCents(committedChildren);
  if (amountCents <= 0) {
    return { outcome: "nothing_to_settle", amountCents: 0, childCount: 0 };
  }

  const settled = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const currentGroup = await tx.groupBooking.findUnique({
      where: { id: groupBookingId },
      select: { status: true, organiserBookingId: true },
    });
    if (!currentGroup || currentGroup.status === GroupBookingStatus.CANCELLED) {
      throw new GroupBookingError("This group booking has been cancelled", 409);
    }
    // #3642 (`INV-PAY-105`): the commit transaction above already applied the
    // bound-invoice rule; this re-check closes the gap between the two
    // transactions.
    const current = await tx.groupBookingSettlement.findUnique({
      where: { groupBookingId },
      select: SETTLEMENT_BINDING_SELECT,
    });
    // ALP-1108: likewise for the card payment. One applied between the two
    // transactions has settled the group, and is never overwritten with an
    // invoice.
    if (cardPaymentSettledBeforeInvoice(current, staleStripePaymentIntentId)) {
      return { paidCents: current!.amountCents };
    }
    refuseChangeToBoundSettlement(
      current,
      { method: "internet_banking", amountCents, claimedNewChild, replacement },
      { afterClaim: true }
    );
    const bound = isGroupSettlementBoundToInvoice(current);
    const changed =
      bound && changesBoundInvoice(current!, { amountCents, claimedNewChild });
    // The same invoice, asked for again: nothing is re-sized, re-sent or
    // re-dated. The settlement row is left alone, so asking again does not
    // restart the reaper's clock; a failed CREATE is re-driven under its key.
    if (bound && !changed) {
      const queued = await enqueueXeroGroupSettlementInvoiceOperation(
        current!.id,
        { newAttempt: false, store: tx }
      );
      return { settlement: current!, queued };
    }
    // ALP-1126: a card press that failed can give back a joiner this attempt
    // found already claimed, and the invoice would bill a place nobody holds.
    const confirmed = await loadConfirmedChildren(tx, currentGroup.organiserBookingId);
    if (groupSettlementTotalCents(confirmed) !== amountCents) refuseSettleForChangedTotal();
    // Anything else asks for a NEW invoice: after a release, a card attempt,
    // or a change to the group. An invoice the settlement still points at is
    // retired first (its VOID queued, pointer cleared, link deactivated), so
    // the one raised for this total is never the old one re-linked, and a
    // create still running for it finds itself superseded.
    if (current?.xeroInvoiceId) {
      await abandonGroupSettlementInvoiceInTx(tx, {
        settlementId: current.id,
        xeroInvoiceId: current.xeroInvoiceId,
      });
    }
    const settlement = await tx.groupBookingSettlement.upsert({
      where: { groupBookingId },
      create: {
        groupBookingId,
        source: PaymentSource.INTERNET_BANKING,
        amountCents,
        status: PaymentStatus.PENDING,
      },
      update: {
        source: PaymentSource.INTERNET_BANKING,
        stripePaymentIntentId: null,
        amountCents,
        status: PaymentStatus.PENDING,
      },
    });
    const queued = await enqueueXeroGroupSettlementInvoiceOperation(
      settlement.id,
      { newAttempt: true, store: tx }
    );
    return { settlement, queued };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET).catch(async (err: unknown) => {
    // ALP-1126: no invoice was raised for the beds this attempt claimed.
    await releaseFailedSettleClaim({
      groupBookingId,
      claimedIds,
      settlementAtClaim,
      format,
    });
    throw err;
  });
  if (settled.paidCents !== undefined) {
    return { outcome: "already_settled", amountCents: settled.paidCents, childCount: 0 };
  }
  const { settlement, queued } = settled;

  // Void the dropped card intent in Stripe so a retained client_secret in a
  // stale tab can no longer capture money alongside the combined invoice.
  await cancelSupersededSettlementIntent(
    staleStripePaymentIntentId,
    null,
    groupBookingId,
  );

  // The outbox row was committed atomically with the settlement above. Only the
  // opportunistic worker kick is best-effort; the cron will drain the durable
  // row if this process stops or the kick fails.
  try {
    if (queued.queueOperationId) {
      await kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 });
    }
  } catch (xeroErr) {
    logger.error(
      { err: xeroErr, groupBookingId, settlementId: settlement.id },
      "Failed to kick combined Xero invoice worker for group settlement"
    );
  }

  return {
    outcome: "invoice_sent",
    amountCents,
    childCount: committedChildren.length,
    reference: buildGroupSettlementPaymentReference(groupBookingId),
  };
}

/**
 * Best-effort void of a group-settlement PaymentIntent the settlement no longer
 * references (method switch or card re-attempt). Runs after the settlement row
 * is updated and outside any database transaction. A failed cancel is logged
 * and never breaks the settlement flow: if the stale intent later captures, the
 * webhook safety net refunds it and alerts admins.
 */
async function cancelSupersededSettlementIntent(
  staleIntentId: string | null,
  currentIntentId: string | null,
  groupBookingId: string
) {
  if (!staleIntentId || staleIntentId === currentIntentId) {
    return;
  }
  try {
    await cancelPaymentIntentIfCancellable(staleIntentId);
  } catch (err) {
    logger.error(
      { err, groupBookingId, paymentIntentId: staleIntentId },
      "Failed to cancel superseded group settlement intent; the webhook safety net will refund it if it captures"
    );
  }
}

/** What `commitChildrenToConfirmed` claimed, and what it saw under `lock(1)`. */
interface ChildrenClaim {
  children: SettleableChild[];
  hostingCoverageQueued: boolean;
  /** #3642: the children this commit moved PAYMENT_PENDING -> CONFIRMED. */
  claimedIds: string[];
  /** ALP-1108, ALP-1113: the organiser had already paid this much, so nothing was claimed. */
  paidCents: number | null;
  /** ALP-1126: the settlement as it stood, before this attempt wrote to it. */
  settlement: Pick<
    GroupBookingSettlement,
    "status" | "amountCents" | "stripePaymentIntentId" | "updatedAt"
  > | null;
  /** ALP-1126: every confirmed child's worth, one this attempt never listed included. */
  confirmedTotalCents: number;
}

/**
 * Commit every still-PAYMENT_PENDING child to CONFIRMED under the CHILDREN'S
 * per-lodge advisory lock(s), claiming capacity for each in turn so later
 * children see the earlier ones' beds. All-or-nothing: if any child no longer
 * fits, the whole transaction rolls back and a 409 lists the nights that are
 * full.
 */
async function commitChildrenToConfirmed(
  groupBookingId: string,
  children: SettleableChild[],
  /**
   * #3642: what this commit is for. Required, so no caller can commit children
   * without the bound-invoice rule deciding whether it may.
   */
  intent:
    | {
        method: "stripe";
        format: ClubFormat;
        /** ALP-1113: the settlement as this attempt read it, null when there was none. */
        settlementRead: Pick<
          GroupBookingSettlement,
          "status" | "stripePaymentIntentId" | "updatedAt"
        > | null;
        /** ALP-1144: the payment this press may be handed back, if it read one. */
        outstandingPayment: ReturnType<typeof reusableCardIntent>;
      }
    | {
        method: "internet_banking";
        replacement: ClearedReplacement | null;
        /** ALP-1108: the settlement's card intent when Stripe was asked, if any. */
        cardIntentRead: string | null;
      }
): Promise<ChildrenClaim> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const currentGroup = await tx.groupBooking.findUnique({
      where: { id: groupBookingId },
      select: { status: true, organiserBookingId: true },
    });
    if (!currentGroup || currentGroup.status === GroupBookingStatus.CANCELLED) {
      throw new GroupBookingError("This group booking has been cancelled", 409);
    }
    // #3642: a card attempt on a bound settlement is refused BEFORE any claim,
    // so its answer is the binding and never a capacity refusal for a joiner
    // it could not have paid for anyway.
    const currentSettlement = await tx.groupBookingSettlement.findUnique({
      where: { groupBookingId },
      select: SETTLEMENT_BINDING_SELECT,
    });
    if (intent.method === "stripe") refuseChangeToBoundSettlement(currentSettlement, intent);
    const paid =
      intent.method === "stripe"
        ? currentSettlement !== null && organiserHasPaidSettlement(currentSettlement)
        : cardPaymentSettledBeforeInvoice(currentSettlement, intent.cardIntentRead);
    if (paid) {
      // ALP-1108, ALP-1113: paid since the request read it. A joiner it released to
      // pay for themselves is still in `children`, and must not be claimed.
      return {
        children: [],
        hostingCoverageQueued: false,
        claimedIds: [],
        paidCents: currentSettlement!.amountCents,
        settlement: currentSettlement,
        confirmedTotalCents: 0,
      };
    }

    // Flipping PAYMENT_PENDING -> CONFIRMED is a net-new capacity claim, so it
    // must serialize under the lodge whose beds are being claimed: the child's
    // lodge, NOT the group's default lodge. Booking creators at that lodge hold
    // hash(childLodge); locking hash(default) for a non-default-lodge group
    // would leave them unserialized (overbooking race). Read the pending
    // children's lodge ids first (lodgeId is NOT NULL, so no fallback is
    // needed), then lock every distinct lodge in sorted id order before
    // claiming any capacity — deadlock-safe, matching the draft-cleanup cron.
    // Group joins cannot cross lodges, so this is normally a single lodge; the
    // multi-lock loop is defensive.
    const pendingLodgeRows = await tx.booking.findMany({
      where: { id: { in: children.map((c) => c.id) } },
      select: { lodgeId: true },
    });
    const lodgeIds = Array.from(
      new Set(pendingLodgeRows.map((row) => row.lodgeId))
    ).sort();
    for (const lodgeId of lodgeIds) {
      await acquireLodgeCapacityLock(tx, lodgeId);
    }

    const committed: SettleableChild[] = [];
    let hostingCoverageQueued = false;
    const claimedIds: string[] = [];
    /** #3039: trips already fanned out by this transaction. Shared by every child. */
    const settledTripIds = new Set<string>();
    for (const child of children) {
      // Re-read inside the lock; another path may have already moved it.
      const fresh = await tx.booking.findUnique({
        where: { id: child.id },
        include: { guests: { include: { nights: true } }, payment: CHILD_FEE_SELECT },
      });
      if (
        !fresh ||
        !SETTLEABLE_CHILD_STATUSES.includes(
          fresh.status as (typeof SETTLEABLE_CHILD_STATUSES)[number]
        ) ||
        openReviewBlocksNewPayment(fresh)
      ) {
        continue;
      }

      if (fresh.status === BookingStatus.CONFIRMED) {
        committed.push({
          id: fresh.id,
          finalPriceCents: fresh.finalPriceCents ?? child.finalPriceCents,
          payment: fresh.payment,
          status: fresh.status,
        });
        continue;
      }

      const capacity = await checkCapacityForGuestRanges(
        fresh.lodgeId,
        fresh.checkIn,
        fresh.checkOut,
        fresh.guests,
        fresh.id,
        tx
      );
      if (!capacity.available && bookingHasCapacityOverride(fresh)) {
        // Persisted capacity override (#1771): defensive guard so the invariant
        // stays total. Group children cannot be admitted over capacity today, so
        // this branch is not expected to fire — but if a child ever carried an
        // override it must settle, not 409. Fall through to the CONFIRMED flip.
        logger.info(
          { bookingId: fresh.id },
          "Settling an over-capacity group child with a persisted capacity override (#1771); skipping the capacity block"
        );
      }
      if (!capacity.available && !bookingHasCapacityOverride(fresh)) {
        // #2930: the ONE helper, for two reasons this line got wrong on its own.
        // It filtered `availableBeds < 0`, and a whole-lodge-held night is
        // pinned to exactly 0 and never negative (`INV-CAP-021`), so a refusal
        // caused only by a hold handed the organiser — a member — an EMPTY
        // `fullNights` where genuine fullness handed them a populated one
        // (ADR-001 decision 6). And it mapped `n.date`, a `Date`, so this one
        // refusal serialised an instant (`"2026-08-10T00:00:00.000Z"`) where
        // every other capacity refusal in the codebase emits the lodge night as
        // a date-only string (`INV-DATE-014`).
        const fullNights = getCapacityFullNights(capacity.nightDetails);
        throw new GroupBookingError(
          "The lodge is full for these dates, so the group cannot be settled",
          409,
          { code: "CAPACITY_EXCEEDED", details: { bookingId: fresh.id, fullNights } }
        );
      }

      const claimed = await tx.booking.updateMany({
        where: {
          id: fresh.id,
          status: BookingStatus.PAYMENT_PENDING,
        },
        data: {
          status: BookingStatus.CONFIRMED,
          draftExpiresAt: null,
          // #2265 — a joiner's booking is settled by the organiser, so its
          // `organiserSettled` flag permanently blocks the two paths that could
          // ever consume a stored credit election (the card pay step and the
          // Internet Banking switch both refuse an organiser-settled booking).
          // The election can therefore never be honoured and must not linger on
          // a committed booking pretending otherwise. Nothing is lost: no
          // credit was consumed, so there is nothing to release.
          creditElectionCents: null,
        },
      });
      if (claimed.count !== 1) {
        throw new GroupBookingError(
          "A group booking changed while settlement was being prepared",
          409,
        );
      }
      claimedIds.push(fresh.id);
      // CONFIRMED holds capacity, so the next child's check counts these beds.
      await reconcileBedAllocationsForBookingWithLodgeLockHeld({
        bookingId: fresh.id,
        db: tx,
        previousRange: { checkIn: fresh.checkIn, checkOut: fresh.checkOut },
      });
      // #2576 §9. "Split-booking creation" and organiser settlement both land here:
      // this is the one place a group child is committed CONFIRMED, so it is where
      // the hosting facts have to be re-read at confirmation. Recorded inside this
      // transaction, which holds the child's own per-lodge capacity lock — the same
      // key every coverage-removing path takes — so the confirm-while-source-removed
      // race cannot interleave.
      //
      // NEVER REFUSED: the organiser has paid, or is about to, for everybody. §8
      // covers it ("payment or booking lifecycle", "automated status transitions"),
      // and a child that turns out to be uncovered becomes an urgent incident on the
      // officer queue instead of a settlement that fails for the whole group.
      //
      // #3039: ONE Group Trip fan-out for the whole settlement, not one per child.
      // Every child here is in the same trip, so each child's fan-out would
      // enumerate every other child — O(n^2) reads and n-1 duplicate queue rows per
      // sibling inside one transaction holding the global and per-lodge keys. NOT
      // `bestEffort`: see `GroupTripFanOutOptions` for the discriminator.
      await enqueueOwnHostingCoverageReevaluation(
        fresh.id,
        tx,
        { cause: "SYSTEM_CHANGE" },
        undefined,
        { settledTripIds },
      );
      hostingCoverageQueued = true;
      committed.push({
        id: fresh.id,
        finalPriceCents: fresh.finalPriceCents ?? child.finalPriceCents,
        payment: fresh.payment,
        status: BookingStatus.CONFIRMED,
      });
    }

    // #3642 (`INV-PAY-105`): an Internet Banking settle that changes a bound
    // settlement is allowed only for the invoice it was cleared to replace.
    // Decided on what these claims just produced, and THROWN so the whole claim
    // rolls back: a joiner must never hold a bed that is on no bill. (A new
    // joiner who no longer fits was refused above with CAPACITY_EXCEEDED: an
    // invoice cannot be replaced to include a bed the lodge does not have.)
    // ALP-1113: a card settle that claimed a joiner likewise, when another window has
    // moved the settlement to a payment this attempt never read.
    if (intent.method === "stripe" && claimedIds.length > 0) {
      refuseClaimBesideUnreadPayment(currentSettlement, intent.settlementRead);
    }

    // #4715: the locked total is the one a card would be charged, so it is
    // refused here, where the throw rolls back every child this commit
    // confirmed; refused after the commit, they would stay CONFIRMED unpaid.
    if (intent.method === "stripe") refuseBelowCardMinimum(intent.format, groupSettlementTotalCents(committed));

    if (intent.method === "internet_banking") {
      refuseChangeToBoundSettlement(currentSettlement, {
        method: "internet_banking",
        amountCents: groupSettlementTotalCents(committed),
        claimedNewChild: claimedIds.length > 0,
        replacement: intent.replacement,
      });
    }

    const confirmedTotalCents = groupSettlementTotalCents(
      await loadConfirmedChildren(tx, currentGroup.organiserBookingId)
    );
    if (intent.method === "stripe") {
      await recordPaymentHandedBack(tx, currentSettlement, {
        paymentIntentId: intent.outstandingPayment?.paymentIntentId ?? null,
        amountCents: groupSettlementTotalCents(committed),
        confirmedTotalCents,
      });
    }

    return {
      children: committed,
      hostingCoverageQueued,
      claimedIds,
      paidCents: null,
      settlement: currentSettlement,
      confirmedTotalCents,
    };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

export interface GroupSettlementAppliedResult {
  outcome:
    | "settled"
    | "already_settled"
    | "not_found"
    | "amount_mismatch"
    | "cancelled"
    // #1883 — the settlement carries refund history; the (still "succeeded")
    // intent's money was handed back, so it must never settle the children.
    | "refunded";
  settledBookingIds: string[];
  /**
   * Present when outcome === "amount_mismatch" and the decision was made under
   * the settle lock: which comparison failed, and the figures, so the caller's
   * operator alert can say what to reconcile.
   */
  mismatch?: GroupSettlementMismatch;
  /**
   * ALP-1113: present when outcome === "refunded" because Stripe shows the capture
   * handed back: what THIS apply's mark did, so its caller tells the admins once.
   */
  refundMark?: GroupSettlementRefundMark;
}

/**
 * What `markGroupSettlementIntentRefunded` found: it recorded the refund; the
 * group was marked paid with this payment first, so nothing was written
 * (ALP-1126); or there was nothing to record (no such settlement, or a replay).
 */
export type GroupSettlementRefundMark =
  | { outcome: "recorded" | "unchanged" }
  | { outcome: "group_paid"; organiserBookingId: string };

/**
 * Why a payment was refused under the settle lock (#1033, #3642):
 * - `children_total`: a child booking changed while the bill was open;
 * - `collected`: the money that arrived is not the settlement's total (an
 *   invoice raised or paid at a different figure);
 * - `invoice_superseded`: the settlement is no longer bound to the invoice
 *   that was paid;
 * - `intent_superseded`: the settlement is no longer a card settlement on the
 *   intent that captured (the webhook refunds it).
 */
export interface GroupSettlementMismatch {
  reason: "children_total" | "collected" | "invoice_superseded" | "intent_superseded";
  recordedCents: number;
  collectedCents: number;
  childrenCents: number | null;
}

/** The settlement shape the shared settle/notify routine needs. */
interface LoadedSettlementForApply {
  id: string;
  amountCents: number;
  stripeCustomerId: string | null;
  groupBookingId: string;
  groupBooking: {
    organiserBookingId: string;
    status: GroupBookingStatus;
    organiserMember: { id: string; email: string; firstName: string; lastName: string };
    organiserBooking: { checkIn: Date; checkOut: Date };
  };
}

/** The relation includes both apply paths load on their settlement row. */
const APPLY_SETTLEMENT_INCLUDE = {
  groupBooking: {
    select: {
      organiserBookingId: true,
      status: true,
      organiserMember: {
        select: { id: true, email: true, firstName: true, lastName: true },
      },
      organiserBooking: { select: { checkIn: true, checkOut: true } },
    },
  },
} as const;

/**
 * Flip every committed (CONFIRMED) organiser-settled child to PAID exactly once,
 * record a Payment per child, mark the settlement SUCCEEDED, and notify everyone.
 * Idempotent under the booking advisory lock. Shared by the Stripe webhook and
 * the Internet Banking Xero-invoice reconciliation paths.
 *
 * @param options.enqueueChildInvoices  Stripe settlements raise a Xero invoice
 *   per child; Internet Banking settlements are already covered by the single
 *   combined invoice, so they pass `false` to avoid duplicate invoices.
 */
async function settleConfirmedChildrenAndNotify(
  settlement: LoadedSettlementForApply,
  options: {
    source: PaymentSource;
    reference: string;
    stripeCustomerId?: string | null;
    enqueueChildInvoices: boolean;
    /** The club's format (#3565), resolved by the webhook or job. */
    format: ClubFormat;
    /**
     * #3642: the cents that actually arrived — the captured intent's amount,
     * or the paid invoice's cash. Compared under the lock with the settlement's
     * total as it stands then, never the caller's pre-lock copy.
     */
    collectedCents: number;
    /** #3642: refuse unless the settlement is still bound to the paid invoice. */
    paidInvoiceId?: string;
    receiptDate?: CalendarDate | Date | null;
    /**
     * #3642: for a card payment, the intent that captured. The settle is
     * refused unless the settlement is still a card settlement on exactly this
     * intent — an Internet Banking switch from another tab may have taken it
     * over after the webhook read it, and that capture is then refunded.
     */
    paidIntentId?: string;
  }
): Promise<GroupSettlementAppliedResult> {
  const { format } = options;
  // #2576 §9: drain whatever `commitChildrenToConfirmed` recorded for these
  // children before this settlement runs. Best-effort; the cron sweep is the
  // authority on completion.
  //
  // UNFILTERED, unlike the member-facing routes, and with a limit that fits the
  // shape: a group's children belong to DIFFERENT joiners, so there is no single
  // owner to scope the claim to, and one settlement can legitimately have queued a
  // row per child. This is a settlement job rather than a member's request, so the
  // cost is already accounted for.
  await settleHostingCoverageAfterCommit({ limit: 25 });

  // #3672: joiners the paid bill did not cover are moved to member-pays below;
  // the club's day (read here, outside the lock) decides who is emailed.
  const clubTodayDateOnly = await clubTodayForStartedStay();
  // #4627: the journal's posting context, likewise read outside the lock.
  const journal = await resolveBookingMoneyPostingContext();
  let leftBehind: JoinerPayerSwitch = NO_PAYER_SWITCH;
  const settled = await prisma.$transaction(async (tx) => {
    leftBehind = NO_PAYER_SWITCH;
    // #1881 two-tier protocol. This path flips CONFIRMED -> PAID (no net-new
    // capacity claim — both statuses already hold beds) AND flips the settlement
    // status (a money/booking-status transition). The settlement-status tier is
    // serialised by the GLOBAL lock(1), which is the SAME key the group-settlement
    // reaper, markGroupSettlementIntentFailed/Refunded, and the organiser-cancel
    // FAILED claim take, so settle can never interleave a reap/fail/refund of the
    // same settlement. (The pre-#1881 default-lodge key did NOT exclude the
    // reaper's lock(1), so a settle could race a reap into an inconsistent
    // settlement/child state.) Bed reconciliation is still an allocation
    // writer, so after the global tier this transaction discovers and acquires
    // the complete sorted child-lodge union before mutating any child.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;

    // Re-confirm the settlement is still unpaid inside the lock (idempotency).
    const current = await tx.groupBookingSettlement.findUnique({
      where: { id: settlement.id },
      select: {
        status: true,
        amountCents: true,
        source: true,
        xeroInvoiceId: true,
        stripePaymentIntentId: true,
        groupBooking: { select: { status: true } },
      },
    });
    if (current?.groupBooking?.status === GroupBookingStatus.CANCELLED) {
      return "cancelled" as const;
    }
    if (current?.status === PaymentStatus.SUCCEEDED) {
      return [] as string[];
    }
    // #1883 — a refund can land between the caller's status read and this
    // lock (markGroupSettlementIntentRefunded takes the SAME global lock, so the
    // two serialize). Refunded money must never settle the children.
    if (settlementHasRefundHistory(current)) {
      return "refunded" as const;
    }

    // #3642 (`INV-PAY-105`): the figures this settle is judged against are the
    // ones under the lock. `recordedCents` is the settlement's total NOW; the
    // caller's copy was read before the lock and a writer may have moved it.
    const recordedCents = current?.amountCents ?? settlement.amountCents;
    if (
      options.paidInvoiceId !== undefined &&
      (current?.source !== PaymentSource.INTERNET_BANKING ||
        current.xeroInvoiceId !== options.paidInvoiceId)
    ) {
      return {
        reason: "invoice_superseded",
        recordedCents,
        collectedCents: options.collectedCents,
        childrenCents: null,
      } satisfies GroupSettlementMismatch;
    }
    if (
      options.paidIntentId !== undefined &&
      (current?.source !== PaymentSource.STRIPE ||
        current.stripePaymentIntentId !== options.paidIntentId)
    ) {
      logger.error(
        {
          groupBookingId: settlement.groupBookingId,
          settlementId: settlement.id,
          paymentIntentId: options.paidIntentId,
        },
        "Group settlement is no longer on the captured card intent - refusing to settle; the capture is refunded"
      );
      return {
        reason: "intent_superseded",
        recordedCents,
        collectedCents: options.collectedCents,
        childrenCents: null,
      } satisfies GroupSettlementMismatch;
    }
    // The money that arrived must be the settlement's total. Before #3642 only
    // the children were compared, against a total an Internet Banking re-click
    // could re-size underneath an invoice already emailed at the old figure —
    // so paying the old invoice settled everyone on the new one.
    if (options.collectedCents !== recordedCents) {
      logger.error(
        {
          groupBookingId: settlement.groupBookingId,
          settlementId: settlement.id,
          recordedCents,
          collectedCents: options.collectedCents,
        },
        "Group settlement payment does not match the settlement total - refusing to auto-apply payment"
      );
      return {
        reason: "collected",
        recordedCents,
        collectedCents: options.collectedCents,
        childrenCents: null,
      } satisfies GroupSettlementMismatch;
    }

    const candidateChildren = await loadConfirmedChildren(tx, settlement.groupBooking.organiserBookingId);
    const lockedLodgeIds = new Set(
      candidateChildren.map((child) => child.lodgeId),
    );
    for (const lodgeId of [...lockedLodgeIds].sort()) {
      await acquireLodgeCapacityLock(tx, lodgeId);
    }
    const children = await loadConfirmedChildren(tx, settlement.groupBooking.organiserBookingId);
    if (children.some((child) => !lockedLodgeIds.has(child.lodgeId))) {
      throw new Error(
        "Group settlement child lodge changed during lock acquisition; retry",
      );
    }

    // Re-verify the settlement total against the children as they exist NOW,
    // under the lock (#1033). A joiner can modify their CONFIRMED child
    // booking while the combined intent/invoice sits open, so a payment that
    // matches the *recorded* settlement amount can still mismatch what the
    // children currently cost. Never auto-apply such a payment — hand it to
    // the operator-review path instead.
    const currentTotalCents = groupSettlementTotalCents(children);
    if (currentTotalCents !== recordedCents) {
      logger.error(
        {
          groupBookingId: settlement.groupBookingId,
          settlementId: settlement.id,
          recordedCents,
          currentChildrenCents: currentTotalCents,
          childCount: children.length,
        },
        "Group settlement total no longer matches its children - refusing to auto-apply payment"
      );
      return {
        reason: "children_total",
        recordedCents,
        collectedCents: options.collectedCents,
        childrenCents: currentTotalCents,
      } satisfies GroupSettlementMismatch;
    }

    const settledIds: string[] = [];
    for (const child of children) {
      // #3750 (#3955 review F3): the organiser paid the child's worth — its
      // price plus a fee recorded on its payment — so that is what the child's
      // payment records, on a row the fee already created as on a new one.
      const childPaidCents = groupSettlementChildWorthCents(child);
      await tx.payment.upsert({
        where: { bookingId: child.id },
        create: {
          bookingId: child.id,
          amountCents: childPaidCents,
          source: options.source,
          status: PaymentStatus.SUCCEEDED,
          reference: options.reference,
          stripeCustomerId: options.stripeCustomerId ?? null,
        },
        update: {
          amountCents: childPaidCents, // #3854: the share the ledger posts
          status: PaymentStatus.SUCCEEDED,
          source: options.source,
          reference: options.reference,
          stripeCustomerId: options.stripeCustomerId ?? null,
        },
      });
      // Status-guarded PAID flip (#1881): CONFIRMED -> PAID only. The children
      // query already filtered CONFIRMED under lock(1); the guard makes the
      // no-clobber guarantee structural against a racing reaper revert.
      const paid = await tx.booking.updateMany({
        where: { id: child.id, status: BookingStatus.CONFIRMED },
        data: {
          status: BookingStatus.PAID,
          draftExpiresAt: null,
          // #2265 — belt and braces with the commit flip above: no settled
          // booking carries a non-NULL election. See the note there for why an
          // organiser-settled joiner can never consume one.
          creditElectionCents: null,
        },
      });
      // Defense-in-depth (#1881, mirroring F1's markBookingPaymentSucceeded
      // claim): under lock(1) with the CONFIRMED-filtered read above this can
      // never be 0, but assert it so a count-0 rolls the whole settle back
      // rather than leaving this child's Payment SUCCEEDED with no PAID booking.
      if (paid.count === 0) {
        throw new Error(
          "Group settlement child status changed concurrently during the PAID claim (#1881)"
        );
      }
      await reconcileBedAllocationsForBookingWithLodgeLockHeld({
        bookingId: child.id,
        db: tx,
        previousRange: { checkIn: child.checkIn, checkOut: child.checkOut },
      });
      settledIds.push(child.id);
    }
    // #3854: each child's confirmation and share post in this claim, keyed.
    await postGroupSettlementLedgerLines({ store: tx, journal, settlement: { id: settlement.id, source: options.source, amountCents: recordedCents }, children, receiptDate: options.receiptDate });

    // Status-guarded settlement SUCCEEDED claim (#1881): never overwrite a
    // settlement a concurrent reaper/refund already moved to a terminal state.
    const claimed = await tx.groupBookingSettlement.updateMany({
      where: {
        id: settlement.id,
        status: {
          notIn: [
            PaymentStatus.SUCCEEDED,
            PaymentStatus.REFUNDED,
            PaymentStatus.PARTIALLY_REFUNDED,
          ],
        },
      },
      data: { status: PaymentStatus.SUCCEEDED, paidAt: new Date() },
    });
    if (claimed.count !== 1) throw new Error("Group settlement lost its final payment claim");

    // #3672 (`INV-PAY-109`, owner option B): the organiser has paid the bill
    // they were shown and is never billed for anyone else. A joiner who joined
    // while it was open but was not on it (still PAYMENT_PENDING, or held for
    // review) pays for themselves, in this same transaction under `lock(1)`,
    // so no organiser-settled booking is ever left behind a paid settlement.
    leftBehind = await releaseUnpaidJoinersToMemberPaysInTx(
      tx,
      {
        groupBookingId: settlement.groupBookingId,
        organiserBookingId: settlement.groupBooking.organiserBookingId,
      },
      clubTodayDateOnly
    );

    return settledIds;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET); // #4627: each child's R01 adds journal round trips (`INV-LOCK-006`).

  if (settled === "refunded") {
    logger.warn(
      { groupBookingId: settlement.groupBookingId, settlementId: settlement.id },
      "Group settlement was refunded before the settle transaction ran - refusing to settle (#1883)"
    );
    return { outcome: "refunded", settledBookingIds: [] };
  }

  if (settled === "cancelled") {
    logger.warn(
      { groupBookingId: settlement.groupBookingId, settlementId: settlement.id },
      "Group cancellation fenced settlement apply - refusing to settle children (#1881)"
    );
    return { outcome: "cancelled", settledBookingIds: [] };
  }

  if (!Array.isArray(settled)) {
    return { outcome: "amount_mismatch", settledBookingIds: [], mismatch: settled };
  }

  // Side effects after commit: a durable "paid" booking event and (Stripe only)
  // a Xero invoice per child. Failures here are logged but never undo the
  // settlement.
  for (const bookingId of settled) {
    await recordBookingEvent({
      bookingId,
      type: BookingEventType.MEMBER_PAID,
      actorMemberId: null,
      reason: "Settled by the group organiser as part of the combined group bill",
    });
    if (options.enqueueChildInvoices) {
      try {
        const queued = await enqueueXeroBookingInvoiceOperation(bookingId, {
          invoiceEmailDelivery: null,
        });
        if (queued.queueOperationId) {
          await kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 });
        }
      } catch (xeroErr) {
        logger.error(
          { err: xeroErr, bookingId },
          "Failed to queue Xero invoice for settled group child booking"
        );
      }
    }
  }

  // Notify the organiser (receipt) and each joiner (spot confirmed). Email
  // failures are logged but never undo the settlement.
  if (settled.length > 0) {
    const organiser = settlement.groupBooking.organiserMember;
    const organiserBooking = settlement.groupBooking.organiserBooking;
    const organiserName = `${organiser.firstName} ${organiser.lastName}`.trim();
    try {
      await sendGroupSettlementReceiptEmail({
        bookingContext: {
          bookingId: settlement.groupBooking.organiserBookingId,
          recipientMemberId: organiser.id,
        },
        email: organiser.email,
        firstName: organiser.firstName,
        checkIn: organiserBooking.checkIn,
        checkOut: organiserBooking.checkOut,
        joinerCount: settled.length,
        totalCents: settlement.amountCents,
      }, format);
    } catch (emailErr) {
      logger.error(
        { err: emailErr, groupBookingId: settlement.groupBookingId },
        "Failed to send group settlement receipt to organiser"
      );
    }

    const settledBookings = await prisma.booking.findMany({
      where: { id: { in: settled } },
      select: {
        // #2258: each joiner's own booking id gates their settled-spot email.
        id: true,
        memberId: true,
        checkIn: true,
        checkOut: true,
        member: { select: { email: true, firstName: true } },
        // #3369: the owner may be an Organisation; bookingOwner() reads both.
        organisation: { select: { name: true, email: true } },
        _count: { select: { guests: true } },
      },
    });
    for (const booking of settledBookings) {
      try {
        await sendGroupJoinSettledEmail({
          bookingContext: {
            bookingId: booking.id,
            recipientMemberId: bookingOwner(booking).memberId,
          },
          email: bookingOwner(booking).member.email,
          firstName: bookingOwner(booking).member.firstName,
          organiserName,
          checkIn: booking.checkIn,
          checkOut: booking.checkOut,
          guestCount: booking._count.guests,
        });
      } catch (emailErr) {
        logger.error(
          { err: emailErr, groupBookingId: settlement.groupBookingId },
          "Failed to send settled-spot confirmation to group joiner"
        );
      }
    }
  }

  // #3672: tell each switched joiner who can pay now that their booking is
  // theirs to pay, and the treasurer about any mid-stay. Neither throws, so a
  // failed email can never fail the webhook that paid the settlement.
  if (leftBehind.emailToPay.length > 0) {
    await notifyJoinersReleasedToMemberPays(
      settlement.groupBookingId,
      settlement.groupBooking.organiserMember,
      leftBehind.emailToPay
    );
  }
  if (leftBehind.startedStay.length > 0) {
    await alertStartedStayJoinersOnce(
      {
        groupBookingId: settlement.groupBookingId,
        organiserBookingId: settlement.groupBooking.organiserBookingId,
        organiser: settlement.groupBooking.organiserMember,
        checkIn: settlement.groupBooking.organiserBooking.checkIn,
      },
      leftBehind.startedStay
    );
  }

  logger.info(
    {
      groupBookingId: settlement.groupBookingId,
      settledCount: settled.length,
      switchedToMemberPaysCount: leftBehind.switchedCount,
      source: options.source,
    },
    "Group settlement paid"
  );

  return { outcome: "settled", settledBookingIds: settled };
}

/**
 * Webhook handler for a succeeded group-settlement PaymentIntent. Flips every
 * committed (CONFIRMED) organiser-settled child to PAID exactly once, records a
 * Payment per child referencing the combined intent, and marks the settlement
 * SUCCEEDED. Idempotent across webhook redelivery.
 */
export async function applyGroupSettlementSucceeded(
  paymentIntent: Parameters<typeof receiptCaptureTime>[0] & {
    id: string;
    amount: number;
  },
  /** The club's format (#3565), resolved once by the webhook. */
  format: ClubFormat,
): Promise<GroupSettlementAppliedResult> {
  const settlement = await prisma.groupBookingSettlement.findUnique({
    where: { stripePaymentIntentId: paymentIntent.id },
    include: APPLY_SETTLEMENT_INCLUDE,
  });

  if (!settlement) {
    logger.warn(
      { paymentIntentId: paymentIntent.id },
      "Group settlement PaymentIntent succeeded but no settlement record found"
    );
    return { outcome: "not_found", settledBookingIds: [] };
  }

  // The replay guard: THIS settlement's apply already ran. SUCCEEDED alone, not
  // `organiserHasPaidSettlement` (#3672 review), which also counts a refund.
  if (settlement.status === PaymentStatus.SUCCEEDED) {
    return { outcome: "already_settled", settledBookingIds: [] };
  }

  // #1883 — refund history is immutable (mirrors #1765 for single bookings):
  // a refunded intent keeps status "succeeded" in Stripe forever, so once the
  // settlement is marked REFUNDED/PARTIALLY_REFUNDED the same intent must
  // never be re-admitted as settlement. The children stay unsettled; the
  // organiser owes a fresh payment via a new intent.
  if (settlementHasRefundHistory(settlement)) {
    logger.warn(
      {
        paymentIntentId: paymentIntent.id,
        groupBookingId: settlement.groupBookingId,
        settlementStatus: settlement.status,
      },
      "Group settlement has refund history - refusing to re-admit its intent as settlement (#1883)"
    );
    return { outcome: "refunded", settledBookingIds: [] };
  }

  // Never auto-apply a payment whose amount does not match what we recorded;
  // leave the settlement PENDING for an operator to review.
  if (paymentIntent.amount !== settlement.amountCents) {
    logger.error(
      {
        paymentIntentId: paymentIntent.id,
        expectedCents: settlement.amountCents,
        receivedCents: paymentIntent.amount,
        groupBookingId: settlement.groupBookingId,
      },
      "Group settlement amount mismatch - refusing to auto-apply payment"
    );
    return { outcome: "amount_mismatch", settledBookingIds: [] };
  }

  // ALP-1113: handed back in Stripe with nothing recorded here, so recorded now.
  if (await settlementCaptureHandedBack(paymentIntent, settlement.groupBooking, format)) {
    const refundMark = await markGroupSettlementIntentRefunded(paymentIntent.id);
    return { outcome: "refunded", settledBookingIds: [], refundMark };
  }

  return settleConfirmedChildrenAndNotify(settlement, {
    source: PaymentSource.STRIPE,
    reference: paymentIntent.id,
    stripeCustomerId: settlement.stripeCustomerId,
    enqueueChildInvoices: true,
    format,
    collectedCents: paymentIntent.amount,
    receiptDate: receiptCaptureTime(paymentIntent),
    paidIntentId: paymentIntent.id,
  });
}

/**
 * Reconciliation handler for a paid combined Internet Banking settlement invoice.
 * Matched by `GroupBookingSettlement.xeroInvoiceId` when Xero reports the invoice
 * PAID; flips every CONFIRMED organiser-settled child to PAID and marks the
 * settlement SUCCEEDED. Idempotent across re-reconciliation.
 */
export async function applyGroupSettlementSucceededFromInvoice(
  xeroInvoiceId: string,
  /** The club's format (#3565), resolved once by the inbound Xero job. */
  format: ClubFormat,
  /**
   * #3642: the paid invoice's cash, in cents. Required: an invoice payment is
   * never applied without comparing what arrived with the settlement's total.
   */
  payment: { collectedCents: number; receiptDate?: CalendarDate | null },
): Promise<GroupSettlementAppliedResult> {
  const settlement = await prisma.groupBookingSettlement.findFirst({
    where: { xeroInvoiceId },
    include: APPLY_SETTLEMENT_INCLUDE,
  });

  if (!settlement) {
    logger.warn(
      { xeroInvoiceId },
      "Group settlement invoice paid but no settlement record found"
    );
    return { outcome: "not_found", settledBookingIds: [] };
  }

  // The replay guard: THIS settlement's apply already ran. SUCCEEDED alone, not
  // `organiserHasPaidSettlement` (#3672 review), which also counts a refund.
  if (settlement.status === PaymentStatus.SUCCEEDED) {
    return { outcome: "already_settled", settledBookingIds: [] };
  }

  return settleConfirmedChildrenAndNotify(settlement, {
    source: PaymentSource.INTERNET_BANKING,
    reference: settlement.xeroInvoiceNumber ?? xeroInvoiceId,
    stripeCustomerId: null,
    enqueueChildInvoices: false,
    format,
    collectedCents: payment.collectedCents, receiptDate: payment.receiptDate,
    paidInvoiceId: xeroInvoiceId,
  });
}

/**
 * #1883 — close the re-admit window after the webhook safety net refunds a
 * captured group-settlement intent. A refunded Stripe PaymentIntent reports
 * status "succeeded" forever, so the refund must be recorded on the settlement
 * row itself: the settle-page reuse branch, applyGroupSettlementSucceeded and
 * the in-lock re-check all refuse REFUNDED/PARTIALLY_REFUNDED settlements.
 *
 * Runs under the SAME global lock(1) as settleConfirmedChildrenAndNotify and the
 * reaper (#1881) so the mark serializes with any in-flight settle/reap of the
 * same settlement. The guarded updateMany never overwrites a
 * settlement that already SUCCEEDED (its caller alerts the admins about that
 * conflict) and is idempotent across webhook redelivery; a no-match (e.g. the
 * settlement was legitimately re-pointed at a newer intent) is a no-op.
 * stripePaymentIntentId is deliberately KEPT, as the record of what was refunded;
 * this write moves `updatedAt`, so the next settle attempt mints under a key of
 * its own (`settlementAttempt`) and Stripe cannot replay the refunded intent.
 *
 * Says whether this call changed the row, so a refund the app did not make is
 * reported to the admins by the call that recorded it and by no replay. When it
 * did not, the row is read again under the same lock, for a group paid meanwhile.
 */
export async function markGroupSettlementIntentRefunded(
  paymentIntentId: string
): Promise<GroupSettlementRefundMark> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const { count } = await tx.groupBookingSettlement.updateMany({
      where: {
        stripePaymentIntentId: paymentIntentId,
        status: {
          notIn: [
            PaymentStatus.SUCCEEDED,
            PaymentStatus.REFUNDED,
            PaymentStatus.PARTIALLY_REFUNDED,
          ],
        },
      },
      data: { status: PaymentStatus.REFUNDED },
    });
    if (count > 0) return { outcome: "recorded" };
    const organiserBookingId = await organiserBookingPaidByIntent(tx, paymentIntentId);
    return organiserBookingId ? { outcome: "group_paid", organiserBookingId } : { outcome: "unchanged" };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

/**
 * Webhook handler for a failed or canceled group-settlement PaymentIntent. The
 * children stay CONFIRMED (beds held) so the organiser can retry; we only record
 * the failed state on the settlement so the UI can prompt another attempt.
 */
export async function markGroupSettlementIntentFailed(
  paymentIntentId: string,
  status: PaymentStatus = PaymentStatus.FAILED
): Promise<void> {
  // #1881 — take the SAME global lock(1) as its sibling
  // markGroupSettlementIntentRefunded, the settle path
  // (settleConfirmedChildrenAndNotify), the reaper, and the organiser-cancel
  // FAILED claim. Before this the FAILED mark took NO lock, so it could execute
  // BETWEEN the multi-statement settle transaction's own statements (the settle
  // holds lock(1) for its whole duration; an unlocked updateMany does not
  // serialise against it), leaving a torn interleaving the doc's "all
  // settlement-status transitions take lock(1)" claim explicitly rules out.
  // Wrapping the mark in lock(1) makes the two mutually exclude: they run
  // whole-before-whole, never interleaved.
  //
  // The guard deliberately does NOT exclude FAILED from the settle path's notIn
  // set: a settlement marked FAILED by a payment_failed/canceled webhook whose
  // money is then GENUINELY captured (payment_intent.succeeded -> settle) MUST
  // still become SUCCEEDED — real captured money has to settle the children, so
  // letting settle overwrite FAILED -> SUCCEEDED is correct, not a bug. What the
  // lock adds is atomicity (no interleaving), not a new veto. This mark records
  // only a non-success outcome (callers: payment_failed, payment_intent.canceled,
  // both stored FAILED), so it can never legitimately need to leave a positive
  // terminal state; the guarded updateMany fuses the "still non-terminal?" check
  // with the write, and a no-match (incl. unknown intent) is a no-op.
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await tx.groupBookingSettlement.updateMany({
      where: {
        stripePaymentIntentId: paymentIntentId,
        status: {
          notIn: [
            PaymentStatus.SUCCEEDED,
            PaymentStatus.REFUNDED,
            PaymentStatus.PARTIALLY_REFUNDED,
          ],
        },
      },
      data: { status },
    });
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

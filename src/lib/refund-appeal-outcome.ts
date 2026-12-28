/**
 * #4117 (`INV-PAY-128`): WHAT AN APPROVED REFUND APPEAL HAS STILL TO GIVE BACK,
 * for the refund-requests screen, so its "Refunded" figure is what went back
 * rather than what was approved, and for the member's own screens
 * (`readMemberAppealOutcomes`), which say the same. A personal data export
 * reads the declined part (`readAppealHandBacks`).
 *
 * - By card, through the request's recovery row: its unmade part, read as
 *   "Refunds owed" reads it (`openCardRefundOwedByOperation`). The row is
 *   retrying while the runner will still make it
 *   (`isPaymentRecoveryOperationInFlight`), and dead after that, owed until the
 *   treasurer closes it as paid another way.
 * - By card, with no row: an approval before ALP-921 that could write none
 *   after Stripe was asked recorded the plan and when it was attempted on its
 *   audit row (`cardRefundUnqueued`); since ALP-921 the row is written with the
 *   claim, so only those older rows carry it. It is read as one
 *   more card refund operation, so a refund recorded later on its slices - a
 *   webhook recording what Stripe made, a dashboard refund - clears it as it
 *   would a row. A refund made another way (a bank transfer) is not recorded on
 *   the payment, so it cannot clear it: the screen says to check and record it.
 * - Capped per payment, as "Refunds owed" is (`openCardRefundOwedCents`), and
 *   the cap is SHARED by the payment's appeals: together they never read more
 *   than the payment can still give back. What the cap cuts off an appeal's debt
 *   was not refunded under it, so it counts as having no refund on record.
 *   What Stripe made of an older row before the row was written is not owed
 *   here (`inlineCardRefunds`), though "Refunds owed" reads that row whole.
 * - By the group organiser's card (#3956, `INV-PAY-123`): the appeal's
 *   `organiser_card_appeal_refund_` debt, which hangs on the joiner's own
 *   payment, read exactly as the request's own row is (#4120).
 * - By bank transfer: this request's own hand-back task
 *   (`refundRequestHandBackOccurrenceKey`, `INV-PAY-118`) while OPEN, and once
 *   DISMISSED - that money never went back. The part of it declined by the
 *   person it was owed to (#5740) is named on its own.
 * - Closed as paid another way (`card-refund-paid-another-way.ts`): the row is
 *   SUCCEEDED, so it owes nothing, but a part close's unpaid rest never went
 *   back - read from the close's task, as a dismissed hand-back is (#4120).
 *   From then on an appeal's card part has gone back only as far as its closes
 *   paid and Stripe's standing refunds made (ALP-1200), and no more than the
 *   rest is owed, closed unpaid or without a record. So a refund recorded after
 *   the close is not unpaid too (paid twice), one that then fails is not owed
 *   where the bank paid it (`INV-PAY-142` raises it held), and a close for what
 *   the cap left does not read as its whole row.
 * - Closed any other way (ALP-1200): the row counts only for what stands behind it (`backingOfCardRefundRows`, where the
 *   rule and its limits are). What a "Nothing left owed" close, a developer's repair or a late plan left unpaid, or a
 *   refund that failed with no debt raised for it, has no refund on record.
 * - Owed again (#5535, `INV-PAY-176`): a dashboard refund's match undone after
 *   the row closed raised that debt on a row of its own, read exactly as the
 *   appeal's own row is. So is what a part close left still owed
 *   (`card_refund_still_owed_<record>`, #4516): that close's own record says
 *   it left nothing unpaid.
 *
 * - Failed later (ALP-1200, #4104): the row raised for a refund Stripe accepted
 *   and then failed (`card_refund_failed_later_<refund>`) is the appeal's too,
 *   followed from the row that made the refund, through every later failure,
 *   carry and close.
 * - With no refund on record (ALP-1200): what neither a card row, a refund Stripe
 *   made as it was approved (`inlineCardRefunds`) nor a bank task accounts for -
 *   a card plan that fell short, or an Internet Banking approval before #3827.
 *   An approval alone is no evidence of payment.
 *
 * Read-only, three queries for a page of requests; a fourth, for any
 * paid-another-way close, when one of the appeals' card refunds has SUCCEEDED;
 * and one each for the undone answers and the part closes when a payment has
 * a debt carried to a row of its own.
 */
import { PaymentRecoveryOperationStatus, type Prisma, type PrismaClient } from "@prisma/client";

import { netCollectedCardRefundSelect } from "@/lib/additional-ledger-gap";
import { centsMadeBySlice, centsMovedOn, centsOnDebts, debtsOfRaisedRow, rowAtBankClose, type RaisedDebt } from "@/lib/card-refund-raised-debts";
import { withRefundsNamedSinceClose } from "@/lib/card-refund-told-since-close";
import { backingOfCardRefundRows } from "@/lib/card-refund-row-unbacked";
import { carriedToOf, readCardRefundCarriedFrom } from "@/lib/card-refund-still-owed-origin";
import { isDeclinedHandBackTask } from "@/lib/manual-refund-task-dismiss-reason-copy";
import {
  cardRefundPaidAnotherWayClosesWhere,
  closeKeysOf,
  refundRequestHandBackOccurrenceKey,
} from "@/lib/manual-refund-task-settlement-rules";
import {
  cardRefundMadeForOperation,
  cardRefundsAttributedByOperation,
  cardRefundSlicesByOperation,
  isCountedCardRefund,
  openCardRefundOwedByOperation,
  openCardRefundOwedCents,
  operationWindowTakes,
  parseRefundAllocationPlan,
  unsentSliceCents,
  type CardRefundOperationRow,
  type CardRefundSlice,
  type RecordedCardRefundRow,
} from "@/lib/open-card-refund-owed";
import { paidAnotherWayCloseCents } from "@/lib/paid-another-way-close-cents";
import { isPaymentRecoveryOperationInFlight } from "@/lib/payment-recovery-constants";
import { buildOrganiserChildAppealRefundKey, buildRefundRequestRefundRecoveryIdempotencyKey, cardRefundFailedLaterRefundId } from "@/lib/payment-recovery-keys";
import { memberAppealOutcome, type ApprovedAppealOutcome, type MemberAppealOutcome } from "@/lib/refund-request-card-refund-copy";

const NOTHING_OWED: ApprovedAppealOutcome = {
  cardRefundState: "made",
  cardRefundOwedCents: 0,
  cardRefundStoppedCents: 0,
  cardRefundRefusedCents: 0,
  cardRefundUnansweredCents: 0,
  handBackOwedCents: 0,
  handBackDismissedCents: 0,
  handBackDeclinedCents: 0,
  cardRefundClosedUnpaidCents: 0,
  unverifiedAmountCents: 0,
};

/** The approve route's audit of a card refund no retry was queued for, as an operation the owed figure can read, or null. */
function unqueuedOperation(requestId: string, metadata: unknown): CardRefundOperationRow | null {
  if (!metadata || typeof metadata !== "object") return null;
  const record = metadata as Record<string, unknown>;
  if (record.cardRefundQueued !== false) return null;
  const unqueued = record.cardRefundUnqueued as { plan?: unknown; attemptedAt?: unknown } | undefined;
  const plan = parseRefundAllocationPlan(unqueued?.plan);
  const attemptedAt = typeof unqueued?.attemptedAt === "string" ? new Date(unqueued.attemptedAt) : null;
  if (!plan || !attemptedAt || Number.isNaN(attemptedAt.getTime())) return null;
  return {
    id: `unqueued:${requestId}`,
    type: "REFUND_BOOKING_MODIFICATION",
    status: "FAILED",
    idempotencyKey: `unqueued:${requestId}`,
    amountCents: plan.reduce((sum, slice) => sum + slice.amountCents, 0),
    allocationPlan: plan,
    paymentTransactionId: null,
    createdAt: attemptedAt,
    succeededAt: null,
  };
}

/**
 * An appeal's card refund row: the request's own, or (#3956) its debt to the group organiser's card.
 * The exact keys decide; they are the two families `isAppealRefundRecoveryKey` names for the census.
 */
function isAppealRefundRow(operation: { idempotencyKey: string }, requestId: string): boolean {
  const key = operation.idempotencyKey;
  return key === buildRefundRequestRefundRecoveryIdempotencyKey(requestId) || key === buildOrganiserChildAppealRefundKey(requestId);
}

type OutcomeStore = Pick<PrismaClient, "payment" | "auditLog" | "manualRefundTask" | "cardRefundDashboardAnswer">;

/** What an approval's audit says went by bank transfer: every one since #3827 says, so null is an older approval's. */
function auditedBankCents(metadata: unknown): number | null {
  const cents = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).bankTransferCents : null;
  return typeof cents === "number" ? cents : null;
}

const centsOf = (refunds: readonly RecordedCardRefundRow[]) => refunds.reduce((sum, refund) => sum + refund.amountCents, 0);

/**
 * The refunds an approval made by card that no row's attribution reads. Before ALP-921 a row was written only once Stripe
 * left something unmade, so a refund Stripe made at once is older than the row and only the refund records it. They are
 * read by the owed figure's own window, from the claim (`reviewedAt`) to the audit, written once Stripe had answered.
 *
 * - `beside` the row: money it does not hold, because there is no row or (for a time) it held only what was unmade.
 *   No more than the approval leaves after its row and its bank part.
 * - `within` the row: one of its own slices, still reading as unsent. The row's amount has counted that money already.
 * - `short` of the row's plan: in the row's amount too, but in none of its slices, as its plan was made for less.
 *
 * Until #846 Stripe was asked before the claim, and for a time after it a failed approval could be approved again. With
 * no row and no parts recorded (audits record them since 6 October 2026, #3827), refunds made while the appeal waited are
 * its own only where together they are exactly what was approved. STATED LIMIT: another refund of exactly that amount made
 * in that time, with no record of what it was for, cannot be told apart from it.
 */
function inlineCardRefunds<T extends RecordedCardRefundRow>(
  refunds: readonly T[],
  { request, audit, amountCents, recorded, slices }: {
    request: { createdAt: Date; reviewedAt: Date | null };
    audit: { createdAt: Date; metadata: unknown } | undefined;
    amountCents: number;
    recorded: Pick<CardRefundOperationRow, "amountCents" | "allocationPlan"> | null;
    slices: readonly CardRefundSlice[];
  },
): { beside: T[]; within: T[]; short: T[] } {
  if (!request.reviewedAt || !audit) return { beside: [], within: [], short: [] };
  const madeBetween = (createdAt: Date, succeededAt: Date) =>
    refunds.filter((refund) => operationWindowTakes({ createdAt, status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt }, refund));
  const approving = madeBetween(request.reviewedAt, audit.createdAt);
  const bankCents = auditedBankCents(audit.metadata);
  if (!recorded && bankCents === null && centsOf(approving) !== amountCents) {
    const waiting = madeBetween(request.createdAt, request.reviewedAt);
    if (centsOf(waiting) === amountCents) return { beside: waiting, within: [], short: [] };
  }
  const plan = parseRefundAllocationPlan(recorded?.allocationPlan);
  const planned = plan ?? [];
  let shortCents = recorded && plan ? recorded.amountCents - plan.reduce((sum, slice) => sum + slice.amountCents, 0) : 0;
  let besideCents = amountCents - (recorded?.amountCents ?? 0) - (bankCents ?? 0);
  const unsent = slices.map((slice) => ({ ...slice, leftCents: unsentSliceCents(slice) }));
  const beside: T[] = [];
  const within: T[] = [];
  const short: T[] = [];
  for (const refund of approving) {
    const isPlanned = planned.some((slice) => slice.paymentTransactionId === refund.paymentTransactionId && slice.amountCents === refund.amountCents);
    if (!isPlanned && refund.amountCents <= besideCents) {
      besideCents -= refund.amountCents;
      beside.push(refund);
      continue;
    }
    // A row with no plan names no transaction, and holds what was approved as one slice.
    const slice = unsent.find((each) => refund.amountCents <= each.leftCents && (isPlanned ? each.paymentTransactionId === refund.paymentTransactionId : !planned.length));
    if (!slice) {
      if (isPlanned || refund.amountCents > shortCents) continue;
      shortCents -= refund.amountCents;
      short.push(refund);
      continue;
    }
    slice.leftCents -= refund.amountCents;
    within.push(refund);
  }
  return { beside, within, short };
}

function isApproved(request: { status: string }) {
  return request.status === "APPROVED";
}

/**
 * The bank or cash part of each approved appeal, by request id: still owed, dismissed, and the part of that declined by
 * the person it was owed to. The officers' list reads it inside `readApprovedAppealOutcomes`; a personal data export reads it alone.
 */
export async function readAppealHandBacks(
  db: Pick<PrismaClient, "manualRefundTask">,
  requests: ReadonlyArray<{ id: string; status: string }>,
) {
  const approved = requests.filter(isApproved);
  const outcomes = new Map<string, Pick<ApprovedAppealOutcome, "handBackOwedCents" | "handBackDismissedCents" | "handBackDeclinedCents"> & { completedCents: number }>();
  if (!approved.length) return outcomes;
  const handBacks = await db.manualRefundTask.findMany({
    where: {
      occurrenceKey: { in: approved.map((request) => refundRequestHandBackOccurrenceKey(request.id)) },
    },
    select: { occurrenceKey: true, status: true, amountCents: true, dismissalOutcome: true },
  });
  for (const request of approved) {
    const key = refundRequestHandBackOccurrenceKey(request.id);
    const tasks = handBacks.filter((task) => task.occurrenceKey === key);
    const cents = (counts: (task: (typeof tasks)[number]) => boolean) => tasks.filter(counts).reduce((sum, task) => sum + (task.amountCents ?? 0), 0);
    outcomes.set(request.id, {
      completedCents: cents((task) => task.status === "COMPLETED"),
      handBackOwedCents: cents((task) => task.status === "OPEN"),
      handBackDismissedCents: cents((task) => task.status === "DISMISSED"),
      handBackDeclinedCents: cents(isDeclinedHandBackTask),
    });
  }
  return outcomes;
}

type AppealRequest = { id: string; status: string; approvedAmountCents?: number | null; booking: { payment: { id: string } | null } };

/** What each approved appeal has still to give back, by request id. Any page of a payment's appeals reads the same: the cap is shared over them all. */
export async function readApprovedAppealOutcomes(db: OutcomeStore, requests: readonly AppealRequest[]) {
  return (await readApprovedAppealEvidence(db, requests)).outcomes;
}

/** Those outcomes, with the keys of every card refund row that is each appeal's: the census must not take one for the cancellation's. */
export async function readApprovedAppealEvidence(db: OutcomeStore, requests: readonly AppealRequest[]) {
  const approved = requests.filter(isApproved);
  const outcomes = new Map<string, ApprovedAppealOutcome>();
  const recoveryKeys = new Map<string, string[]>();
  if (approved.length === 0) return { outcomes, recoveryKeys };
  const paymentIds = [...new Set(approved.flatMap((request) => (request.booking.payment ? [request.booking.payment.id] : [])))];
  const [payments, handBacks] = await Promise.all([
    paymentIds.length
      ? db.payment.findMany({
          where: { id: { in: paymentIds } },
          select: {
            id: true,
            booking: {
              select: {
                refundRequests: {
                  where: { status: "APPROVED" },
                  orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                  select: { id: true, approvedAmountCents: true, createdAt: true, reviewedAt: true },
                },
              },
            },
            status: true,
            amountCents: true,
            refundedAmountCents: true,
            refunds: netCollectedCardRefundSelect.refunds,
            dashboardRefundAnswers: netCollectedCardRefundSelect.dashboardRefundAnswers,
            recoveryOperations: {
              where: netCollectedCardRefundSelect.recoveryOperations.where,
              orderBy: netCollectedCardRefundSelect.recoveryOperations.orderBy,
              select: { ...netCollectedCardRefundSelect.recoveryOperations.select, attempts: true, nextRetryAt: true, lastError: true },
            },
          },
        })
      : [],
    readAppealHandBacks(db, approved),
  ]);
  const [audits, carriedFrom] = await Promise.all([
    db.auditLog.findMany({
      where: { action: "refund-request.approve", targetId: { in: payments.flatMap(({ booking }) => booking.refundRequests.map(({ id }) => id)) } },
      select: { targetId: true, metadata: true, createdAt: true },
    }),
    readCardRefundCarriedFrom(db, payments.flatMap((payment) => payment.recoveryOperations.map((row) => row.idempotencyKey))),
  ]);
  const carriedTo = carriedToOf(payments.flatMap((payment) => payment.recoveryOperations), carriedFrom);
  const auditOf = new Map(audits.map((audit) => [audit.targetId, audit]));
  const cardParts = new Map<string, number>();
  // The part of each appeal's card debt no record shows made, owed or closed.
  const cardUnrecorded = new Map<string, number>();
  const approvedAmounts = new Map(approved.map((request) => [request.id, request.approvedAmountCents]));

  const reads = payments.map((each) => withRefundsNamedSinceClose(each)).map((payment) => {
    const appeals = payment.booking.refundRequests;
    // Each appeal's card refund: its recovery row, or the operation its audit records.
    const unqueued = new Map<string, CardRefundOperationRow>();
    const rowsByRequest = new Map<string, typeof payment.recoveryOperations>();
    for (const request of appeals) {
      approvedAmounts.set(request.id, approvedAmounts.get(request.id) ?? request.approvedAmountCents ?? 0);
      const row = payment.recoveryOperations.find((each) => isAppealRefundRow(each, request.id));
      if (row) rowsByRequest.set(request.id, [row]);
      const operation = row ? null : unqueuedOperation(request.id, auditOf.get(request.id)?.metadata);
      if (operation) unqueued.set(request.id, operation);
    }
    const owing = { ...payment, recoveryOperations: [...payment.recoveryOperations, ...unqueued.values()] };
    const slicesById = new Map(cardRefundSlicesByOperation(owing).map(({ operation, slices }) => [operation.id, slices]));
    // The row each refund that failed later went on to, and the debts it owes: of the row that made that refund, or of each it had paid.
    const failedLater = new Map<string, { row: (typeof payment.recoveryOperations)[number]; debts: RaisedDebt[] }>();
    // The debts of each of those rows, and of each row a part close or an Undo carried a debt to.
    const debtsById = new Map<string, RaisedDebt[]>();
    const links = { rows: payment.recoveryOperations, payment, carriedFrom };
    for (const row of payment.recoveryOperations) {
      const refundId = cardRefundFailedLaterRefundId(row.idempotencyKey);
      if (refundId === null && !carriedFrom.has(row.idempotencyKey)) continue;
      const debts = debtsOfRaisedRow(row, links, centsMadeBySlice(owing, row));
      debtsById.set(row.id, debts);
      if (refundId !== null) failedLater.set(refundId, { row, debts });
    }
    const taken = new Set([...cardRefundsAttributedByOperation(owing).values()].flatMap((refunds) => refunds.map((refund) => refund.stripeRefundId)));
    // What Stripe had made of a row before it was written: the row reads it as unsent, but it is owed no longer, or on a row of its own.
    const madeWithin = new Map<string, number>();
    // What of each appeal's own row was asked and made before it was written, for its backing to read once it closes.
    const askedBefore = new Map<string, { askedAt: Date; within: typeof payment.refunds; short: typeof payment.refunds }>();
    // What still stands of the refunds no row's attribution reads.
    const madeUnattributed = new Map<string, number>();
    for (const request of appeals) {
      const own = rowsByRequest.get(request.id) ?? [];
      const recorded = own[0] ?? unqueued.get(request.id) ?? null;
      // A refund that failed later is this appeal's unless another row made it.
      const owedLater = (refundId: string) => {
        const later = failedLater.get(refundId);
        return later?.debts.some(({ makers: [maker] }) => maker === undefined || maker === own[0]?.id) ? later.row : null;
      };
      const { beside, within, short } = inlineCardRefunds(
        payment.refunds.filter((refund) => !taken.has(refund.stripeRefundId) && (isCountedCardRefund(refund) || owedLater(refund.stripeRefundId))),
        {
          request,
          audit: auditOf.get(request.id),
          amountCents: approvedAmounts.get(request.id) ?? 0,
          recorded,
          slices: recorded ? (slicesById.get(recorded.id) ?? []) : [],
        },
      );
      const inline = [...beside, ...within, ...short];
      for (const refund of inline) taken.add(refund.stripeRefundId);
      cardParts.set(request.id, (recorded?.amountCents ?? 0) + centsOf(beside));
      if (recorded) {
        const { reviewedAt } = request;
        madeWithin.set(recorded.id, centsOf(within));
        askedBefore.set(recorded.id, { askedAt: reviewedAt && reviewedAt < recorded.createdAt ? reviewedAt : recorded.createdAt, within, short });
      }
      madeUnattributed.set(request.id, centsOf(inline.filter(isCountedCardRefund)));
      // No row can be named as the maker of a refund only the approval's audit marks.
      const marked = (parseRefundAllocationPlan(unqueued.get(request.id)?.allocationPlan) ?? []).flatMap((slice) => slice.madeRefundId ?? []);
      const made = [...marked, ...inline.map((refund) => refund.stripeRefundId)];
      const family = new Set([...own, ...made.flatMap((refundId) => owedLater(refundId) ?? [])]);
      // And each row one of its debts went on to, but not one that owes only another's debt off the same row.
      const through = new Set([...family].map(({ id }) => id));
      for (let before = 0; before < family.size; ) {
        before = family.size;
        for (const row of payment.recoveryOperations) {
          if (through.has(row.id) || !debtsById.get(row.id)?.some(({ makers }) => makers.length > 0 && makers.every((maker) => through.has(maker)))) continue;
          family.add(row);
          through.add(row.id);
        }
      }
      rowsByRequest.set(request.id, [...family]);
    }
    const rowsOf = (requestId: string) => rowsByRequest.get(requestId) ?? [];
    for (const request of appeals) if (handBacks.has(request.id)) recoveryKeys.set(request.id, rowsOf(request.id).map((row) => row.idempotencyKey));
    // What left a row for one of its own, and is counted there: its refunds that failed later, and what was carried off it.
    const inlineIds = new Set([...askedBefore.values()].flatMap(({ within, short }) => [...within, ...short]).map((refund) => refund.stripeRefundId));
    const movedCentsOf = (rowId: string) =>
      [...failedLater].filter(([refundId]) => !inlineIds.has(refundId)).flatMap(([, { debts }]) => debts).reduce((sum, { makers, amountCents }) => sum + (makers[0] === rowId ? amountCents : 0), 0) +
      (carriedTo.get(rowId) ?? []).reduce((sum, row) => sum + row.amountCents, 0);
    const rowToBack = (row: (typeof payment.recoveryOperations)[number]) =>
      ({ row, askedAt: row.createdAt, within: [], short: [], ...askedBefore.get(row.id), movedCents: movedCentsOf(row.id) });
    return { appeals, owing, taken, unqueued, slicesById, madeWithin, madeUnattributed, rowsOf, rowToBack, debtsById, links };
  });

  // #4120: an appeal's card refund closed as paid another way is SUCCEEDED; its close's task says how much was paid.
  const succeededIds = reads.flatMap(({ appeals, rowsOf }) =>
    appeals.flatMap(({ id }) => rowsOf(id).filter((row) => row.status === PaymentRecoveryOperationStatus.SUCCEEDED).map((row) => row.id)),
  );
  const closes = succeededIds.length
    ? await db.manualRefundTask.findMany({
        where: cardRefundPaidAnotherWayClosesWhere(succeededIds),
        select: { occurrenceKey: true, amountCents: true, raisedAmountCents: true },
      })
    : [];
  const closesOf = (row: { id: string; amountCents: number }) => {
    const keys = closeKeysOf(row.id);
    return closes.filter(({ occurrenceKey }) => occurrenceKey !== null && keys.includes(occurrenceKey)).map((close) => paidAnotherWayCloseCents(close, row.amountCents));
  };
  for (const { appeals, owing, taken, unqueued, slicesById, madeWithin, madeUnattributed, rowsOf, rowToBack, debtsById, links } of reads) {
    const owedByRow = openCardRefundOwedByOperation(owing);
    // What stands behind each row, but one closed as paid another way: that close's own record says what was paid.
    const family = new Set(appeals.flatMap((request) => rowsOf(request.id)));
    const backing = backingOfCardRefundRows(owing, [...family].filter((row) => !closesOf(row).length).map(rowToBack), taken);
    // The per-payment cap, shared by the payment's appeals, newest first.
    let capLeftCents = openCardRefundOwedCents(owing);
    for (const request of appeals) {
      const rows = rowsOf(request.id);
      const rowIds = new Set(rows.map((row) => row.id));
      // `INV-PAY-190`: a hand-made refund that failed can have paid another card refund too, and one row owes both: this appeal's
      // debts on it are the ones that came through its own rows. What the card paid is counted from the row's front, what a bank paid from
      // behind that and what moved on with a refund that failed too, and what is unpaid from the back (`debtsOfRaisedRow`).
      const share = (id: string, cents: number, from?: number, debts = debtsById.get(id)) => {
        if (!debts) return cents;
        return centsOnDebts(debts, isOurs, from ?? debts.reduce((sum, debt) => sum + debt.amountCents, 0) - cents, cents);
      };
      const isOurs = (debt: RaisedDebt) => debt.makers.every((maker) => rowIds.has(maker));
      const unsentOf = (operations: ReadonlyArray<{ id: string }>) =>
        operations.reduce((sum, { id }) => sum + share(id, (owedByRow.get(id) ?? 0) - (madeWithin.get(id) ?? 0)), 0);
      const madeOf = (id: string) => cardRefundMadeForOperation(owing, id).madeCents;
      const behindMade = (id: string) => madeOf(id) + centsMovedOn(debtsById.get(id) ?? []);
      const open = rows.filter((row) => row.status !== PaymentRecoveryOperationStatus.SUCCEEDED);
      const audited = unqueued.get(request.id);
      const auditedCents = audited ? unsentOf([audited]) : 0;
      const unsentCents = auditedCents + unsentOf(open);
      // Once a row was closed as paid another way, the open rows alone no longer say what went back: the close may have
      // paid less than its row (the cap), and a refund that fails after it is raised again though the bank paid it.
      const closed = rows.flatMap((row) => closesOf(row).map((close) => {
        if (!debtsById.has(row.id)) return close;
        const { debts, madeCents, lapsedCents } = rowAtBankClose(row, links, owing);
        return {
          paidBackCents: share(row.id, close.paidBackCents, madeCents + centsMovedOn(debts) + lapsedCents, debts),
          unpaidCents: share(row.id, close.unpaidCents, undefined, debts),
        };
      }));
      const backed = rows.flatMap((row) => {
        const behind = backing.get(row.id);
        return behind ? [{ presumedCents: share(row.id, behind.presumedCents, behindMade(row.id)), unbackedCents: share(row.id, behind.unbackedCents) }] : [];
      });
      const paidBackCents = () =>
        closed.reduce((sum, close) => sum + close.paidBackCents, madeUnattributed.get(request.id) ?? 0) +
        backed.reduce((sum, { presumedCents }) => sum + presumedCents, 0) +
        [...rows, ...(audited ? [audited] : [])].reduce((sum, { id }) => sum + share(id, madeOf(id), 0), 0);
      // With no such close, a row counts whole but for what is still unsent on it and what nothing stands behind.
      const notBackCents = closed.length
        ? Math.max(0, (cardParts.get(request.id) ?? 0) - paidBackCents())
        : unsentCents + backed.reduce((sum, { unbackedCents }) => sum + unbackedCents, 0);
      // #4120: a part close is final - what it did not pay back went nowhere, as a dismissed hand-back.
      const closedUnpaidCents = Math.min(notBackCents, closed.reduce((sum, close) => sum + close.unpaidCents, 0));
      const owedCents = Math.min(capLeftCents, unsentCents, notBackCents - closedUnpaidCents);
      capLeftCents -= owedCents;
      cardUnrecorded.set(request.id, notBackCents - closedUnpaidCents - owedCents);
      if (!handBacks.has(request.id)) continue;
      const outcome = { ...NOTHING_OWED, cardRefundClosedUnpaidCents: closedUnpaidCents };
      outcomes.set(request.id, outcome);
      if (owedCents <= 0) continue;
      // What the audit alone records; a refund of it that failed later has a row of its own, which is the rest.
      const unqueuedCents = Math.min(owedCents, auditedCents);
      const refusedSlices = (slicesById.get(audited?.id ?? "") ?? []).filter((slice) => slice.stripeKeySuffix);
      const refusedCents = Math.min(unqueuedCents, refusedSlices.reduce((sum, slice) => sum + unsentSliceCents(slice), 0));
      const inFlight = open.filter((row) => isPaymentRecoveryOperationInFlight(row) && unsentOf([row]) > 0);
      outcomes.set(request.id, {
        ...outcome,
        cardRefundState: unqueuedCents ? "not_queued" : inFlight.length ? "retrying" : "dead",
        cardRefundOwedCents: owedCents,
        cardRefundStoppedCents: !unqueuedCents && inFlight.length ? Math.max(0, owedCents - unsentOf(inFlight)) : 0,
        cardRefundRefusedCents: refusedCents,
        cardRefundUnansweredCents: unqueuedCents - refusedCents,
      });
    }
  }

  for (const [requestId, { completedCents, ...handBack }] of handBacks) {
    const bank = handBack.handBackOwedCents + handBack.handBackDismissedCents + completedCents;
    const unverifiedAmountCents = Math.max(0, (approvedAmounts.get(requestId) ?? 0) - (cardParts.get(requestId) ?? 0) - bank) + (cardUnrecorded.get(requestId) ?? 0);
    outcomes.set(requestId, { ...(outcomes.get(requestId) ?? NOTHING_OWED), ...handBack, unverifiedAmountCents });
  }
  return { outcomes, recoveryKeys };
}

/**
 * ALP-1192 (`INV-PAY-118`): what has become of a booking's appeals, by request id, for the member's own screens and the
 * AI app connection. The reader shares the cap across all approved appeals on the payment.
 */
export async function readMemberAppealOutcomes(
  db: OutcomeStore,
  paymentId: string | null,
  requests: ReadonlyArray<{ id: string; status: string; approvedAmountCents: number | null }>,
): Promise<Map<string, MemberAppealOutcome>> {
  const booking = { payment: paymentId === null ? null : { id: paymentId } };
  const outcomes = await readApprovedAppealOutcomes(db, requests.map((request) => ({ ...request, booking })));
  return new Map(requests.map((request) => [request.id, memberAppealOutcome(request.approvedAmountCents, outcomes.get(request.id) ?? NOTHING_OWED)]));
}

/** What a member is sent of an appeal they made: what was asked and what was decided. */
export const MEMBER_REFUND_APPEAL_SELECT = {
  id: true,
  bookingId: true,
  status: true,
  reason: true,
  requestedAmountCents: true,
  approvedAmountCents: true,
  adminNotes: true,
  reviewedAt: true,
  createdAt: true,
} as const satisfies Prisma.RefundRequestSelect;

/** A booking's appeals, newest first, each with what has become of it beside its approved amount, which stays as it was approved. */
export async function readMemberRefundAppeals(db: OutcomeStore & Pick<PrismaClient, "refundRequest">, bookingId: string) {
  const rows = await db.refundRequest.findMany({
    where: { bookingId },
    orderBy: { createdAt: "desc" },
    select: { ...MEMBER_REFUND_APPEAL_SELECT, booking: { select: { payment: { select: { id: true } } } } },
  });
  const outcomes = await readMemberAppealOutcomes(db, rows[0]?.booking.payment?.id ?? null, rows);
  return rows.map(({ booking: _booking, ...request }) => ({ ...request, ...outcomes.get(request.id)! }));
}

import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";

import { isSizedOnLedger } from "@/lib/card-refund-charge-left";
import { closesByBankForLess, DEAD_CARD_REFUND_PAYMENT_SELECT, deadCardRefundStillOwed } from "@/lib/card-refund-dead-row";
import type { DebtStanding } from "@/lib/card-refund-debt-still-paid";
import { failedLaterLastError, heldRowRefundFailedLastError, stillHeldLastError, type FailedLaterCardRefundDebt } from "@/lib/card-refund-failed-later-copy";
import { heldOnRefundsBeyondDebts, refundsToCheckIn, stoppedOnlyToAsk, toldToPayByBank, unexplainedRefundsIn } from "@/lib/card-refund-hold-refunds";
import type { MovedDebt } from "@/lib/card-refund-moved-debt";
import { onPlanWhere } from "@/lib/card-refund-plan-write";
import { CARD_REFUND_OPERATION_ORDER_BY } from "@/lib/card-refund-tie-order";
import { cardRefundPaymentBeforeFailure, cardRefundsAttributedByOperation, type CardRefundOwedPaymentRow, isCountedCardRefund, OPEN_CARD_REFUND_OPERATION_WHERE, openRowsOwingMore } from "@/lib/open-card-refund-owed";
import { isPaymentRecoveryOperationExhausted } from "@/lib/payment-recovery-constants";
import { sameCardDebt } from "@/lib/refund-slice-evidence";

/**
 * #5535 (`INV-PAY-185`): A ROW ALREADY HELD FOR A PERSON, AND THE REFUND IT WAS HELD FOR FAILS.
 *
 * One debt, two refunds. The first to fail raises a row, and the runner stops it, its tries spent, because the other refund
 * still counts: the officers are told to leave it while it does. When that one fails too, nothing new is owed, so
 * `card-refund-failed-later.ts` raises nothing. But whoever was told to wait on a refund has to be told that it failed, or
 * the member is never paid. This runs once per delivery, after each failure has been decided, in the same transaction and
 * under the same Payment row lock.
 *
 * - A held row that still owes, and that owes what the failed refund was for, names that refund as one to check, or owes more
 *   than before the delivery (of equal debts, the refunds left can count on others than they did), says so
 *   in `lastError`, and the officers are told of it (`owed-on-held-row`). Only the words change. It is never put back on the
 *   queue: an officer may have paid it by bank already, before recording that here. So for a held row whose own slice the
 *   failure has just moved, and for a superseded intent's row, which keeps no plan.
 *   Where another refund pays that moved slice once the whole delivery is decided, the row says that it failed and names the
 *   refund that pays it, where one is matched to it, and the officers are told to add up (`re-planned-may-be-paid`).
 *   "Owes more" is read from what is not sent yet, before the cap of what the payment has left to refund. A row that only that
 *   cap made read nothing, and that names no refund to wait for, is not told of: it is on Stuck States, as before.
 * - A row held because the payment's refunds came to more than its other debts (`INV-PAY-186`) is told of whichever refund on the payment
 *   fails: one fewer counts, so it may be owed in full, and the refund it names may be what another debt needs now (`owed-on-held-row` too).
 *   One that reads as paid in full, by a refund that still counts, is not: the row this failure raises is what is owed.
 * - A row with tries left needs neither: its next run finds the refund failed, and sends.
 * - A row a worker holds is not refused or waited for. If that run read Stripe before the failure, it either finds the
 *   refund refused in the ledger and sends, or holds the row and tells the officers to check a refund that by then shows failed.
 *   A hold for more refunds than debts (`INV-PAY-186`) is decided and written under this same lock, so it either sees the failure or is
 *   told of here.
 * - A refund that is not the club's (`not-resent`) can be the other half of such a pair: the debt had closed on the app's own,
 *   which failed first and is owed on a row. Its message tells an officer to pay the member, so it says there may be a row for
 *   the same money (`not-resent-may-be-held`), and what that row owes: the one held on this refund, whatever its amount, or
 *   else one of the same charge and amount, which can be the other of two equal debts.
 */

/** One refund this delivery is the first to see failed, and the open rows found owing what it was made for. */
export type FailureDecided = { stripeRefundId: string; owedOn: readonly string[] };

/** Why a failure raises no row, for its audit line; `owing`: an open row that had counted it by its amount owes that again. */
export function whyNoRowIsRaised({ movedDebt, owedOn, failingToo }: DebtStanding & { movedDebt: MovedDebt }, owing: boolean): string {
  const nothingNew = `so no new one is raised${owing ? ": the one that had counted it owes that amount again" : ""}`;
  if (movedDebt === "still-owed") return `what it was made for had moved to another card refund on this booking, which owes it or has settled it, ${nothingNew}`;
  if (owedOn.length > 0) return `what is still owed of what it was made for is on card refund ${owedOn.join(" and ")}, ${nothingNew}`;
  if (failingToo.length > 0) return `what it was made for was paid by refund ${failingToo.join(" and ")}, which has failed too and whose failure owes it, ${nothingNew}`;
  return `what it was made for was paid by another refund, so ${owing ? "no new one is raised: the one that had counted it owes that amount again" : "nothing more is owed"}`;
}

const toldNotResent = ({ outcome }: FailedLaterCardRefundDebt) => outcome === "not-resent" || outcome === "not-resent-answered";
/** Its own decision has just written the row's words, and tells the officers of it. */
const wroteItsRow = ({ outcome }: FailedLaterCardRefundDebt) => outcome.startsWith("raised") || outcome.startsWith("re-planned");

/** The payment as it stood before the refunds this delivery is the first to see failed did, and those refunds. Read before anything is decided. */
export async function paymentBeforeFailures(tx: Prisma.TransactionClient, paymentId: string, failedRefundIds: readonly string[]) {
  if (failedRefundIds.length === 0) return null;
  const payment: CardRefundOwedPaymentRow = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: DEAD_CARD_REFUND_PAYMENT_SELECT });
  return { payment: failedRefundIds.reduce(cardRefundPaymentBeforeFailure, payment), failedRefundIds };
}

/** What the officers are told, one alert to a row; or (`lost`) a held row someone wrote meanwhile, on which the caller rolls back. */
export async function tellOfHeldRows(
  tx: Prisma.TransactionClient,
  { paymentId, paymentTransactionId, before, failures, debts }: { paymentId: string; paymentTransactionId: string; before: Awaited<ReturnType<typeof paymentBeforeFailures>>; failures: readonly FailureDecided[]; debts: readonly FailedLaterCardRefundDebt[] },
): Promise<{ debts: FailedLaterCardRefundDebt[] } | { lost: { stripeRefundId: string; operationId: string } }> {
  if (failures.length === 0) return { debts: [...debts] };
  const open = await tx.paymentRecoveryOperation.findMany({ where: { paymentId, ...OPEN_CARD_REFUND_OPERATION_WHERE }, orderBy: CARD_REFUND_OPERATION_ORDER_BY });
  const names = (row: PaymentRecoveryOperation, stripeRefundId: string) => refundsToCheckIn(row.lastError).includes(stripeRefundId);
  const notResent = new Set(debts.filter(toldNotResent).map(({ stripeRefundId }) => stripeRefundId));
  const written = new Set(debts.filter(wroteItsRow).map(({ operationId }) => operationId));
  if (open.length === 0) return { debts: [...debts] };
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: DEAD_CARD_REFUND_PAYMENT_SELECT });
  // Compared over the whole delivery: read one failure at a time, a row that only two of them together leave owing is in neither.
  const owesMore = new Set(before ? openRowsOwingMore(before.payment, payment).map(({ operationId }) => operationId) : []);
  const held = open.flatMap((row) => {
    if (!isPaymentRecoveryOperationExhausted(row) || written.has(row.id)) return [];
    const failed: readonly string[] = failures.filter(({ stripeRefundId, owedOn }) => owedOn.includes(row.id) || names(row, stripeRefundId)).map(({ stripeRefundId }) => stripeRefundId);
    if (failed.length > 0) return [{ row, failed }];
    return before && (owesMore.has(row.id) || heldOnRefundsBeyondDebts(row.lastError)) ? [{ row, failed: before.failedRefundIds }] : [];
  });
  const owing = open.map((row) => ({ row, ...deadCardRefundStillOwed(payment, row.id) })).filter(({ owedCents }) => owedCents > 0);
  const rowOwingTheSame = (debt: FailedLaterCardRefundDebt) => {
    const heldOnIt = ({ row }: { row: PaymentRecoveryOperation }) => names(row, debt.stripeRefundId);
    const same = owing.filter(({ unsent }) => unsent.some((slice) => sameCardDebt(slice, { paymentTransactionId, amountCents: debt.amountCents })));
    return same.find(heldOnIt) ?? owing.find(heldOnIt) ?? same.find(({ row }) => isPaymentRecoveryOperationExhausted(row)) ?? same[0];
  };
  // Of a row whose slice a failure moved, the amounts can now say another refund pays it: a person adds up, and is not told that the row still owes.
  const paidSince = (debt: FailedLaterCardRefundDebt) => debt.outcome === "owed-on-held-row" && !owing.some(({ row }) => row.id === debt.operationId);
  const decided = debts.map((debt): FailedLaterCardRefundDebt => {
    if (paidSince(debt)) return { ...debt, outcome: "re-planned-may-be-paid" };
    const same = debt.outcome === "not-resent" ? rowOwingTheSame(debt) : undefined;
    return same ? { ...debt, outcome: "not-resent-may-be-held", operationId: same.row.id, rowOwesCents: same.owedCents } : debt;
  });
  /** Its own message already sends the officers to this row, or says where to settle what it was matched to. */
  const saidOf = (stripeRefundId: string, operationId: string) =>
    notResent.has(stripeRefundId) && decided.some((debt) => debt.stripeRefundId === stripeRefundId && (debt.outcome === "not-resent-answered" || debt.operationId === operationId));

  const counted = new Set(payment.refunds.filter(isCountedCardRefund).map(({ stripeRefundId }) => stripeRefundId));
  const answered = new Set(payment.dashboardRefundAnswers.filter((answer) => answer.answered).map(({ stripeRefundId }) => stripeRefundId));
  const recorded = new Set(payment.refunds.map(({ stripeRefundId }) => stripeRefundId));
  const told: FailedLaterCardRefundDebt[] = [];
  // Compare-and-set on what was read: a claim, a re-arm or a close in between means these words may be wrong.
  const rewrite = async (row: PaymentRecoveryOperation, lastError: string) =>
    (await tx.paymentRecoveryOperation.updateMany({
      where: { id: row.id, status: row.status, attempts: row.attempts, nextRetryAt: row.nextRetryAt, lastError: row.lastError, ...onPlanWhere(row.allocationPlan) },
      data: { lastError },
    })).count === 1;
  // The decision that moved the slice left the row's words to this: they do not say yet that the refund failed.
  for (const row of open) {
    const failed = debts.filter((debt) => debt.operationId === row.id && paidSince(debt)).map(({ stripeRefundId }) => stripeRefundId);
    if (failed.length === 0) continue;
    const paidBy = (cardRefundsAttributedByOperation(payment).get(row.id) ?? []).map(({ stripeRefundId }) => stripeRefundId);
    const text = stillHeldLastError(failedLaterLastError(failed.join(" and "), "re-planned-may-be-paid"), row.lastError, paidBy);
    if (!(await rewrite(row, text))) return { lost: { stripeRefundId: failed[0]!, operationId: row.id } };
  }
  for (const { row, failed } of held) {
    const owes = owing.find((each) => each.row.id === row.id);
    if (owes === undefined) continue;
    const { owedCents } = owes;
    const onlyAsked = toldToPayByBank(row) ? "pay-by-bank" : !stoppedOnlyToAsk(row) ? undefined
      : owedCents === owes.ownCents ? "still-sent" : !closesByBankForLess(row) ? "see-row" : unexplainedRefundsIn(row.lastError).some((id) => counted.has(id) && !answered.has(id)) ? "payment-short" : "pay-by-bank";
    const toCheck = [...new Set([...refundsToCheckIn(row.lastError), ...failed])];
    const text = heldRowRefundFailedLastError({ toCheck, failed: toCheck.filter((id) => recorded.has(id) && !counted.has(id)), before: row.lastError, sizedOnLedger: isSizedOnLedger(row), onlyAsked });
    if (!(await rewrite(row, text))) return { lost: { stripeRefundId: failed[0]!, operationId: row.id } };
    const [first, ...others] = failed.filter((id) => !saidOf(id, row.id));
    if (first === undefined) continue;
    told.push({ outcome: "owed-on-held-row", operationId: row.id, bookingId: row.bookingId, paymentIntentId: row.paymentIntentId, amountCents: owedCents, stripeRefundId: first, ...(others.length > 0 ? { otherRefundIds: others } : {}), ...(onlyAsked ? { onlyAsked } : {}) });
  }
  // The row's own alert names all it owes, so one that names the same row for no more would only repeat it, as would the one
  // its moved slice left. One about a refund that is not the club's does not: it says which refund, and not to pay for both.
  const repeated = (debt: FailedLaterCardRefundDebt) =>
    debt.outcome !== "not-resent-may-be-held" && told.some(({ operationId, amountCents }) => operationId === debt.operationId && (debt.outcome === "owed-on-held-row" || amountCents >= debt.amountCents));
  return { debts: [...decided.filter((debt) => !repeated(debt)), ...told] };
}

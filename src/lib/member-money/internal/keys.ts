/**
 * The ONE place a member-money event key is built (#4626, Ledger M3a; the M3
 * plan on #4515). A key names the business event a batch records, so a retry of
 * that event finds the batch it already posted. It is built only from stable
 * source identities and revisions, never wall-clock time, amounts or array
 * position (design section 3), and each part is checked so two different events
 * can never spell the same key.
 */
declare const eventKeyBrand: unique symbol;
/** A key only `memberMoneyEventKeys` produces: a plan cannot carry a hand-written one. */
export type MemberMoneyEventKey = string & { readonly [eventKeyBrand]: true };
const key = (value: string) => value as MemberMoneyEventKey;

function part(value: string, label: string): string {
  if (typeof value !== "string" || value.trim() !== value || value.length === 0 || (value.includes(":") || value.includes("|"))) {
    throw new Error(`A member-money event key's ${label} must be a non-empty identity without ':' or '|' or surrounding space.`);
  }
  return value;
}

function revision(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`A member-money event key's revision must be a non-negative integer; got ${value}.`);
  }
  return String(value);
}

/** The prefix of every key a builder makes for any id, read off the builder itself (`INV-SSOT`). */
export const eventKeyPrefixOf = (build: (id: string) => string) => build("x").slice(0, -1);

/** What every closure key of one review task starts with (`memberMoneyEventKeys.reviewClose`): its closures, found by prefix. */
export const reviewCloseKeyPrefix = (taskId: string) => `review-close:${part(taskId, "task id")}:`;

/** What joins a settlement's own receipt key to a later card payment's intent. */
export const GROUP_CARD_RECEIPT_KEY_PART = ":stripe:";
/** What every later card payment's receipt of one settlement starts with (`memberMoneyEventKeys.groupCardReceipt`). */
export const groupCardReceiptKeyPrefix = (settlementId: string) => `${memberMoneyEventKeys.groupReceipt(settlementId)}${GROUP_CARD_RECEIPT_KEY_PART}`;
/** What every later bank payment's receipt of one settlement starts with (`memberMoneyEventKeys.groupBankReceipt`). */
export const groupBankReceiptKeyPrefix = (settlementId: string) => `${memberMoneyEventKeys.groupReceipt(settlementId)}:xero:`;

/** What only a share's id holds, a task's own never: `part` refuses it in either half. */
export const GROUP_HAND_BACK_SHARE_SEPARATOR = ":";
/**
 * M6b (#4518, `INV-MONEY-058`): what names ONE JOINER'S SHARE of a group organiser's hand-back task, in its R05 (scope
 * `hand-back`) and its R14. The task repays several joiners' bookings at once, so its own id cannot name either.
 */
export const groupHandBackShareId = (taskId: string, bookingId: string) => `${part(taskId, "task")}${GROUP_HAND_BACK_SHARE_SEPARATOR}${part(bookingId, "booking")}`;

/** The task a share's id names; null for a task's own id. */
export const taskOfGroupHandBackShareId = (id: string) => (id.includes(GROUP_HAND_BACK_SHARE_SEPARATOR) ? id.split(GROUP_HAND_BACK_SHARE_SEPARATOR)[0]! : null);

/** What every `memberMoneyEventKeys.credit` key starts with, so the verifier can join a restore link to its application. */
export const CREDIT_EVENT_KEY_PREFIX = "credit:";

/** What every `memberMoneyEventKeys.refundUncollect` key starts with: a collection taken back for a refund, and its rest collected again. */
export const REFUND_UNCOLLECT_KEY_PREFIX = "refund-uncollect|";

export const memberMoneyEventKeys = {
  /** R01: once per booking, as the legacy confirmation posts once (`INV-MONEY-033`). */
  bookingCharge: (bookingId: string) => key(`booking-charge:${part(bookingId, "booking id")}`),
  /** R02/R03: one per modification row. */
  modification: (modificationId: string) => key(`modification:${part(modificationId, "modification id")}`),
  /** R04: a booking can be cancelled, restored and cancelled again, so the revision is part of the key. */
  cancellation: (bookingId: string, cancellationRevision: number) =>
    key(`cancellation:${part(bookingId, "booking id")}:${revision(cancellationRevision)}`),
  /**
   * R21: one per closure of a review task. A task can be reopened and closed
   * again, so the closure is named by the first legacy line it writes, as the
   * back-post is: a line is written once, so a retry finds its batch.
   */
  reviewClose: (taskId: string, firstLineId: string) =>
    key(`${reviewCloseKeyPrefix(taskId)}${part(firstLineId, "first legacy line id")}`),
  /**
   * R26: the booking-ledger back-post filling lines a door could not post, for a
   * booking whose R01 is in the journal (#4627). Named by the first legacy line
   * it posts: a line is written once, so a retry finds its batch, and a run that
   * writes nothing posts nothing.
   */
  backPost: (firstLineId: string) => key(`back-post:${part(firstLineId, "first legacy line id")}`),
  /**
   * #4628 (M3c): the one restatement a bank-transfer booking's legacy
   * confirmation may need, when the lines it writes add up to other than the
   * charge its binding R01 and pre-settlement edits left in the journal. A
   * booking is confirmed on the legacy ledger once (`INV-MONEY-033`), so once.
   */
  chargeRestatement: (bookingId: string) => key(`charge-restatement:${part(bookingId, "booking id")}`),
  /** D4: one transfer per merge of two members. */
  merge: (fromMemberId: string, toMemberId: string) =>
    key(`merge:${part(fromMemberId, "merged-away member id")}:${part(toMemberId, "surviving member id")}`),
  /**
   * #4517 (M5a): R09, R10 and R11 post once per legacy `MemberCredit` row (a grant, an application or a give-back),
   * so the row names its event. A restore is a row too, but takes its own prefix (`creditRestore`).
   */
  credit: (memberCreditId: string) => key(`${CREDIT_EVENT_KEY_PREFIX}${part(memberCreditId, "member credit id")}`),
  /** R10 restore: one per restore row, the new lot a cancellation hands back (`restoreCreditFromBooking`). */
  creditRestore: (restoreRowId: string) => key(`credit-restore:${part(restoreRowId, "restore row id")}`),
  /** D4 for credit: one transfer of the merged-away member's lots per merge of two members. */
  mergeCredit: (fromMemberId: string, toMemberId: string) =>
    key(`merge-credit:${part(fromMemberId, "merged-away member id")}:${part(toMemberId, "surviving member id")}`),
  /** R15: a settlement's first receipt, whatever paid it. Posted keys never change, so the first keeps this one. */
  groupReceipt: (id: string) => key(`group-receipt:${part(id, "settlement")}`),
  /**
   * R15 for each later card payment on the same settlement (ALP-1367): one refunded in full can be paid again, for a
   * joiner who came after, so the payment's own intent names its receipt.
   */
  groupCardReceipt: (id: string, paymentIntentId: string) => key(`${groupCardReceiptKeyPrefix(id)}${part(paymentIntentId, "group payment intent")}`),
  /** R15 for each later bank payment on the same settlement (ALP-1418), named by the Xero invoice it paid. */
  groupBankReceipt: (id: string, xeroInvoiceId: string) => key(`${groupBankReceiptKeyPrefix(id)}${part(xeroInvoiceId, "group payment invoice")}`),
  groupCollect: (id: string, bookingId: string) => key(`group-collect:${part(id, "settlement")}:${part(bookingId, "booking")}`),
  organiserExtraReceipt: (id: string) => key(`organiser-extra-receipt:${part(id, "transaction")}`),
  capture: (id: string) => key(`capture:${part(id, "capture intent")}`),
  /**
   * #4520 (M8 PR 2): R16, the fee Stripe kept on one balance transaction, all its `fee_details` components in one
   * batch. A balance transaction is immutable and carries one fee, so once per transaction.
   */
  stripeFee: (balanceTransactionId: string) => key(`stripe-fee:${part(balanceTransactionId, "balance transaction")}`),
  /** R17: a paid payout's transfer from Stripe clearing to the bank, named by the payout's own `payout` transaction. */
  stripePayout: (balanceTransactionId: string) => key(`stripe-payout:${part(balanceTransactionId, "balance transaction")}`),
  /** R17's opposite: the payout returned, named by its `payout_failure` or `payout_cancel` transaction. */
  stripePayoutReturn: (balanceTransactionId: string) => key(`stripe-payout-return:${part(balanceTransactionId, "balance transaction")}`),
  receipt: (transactionId: string, settlementLineId: string) => key(`receipt:${part(transactionId, "transaction")}:${part(settlementLineId, "settlement line")}`),
  collect: (receipt: MemberMoneyEventKey) => key(`collect|${receipt}`),
  chargeOpen: (id: string) => key(`charge-open:${part(id, "booking")}`),
  refundObligation: (scope: RefundObligationScope, id: string) => key(`refund-obligation|${scope}|${nestedPart(id)}`),
  refundFunding: (attemptKey: string) => key(`refund-funding|${nestedPart(attemptKey)}`),
  /**
   * #4516 (M4c): the collection a refund's funding must take back from its own receipt first (design section 4,
   * "Un-apply"), named by the funding event it makes room for. Its own event, never part of the funding batch: a
   * released reservation reverses its funding alone, so funding batches stay independent of each other.
   */
  refundUncollect: (funding: MemberMoneyEventKey) => key(`${REFUND_UNCOLLECT_KEY_PREFIX}${funding}`),
  refund: (id: string) => key(`refund:${part(id, "refund")}`),
  refundAnswer: (id: string) => key(`refund-answer:${part(id, "refund")}`),
  paidAnotherWay: (id: string) => key(`paid-another-way:${part(id, "record")}`),
  /** R14: a task's hand-back, or one joiner's share of a group organiser's (`groupHandBackShareId`). */
  handBackPaid: (id: string) => key(`hand-back-paid:${nestedPart(id)}`),
  /**
   * #4516 (owner decision, 15 Nov 2026, comment 6893252570): a hand-back reduced by card disputes lost for part of it,
   * named by the task and the lost disputes counted, sorted. A further reduction needs a further lost dispute, so
   * each reduction names a different set; the door refuses a replay, and the journal refuses a second part under a
   * name already posted (a dispute whose amount changed since).
   */
  handBackReduced: (taskId: string, lostDisputeIds: readonly string[]) => {
    if (lostDisputeIds.length === 0) throw new Error("A hand-back reduction names at least one lost dispute.");
    const ids = [...lostDisputeIds].map((id) => part(id, "dispute")).sort();
    if (ids.some((id) => id.includes(","))) throw new Error("A dispute id in a hand-back reduction key must contain no ','.");
    return key(`hand-back-reduced:${part(taskId, "task")}|${ids.join(",")}`);
  },
  /** The rest of a hand-back's debt, withdrawn when a reduced hand-back is dismissed (its debt is no longer whole). */
  handBackRestWithdrawn: (taskId: string) => key(`hand-back-rest-withdrawn:${part(taskId, "task")}`),
  /**
   * ALP-907 (owner decision, 18 Dec 2026): a hand-back a lost dispute had already reduced, reopened for less than it
   * was dismissed at. Named by the rest withdrawal its next dismissal would post (`handBackRestWithdrawn`'s chain tip
   * once the reopen has reversed the last one), which names that reversal: one per reopen, so a replay finds its batch.
   */
  handBackReopenedForLess: (nextRestWithdrawal: MemberMoneyEventKey) => key(`hand-back-reopened-for-less|${nextRestWithdrawal}`),
  /**
   * #5268 review: a dead card refund row's debt lowered by the developer's repair, named by the row and what explains
   * the lowering, sorted: procedure A names the Stripe refunds already on its charge, procedure B "closed". A further
   * lowering of one row needs a further refund, so each names a different set, and a replay finds its batch.
   */
  cardRefundRepairLowered: (operationId: string, explainedBy: readonly string[]) => {
    if (explainedBy.length === 0) throw new Error("A card refund repair's lowering names what explains it.");
    const ids = [...explainedBy].map((id) => part(id, "explanation")).sort();
    if (ids.some((id) => id.includes(","))) throw new Error("An explanation in a card refund repair key must contain no ','.");
    return key(`card-refund-repair-lowered:${part(operationId, "operation")}|${ids.join(",")}`);
  },
  /** #4516 review M1: one close-out per close record, so two kept rests of one debt each post their own. */
  refundCloseOut: (recordId: string) => key(`refund-close-out:${part(recordId, "close record")}`),
  keptCapture: (id: string) => key(`kept-capture:${part(id, "capture")}`),
  successor: (obligationKey: string, from: string, to: string) => key(`successor|${obligationKey}|${nestedPart(from)}|${nestedPart(to)}`),
  mergeResidue: (from: string, to: string, event: MemberMoneyEventKey) => key(`merge-residue:${part(from, "from")}:${part(to, "to")}|${event}`),
  /**
   * #4516 review: a receipt's credit that a merge's snapshot netted into the survivor's balance, named on the
   * owner that now collects it as a zero-net stand-in, so its application keeps the obligation's debtor.
   */
  mergeFollow: (event: MemberMoneyEventKey, to: string) => key(`merge-follow|${event}|${nestedPart(to)}`),
  /**
   * #5438 (owner decision, 27 Nov 2026): a refund family withdrawn whole after a merge closes on the survivor. Named by
   * the R05's exact reversal and the family's tip, so a replay of the withdrawal, or the repair, finds the one close.
   * The reversal key holds no '|'; the tip, an obligation key, follows it verbatim.
   */
  refundSuccessorClose: (reversal: MemberMoneyEventKey, tipKey: string) => {
    if (reversal.includes("|") || typeof tipKey !== "string" || tipKey.length === 0 || tipKey.trim() !== tipKey) {
      throw new Error("A refund successor close names an exact reversal key and a non-empty tip obligation key.");
    }
    return key(`refund-successor-close|${reversal}|${tipKey}`);
  },
  /**
   * #4519 (M7): R18, once per subscription charge row, posted in the transaction that creates it. A re-bill after a
   * void is a new charge row, so it has its own key.
   */
  subscriptionCharge: (chargeId: string) => key(`subscription-charge:${part(chargeId, "subscription charge id")}`),
  /** A member the billing run exempts for a season: one ZERO, named by the season row the run gave them. */
  subscriptionExemption: (subscriptionId: string) => key(`subscription-exemption:${part(subscriptionId, "subscription id")}`),
  /** R19: once per member, named by the fee's row (`MemberJoiningFeeCharge`), whose id is the member first charged. */
  joiningFee: (memberId: string) => key(`joining-fee:${part(memberId, "member id")}`),
  /** R08: the base of one charge's hand-recorded receipts. Unmarked and marked again is a new receipt, named by `memberMoneyChainKey`. */
  subscriptionManualReceipt: (chargeId: string) => key(`subscription-receipt:${part(chargeId, "subscription charge id")}`),
  /** R07: one Xero payment, named by its organisation and its own id. */
  subscriptionXeroReceipt: (tenantId: string, paymentId: string) =>
    key(`subscription-xero-receipt:${part(tenantId, "Xero tenant id")}:${part(paymentId, "Xero payment id")}`),
  /** The same for a joining fee (ALP-1394): the payment names it, so no second invoice can post it again. */
  joiningFeeXeroReceipt: (tenantId: string, paymentId: string) =>
    key(`joining-fee-xero-receipt:${part(tenantId, "Xero tenant id")}:${part(paymentId, "Xero payment id")}`),
  /** R20: what one participant's approved cancellation let off. */
  subscriptionCancellation: (participantId: string) => key(`subscription-cancellation:${part(participantId, "cancellation participant id")}`),
  /** What an age-up credit took off its season invoice (`INV-MONEY-053`). */
  subscriptionAgeUpCredit: (adjustmentId: string) => key(`subscription-age-up-credit:${part(adjustmentId, "age-up adjustment id")}`),
  /** The rest of a charge already partly let off, taken out whole by a re-bill or a close; an untouched one is reversed exactly. */
  subscriptionWithdrawn: (chargeId: string) => key(`subscription-withdrawn:${part(chargeId, "subscription charge id")}`),
  /** An exact whole-batch reversal: the database allows one per journal, so the journal names it. */
  reversal: (journalId: string) => key(`reversal:${part(journalId, "journal id")}`),
} as const;

/** An embedded identity may contain colons; a pipe always belongs to the builder. */
function nestedPart(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("|")) {
    throw new Error("A nested member-money identity must be non-empty and contain no '|'.");
  }
  return value;
}

export type RefundObligationScope = "cancellation" | "modification" | "refund-request" | "review" | "capture-return" | "hand-back";

/** What joins an obligation's key to its successor's: the successor builder and its readers below, and the deferred
 * check `member_money_batch_errors` (`split_part(..., '|for|', 1)`), which a format test pins. */
const SUCCESSOR = "|for|";

/** M4 identities. Composite arguments must themselves come from these builders. */
export const memberMoneyApplicationKeys = {
  application: (event: MemberMoneyEventKey, sourceIdentity: string, obligationKey: string) =>
    `${event}|${nestedPart(sourceIdentity)}|${obligationKey}`,
  /** #4517 (M5a): what a partial credit give-back keeps applied, collected again once per application it releases. */
  creditKeep: (event: MemberMoneyEventKey, releasedApplicationId: string, obligationKey: string) =>
    memberMoneyApplicationKeys.application(event, `${releasedApplicationId}:keep`, obligationKey),
  successor: (obligationKey: string, debtorKind: "MEMBER" | "ORGANISATION", id: string) =>
    `${obligationKey}${SUCCESSOR}${debtorKind}|${nestedPart(id)}`,
  /** What every successor of `obligationKey` starts with, at any depth of its chain. */
  successorPrefix: (obligationKey: string) => `${obligationKey}${SUCCESSOR}`,
  /** Whether `candidate` is a successor `successor` built from `obligationKey`, at any depth of its chain. */
  succeeds: (candidate: string, obligationKey: string) => candidate.startsWith(memberMoneyApplicationKeys.successorPrefix(obligationKey)),
  /** The root key a successor chain started from: the key itself for a root obligation. */
  root: (obligationKey: string) => obligationKey.split(SUCCESSOR)[0]!,
};

/** The first posting uses the base; a retry after reversal names that exact reversal. */
export function memberMoneyChainKey(base: MemberMoneyEventKey, reversalJournalId?: string): MemberMoneyEventKey {
  return reversalJournalId === undefined ? base : key(`${base}|after|${nestedPart(reversalJournalId)}`);
}

/** Walk exact reversal identities; a retry returns the same live tip. No revision counter or clock. */
export async function walkMemberMoneyChain(
  base: MemberMoneyEventKey,
  find: (eventKey: MemberMoneyEventKey) => Promise<{ reversedBy: { id: string } | null } | null>,
): Promise<MemberMoneyEventKey> {
  let current = base;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(current)) throw new Error("Cyclic member-money reversal chain");
    seen.add(current);
    const journal = await find(current);
    if (!journal?.reversedBy) return current;
    current = memberMoneyChainKey(base, journal.reversedBy.id);
  }
}

/**
 * #4997 (the interim Stripe fee and payout poster): the three outbox queue
 * types, their stored request and the Xero link roles. A leaf, so the payload
 * registry, the retry and the error-code reader name the types without taking
 * the poster (`xero-stripe-provider-postings.ts`).
 *
 * The stored request names the queue type and, once a run has chosen one, the
 * document date it sent: nothing else. The Stripe fact is read from the
 * `StripeXeroPosting` row the operation's `localId` names, so no Stripe id sits
 * in a payload (`INV-INT-026`).
 */
import { z } from "zod";
import { isCalendarDate } from "@/lib/club-time";
import { asRecord } from "@/lib/xero-json";
import type { QueuedOutboxExpectedOperation } from "@/lib/xero-operation-outbox-payload";

export const XERO_OUTBOX_STRIPE_FEE_TYPE = "STRIPE_FEE_POSTING" as const;
export const XERO_OUTBOX_STRIPE_PAYOUT_TYPE = "STRIPE_PAYOUT_TRANSFER" as const;
export const XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE = "STRIPE_PAYOUT_RETURN_TRANSFER" as const;

export const STRIPE_XERO_QUEUE_TYPES = [
  XERO_OUTBOX_STRIPE_FEE_TYPE,
  XERO_OUTBOX_STRIPE_PAYOUT_TYPE,
  XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE,
] as const;
export type StripeXeroQueueType = (typeof STRIPE_XERO_QUEUE_TYPES)[number];

/** The operation's and the link's `localModel`: the posting record. */
export const STRIPE_XERO_POSTING_LOCAL_MODEL = "StripeXeroPosting" as const;

/** `XeroObjectLink.role` of each document, the marker Ledger M13 adopts by. */
export const STRIPE_XERO_POSTING_ROLES = {
  feeSpend: "STRIPE_FEE_SPEND_MONEY",
  feeReceive: "STRIPE_FEE_RECEIVE_MONEY",
  payout: "STRIPE_PAYOUT_TRANSFER",
  payoutReturn: "STRIPE_PAYOUT_RETURN_TRANSFER",
} as const;

export interface StripeXeroPostingPayload {
  queueType: StripeXeroQueueType;
  /**
   * The document date a run chose and sent under, `YYYY-MM-DD`. A later run
   * sends the same date and key after an answer that proved nothing (a
   * timeout), and changes it only after Xero definitely refused the date.
   */
  sentDocumentDate?: string;
  /** The Xero lock day a re-dated fee's `sentDocumentDate` was chosen against, so its record names it. */
  sentLockDay?: string;
}

export function isStripeXeroQueueType(value: unknown): value is StripeXeroQueueType {
  return (STRIPE_XERO_QUEUE_TYPES as readonly unknown[]).includes(value);
}

export function readStripeXeroPostingPayload(value: unknown): StripeXeroPostingPayload | null {
  const payload = asRecord(value);
  if (!payload || !isStripeXeroQueueType(payload.queueType)) return null;
  const { sentDocumentDate, sentLockDay } = payload;
  if (sentDocumentDate === undefined) return { queueType: payload.queueType };
  if (!isCalendarDate(sentDocumentDate) || (sentLockDay !== undefined && !isCalendarDate(sentLockDay))) return null;
  return { queueType: payload.queueType, sentDocumentDate, ...(sentLockDay === undefined ? {} : { sentLockDay }) };
}

export function isStripeXeroPostingPayload(payload: { queueType?: unknown } | null | undefined): payload is StripeXeroPostingPayload {
  return isStripeXeroQueueType(payload?.queueType);
}

/** The operation each type's row is: a bank transaction for a fee, a bank transfer for a payout or return. */
export function stripeXeroExpectedOperation(queueType: StripeXeroQueueType): QueuedOutboxExpectedOperation {
  const entityType = queueType === XERO_OUTBOX_STRIPE_FEE_TYPE ? "BANK_TRANSACTION" : "BANK_TRANSFER";
  return { entityType, operationType: "CREATE", localModels: [STRIPE_XERO_POSTING_LOCAL_MODEL] };
}

/** What Retry calls a failed or held posting; it goes back to the outbox, which re-reads the lock and the payout first. */
export function stripeXeroPostingRetryLabel(op: { queueType?: string | null }): string | null {
  if (op.queueType === XERO_OUTBOX_STRIPE_FEE_TYPE) return "Stripe fee posting";
  if (op.queueType === XERO_OUTBOX_STRIPE_PAYOUT_TYPE) return "Stripe payout transfer";
  if (op.queueType === XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE) return "Stripe payout return transfer";
  return null;
}

/**
 * Why a posting operation ended without a document, as `lastErrorCode`.
 * `XERO_PERIOD_LOCKED`: a payout or return dated on or before Xero's lock,
 * held, never re-dated (owner, 11 Nov 2026). `XERO_PERIOD_LOCK_UNEXPLAINED`: Xero
 * kept refusing a fee for a lock the app could not read. `POSTING_SWITCHED_OFF`
 * `PAYOUT_FAILED_BEFORE_SEND` and `BEFORE_POSTING_START_DATE` cancel an operation
 * that sent nothing.
 */
export const STRIPE_XERO_POSTING_CODES = {
  periodLocked: "XERO_PERIOD_LOCKED",
  lockUnexplained: "XERO_PERIOD_LOCK_UNEXPLAINED",
  switchedOff: "POSTING_SWITCHED_OFF",
  payoutFailed: "PAYOUT_FAILED_BEFORE_SEND",
  beforeStartDate: "BEFORE_POSTING_START_DATE",
  referenceConflict: "XERO_REFERENCE_CONFLICT",
} as const;
export type StripeXeroPostingCode = (typeof STRIPE_XERO_POSTING_CODES)[keyof typeof STRIPE_XERO_POSTING_CODES];

/**
 * Whether a Stripe posting's operation is held for a locked Xero period: FAILED
 * with `XERO_PERIOD_LOCKED`, and never a fee, which is re-dated past a lock
 * instead (owner, 11 Nov 2026). The one rule the clearing report and the
 * health line share.
 */
export function isStripeXeroHeldForLock(operation: { fee: boolean; status: string; lastErrorCode: string | null }): boolean {
  return !operation.fee && operation.status === "FAILED" && operation.lastErrorCode === STRIPE_XERO_POSTING_CODES.periodLocked;
}

// What the treasurer does about a held or failed posting: one wording for the
// health line, the clearing report and the hold message in Xero Operations.

/** While posting is on, for a payout or return held for a locked period. */
export const STRIPE_XERO_HELD_WHILE_ON =
  "Unlock the period in Xero and press Retry, or, if it was already entered by hand, use Resolve in Xero with that entry's date and amount in the reason. Retry cancels a held payout dated before the current start date: enter that one in Xero by hand if it is not already there.";

/**
 * While posting is off, for a held or failed posting. The handler then sends
 * nothing new (`planStripeXeroCancel`): with an earlier send on record it looks
 * the reference up and adopts what Xero holds, and otherwise it cancels. Resolve
 * in Xero takes only a failed row, so a cancelled one is entered by hand.
 */
export const STRIPE_XERO_WHILE_OFF =
  "While posting is switched off, Retry sends nothing new: it adopts the document if Xero already holds one for this posting, and otherwise cancels the posting. Enter a cancelled one in Xero by hand.";

/** Added to the switched-off advice only when this release lets a start date be saved. */
export const STRIPE_XERO_SWITCH_ON_FIRST = "Or switch posting on again before pressing Retry.";

/** What a period-locked hold records beside its message: the lock Xero had then, for the clearing report (PR 2b). */
const HELD_FACTS = z.object({ stripeDate: z.string(), lockDay: z.string().nullable() });
export type StripeXeroHeldFacts = z.infer<typeof HELD_FACTS>;

/**
 * A posting the handler stopped, with the code the operation records
 * (`namedXeroErrorCode`). The operation stores the error as its response, so
 * `facts`, when given, is stored with it (`stripeXeroHeldFactsOf` reads it).
 */
export class StripeXeroPostingStop extends Error {
  override readonly name = "StripeXeroPostingStop";
  constructor(readonly code: StripeXeroPostingCode, message: string, readonly facts?: StripeXeroHeldFacts) {
    super(message);
  }
}

/** The held facts in a failed operation's stored response, or null when it recorded none. */
export function stripeXeroHeldFactsOf(responsePayload: unknown): StripeXeroHeldFacts | null {
  const parsed = z.object({ facts: HELD_FACTS }).safeParse(responsePayload);
  return parsed.success ? parsed.data.facts : null;
}

export function isStripeXeroPostingStop(error: unknown): error is StripeXeroPostingStop {
  return error instanceof StripeXeroPostingStop;
}

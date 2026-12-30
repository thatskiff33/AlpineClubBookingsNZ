/**
 * #3953 (`INV-PAY-139`): the queued payload of the operation that records a
 * booking change's card capture against the Xero invoice that bills it, when
 * no supplementary invoice was waiting on that capture. A leaf - it imports
 * nothing of the outbox - so the outbox's payload parser and the worker
 * (`additional-capture-xero-receipt.ts`) read one shape (`INV-SSOT`).
 */
import { isCalendarDate } from "@/lib/club-time";
import { asRecord, readNumber, readString } from "@/lib/xero-json";

export const XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE = "ADDITIONAL_CAPTURE_RECEIPT";

/** Which invoice the capture is recorded against. */
export type AdditionalCaptureReceiptTarget = "GAP_INVOICE" | "CHANGE_INVOICE" | "PRIMARY_INVOICE";

/** One invoice's share of the capture. The top-level plan fields are always this list's first leg. */
export interface AdditionalCaptureReceiptLeg {
  target: AdditionalCaptureReceiptTarget;
  invoiceId: string;
  amountCents: number;
}

/**
 * The payments the worker decided to write, stored on the row BEFORE it calls
 * Xero. A retry re-uses them as they stand - the same invoices, amounts, date
 * and Xero keys - and never decides again. The top-level fields copy the first
 * leg, so a previous release that does not know about `legs` still sends that
 * leg and only that leg. A row stored before legs existed has no `legs` field:
 * it is one leg, the top-level fields. In the deploy window an older release
 * that picks up a retry finds leg 0's link and completes the row without the
 * later legs or an alert; the repair dry run names such a finished row with
 * unlinked legs for an officer (`xero-booking-repair-additional-capture`).
 */
export interface AdditionalCaptureReceiptPlan {
  target: AdditionalCaptureReceiptTarget;
  invoiceId: string;
  amountCents: number;
  /** The capture's cents this receipt records; more than the legs' sum when some is left for an officer. */
  capturedCents: number;
  /** `YYYY-MM-DD`, the club day of the payment. */
  date: string;
  /** Every invoice this receipt pays, in order. Always present once the payload has been read. */
  legs: AdditionalCaptureReceiptLeg[];
  /**
   * The invoices the decision was taken against, in order, including one this
   * receipt did not need because an earlier invoice had room, and
   * `pending:<operation>` for one not in Xero yet. Absent on a legacy row:
   * that row's one invoice is `invoiceId`.
   */
  targetInvoiceIds?: string[];
  /**
   * #4380: the credit-release sweep's share the plan left out of
   * `capturedCents` (0 where none). Absent on a row planned before #4380.
   */
  creditReleaseCents?: number;
  /**
   * ALP-1328 (`INV-PAY-191`): the paying supplementary invoices (outbox
   * operations) the plan left their own cents to, out of `capturedCents`. An
   * officer's Retry of one still records its payment (`anchorCaptureHasReceipt`).
   * Absent where there were none, and on a row planned before ALP-1328.
   */
  payingOperationIds?: string[];
  /** ALP-1328: some of the money may be for another change's invoice that does not name the payment, so an officer is told whatever the legs came to. */
  disputed?: "carried" | "unnamed";
}

export interface QueuedAdditionalCaptureReceiptOutboxPayload {
  queueType: typeof XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE;
  bookingId: string;
  paymentId: string;
  paymentTransactionId: string;
  paymentIntentId: string;
  plan?: AdditionalCaptureReceiptPlan;
}

function readTarget(value: unknown): AdditionalCaptureReceiptTarget | null {
  return value === "GAP_INVOICE" || value === "CHANGE_INVOICE" || value === "PRIMARY_INVOICE" ? value : null;
}

function readLeg(value: unknown): AdditionalCaptureReceiptLeg | null {
  const leg = asRecord(value);
  if (!leg) return null;
  const target = readTarget(leg.target);
  const invoiceId = readString(leg.invoiceId);
  const amountCents = readNumber(leg.amountCents);
  if (!target || !invoiceId || amountCents === null || !Number.isInteger(amountCents) || amountCents <= 0) return null;
  return { target, invoiceId, amountCents };
}

/**
 * The plan, or null when it cannot be trusted. A legacy plan with no `legs`
 * is one leg. A plan whose legs repeat an invoice, sum to more than the
 * capture, or disagree with the top-level copy of the first leg is unreadable:
 * a retry must not invent a second reading.
 */
function readPlan(value: unknown): AdditionalCaptureReceiptPlan | null {
  const plan = asRecord(value);
  if (!plan) return null;
  const target = readTarget(plan.target);
  const invoiceId = readString(plan.invoiceId);
  const amountCents = readNumber(plan.amountCents);
  const capturedCents = readNumber(plan.capturedCents);
  const date = readString(plan.date);
  if (
    !target ||
    !invoiceId ||
    amountCents === null ||
    !Number.isInteger(amountCents) ||
    amountCents <= 0 ||
    capturedCents === null ||
    !Number.isInteger(capturedCents) ||
    capturedCents < amountCents ||
    !date ||
    // Strict, unlike `nomination.ts`'s loose read of stored applications: this
    // code writes the plan's date from a real day, a non-day can only be
    // corruption, and Xero would refuse it as an invoice payment date.
    !isCalendarDate(date)
  ) {
    return null;
  }
  let legs: AdditionalCaptureReceiptLeg[];
  if (plan.legs === undefined) {
    legs = [{ target, invoiceId, amountCents }];
  } else if (!Array.isArray(plan.legs) || plan.legs.length === 0) {
    return null;
  } else {
    const parsed: AdditionalCaptureReceiptLeg[] = [];
    const seen = new Set<string>();
    for (const raw of plan.legs) {
      const leg = readLeg(raw);
      if (!leg || seen.has(leg.invoiceId)) return null;
      seen.add(leg.invoiceId);
      parsed.push(leg);
    }
    const sum = parsed.reduce((total, leg) => total + leg.amountCents, 0);
    const first = parsed[0];
    if (!first || sum > capturedCents || first.target !== target || first.invoiceId !== invoiceId || first.amountCents !== amountCents) {
      return null;
    }
    legs = parsed;
  }
  const creditReleaseCents = readNumber(plan.creditReleaseCents);
  if (plan.creditReleaseCents !== undefined && (creditReleaseCents === null || !Number.isInteger(creditReleaseCents) || creditReleaseCents < 0)) {
    return null;
  }
  const paying = plan.payingOperationIds;
  if (paying !== undefined && (!Array.isArray(paying) || paying.some((id) => typeof id !== "string" || id.length === 0))) return null;
  const share = {
    ...(creditReleaseCents === null ? {} : { creditReleaseCents }),
    ...(paying === undefined ? {} : { payingOperationIds: paying as string[] }),
    ...(plan.disputed === "carried" || plan.disputed === "unnamed" ? { disputed: plan.disputed as "carried" | "unnamed" } : {}),
  };
  if (plan.targetInvoiceIds === undefined) return { target, invoiceId, amountCents, capturedCents, date, legs, ...share };
  if (!Array.isArray(plan.targetInvoiceIds) || plan.targetInvoiceIds.some((id) => typeof id !== "string" || id.length === 0)) return null;
  const targetInvoiceIds = plan.targetInvoiceIds as string[];
  if (new Set(targetInvoiceIds).size !== targetInvoiceIds.length) return null;
  let from = 0;
  for (const leg of legs) {
    const at = targetInvoiceIds.indexOf(leg.invoiceId, from);
    if (at < 0) return null;
    from = at + 1;
  }
  return { target, invoiceId, amountCents, capturedCents, date, legs, targetInvoiceIds, ...share };
}

/** What of a stored plan no invoice could take. */
export function receiptUnrecordedCents(plan: AdditionalCaptureReceiptPlan): number {
  const recorded = plan.legs.reduce((total, leg) => total + leg.amountCents, 0);
  return Math.max(0, plan.capturedCents - recorded);
}

/**
 * A receipt that decided on more than one invoice and has not linked them all.
 * The repair tool's dry run says so, including a crash between the payments.
 * Null when there is nothing to show.
 */
export function splitReceiptLegsSummary(plan: AdditionalCaptureReceiptPlan | null, linkedCount: number): string | null {
  if (!plan || plan.legs.length < 2 || linkedCount >= plan.legs.length) return null;
  return `receipt planned ${plan.legs.length} legs, ${linkedCount} linked`;
}

/**
 * The payload, or null when it is not a readable one. A stored plan that does
 * not parse makes the whole payload unreadable rather than silently dropping
 * it: a dropped plan would let a retry decide again.
 */
export function readAdditionalCaptureReceiptPayload(
  value: unknown,
): QueuedAdditionalCaptureReceiptOutboxPayload | null {
  const payload = asRecord(value);
  if (!payload || payload.queueType !== XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE) return null;
  const bookingId = readString(payload.bookingId);
  const paymentId = readString(payload.paymentId);
  const paymentTransactionId = readString(payload.paymentTransactionId);
  const paymentIntentId = readString(payload.paymentIntentId);
  if (!bookingId || !paymentId || !paymentTransactionId || !paymentIntentId) return null;
  const base = {
    queueType: XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE,
    bookingId,
    paymentId,
    paymentTransactionId,
    paymentIntentId,
  } as const;
  if (payload.plan === undefined || payload.plan === null) return base;
  const plan = readPlan(payload.plan);
  return plan ? { ...base, plan } : null;
}

/**
 * #3953 review round 1: the #3980 gap invoice's queued payload names itself,
 * and the captures its own Stripe payment takes (`attributeGapCash`), so each
 * of those captures has one recorder. The supplementary handler keeps its
 * queued payload when it sends, so the names survive the send.
 */
export const GAP_COVERED_INTENTS_KEY = "coveredPaymentIntentIds";
export const GAP_COVERED_CENTS_KEY = "coveredCaptureCents";
/** ALP-1070 (`INV-PAY-136`): every edit the combined amount bills, the one the row is anchored on included. */
const GAP_BILLED_CHANGES_KEY = "billedChangeIds";

export function primaryInvoiceGapPayload(
  gap:
    | {
        coveredCaptures: ReadonlyArray<{ paymentIntentId: string; cents: number }>;
        billedChangeIds?: readonly string[];
      }
    | undefined,
): Record<string, unknown> {
  if (!gap) return {};
  return {
    primaryInvoiceGap: true,
    // Only when given: the unpaid rewrite below re-states the captures alone and must keep the edits stored.
    ...(gap.billedChangeIds ? { [GAP_BILLED_CHANGES_KEY]: [...gap.billedChangeIds] } : {}),
    [GAP_COVERED_INTENTS_KEY]: gap.coveredCaptures.map((capture) => capture.paymentIntentId),
    [GAP_COVERED_CENTS_KEY]: Object.fromEntries(gap.coveredCaptures.map((capture) => [capture.paymentIntentId, capture.cents])),
  };
}

/**
 * Whether a queued supplementary invoice is the primary invoice's gap invoice, as {@link primaryInvoiceGapPayload} marks it.
 * The type names the mark, so a payload without it stays a payload where the answer is no.
 */
export function isPrimaryInvoiceGapPayload(
  payload: Record<string, unknown> | null,
): payload is Record<string, unknown> & { primaryInvoiceGap: true } {
  return payload?.primaryInvoiceGap === true;
}

/** The edits a gap invoice's stored payload says it bills; null on one queued before ALP-1070 stored them. */
export function readGapBilledChangeIds(payload: Record<string, unknown>): string[] | null {
  const ids = payload[GAP_BILLED_CHANGES_KEY];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : null;
}

/**
 * #4494 (`INV-ADDPAY-046`): a gap invoice's queued payload turned unpaid at
 * its send, because a capture it would pay from overlaps the credit-release
 * sweep's share. Where its payment provably never reached Xero it names no
 * capture, as the enqueue writes an unpaid one. Where an earlier attempt's
 * payment may be in Xero (`keepCoverage`) it keeps the captures it named, so
 * the sweep's overlap hold still sees them and never records on top.
 */
export function unpaidPrimaryInvoiceGapPayload(
  payload: Record<string, unknown>,
  options: { keepCoverage: boolean },
): Record<string, unknown> {
  return {
    ...payload,
    recordPayment: false,
    ...(options.keepCoverage ? {} : primaryInvoiceGapPayload({ coveredCaptures: [] })),
  };
}

/** How every "another writer records this capture" reason starts: the enqueue's refusal and the worker's stand-down. */
export const RECORDED_BY_ANOTHER_WRITER_PREFIX = "recorded-by-";

/**
 * #4381 (owner decision 28 Nov 2026 on #4381; `INV-PAY-144`, `INV-SSOT`): A
 * RECEIPT ROW THAT STOOD DOWN FOR ANOTHER WRITER - the worker finished it
 * SUCCEEDED with `skipped: "recorded-by-..."` and sent nothing, because the
 * primary invoice, a supplementary invoice, a kept-capture invoice or the
 * credit-release sweep already records the capture. Such a row is not the
 * capture's record and no receipt is on its way: a paid-another-way close's
 * plan, the document reading and the repair tool all read it here, never as a
 * live receipt.
 */
export function additionalCaptureReceiptStoodDown(row: { status: string; responsePayload?: unknown }): boolean {
  return stoodDownFor(row)?.startsWith(RECORDED_BY_ANOTHER_WRITER_PREFIX) ?? false;
}

/** Why a finished row sent nothing, or null. */
const stoodDownFor = (row: { status: string; responsePayload?: unknown }): string | null =>
  row.status === "SUCCEEDED" ? readString(asRecord(row.responsePayload)?.skipped) : null;

/**
 * ALP-1328 (`INV-PAY-191`): A RECEIPT ROW THAT FINISHED BECAUSE A SUPPLEMENTARY
 * INVOICE WAS SAID TO RECORD THE CAPTURE. Code from before `INV-PAY-191`, still
 * running during a deploy, says so even where that invoice bills only part. With
 * no payment linked such a row is no receipt: the enqueue and the repair report
 * ask who records the capture again (`readCaptureRecorder`).
 */
export const receiptLeftToSupplementaryInvoice = (row: { status: string; responsePayload?: unknown }): boolean =>
  stoodDownFor(row) === `${RECORDED_BY_ANOTHER_WRITER_PREFIX}supplementary-invoice`;

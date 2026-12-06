import type { LineItem } from "xero-node";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { invoiceLineItemsTotalCents } from "@/lib/xero-modification-line-items";

/** One line whose tax Xero holds differently from the tax the app sent (#5208). */
export interface XeroLineTaxMismatch {
  /** The line's position in the request, which Xero keeps in its reply. */
  index: number;
  sentCents: number;
  /** Null when Xero's line carries no readable tax amount, or there is no such line. */
  xeroCents: number | null;
}

/**
 * The lines whose tax Xero did not keep (#5208, owner decision 18 Nov 2026).
 * Pure. Lines pair by position, and only a line whose request carried a
 * `taxAmount` is compared: a line sent without one carries Xero's own figure,
 * which is never a mismatch. Both sides convert through `providerAmountToCents`.
 */
export function lineTaxMismatches(sent: ReadonlyArray<LineItem>, returned: ReadonlyArray<LineItem>): XeroLineTaxMismatch[] {
  const mismatches: XeroLineTaxMismatch[] = [];
  sent.forEach((line, index) => {
    const sentCents = providerAmountToCents(line.taxAmount);
    if (sentCents === null) return;
    const xeroCents = providerAmountToCents(returned[index]?.taxAmount);
    if (xeroCents !== sentCents) mismatches.push({ index, sentCents, xeroCents });
  });
  return mismatches;
}

/** Whether two requests carry the same tax on every line: the same lines, each with the same `taxAmount` cents or none. */
export function lineTaxAmountsMatch(a: ReadonlyArray<LineItem>, b: ReadonlyArray<LineItem>): boolean {
  return a.length === b.length && a.every((line, index) => providerAmountToCents(line.taxAmount) === providerAmountToCents(b[index]!.taxAmount));
}

/**
 * #5473 review: how an earlier attempt under a document's idempotency key
 * ended, as far as its operation shows. RAISED: the operation holds the
 * document's id, or its stored response names one. REFUSED: its stored
 * response proves Xero refused it and raised nothing
 * (`responseProvesXeroRefusedCreate`). UNKNOWN: anything else, a lost reply or
 * an attempt still in flight among them.
 */
export type EarlierXeroAttemptOutcome = "RAISED" | "REFUSED" | "UNKNOWN";

/** The lines an earlier attempt under a document's idempotency key stored, and how it ended (`readEarlierXeroAttempts`). */
export interface EarlierXeroAttempt {
  lines: ReadonlyArray<LineItem>;
  outcome: EarlierXeroAttemptOutcome;
}

/**
 * #5473: whether an earlier attempt under the same idempotency key billed what
 * this attempt bills and sent other line tax, and may have raised the document
 * (every attempt counts unless its outcome is REFUSED: the same reasoning as
 * `INV-INT-041`). Xero
 * answers a replayed create with the document the first request raised, so its
 * reply may then hold that attempt's tax, not this one's. An earlier attempt
 * billing another total (a restated amount) is another document and never
 * explains this reply.
 */
export function earlierAttemptSentOtherLineTax(earlierAttempts: ReadonlyArray<EarlierXeroAttempt>, sent: ReadonlyArray<LineItem>): boolean {
  const sentCents = invoiceLineItemsTotalCents(sent);
  return earlierAttempts.some(({ lines, outcome }) => outcome !== "REFUSED" && invoiceLineItemsTotalCents(lines) === sentCents && !lineTaxAmountsMatch(lines, sent));
}

/** Whether Xero's reply carries the lines sent, each billing the same cents. */
export function billsTheSameLines(sent: ReadonlyArray<LineItem>, returned: ReadonlyArray<LineItem>): boolean {
  return sent.length === returned.length
    && sent.every((line, index) => invoiceLineItemsTotalCents([line]) === invoiceLineItemsTotalCents([returned[index]!]));
}

/**
 * #5473 review: the earlier attempts whose document Xero's reply may be,
 * oldest first (Xero keeps the document the first request under the key
 * raised). One counts when it sent other line tax than this attempt and may
 * have raised a document (`earlierAttemptSentOtherLineTax`), and the reply
 * holds its lines: the same cents on each, and the tax it sent wherever it
 * sent any. The one test both the safeguard (which records no mismatch when
 * any attempt counts) and a slice document's manifest
 * (`confirmBilledSliceDocument`) apply, so the one never calls a reply an
 * earlier attempt's while the other holds it to the lines sent.
 */
export function earlierAttemptsExplainingReply(
  /** Newest first, as `readEarlierXeroAttempts` returns them. */
  earlierAttempts: ReadonlyArray<EarlierXeroAttempt>,
  sent: ReadonlyArray<LineItem>,
  returned: ReadonlyArray<LineItem>,
): EarlierXeroAttempt[] {
  return [...earlierAttempts].reverse().filter((earlier) =>
    earlierAttemptSentOtherLineTax([earlier], sent) && billsTheSameLines(earlier.lines, returned) && lineTaxMismatches(earlier.lines, returned).length === 0);
}

const isWholeCents = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

/** The mismatches a stored `XeroTaxOverrideMismatch.lines` column holds; an entry of any other shape is dropped. */
export function parseStoredLineTaxMismatches(value: unknown): XeroLineTaxMismatch[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return [];
    const { index, sentCents, xeroCents } = entry as Record<string, unknown>;
    if (!isWholeCents(index) || !isWholeCents(sentCents) || (xeroCents !== null && !isWholeCents(xeroCents))) return [];
    return [{ index, sentCents, xeroCents }];
  });
}

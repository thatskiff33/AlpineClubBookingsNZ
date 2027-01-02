/**
 * #5204 (`INV-PAY-168`): why an overpayment or prepayment could not be spent
 * on, or returned from, a booking invoice, as the operation records it. A leaf
 * module: the failure writer reads the code (`namedXeroErrorCode`), and the
 * finance queue and the repair check show the message, without importing the
 * worker.
 */
import { getXeroErrorBodyMessage, getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { responseProvesXeroRefusedCreate } from "@/lib/xero-json";

/** The exact words finance sees when a locked or closed period stops a return (owner text, #5204). */
export const CASH_CREDIT_RETURN_PERIOD_LOCKED_MESSAGE =
  "Xero could not return this credit because the accounting period is locked or closed. Finance needs to resolve this in Xero, then retry. The invoice has not been cleared.";

export const XERO_CASH_CREDIT_REFUSAL_CODES = {
  /** The document's contact is not the invoice's; Xero refuses that since 8 Oct 2026. */
  contactMismatch: "CASH_CREDIT_CONTACT_MISMATCH",
  /** The document no longer holds the cents (spent or voided in Xero first). */
  exhausted: "CASH_CREDIT_EXHAUSTED",
  /** A spend Xero itself refused when asked to allocate, for its stated reason. */
  spendRefused: "CASH_CREDIT_SPEND_REFUSED",
  /** A return Xero refused because the period is locked or closed. */
  returnPeriodLocked: "CASH_CREDIT_RETURN_PERIOD_LOCKED",
  /** A return Xero refused for any other stated reason. */
  returnRefused: "CASH_CREDIT_RETURN_REFUSED",
} as const;

export type XeroCashCreditRefusalCode =
  (typeof XERO_CASH_CREDIT_REFUSAL_CODES)[keyof typeof XERO_CASH_CREDIT_REFUSAL_CODES];

/** Whether a failed operation's `lastErrorCode` is one of these refusals: finance acts before any retry. */
export function isXeroCashCreditRefusalCode(code: string | null): code is XeroCashCreditRefusalCode {
  return code !== null && (Object.values(XERO_CASH_CREDIT_REFUSAL_CODES) as string[]).includes(code);
}

/**
 * A spend or return that must stop for finance rather than retry by itself.
 * The request that raised it changed nothing in Xero (a return refused at its
 * re-allocation has already removed the old allocation, and says so), and no
 * credit note is ever minted in its place (owner decision, 17 Nov 2026).
 */
export class XeroCashCreditRefusalError extends Error {
  override readonly name = "XeroCashCreditRefusalError";
  constructor(
    readonly code: XeroCashCreditRefusalCode,
    message: string,
  ) {
    super(message);
  }
}

export function isXeroCashCreditRefusalError(error: unknown): error is XeroCashCreditRefusalError {
  return error instanceof XeroCashCreditRefusalError;
}

/** Xero's 400: it read the request and said no, so trying again changes nothing until someone acts. */
export function isXeroValidationRefusal(error: unknown): boolean {
  return getXeroErrorStatusCode(error) === 400;
}

/** Xero's wording for a change it refuses because of a lock date or a closed period. */
export function isLockedPeriodRefusal(error: unknown): boolean {
  return /lock date|lock period|locked period|period lock|period is (locked|closed)|closed period|period (has been )?closed|financial year (is |has been )?closed/i.test(
    xeroRefusalReason(error),
  );
}

/**
 * Whether a thrown Xero error proves a lock-date refusal that created
 * nothing. Shape first (a 400 validation refusal with no unanswered earlier
 * try), then Xero's lock wording; the wording alone never counts.
 */
export function isDefiniteXeroPeriodLockRefusal(error: unknown): boolean {
  return responseProvesXeroRefusedCreate(error) && isXeroValidationRefusal(error) && isLockedPeriodRefusal(error);
}

/** The first validation message Xero gave, else its body message, else the error's own text. */
export function xeroRefusalReason(error: unknown): string {
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  try {
    const parsed = JSON.parse(text) as { body?: { Elements?: Array<{ ValidationErrors?: Array<{ Message?: unknown }> }> } };
    const message = parsed.body?.Elements?.flatMap((element) => element.ValidationErrors ?? [])
      .map((entry) => entry.Message)
      .find((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
    if (message) return message;
  } catch {
    // Not Xero's JSON; fall through.
  }
  return getXeroErrorBodyMessage(error) ?? (text || "Xero refused the change without a reason");
}

const withoutFullStop = (reason: string) => reason.replace(/\.\s*$/, "");

/**
 * The refusal a failed return records: the owner's words for a locked period,
 * Xero's own otherwise. `step` is which request Xero refused: removing the
 * allocation, or (`keep`) allocating again the cents the club keeps, by when
 * the credit itself is already back on its document.
 */
export function cashCreditReturnRefusal(error: unknown, step: "remove" | "keep" = "remove"): XeroCashCreditRefusalError {
  if (isLockedPeriodRefusal(error)) {
    return new XeroCashCreditRefusalError(XERO_CASH_CREDIT_REFUSAL_CODES.returnPeriodLocked, CASH_CREDIT_RETURN_PERIOD_LOCKED_MESSAGE);
  }
  const reason = xeroRefusalReason(error);
  return new XeroCashCreditRefusalError(
    XERO_CASH_CREDIT_REFUSAL_CODES.returnRefused,
    step === "remove"
      ? `Xero refused to return this credit: ${reason}`
      : `Xero returned this credit but refused to apply again the part the club keeps: ${withoutFullStop(reason)}. Finance needs to resolve this in Xero, then retry. The invoice has not been cleared.`,
  );
}

/** The refusal a spend records when Xero itself says no to the allocation: its own reason, and nothing was applied. */
export function cashCreditSpendRefusal(error: unknown): XeroCashCreditRefusalError {
  return new XeroCashCreditRefusalError(
    XERO_CASH_CREDIT_REFUSAL_CODES.spendRefused,
    `Xero refused to apply this credit to the invoice: ${withoutFullStop(xeroRefusalReason(error))}. Finance needs to resolve this in Xero, then retry; nothing was applied and no credit note was raised.`,
  );
}

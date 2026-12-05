/**
 * WHAT A XERO INVOICE-CREATE OPERATION'S COMPLETION PAYLOAD SAYS — the one home
 * for reading it (#3001, MAD epic #2725). `INV-SSOT`.
 *
 * ## Why this module exists
 *
 * `createXeroInvoiceForBooking` finishes a booking-invoice operation by writing
 * a fixed set of outcome keys onto `XeroSyncOperation.responsePayload`, and by
 * #3001 two quite different rules had to read them back:
 *
 *  - the money fence in `xero-operation-retry.ts`, which decides whether an
 *    operator's "Retry" may record a payment against that invoice;
 *  - the officer-facing warning on the booking itself, which has to say what
 *    actually happened.
 *
 * Both were about to spell the same six key names out for themselves. This
 * module is the one place that knows them, so a key renamed at the writer is a
 * compile-visible change in one file rather than a silent behaviour change in
 * two readers. The RULES stay where they are — this returns what the payload
 * SAYS, and each caller decides what to do about it.
 *
 * ## THE THREE REASONS AN INVOICE EMAIL DOES NOT GO OUT ARE NOT ONE REASON
 *
 * This is the whole reason the shape below has four separate email fields
 * rather than one "email did not go out" boolean, and flattening them is a
 * misdiagnosed support call:
 *
 *  - **the per-booking "No emails" switch** (#2258) — the club deliberately
 *    silenced this booking, persistently, and an officer owes the member the
 *    message by hand;
 *  - **the creation-time "do not email the member" choice** (#2929) — the club
 *    deliberately silenced THIS ONE invoice creation; the switch is off and
 *    every later email is decided by the ordinary rules;
 *  - **the environment-safety suppression** (#3035, `INV-CONFIG-004`) — not the
 *    club's decision at all. This installation is a copy, so nothing was
 *    transmitted. No withheld row is written and nothing failed;
 *  - **`invoiceEmailFailed`** — and only this one is a FAULT.
 *
 * The first three are complete, intended outcomes. Only the fourth is a
 * failure, and only the fourth may be reported to an operator as one.
 *
 * ## THE FAULT ITSELF HAS THREE CAUSES, AND THEY NEED DIFFERENT ACTIONS (#3001)
 *
 * `invoiceEmailFailed` fires for three unrelated events, and until #3001 the
 * surface printed one sentence for all three — while the reason text stays null
 * on every partial row, so the one kind that most needed its distinguishing
 * detail was the one kind that always withheld it:
 *
 *  - **`PROVIDER`** — asking Xero to email the invoice threw. Send the invoice
 *    from Xero by hand;
 *  - **`NO_EMAILS_UNREADABLE`** — the booking's "No emails" switch could not be
 *    READ, so nothing was sent and nobody decided that. The switch may well be
 *    ON, and "send it from Xero yourself" would then email a booking the club
 *    silenced — the conflation this file calls money-adjacent. Read the switch
 *    first;
 *  - **`ROLE_UNCONFIRMED`** — this installation's role is not confirmed
 *    (`INV-CONFIG-004`), so nothing was transmitted. Declaring the role is the
 *    remedy, and it is not a Xero problem at all.
 *
 * The cause is recorded as its OWN key by the writer rather than inferred from
 * the error VALUE, because the values are not redacted and are never read out of
 * this payload (see the last section). A row written before #3001 carries no
 * cause, and one stored before #5420 lost it to the redaction described below:
 * both read back as `null` — honestly unknown, never guessed at.
 *
 * A COMBINED "was it deliberately withheld?" predicate was drafted here and
 * deliberately removed: both readers below want the three reasons APART, not
 * together, and the money fence in particular must keep refusing on exactly the
 * two it refuses on today rather than on a set that quietly grew. A predicate
 * with no caller is a predicate whose behaviour nothing pins.
 *
 * ## THE STORED KEYS NEVER SAY "EMAIL" (#5420)
 *
 * `completeXeroSyncOperation` stores the payload through `sanitizeForJson`,
 * and that redactor replaces the VALUE of every key whose name contains
 * "email" with `[REDACTED]` - a `null`, a `false` and an error alike
 * (`redact-sensitive-json.ts`). Until #5420 every key of the email leg was
 * named `invoiceEmail...`, so every stored row read back as "the email failed,
 * cause unknown, nothing withheld", whatever had happened: a card invoice whose
 * payment an officer repaired stayed PARTIAL for an email it was never due.
 *
 * So the email leg is STORED under `invoiceSend...` keys, which no redaction
 * rule matches (`INV-INT-026`), and the names are written and read in this one
 * module:
 * {@link storedXeroInvoiceSendOutcome} is the only place that spells them for a
 * writer, {@link readXeroInvoiceOperationOutcome} the only place that reads a
 * stored row. The late-PARTIAL trace names two of them, off a payload not yet
 * stored, each checked against {@link StoredXeroInvoiceSendKey} by the
 * compiler. The fields a caller reads keep their names; only the stored
 * spelling changed. `xero-booking-invoice-outcome-contract.test.ts` sends the
 * builder's output through the real `sanitizeForJson` and reads it back, so a
 * key renamed into a redacted spelling fails there.
 *
 * One old key is still written, on purpose, and only beside a fault: see
 * {@link faultMarkerForReleasesBefore5420}.
 *
 * ## THE WRITERS
 *
 * `createXeroInvoiceForBooking` in `xero-booking-invoices.ts`, and the group
 * settlement invoice in `xero-group-settlement-invoice-email.ts`, which has no
 * payment leg, no creation-time choice and records no cause: those read here as
 * `false` and `null`, honest, because that workflow never made either decision.
 * The membership subscription invoice workflow stores its email leg through the
 * same builder, by {@link storedSubscriptionInvoiceSendOutcome}; until #5718
 * its own `email` and `emailError` keys were stored `[REDACTED]`. Only the
 * retry fence, which never repairs a subscription invoice, and the late-PARTIAL
 * trace read it. A group settlement invoice that never reached its email step
 * stores only {@link storedXeroInvoiceSendSkipped}; until #5718 its
 * `invoiceEmailSuppressed` was stored `[REDACTED]`.
 * `xero-stored-completion-key-census.test.ts` reads every stored completion
 * payload in `src/lib` for a key the redactor blanks by name.
 *
 * ## ROWS STORED BEFORE #5420
 *
 * Their email keys are `[REDACTED]` for good, so they are read from what
 * survived ({@link readInvoiceSendStoredBefore5420}): a row whose payment leg
 * ran was a card invoice and never due an email; any other row reads as it
 * always has.
 *
 * ## WHAT THIS DELIBERATELY DOES NOT RETURN
 *
 * The error VALUES. `paymentError` and `invoiceSendError` are stored through
 * `sanitizeForJson`, which is a serialisation guard and not the operator-text
 * redactor that `failXeroSyncOperation` runs over `lastErrorMessage`. So this
 * module reports only whether each is PRESENT, and a surface that wants a
 * reason to show a person takes `lastErrorMessage` - the field that was
 * redacted on the way in (`INV-INT-005`).
 */

import { asRecord } from "@/lib/xero-json";

/**
 * What one invoice-create operation's completion payload asserts.
 *
 * Every field is a plain boolean, because every question here is "did this
 * happen?" and a `null` third state would only push the payload-absent case
 * into six places instead of one. Payload-absent is the RETURN being `null`.
 */
/**
 * Why the invoice email failed, when it failed. `null` on a row written before
 * #3001, or by a workflow with no email leg.
 */
export type XeroInvoiceEmailFailureCause =
  | "PROVIDER"
  | "NO_EMAILS_UNREADABLE"
  | "ROLE_UNCONFIRMED";

const EMAIL_FAILURE_CAUSES: readonly string[] = [
  "PROVIDER",
  "NO_EMAILS_UNREADABLE",
  "ROLE_UNCONFIRMED",
] as const;

export interface XeroInvoiceOperationOutcome {
  /** The Xero payment write for this invoice failed. */
  paymentFailed: boolean;
  /** No Xero payment was written, and that was the intended outcome. */
  paymentSkipped: boolean;
  /**
   * Xero accepted the request to email the invoice. `false` on a booking
   * invoice stored before #5420, which did not record it.
   */
  invoiceEmailAccepted: boolean;
  /**
   * A FAULT stopped the invoice email. Never a deliberate withhold — those are
   * the three fields below.
   */
  invoiceEmailFailed: boolean;
  /**
   * WHICH fault, when the writer recorded one. The three causes want three
   * different actions from an officer, and one of them must not be told to
   * "send it from Xero" at all.
   */
  invoiceEmailFailureCause: XeroInvoiceEmailFailureCause | null;
  /** #2258: the per-booking "No emails" switch withheld it. The club's decision. */
  invoiceEmailWithheldByNoEmails: boolean;
  /**
   * #2929: the administrator who created the booking chose not to email the
   * member. The club's decision, spent on this one invoice creation.
   */
  invoiceEmailWithheldByCreationChoice: boolean;
  /**
   * #3035: this installation is a copy, so nothing was transmitted. Not the
   * club's decision and not a fault.
   */
  invoiceEmailWithheldForEnvironment: boolean;
}

/** What a writer knows about the email of one invoice when its operation completes. */
export interface XeroInvoiceSendOutcome {
  /** Xero accepted the request to email the invoice. */
  accepted: boolean;
  /** What Xero answered, when it was asked. */
  response: unknown;
  /** The fault that stopped the email, or null: a deliberate withhold is never one. */
  error: unknown;
  /** Which fault, where the workflow records it (#3001). */
  failureCause?: XeroInvoiceEmailFailureCause | null;
  /** Nothing was sent, for any reason; a note for whoever reads the row, which no rule reads back. */
  skipped?: boolean;
  /** #2258: the per-booking "No emails" switch withheld it. */
  withheldByNoEmails: boolean;
  /** #2929: withheld by the creation-time choice, where the workflow has one. */
  withheldByCreationChoice?: boolean;
  /** #3035: this installation is a copy, so nothing was transmitted. */
  withheldForEnvironment: boolean;
}

/**
 * The email leg of an invoice-create completion payload, as it is STORED
 * (#5420). No key here may contain a fragment `sanitizeForJson` redacts by key
 * name ("email" above all), or the stored row reads back as a failure: see the
 * file comment. The "No emails" switch is the booking's own, hence its key. The
 * one exception is the marker this release never reads, explained on
 * {@link faultMarkerForReleasesBefore5420}.
 */
export function storedXeroInvoiceSendOutcome(outcome: XeroInvoiceSendOutcome) {
  return {
    invoiceSendAccepted: outcome.accepted,
    invoiceSendResponse: outcome.response ?? null,
    invoiceSendError: outcome.error ?? null,
    invoiceSendFailureCause: outcome.failureCause ?? null,
    ...(outcome.skipped === undefined ? {} : storedXeroInvoiceSendSkipped(outcome.skipped)),
    invoiceSendWithheldByBookingSwitch: outcome.withheldByNoEmails,
    invoiceSendWithheldByCreationChoice: outcome.withheldByCreationChoice ?? false,
    ...storedXeroInvoiceSendWithheldForEnvironment(outcome.withheldForEnvironment),
    ...faultMarkerForReleasesBefore5420(outcome.error),
  };
}

/**
 * The membership subscription invoice's email leg, as it is stored (#5718). That
 * workflow has no "No emails" switch or creation-time choice, records no fault
 * cause, and keeps its error as the message text it always stored.
 */
export function storedSubscriptionInvoiceSendOutcome(
  send: Pick<XeroInvoiceSendOutcome, "accepted" | "response"> & { error: string | null; withheldForEnvironment?: boolean },
) {
  return storedXeroInvoiceSendOutcome({ withheldByNoEmails: false, withheldForEnvironment: false, ...send });
}

/**
 * What keeps a release from before #5420 refusing, should it read a row this
 * one stored: the other colour during a blue/green cutover, or a rollback.
 *
 * That code knows the email fault only as `invoiceEmailError != null`. A row
 * without the key reads there as "no email fault", and its retry fence would
 * then offer to record a payment against an Internet Banking invoice whose
 * email failed and which nobody has paid. So a FAULT, and only a fault, also
 * stores the old key. Its value is redacted on the way in like every other
 * `...email...` key, which is all that code ever saw, and nothing in this
 * release reads it: a row carrying `invoiceSendError` is read from that key
 * alone. With no fault the key is absent, which that code reads correctly too.
 */
function faultMarkerForReleasesBefore5420(error: unknown) {
  return error == null ? {} : { invoiceEmailError: true };
}

/** #3035's "this installation is a copy, so nothing was transmitted", as it is stored. */
function storedXeroInvoiceSendWithheldForEnvironment(withheld: boolean) {
  return { invoiceSendWithheldForEnvironment: withheld };
}

/**
 * "Nothing was sent", as it is stored: a note for whoever reads the row, which
 * no rule reads back. On its own (#5718) for a group settlement invoice whose
 * workflow ended before it reached the email step at all - abandoned, or voided
 * because its group was cancelled - and so never made any of the decisions the
 * full builder records.
 */
export function storedXeroInvoiceSendSkipped(skipped = true) {
  return { invoiceSendSkipped: skipped };
}

/**
 * A group settlement invoice its workflow abandoned before the email step, as
 * it is stored (#5718): skipped, with the reason it never got that far.
 */
export function storedXeroInvoiceAbandonedBeforeSend() {
  return { abandonedBeforeInvoiceSend: true, ...storedXeroInvoiceSendSkipped() };
}

/** A key the email leg is stored under, for a module that reads one off a payload not yet stored. */
export type StoredXeroInvoiceSendKey = Exclude<
  keyof ReturnType<typeof storedXeroInvoiceSendOutcome>,
  keyof ReturnType<typeof faultMarkerForReleasesBefore5420>
>;

type InvoiceSendRead = Pick<
  XeroInvoiceOperationOutcome,
  | "invoiceEmailFailed"
  | "invoiceEmailFailureCause"
  | "invoiceEmailWithheldByNoEmails"
  | "invoiceEmailWithheldByCreationChoice"
  | "invoiceEmailWithheldForEnvironment"
>;

/**
 * The email leg of a row stored before #5420, whose `invoiceEmail...` keys all
 * read `[REDACTED]`: the error (even a `null` one), its cause and the three
 * withheld reasons are lost, and are read from what survived.
 *
 * - The payment leg ran (`payment` or `paymentError` is set): a card invoice.
 *   The writer records a Xero payment only for a card payment and emails the
 *   invoice only for an Internet Banking one, so this row was never due an
 *   email and no fault is read. That is what lets a card row an officer repairs
 *   close SUCCEEDED, and one the repair left PARTIAL before #5420 be retried to
 *   SUCCEEDED.
 * - Otherwise it reads as it always has: a fault of unknown cause wherever the
 *   key was written. On a PARTIAL row that is true, since only an email fault
 *   makes an Internet Banking row PARTIAL; and the retry fence keeps refusing
 *   to record a payment against an invoice the member has not paid. Reading
 *   the lost keys as "nothing failed" instead would let that payment through.
 *
 * No withheld reason is recovered: each reads `false`, not recorded. Two
 * stated limits:
 *
 * - a card row repaired before #5420 with no cash to record (`payment` null,
 *   `paymentSkipped` true) cannot be told from an Internet Banking row and
 *   keeps reading as a fault; `zeroCashRepairOutcome` says why that is not
 *   reached in practice;
 * - the two legs have been exclusive since `bb13c9961b` ("Fix Xero payment
 *   source integrity", 7 Jun 2026). For the seven commits before it, on that
 *   one day, the first Internet Banking build also recorded a payment for an
 *   Internet Banking invoice already paid. A PARTIAL row from that build whose
 *   email failed would read here as a card row, and Retry would be offered;
 *   Xero refuses a payment over what an invoice is still owed. Whether any
 *   club stores such a row is not checked here.
 */
function readInvoiceSendStoredBefore5420(payload: Record<string, unknown>): InvoiceSendRead {
  const paymentLegRan = payload.payment != null || payload.paymentError != null;
  return {
    invoiceEmailFailed: payload.invoiceEmailError != null && !paymentLegRan,
    invoiceEmailFailureCause: null,
    invoiceEmailWithheldByNoEmails: false,
    invoiceEmailWithheldByCreationChoice: false,
    invoiceEmailWithheldForEnvironment: false,
  };
}

function readInvoiceSend(payload: Record<string, unknown>): InvoiceSendRead {
  // The builder always writes this key, `null` when nothing failed.
  if (!("invoiceSendError" in payload)) return readInvoiceSendStoredBefore5420(payload);
  return {
    invoiceEmailFailed: payload.invoiceSendError != null,
    invoiceEmailFailureCause:
      typeof payload.invoiceSendFailureCause === "string" &&
      EMAIL_FAILURE_CAUSES.includes(payload.invoiceSendFailureCause)
        ? (payload.invoiceSendFailureCause as XeroInvoiceEmailFailureCause)
        : null,
    invoiceEmailWithheldByNoEmails: payload.invoiceSendWithheldByBookingSwitch === true,
    invoiceEmailWithheldByCreationChoice: payload.invoiceSendWithheldByCreationChoice === true,
    invoiceEmailWithheldForEnvironment: payload.invoiceSendWithheldForEnvironment === true,
  };
}

/**
 * Read one operation's completion payload.
 *
 * `null` when the payload is not an object at all — no outcome was recorded,
 * which is a different answer from "recorded, and everything was fine". Callers
 * that treat the two alike would read a legacy or half-written row as a clean
 * run, and on the retry fence that is a payment recorded against an unpaid
 * invoice.
 */
export function readXeroInvoiceOperationOutcome(
  responsePayload: unknown,
): XeroInvoiceOperationOutcome | null {
  const payload = asRecord(responsePayload);
  if (!payload) return null;

  return {
    paymentFailed: payload.paymentError != null,
    paymentSkipped: payload.paymentSkipped === true,
    // The group settlement writer has stored this key, intact, since #4919.
    invoiceEmailAccepted: payload.invoiceSendAccepted === true,
    ...readInvoiceSend(payload),
  };
}

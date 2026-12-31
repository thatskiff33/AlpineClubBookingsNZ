/**
 * The figures a primary booking invoice's create stores on its own sync
 * operation when it saves the payment's invoice link (#3955): what the invoice
 * billed, the change fee the payment held at that instant, and the Stripe cash
 * recorded against the invoice (`primaryInvoiceCashCents`), which is capped so
 * the member's applied account credit still fits.
 *
 * One home for the record's types, payload key and reader (`INV-SSOT`). The writer is
 * `persistPrimaryInvoiceLink` (`xero-primary-invoice-fee-gap.ts`); the readers
 * are the change-fee gap check there and the Xero ops panel's PARTIAL repair
 * (`xero-partial-invoice-repair-amount.ts`, #4010). Kept a leaf module so
 * the repair reads the figure without importing the gap check's outbox graph.
 */
import { asArray, asRecord } from "@/lib/xero-json";

/** What a primary invoice billed, as the gap check needs it. */
export interface PrimaryInvoiceBilledFee {
  readonly xeroInvoiceId: string;
  /** Its change-fee lines. */
  readonly billedChangeFeeCents: number;
  /** All its lines: what a Stripe payment recorded against it can have settled. */
  readonly billedTotalCents: number;
}

/**
 * What the invoice billed, the fee its payment recorded when the link was
 * saved, and the Stripe cash recorded against the invoice
 * (`primaryInvoiceCashCents`, #3955 round 5, finding 4): computed ONCE by the
 * create and stored with the link, so the gap rule reads the figure the
 * primary's payment was sized at rather than recomputing it from figures that
 * may since have moved.
 */
export interface PrimaryInvoiceFeeAtLink extends PrimaryInvoiceBilledFee {
  readonly recordedChangeFeeCentsAtLink: number;
  readonly primaryInvoiceCashCents: number;
  /**
   * The Stripe payment the create itself tried to write (#4010): the capped
   * figure when it recorded one, else 0. Unlike `primaryInvoiceCashCents` it
   * is never floored at cash the invoice already held, so it is what the
   * PARTIAL repair records. Absent on a record written before it existed.
   */
  readonly primaryInvoiceAttemptedCashCents?: number;
  /**
   * ALP-1300: that payment was not recorded when the link was saved: it failed,
   * or Xero never answered it (`INV-INT-058`, never a refusal). Written only then,
   * so a replay that finds the invoice linked never closes its row as done
   * without the payment (`xero-unfinished-card-invoice.ts`).
   */
  readonly cardPaymentAtLink?: "failed" | "unanswered";
  /**
   * ALP-1198: the booking was already cancelled when the link was saved, so its
   * cancel had no invoice to clear. Written only when it was: a cancel after the
   * link sees the invoice and clears it itself.
   */
  readonly bookingCancelledAtLink?: boolean;
  /**
   * #3980: what the booking was worth, and what the create built, so the gap
   * check measures the whole booking rather than its fee alone. Absent on a
   * record written before #3980, which is checked for its fee only.
   */
  readonly worth?: PrimaryInvoiceWorthAtLink;
  /**
   * #3953 (`INV-PAY-139`): the Stripe intents whose captures the cash this
   * invoice records covers (`intentsRecordedByPrimaryCash`): the snapshot's
   * captures, oldest first, while their net cash fits in
   * `primaryInvoiceCashCents`. Any other change capture is recorded by its own
   * receipt (`additional-capture-xero-receipt.ts`). Absent on a record written
   * before it, which cannot tell.
   */
  readonly paymentIntentIdsRecordedAtLink?: readonly string[];
  /**
   * #4322 (`INV-PAY-110`): the captures the build read as fully refunded (net
   * nothing). They can sit on `paymentIntentIdsRecordedAtLink` at no cents, yet
   * the invoice's payment received none of their money. Written on every new
   * link, empty where none was; absent only on a record written before it.
   */
  readonly paymentIntentIdsRefundedAtBuild?: readonly string[];
  /** #3953: the capture the primary's cash reached only part of, and how much. */
  readonly partiallyRecordedCaptureAtLink?: { readonly paymentIntentId: string; readonly cents: number };
}

/**
 * The Stripe intents whose captures the primary invoice's cash came from, as its
 * link recorded them, whatever intent the Payment points at now. Empty where the
 * link says none.
 */
export function primaryCashIntentsAtLink(atLink: PrimaryInvoiceFeeAtLink | null | undefined): string[] {
  const partial = atLink?.partiallyRecordedCaptureAtLink;
  return [...(atLink?.paymentIntentIdsRecordedAtLink ?? []), ...(partial ? [partial.paymentIntentId] : [])];
}

/**
 * #3980 (`INV-PAY-136`): the booking's worth (`bookingWorthCents`: its
 * `finalPriceCents` plus the recorded change fee) at two instants, and what the
 * create asked Xero to bill.
 *
 *  - `atBuildCents`: the worth the create's own read gave, which its lines were
 *    built from.
 *  - `builtTotalCents`: the total of the lines it sent, promotion and fee
 *    lines included.
 *  - `atLinkCents`: the worth read in the transaction that saves the link,
 *    after the link's row update, so it holds every edit that committed
 *    before the link and none after.
 */
export interface PrimaryInvoiceWorthAtLink {
  readonly atBuildCents: number;
  readonly builtTotalCents: number;
  readonly atLinkCents: number;
  /**
   * #3980 review M5: the edits already marked as settled against the primary
   * invoice in the create's snapshot; one marked since landed mid-create.
   * Absent on a record written before it.
   */
  readonly markedModificationIdsAtBuild?: readonly string[];
}

/**
 * Why a primary invoice records no Stripe cash although the card captured
 * some: its applied account credit takes everything left due. Shared by the
 * create's skip reason and the PARTIAL repair's.
 */
export const PRIMARY_INVOICE_NOTHING_LEFT_DUE_REASON =
  "Nothing is left due on the invoice once its applied account credit is allowed for; no cash is recorded against it.";

/**
 * The create operation's request-payload key for the edits already marked as
 * settled against the primary invoice when its request was built (ALP-1198). A
 * run that links that invoice later reads them back: its own read is too late.
 * Stored only where there were some, so a request without it had none.
 */
export const MARKED_EDITS_AT_BUILD_KEY = "markedModificationIdsAtBuild";

/** The create operation's request-payload key the figures are kept under. */
export const PRIMARY_INVOICE_FEE_AT_LINK_KEY = "primaryInvoiceBilledFee";

/**
 * The invoice a create operation's request payload says it linked, or null.
 * `persistPrimaryInvoiceLink` writes it in the same transaction as the
 * payment's link, before anything else reads the invoice (#5478). The
 * operation's own `xeroObjectId` says which invoice it made, not that it is linked.
 */
export function primaryInvoiceLinkedByCreate(requestPayload: unknown): string | null {
  const id = asRecord(asRecord(requestPayload)?.[PRIMARY_INVOICE_FEE_AT_LINK_KEY])?.xeroInvoiceId;
  return typeof id === "string" ? id : null;
}

/**
 * The stored figures for `xeroInvoiceId`, read from a create operation's
 * request payload, or null when the payload holds none for that invoice.
 *
 * Null is how an OLDER operation is recognised: one written before #3955
 * carries no `primaryInvoiceBilledFee` record at all, and one written before
 * its round 5 carries the record without `primaryInvoiceCashCents`. A record
 * for a different invoice is not this invoice's figure and also reads as null.
 * One written before #4010 parses, without `primaryInvoiceAttemptedCashCents`,
 * and one written before #3980 without `worth`.
 */
export function parsePrimaryInvoiceFeeAtLink(
  requestPayload: unknown,
  xeroInvoiceId: string,
): PrimaryInvoiceFeeAtLink | null {
  const record = asRecord(asRecord(requestPayload)?.[PRIMARY_INVOICE_FEE_AT_LINK_KEY]);
  if (
    !record ||
    record.xeroInvoiceId !== xeroInvoiceId ||
    typeof record.billedChangeFeeCents !== "number" ||
    typeof record.billedTotalCents !== "number" ||
    typeof record.recordedChangeFeeCentsAtLink !== "number" ||
    typeof record.primaryInvoiceCashCents !== "number"
  ) {
    return null;
  }
  return {
    xeroInvoiceId,
    billedChangeFeeCents: record.billedChangeFeeCents,
    billedTotalCents: record.billedTotalCents,
    recordedChangeFeeCentsAtLink: record.recordedChangeFeeCentsAtLink,
    primaryInvoiceCashCents: record.primaryInvoiceCashCents,
    ...(typeof record.primaryInvoiceAttemptedCashCents === "number"
      ? { primaryInvoiceAttemptedCashCents: record.primaryInvoiceAttemptedCashCents }
      : {}),
    ...(record.cardPaymentAtLink === "failed" || record.cardPaymentAtLink === "unanswered" ? { cardPaymentAtLink: record.cardPaymentAtLink } : {}),
    ...(record.bookingCancelledAtLink === true ? { bookingCancelledAtLink: true } : {}),
    ...parseWorth(record.worth),
    ...parseStringList("paymentIntentIdsRecordedAtLink", record.paymentIntentIdsRecordedAtLink),
    ...parseStringList("paymentIntentIdsRefundedAtBuild", record.paymentIntentIdsRefundedAtBuild),
    ...parsePartialCapture(record.partiallyRecordedCaptureAtLink),
  };
}

/** The edits a stored create request says were marked when it was built; undefined where it says none. */
export function markedEditsAtBuild(requestPayload: unknown): readonly string[] | undefined {
  return parseStringList(MARKED_EDITS_AT_BUILD_KEY, asRecord(requestPayload)?.[MARKED_EDITS_AT_BUILD_KEY])[MARKED_EDITS_AT_BUILD_KEY];
}

function parseStringList<K extends string>(key: K, value: unknown): { [P in K]?: string[] } {
  return Array.isArray(value) && value.every((id) => typeof id === "string")
    ? ({ [key]: value as string[] } as { [P in K]?: string[] })
    : {};
}

function parsePartialCapture(value: unknown): { partiallyRecordedCaptureAtLink?: { paymentIntentId: string; cents: number } } {
  const partial = asRecord(value);
  return partial && typeof partial.paymentIntentId === "string" && typeof partial.cents === "number"
    ? { partiallyRecordedCaptureAtLink: { paymentIntentId: partial.paymentIntentId, cents: partial.cents } }
    : {};
}

function parseWorth(value: unknown): { worth?: PrimaryInvoiceWorthAtLink } {
  const worth = asRecord(value);
  if (
    !worth ||
    typeof worth.atBuildCents !== "number" ||
    typeof worth.builtTotalCents !== "number" ||
    typeof worth.atLinkCents !== "number"
  ) {
    return {};
  }
  const marked = worth.markedModificationIdsAtBuild;
  return {
    worth: {
      atBuildCents: worth.atBuildCents,
      builtTotalCents: worth.builtTotalCents,
      atLinkCents: worth.atLinkCents,
      ...(Array.isArray(marked) && marked.every((id) => typeof id === "string")
        ? { markedModificationIdsAtBuild: marked as string[] }
        : {}),
    },
  };
}

/**
 * #3953 (`INV-PAY-139`): which of the snapshot's captures the primary
 * invoice's recorded cash covers - oldest first, each wholly, and the one it
 * reached part of (`partial`), whose rest its own receipt records. A replay
 * whose invoice Xero recorded at an earlier, smaller figure covers fewer.
 */
export function intentsRecordedByPrimaryCash(
  capturesAtBuild: ReadonlyArray<{ paymentIntentId: string; netCents: number }>,
  primaryInvoiceCashCents: number,
): { recorded: string[]; partial: { paymentIntentId: string; cents: number } | null } {
  const recorded: string[] = [];
  let remaining = Math.max(0, primaryInvoiceCashCents);
  for (const capture of capturesAtBuild) {
    if (capture.netCents > remaining) {
      return { recorded, partial: remaining > 0 ? { paymentIntentId: capture.paymentIntentId, cents: remaining } : null };
    }
    remaining -= capture.netCents;
    recorded.push(capture.paymentIntentId);
  }
  return { recorded, partial: null };
}

/** #3953: which captures the cash this invoice records covers, as stored with its link. */
export function capturesRecordedAtLink(
  capturesAtBuild: ReadonlyArray<{ paymentIntentId: string; netCents: number }>,
  primaryInvoiceCashCents: number,
) {
  const { recorded, partial } = intentsRecordedByPrimaryCash(capturesAtBuild, primaryInvoiceCashCents);
  // #4322: a capture refunded in full before the build is on the list at no cents; say so. Always
  // written, empty too: its presence tells a reader the build answered, so no timestamp is guessed.
  const refundedAtBuild = capturesAtBuild.filter((capture) => capture.netCents <= 0).map((capture) => capture.paymentIntentId);
  return {
    paymentIntentIdsRecordedAtLink: recorded,
    ...(partial ? { partiallyRecordedCaptureAtLink: partial } : {}),
    paymentIntentIdsRefundedAtBuild: refundedAtBuild,
  };
}

/** ALP-1198: beside the figures, where an officer named the invoice: the payments Xero already showed on it, where none was the booking's card payment. */
export const PAYMENTS_BEFORE_LINK_KEY = "paymentIdsOnNamedInvoice";

/** Those payments, from the row's stored request. None of them is the card payment a repair of the row looks for. */
export function paymentsOnNamedInvoiceBeforeLink(requestPayload: unknown): unknown[] {
  return asArray(asRecord(requestPayload)?.[PAYMENTS_BEFORE_LINK_KEY]);
}

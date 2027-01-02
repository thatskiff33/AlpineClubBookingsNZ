/**
 * #4278: the codes the Xero panels read, kept apart from `xero-stale-operations`
 * (which reaches the database) so a client component can import them.
 */

/**
 * THE ERROR CODE a stale-RUNNING reset stamps on the row it fails (#3001).
 *
 * One home, because three places depend on the exact string: the operator reset
 * route writes it, the contact-create recovery reads it back, and the booking
 * page's invoice warning uses it to tell an operation that FAILED from an
 * operation that was never seen through — a worker killed mid-invoice leaves no
 * evidence either way, so the honest reading of such a row is that the invoice
 * state is UNKNOWN rather than that no invoice was raised.
 */
export const XERO_ORPHANED_STALE_RUNNING_ERROR_CODE = "ORPHANED_STALE_RUNNING";

/**
 * #4688 (`INV-INT-035`): the code a payment refund-note create stamps on its
 * own row when Xero made the note but the record could not get its locks in
 * time (`record-wait-lost`), so the note is recorded nowhere. While the row
 * carries it and is not resolved by hand, no refund note is raised on the
 * payment (`findUnrecordedRefundNoteOperation`), Retry refuses the payment's
 * refund-note creates, and the nightly self-heal queues none. A stale reset
 * and Mark failed keep it; only Resolve by hand lifts it.
 */
export const XERO_REFUND_NOTE_UNRECORDED_ERROR_CODE = "REFUND_NOTE_UNRECORDED";

/**
 * ALP-1102 (`INV-INT-055`): the code on a failed card refund's reversal row
 * when Xero made the invoice and the app could not record it. The row's message
 * and response payload name the invoice (`xero-unrecorded-reversal-invoice.ts`).
 * While it is there and nobody has resolved the row, Retry refuses it. A stale
 * reset and Mark failed keep it; recording the invoice, or the officer's
 * answer, lifts it.
 */
export const XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE = "REVERSAL_INVOICE_UNRECORDED";

/** #4391: a refund request's fresh note whose day, the voided note's own, Xero has locked (`RefundNoteDateLockedError`): raised by hand, never re-dated. */
export const XERO_REFUND_NOTE_DATE_LOCKED_ERROR_CODE = "REFUND_NOTE_DATE_LOCKED";

/** #4391: this row's officer was told to raise the note by hand, so nothing sends it again without somebody looking in Xero. */
export const isDateLockedRefundNote = (operation: { lastErrorCode: string | null }): boolean => operation.lastErrorCode === XERO_REFUND_NOTE_DATE_LOCKED_ERROR_CODE;

/** Every code of a document Xero made and the app could not record: a stale reset and Mark failed keep it, and Retry refuses its row. */
export const XERO_UNRECORDED_DOCUMENT_ERROR_CODES = [XERO_REFUND_NOTE_UNRECORDED_ERROR_CODE, XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE] as const;

/**
 * #4692 review (`INV-INT-035`): the code a refund-note create carries while it
 * waits in PENDING behind that fence (`XeroRefundCreditNoteUnrecordedError`),
 * so the outbox scan and the retry drain space it out
 * (`scanSpacesRefundNotesAwaitingResolve`) rather than hand it the head of
 * every oldest-first scan for as long as the resolve takes. ALP-1198: also while
 * it waits behind a note Xero never answered (`XeroRefundCreditNoteUnansweredError`).
 */
export const XERO_REFUND_NOTE_AWAITING_RESOLVE_CODE = "REFUND_NOTE_AWAITING_RESOLVE";

/**
 * An applied-credit allocation is waiting because a credit note it needs, the
 * grant's own or the one it makes itself (ALP-1198), failed and an officer must
 * settle it. Spacing matches a refund note waiting to be resolved.
 */
export const ADMIN_GRANT_NOTE_AWAITING_RETRY_CODE = "ADMIN_GRANT_NOTE_AWAITING_RETRY";

/**
 * #5190 PR 3: a mid-season age-up credit waiting in PENDING until the member's
 * season invoice is raised in Xero, so it can be credited against it. Nothing
 * was sent; the scan spaces the row out
 * (`scanSpacesAgeUpCreditsAwaitingSeasonInvoice`).
 */
export const AGE_UP_CREDIT_AWAITING_SEASON_INVOICE_CODE = "AGE_UP_CREDIT_AWAITING_SEASON_INVOICE";

/**
 * #4988 (`INV-CONFIG-008`): an operation waiting in PENDING because a line it
 * sends is in a tax category the club's Xero organisation cannot carry yet
 * (`XeroTaxCategoryUnavailableError`): unmapped, mapped in another
 * organisation, or mapped to a rate Xero no longer has active and fit. Nothing
 * was sent. The scan spaces the row out
 * (`scanSpacesTaxCategoriesAwaitingMapping`) until a Full Admin maps the
 * category on the Xero setup screen.
 */
export const XERO_TAX_CATEGORY_AWAITING_MAPPING_CODE = "TAX_CATEGORY_AWAITING_MAPPING";

/**
 * #4919 (`INV-INT-003`): a group-settlement invoice CREATE whose invoice is
 * raised and bound but whose email was not sent inside lock(1) — the deadline
 * passed, Xero rate-limited it or answered with a transient error. The row
 * waits in PENDING and the outbox scan spaces it out
 * (`scanSpacesGroupInvoiceEmailsDeferred`) before asking again.
 */
export const GROUP_SETTLEMENT_INVOICE_EMAIL_DEFERRED_CODE = "GROUP_SETTLEMENT_INVOICE_EMAIL_DEFERRED";

/**
 * ALP-1198 (`INV-INT-058`): the code a group's replacement invoice carries while
 * it waits in PENDING for an earlier invoice of the same settlement, which may
 * be in Xero without the app knowing (`GroupInvoiceEarlierAttemptError`). Spaced
 * by `scanSpacesGroupInvoicesAwaitingEarlier`: it can wait days for an officer.
 */
export const GROUP_INVOICE_AWAITING_EARLIER_ATTEMPT_CODE = "GROUP_INVOICE_AWAITING_EARLIER_ATTEMPT";

/**
 * #5228: the code the owner's release (`pnpm run xero:stuck-queued-report
 * --release`) stamps on a PENDING outbox row it fails because the stored
 * request was no queued request the outbox could claim. FAILED, so an officer
 * sees it and Retry replays it from what the row holds; the code says why it
 * left PENDING without ever being sent from there.
 */
export const XERO_STUCK_QUEUED_REQUEST_RELEASED_CODE = "QUEUED_REQUEST_RELEASED";

/**
 * ALP-1125 (`INV-PAY-183`): the app itself stopped an extra invoice, at its
 * last question before a send or as an officer's Retry was refused. The stored
 * message is written for the officer and shown whole. It says nothing of an
 * earlier send of the same row, which `createSending` does.
 */
export const XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE = "SUPPLEMENTARY_INVOICE_STOPPED";

/**
 * #3980 (`INV-PAY-136`): the treasurer's task where a booking's first Xero
 * invoice bills more, or less, than the booking is worth. No send failed: the
 * stored message is the app's own instructions, shown whole (ALP-1257).
 * UNMATCHED_CASH (ALP-1198): cash on an invoice an officer named, to check.
 * REFUND_NOTE_REFUSED (ALP-1294): a refund of a cancelled booking whose credit
 * note the app would not queue. CARD_MONEY_LEFT_OFF (ALP-1294): card money of a
 * cancelled booking its invoice was too small to hold. UNPROVEN_CARD_PAYMENT
 * (ALP-1312): a Retry closed on a payment nothing shows to be the card payment.
 */
export const PRIMARY_INVOICE_REVIEW_CODES = { OVERBILLED: "PRIMARY_INVOICE_OVERBILLED", UNDERBILLED: "PRIMARY_INVOICE_UNDERBILLED", UNMATCHED_CASH: "PRIMARY_INVOICE_UNMATCHED_CASH", REFUND_NOTE_REFUSED: "PRIMARY_INVOICE_REFUND_NOTE_REFUSED", CARD_MONEY_LEFT_OFF: "PRIMARY_INVOICE_CARD_MONEY_LEFT_OFF", UNPROVEN_CARD_PAYMENT: "PRIMARY_INVOICE_UNPROVEN_CARD_PAYMENT" } as const;

/**
 * ALP-1343 (`INV-MONEY-059`): the officer's task where a member's season holds
 * two live invoices, the one the app raised and one already on their record. As
 * above, no send failed and the stored message is shown whole.
 */
export const SECOND_LIVE_SUBSCRIPTION_INVOICE_CODE = "SECOND_LIVE_SUBSCRIPTION_INVOICE";

/**
 * ALP-1396 (`INV-MONEY-062`): the officer's task where a voided family bill stays
 * owed because another invoice covers only some of the family. Likewise.
 */
export const VOIDED_FAMILY_BILL_PART_COVERED_CODE = "VOIDED_FAMILY_BILL_PART_COVERED";

/**
 * ALP-1198, ALP-1270 (`INV-INT-058`): a write went out and Xero gave no clear
 * answer: the app ended it at its time limit, the connection dropped, or Xero
 * answered with an error of its own (5xx). So Xero may have made the change. On a FAILED create nobody has settled, the app
 * sends no other copy of that document by itself: an officer checks Xero, then
 * retries or resolves the row (`xero-unanswered-write.ts`).
 */
export const XERO_WRITE_UNANSWERED_ERROR_CODE = "XERO_WRITE_UNANSWERED";

/**
 * ALP-1312 (`INV-INT-058`): Xero answered a Retry's card payment with one that is
 * not on the invoice, so nothing was recorded. The stored message is written for
 * the officer and shown whole. Not an unanswered write: the invoice was read.
 */
export const XERO_CARD_PAYMENT_GONE_CODE = "CARD_PAYMENT_NOT_ON_INVOICE";

/** THE codes of a row that may have left something in Xero nobody knows of: its worker died, or a write of its got no clear answer. */
export const ENDED_WITHOUT_AN_ANSWER_CODES = [XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, XERO_WRITE_UNANSWERED_ERROR_CODE] as const;

/** The row's last run ended without the app hearing. What it sent may be in Xero. */
export function endedWithoutAnAnswer(code: string | null | undefined): boolean {
  return ENDED_WITHOUT_AN_ANSWER_CODES.some((ended) => ended === code);
}

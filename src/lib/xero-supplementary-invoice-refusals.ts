/**
 * ALP-1125 (`INV-PAY-183`): EVERY SENTENCE THAT STOPS AN EXTRA INVOICE, whether
 * an officer's Retry is refused or a send is stopped at the last moment. Each
 * names what stands against it and the way out.
 *
 * One home, so the test that puts each through `explainXeroFailure` finds a new
 * one by itself (`xero-supplementary-invoice-refusals.test.ts`). They are shown
 * whole: the failed row carries `XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE`.
 */

/**
 * ALP-1179: said wherever an officer is sent to raise an invoice by hand. The
 * mark comes BEFORE the look in Xero: a Retry pressed while they look could
 * otherwise still send the app's own beside theirs. ALP-1225: once one is marked,
 * an amount settled later on the same change is billed alone or left to an
 * officer, never at the change's full total. A request queued before the mark
 * still goes as it is, so the sentence still sends them to look in Xero. A
 * PARTIAL row keeps its Retry, which only records a payment.
 */
const markBeforeRaising = (changes: string, sameChange: string) =>
  `Before you raise anything by hand, press Mark non-replayable on every failed operation for ${changes} in Xero Operations, so that none of them can be sent again beside yours. Leave a PARTIAL one: its invoice is already in Xero. An amount settled after that on ${sameChange} is billed on an invoice of its own or left to an officer in the booking's history, never added to the part you marked. Check Xero for what the app sent.`;
export const MARK_BEFORE_RAISING = markBeforeRaising("this booking change", "the same change");
export const MARK_BEFORE_RAISING_FOR_CHANGES = markBeforeRaising("those booking changes", "one of them");
/** ALP-1125: no retry can settle it, so the way out is by hand, for every failed operation of the change. The failure panel says it too. */
export const RAISE_ONLY_WHAT_IS_MISSING =
  `${MARK_BEFORE_RAISING} Then check Xero and raise by hand only what is missing for this booking change. Once the full amount is billed, mark every failed operation for this booking change resolved.`;

export const ALREADY_ON_ITS_WAY_REASON = (operationId: string) =>
  `Another Xero invoice for this booking change is already on its way (operation ${operationId}), so retrying this one could bill the member twice. Wait for it to finish. If it has been running for a long time, use Mark failed on it first.`;
export const WAITING_FOR_CARD_PAYMENT_REASON = (operationId: string) =>
  `Another Xero invoice for this booking change is waiting for the member's card payment (operation ${operationId}), so retrying this one could bill the member twice. It can go to Xero only once that payment is made.`;
export const MADE_BY_HAND_REASON = (operationId: string) =>
  `An invoice for this booking change was already marked as made by hand in Xero (operation ${operationId}), so retrying this one could bill the member twice. Check it in Xero. If it covers this charge, mark this operation resolved too. If it does not, invoice the rest by hand in Xero and then mark this operation resolved. ${MARK_BEFORE_RAISING}`;
// Never to void a PAID invoice: the retry records the card payment itself, so it could be recorded twice.
export const ALREADY_IN_XERO_REASON =
  `An invoice for this booking change is already in Xero, so retrying this operation could bill the member twice. Check it in Xero. If it bills the full amount, mark this operation resolved. If it bills less and a payment is recorded on it, leave it, invoice the rest by hand in Xero and then mark this operation resolved. If it bills less and no payment is recorded on it, you can instead void it in Xero and retry this operation once the app has recorded the void: mark nothing non-replayable for that. ${MARK_BEFORE_RAISING}`;
export const SENT_BEFORE_REASON = (operationId: string) =>
  `This same invoice already reached Xero on an earlier attempt (operation ${operationId}), so it is not sent again. If that invoice has since been voided and the member still owes the money, raise it by hand in Xero and then mark this operation resolved. ${MARK_BEFORE_RAISING}`;
export const WITHDRAWN_REASON =
  `The request this invoice was first queued with was withdrawn or marked non-replayable, so there is nothing to retry. If the member still owes money for this booking change, raise the invoice by hand in Xero and then mark this operation resolved. ${MARK_BEFORE_RAISING}`;
/**
 * ALP-1154: said before an officer is sent to raise a change's invoice by hand
 * while a row for it may still go. A queued one can go out by itself hours
 * later, beside the one raised meanwhile.
 */
export const RAISE_NOTHING_WHILE_ONE_MAY_GO =
  "The app may still send an invoice for this booking change by itself, so do not raise anything by hand while an operation for it is queued, running or waiting for a card payment in Xero Operations.";
/** ALP-1225: a mark does not say what the officer billed, only that the part is theirs. */
export const LOOK_IN_XERO_FIRST_CLAUSE = "Look in Xero first for what was billed by hand";
export const LOOK_IN_XERO_FIRST = `${LOOK_IN_XERO_FIRST_CLAUSE}.`;
const NEVER_ANSWERED = (operationId: string) =>
  `Xero never answered an earlier attempt to send an invoice for this booking change (operation ${operationId}), so that invoice may already be in Xero`;
export const MAY_BE_IN_XERO_REASON = (operationId: string) => `${NEVER_ANSWERED(operationId)} and retrying this one could bill the member twice. ${RAISE_ONLY_WHAT_IS_MISSING}`;
/** ALP-1154: the enqueue's own, where the money asked for was not queued beside such an attempt, nor added to it. */
export const NOT_QUEUED_MAY_BE_IN_XERO_REASON = (operationId: string) => `${NEVER_ANSWERED(operationId)}. Nothing more was queued beside it, because that could bill the member twice. ${RAISE_ONLY_WHAT_IS_MISSING}`;
/** The same, while that attempt waits in the queue and may still go again under the key Xero remembers: an invoice raised by hand now could be billed beside it. */
export const NOT_QUEUED_MAY_STILL_GO_REASON = (operationId: string) =>
  `${NEVER_ANSWERED(operationId)}. Nothing more was queued beside it, because that could bill the member twice. ${RAISE_NOTHING_WHILE_ONE_MAY_GO} Wait for it to finish. ${RAISE_ONLY_WHAT_IS_MISSING}`;
const OFFICER_BILLS_THAT_PART = (operationId: string) =>
  `An officer marked an earlier Xero invoice for this booking change resolved or non-replayable (operation ${operationId}), so that part is theirs to bill`;
/**
 * ALP-1225: the enqueue's own, where an officer marked an earlier attempt for the
 * change, so that part is theirs and nothing more is queued with it.
 */
export const OFFICER_MARKED_REASON = (operationId: string) =>
  `${OFFICER_BILLS_THAT_PART(operationId)} and nothing was queued with it. ${LOOK_IN_XERO_FIRST} ${RAISE_NOTHING_WHILE_ONE_MAY_GO} ${MARK_BEFORE_RAISING} Then raise by hand only what is missing for this booking change.`;
const MAY_BE_UNRAISED = "If nothing was raised for that part, it is still to be billed by hand too.";
/** ALP-1258: a Retry's own, beside such a mark on an attempt for another amount. The mark does not say that anything was raised. */
export const RETRY_BESIDE_OFFICER_MARKED_REASON = (operationId: string) =>
  `${OFFICER_BILLS_THAT_PART(operationId)} and retrying this one could bill it twice. ${LOOK_IN_XERO_FIRST} ${MAY_BE_UNRAISED} ${RAISE_ONLY_WHAT_IS_MISSING}`;
/** ALP-1258: what a mark does to the change's other failed invoices, said wherever an officer or an AI app is about to make one. */
export const MARK_STOPS_OTHER_AMOUNTS =
  "A mark also stops Retry of a failed invoice for the same change at another amount, except one the app billed alone, on an invoice of its own.";
/** Added where one invoice bills several changes: what was found may be only one change's, so it says nothing of the rest. */
const BILLS_SEVERAL_CHANGES =
  "This operation bills more than one booking change on one invoice, so the invoice you find may cover only part of it. Compare the two amounts before you raise anything by hand, and mark the failed operations of every one of those changes the same way.";
export const withOtherChanges = (reason: string, billedChangeIds: readonly string[]) => (new Set(billedChangeIds).size > 1 ? `${reason} ${BILLS_SEVERAL_CHANGES}` : reason);
export const LARGER_SENT_REASON = (operationId: string) =>
  `A larger Xero invoice for this booking change was already sent (operation ${operationId}), so retrying this one could bill the wrong amount. Check that invoice in Xero. If it was voided and the member still owes money for this change, check that no other invoice there bills it, raise one by hand for what they owe, and then mark this operation resolved. If they owe nothing more, mark this operation resolved. ${MARK_BEFORE_RAISING}`;
export const CLOSED_WITHOUT_INVOICE_REASON = (operationId: string) =>
  `A larger request for this booking change (operation ${operationId}) finished without raising an invoice, so retrying this smaller one could leave part of the money unbilled. Check what the member still owes, raise one invoice by hand in Xero for that amount if needed, and then mark this operation resolved. ${MARK_BEFORE_RAISING}`;
/** How the other request compares with this one: known to bill more, or only known to be the one still stored. */
const OTHER_REQUEST = {
  larger: { why: "This attempt bills less than another request for this booking change, so retrying it could leave part of the money unbilled.", which: "bills more" },
  stored: { why: "No queued request for this attempt's own amount is stored, so retrying it could bill the wrong amount.", which: "bills an amount that is still stored" },
} as const;
export type OtherRequest = keyof typeof OTHER_REQUEST;
export const RETRY_THE_OTHER_REASON = (operationId: string, other: OtherRequest) =>
  `${OTHER_REQUEST[other].why} Retry operation ${operationId} instead, which ${OTHER_REQUEST[other].which}. Do not mark this one first, in either way: a mark means an officer bills that part by hand, and it would stop the other operation.`;
export const OTHER_NOT_REPLAYABLE_REASON = (operationId: string, other: OtherRequest) =>
  `${OTHER_REQUEST[other].why} Operation ${operationId}, which ${OTHER_REQUEST[other].which}, was marked non-replayable, so nothing here can be retried. Check what the member owes, raise the invoice by hand in Xero, and then mark both operations resolved. ${MARK_BEFORE_RAISING}`;
/** ALP-1258: the other request bills a change this one does not, and an officer marked an attempt at that change, so its own Retry would be refused. */
export const OTHER_BESIDE_OFFICER_MARKED_REASON = (operationId: string, other: OtherRequest, markedId: string) =>
  `${OTHER_REQUEST[other].why} Operation ${operationId}, which ${OTHER_REQUEST[other].which}, cannot be retried either: it also bills another booking change, and an officer marked an invoice for that one resolved or non-replayable (operation ${markedId}), so that part is theirs to bill. ${LOOK_IN_XERO_FIRST} ${MAY_BE_UNRAISED} ${RAISE_ONLY_WHAT_IS_MISSING} Do the same for the other booking change.`;
export const AMOUNT_LOST_REASON =
  `This invoice was first queued for a different amount from the booking change it is recorded against, and that amount is no longer stored, so retrying it could bill the wrong amount. Check what the member owes, raise the invoice by hand in Xero, and then mark this operation resolved. ${MARK_BEFORE_RAISING}`;
/** Added wherever an officer is sent to raise an invoice by hand: no card payment receipt follows an invoice the app did not raise. */
const CARD_ALREADY_TAKEN =
  "If the member has already paid this charge by card and has not been refunded, do not ask them to pay it again. Check Xero for that payment, and Xero Operations for a card payment receipt still on its way. Unless a receipt is on its way, record only the part Xero does not show, each part against the invoice that bills it.";
export const withCard = (reason: string) => `${reason} ${CARD_ALREADY_TAKEN}`;
export const SUPPLEMENTARY_INVOICE_ALREADY_SENDING_REASON =
  "This invoice is already queued or being sent again, so marking this attempt would not stop it. Wait for that to finish, then check Xero.";
/** ALP-1179: the same mark, where what was found beside it has already finished, or has stopped answering. */
export const MARK_WHILE_ONE_RAN_REASON = (operationId: string) =>
  `This invoice was sent again, or another operation for it changed, while you pressed this (operation ${operationId}), so this one was not marked non-replayable. Check that operation and Xero, then press Mark non-replayable again if this one is still failed.`;
export const MARK_WHILE_ONE_IS_STUCK_REASON = (operationId: string) =>
  `Another attempt at this invoice has been running for a long time and looks stuck (operation ${operationId}), so this one was not marked non-replayable. Use Mark failed on that operation, then check Xero and press Mark non-replayable again if this one is still failed.`;
/** ALP-1179: a resolve says the money was billed by hand, so nothing that could bill it again may still go. */
export const RESOLVE_WHILE_ONE_MAY_GO_REASON = (operationId: string) =>
  `Another Xero invoice for this booking change is queued, running or waiting for a card payment (operation ${operationId}), so this one was not marked resolved. Wait for that to finish, then check Xero before resolving this one.`;
export const SECOND_ASK_AMOUNTS_LOST_REASON =
  `This second supplementary invoice cannot be replayed from this screen: the amounts it was queued with were overwritten by an earlier attempt. Check Xero for an invoice against this booking review before raising one by hand. ${MARK_BEFORE_RAISING}`;
/** ALP-1154: a stop speaks for its own try only. The same operation may have gone to Xero before, on a try Xero never answered. */
const EARLIER_TRY_MAY_BE_THERE = "If an earlier try of this operation got no answer from Xero, its invoice may be there: check Xero first.";
/** The send gate's own: the claim it was asked for no longer holds its row. */
export const CLAIM_ENDED_REASON =
  `This attempt was ended, or marked failed, before it reached Xero, so this try sent nothing. ${EARLIER_TRY_MAY_BE_THERE} Then retry the operation if it is still on the failures list.`;
/** The gate's own: its short transaction failed before its commit, most often waiting for a change's key. */
export const GATE_NOT_PASSED_REASON =
  `The app could not finish its last check for another invoice for this booking change, so this try sent nothing. The database was busy, or something else was working on the same booking change. ${EARLIER_TRY_MAY_BE_THERE} Then wait a few minutes and retry the operation if it is still on the failures list.`;
/** A retry's claim, decided again under the changes' keys. */
export const CHANGED_MEANWHILE_REASON =
  "What this invoice bills changed while the retry was starting, so this retry sent nothing. Refresh the list and retry it again if it is still there.";
export const STARTED_MEANWHILE_REASON =
  "This invoice was already queued or being sent again when the retry started, so this retry sent nothing. Wait for that to finish, then check Xero.";

/**
 * #4162 (owner decision 17 Oct 2026, `INV-ADDPAY-042`): what a "bank refund
 * to re-confirm" carries and says - the open hand-back the nightly undo of a
 * voided bank-transfer refund note raises (`bank-refund-void-follow-up.ts`).
 *
 * A pure leaf with no server dependency, so the refund list's card, the
 * completion route and the writer read one shape and one sentence
 * (`INV-SSOT-001`).
 */

/** The `ManualRefundTask.reviewContext` key the follow-up keeps its facts under (beside no other kind's). */
export const BANK_REFUND_VOID_FOLLOW_UP_CONTEXT_KEY = "bankRefundVoidFollowUp";

/**
 * #4391: the key a follow-up of a refund request's OWN note keeps the same facts under. Its own key, never the one
 * above: an app version from before #4391 then reads no context on it and refuses to complete it, so a rolled-back app
 * can never raise a payment-wide note dated today for a request (`INV-PAY-118`). Read both through
 * `readBankRefundVoidFollowUpContext`.
 */
export const REFUND_REQUEST_VOID_FOLLOW_UP_CONTEXT_KEY = "refundRequestVoidFollowUp";

/** What the app checks of a credit note or invoice an officer made in Xero (`xero-hand-made-document.ts`), as a dialog says it. */
export const HAND_MADE_DOCUMENT_CHECKS = "number, contact, currency and amount";

/** What the follow-up records about the void that raised it, written once at the undo. */
export interface BankRefundVoidFollowUpContext {
  /** The voided Xero credit note. */
  voidedCreditNoteId: string;
  voidedCreditNoteNumber: string | null;
  /** When the app recorded the void (the link's last write), as an ISO instant. */
  voidedAt: string;
  /** The completed hand-back whose refund the note recorded. */
  originalTaskId: string;
  /** That hand-back's `BANK_REFUND` line, which the undo reversed. */
  reversedLineId: string;
  /** #5233 (`INV-PAY-172`): an operator retired the note because Xero does not hold it; Xero never voided it. */
  retiredNotFoundInXero: boolean;
  /** #4391 (`INV-PAY-118`): the refund request whose own note it was; null for one of the payment's own notes. */
  refundRequestId: string | null;
}

/** The context as the task stores it: a request's under its own key, which an older app version cannot read. */
export function bankRefundVoidFollowUpReviewContext(context: BankRefundVoidFollowUpContext): Record<string, Record<string, string | boolean | null>> {
  const { refundRequestId, ...facts } = context;
  return refundRequestId
    ? { [REFUND_REQUEST_VOID_FOLLOW_UP_CONTEXT_KEY]: { ...facts, refundRequestId } }
    : { [BANK_REFUND_VOID_FOLLOW_UP_CONTEXT_KEY]: facts };
}

/** Why an operator retired a note (`INV-PAY-172`): the one spelling `bankRefundVoidNoteEnded` and the lists share. */
const RETIRED_BECAUSE = "because Xero does not hold it";

/**
 * #5233 (PR #5648 review): THE one word for how a note stopped counting, which every phrase below builds on: Xero
 * voided it, or an operator retired it because Xero does not hold it (`INV-PAY-172`), which must never read as a void.
 */
export function bankRefundVoidNoteKind(retiredNotFoundInXero: boolean): "voided" | "retired" {
  return retiredNotFoundInXero ? "retired" : "voided";
}

/**
 * #5233: THE words for how a follow-up's note stopped counting, in every sentence about it (the task's reason, the
 * treasurer's question, the answer-required refusal, the audit rows and the Stuck States list), from
 * `bankRefundVoidNoteKind`.
 */
export function bankRefundVoidNoteEnded(retiredNotFoundInXero: boolean, on?: string): string {
  const when = on ? ` on ${on}` : "";
  return retiredNotFoundInXero ? `was ${bankRefundVoidNoteKind(true)}${when} ${RETIRED_BECAUSE}` : `was found ${bankRefundVoidNoteKind(false)}${when}`;
}

/**
 * #5233 (PR #5648 review): `bankRefundVoidNoteEnded`'s twin for a retired note the app has just read live in the
 * connected organisation, as both hand-made-note writers' refusal does: retired when Xero did not hold it, held now.
 */
export const RETIRED_NOTE_HELD_IN_XERO_NOW = `was ${bankRefundVoidNoteKind(true)} here because Xero did not hold it when it was checked, but Xero holds it now`;

/**
 * #5233 (PR #5648 review): how a list's introduction says its notes ended when any row may be either kind, so it is
 * true of a voided note and of a retired one (`bankRefundVoidNoteEnded` words a single note).
 */
export const BANK_REFUND_VOID_NOTES_ENDED = `was ${bankRefundVoidNoteKind(false)} in Xero, or ${bankRefundVoidNoteKind(true)} ${RETIRED_BECAUSE}`;

/** The Stuck States list of #4162's unmatched notes, either kind: its heading and its list's accessible name. */
export const BANK_REFUND_VOIDS_TITLE = "Voided or retired bank refund notes to answer";

/** The Stuck States list of card refunds that failed for good, as its panel and the refusal that sends an officer to it name it. */
export const DEAD_CARD_REFUNDS_TITLE = "Card refunds Stripe gave up on";

/** #4391: whether a listed note waits for a person here. One shown only for its Undo does not: its question is on Money to settle. */
export const waitsForAnAnswer = (row: { reason: string }): boolean => row.reason !== "asked";

/** #6010 (`INV-ADDPAY-069`): the Stuck States list of card refunds whose note was voided or retired: its heading and accessible name. */
export const CARD_REFUND_VOIDS_TITLE = "Voided or retired card refund notes to answer";

/** #6010: the chip on a refund note operation that waits for that list's answer, wherever operations are listed. */
export const AWAITS_REFUND_NOTE_ANSWER_LABEL = "Waiting for an officer";

/** #5678 (`INV-PAY-189`): where an officer finds Undo retirement, and what it does. Syncing alone keeps the retirement. */
const UNDO_RETIREMENT_WHERE = "on the note's open item or on the booking's Sync from Xero now list. The app checks the note against Xero first and closes any open re-confirmation item for you.";

/** #5678: the same for a card refund's note, which has a row on Stuck States and never an item to re-confirm. */
const UNDO_CARD_RETIREMENT_WHERE = `on the note's row under "${CARD_REFUND_VOIDS_TITLE}" on Stuck States, or on the booking's Sync from Xero now list. The app checks the note against Xero first.`;

/** #5678: the officer's own Undo replaces the maintainer-only route. */
export const RETIRED_NOTE_UNDO_GUIDANCE = `If Xero holds the original note after all, use Undo retirement, ${UNDO_RETIREMENT_WHERE}`;

/** A retired note must never prompt a second note for the same refund. */
export const RETIRED_NOTE_NO_NEW_NOTE = `Do not raise another credit note for it. ${RETIRED_NOTE_UNDO_GUIDANCE}`;

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The context a follow-up keeps, of either kind of note (#4391), or null when the column holds no readable one. */
export function readBankRefundVoidFollowUpContext(reviewContext: unknown): BankRefundVoidFollowUpContext | null {
  const stored = readRecord(reviewContext);
  const ofRequest = readRecord(stored?.[REFUND_REQUEST_VOID_FOLLOW_UP_CONTEXT_KEY]);
  const record = ofRequest ?? readRecord(stored?.[BANK_REFUND_VOID_FOLLOW_UP_CONTEXT_KEY]);
  if (!record) return null;
  const refundRequestId = ofRequest ? readString(ofRequest.refundRequestId) : null;
  // A request's that names no request cannot be told from a payment's own, so it is not read as one.
  if (ofRequest && !refundRequestId) return null;
  const voidedCreditNoteId = readString(record.voidedCreditNoteId);
  const voidedAt = readString(record.voidedAt);
  const originalTaskId = readString(record.originalTaskId);
  const reversedLineId = readString(record.reversedLineId);
  if (!voidedCreditNoteId || !voidedAt || !originalTaskId || !reversedLineId) return null;
  return {
    voidedCreditNoteId,
    voidedCreditNoteNumber: readString(record.voidedCreditNoteNumber),
    voidedAt,
    originalTaskId,
    reversedLineId,
    // A follow-up written before #5233 holds no flag: its note was voided in Xero.
    retiredNotFoundInXero: record.retiredNotFoundInXero === true,
    refundRequestId,
  };
}

/** #5678: the stored context with its note no longer retired, under whichever key holds it: what the queue shows once Xero really voided it. */
export function withFollowUpNoteNotRetired(reviewContext: unknown): unknown {
  const context = readBankRefundVoidFollowUpContext(reviewContext);
  return context?.retiredNotFoundInXero ? { ...readRecord(reviewContext), ...bankRefundVoidFollowUpReviewContext({ ...context, retiredNotFoundInXero: false }) } : reviewContext;
}

/**
 * The two answers that complete a follow-up (the money went to the member).
 * "Not yet" leaves it on the list, and "the club keeps it" is the ordinary
 * dismissal with a reason, so neither is an answer here.
 */
export const BANK_REFUND_VOID_ANSWERS = ["fresh-note", "recorded-in-xero"] as const;
export type BankRefundVoidAnswer = (typeof BANK_REFUND_VOID_ANSWERS)[number];

/** The longest credit-note number the "already in Xero" answer accepts (Xero's own limit is 255). */
export const HAND_MADE_CREDIT_NOTE_NUMBER_MAX = 255;

/** #4421: the one example credit-note number every hand-made-note prompt, placeholder and message shows. */
export const EXAMPLE_CREDIT_NOTE_NUMBER = "CN-0123";

/**
 * #4421 (`INV-SSOT`, `INV-INT-028`): THE refusal of a hand-made note that a
 * create row or link here already records - one note, one refund. Shared by
 * the #4162 answer (`recordHandMadeRefundNoteLink`) and "Resolve by hand"
 * (`claimResolveRecordingRefundNote`), so both say it the same way.
 */
export function handMadeNoteAlreadyRecordedMessage(creditNoteNumber: string): string {
  return `Credit note ${creditNoteNumber} is already recorded against another refund or booking here, so it cannot also record this one. Check the number, or make a separate credit note in Xero for this refund.`;
}

/**
 * #5233 (`INV-PAY-172`, PR #5648 review): THE refusal of a hand-made note whose link on this payment an operator
 * retired because Xero did not hold it, worded for each door that records one: the #4162 answer (`answer`), a voided
 * card note's (#6010, `card-answer`), "Resolve by hand" (`resolve`) and the maintainer's command for a historical card
 * refund (`card-repair`, #5678). Xero never voided it, and the one refund must not get a second note, so it says neither.
 * Names the note by number, never its id.
 */
export function handMadeNoteRetiredMessage(creditNoteNumber: string, door: HandMadeNoteDoor): string {
  return `Credit note ${creditNoteNumber} ${RETIRED_NOTE_HELD_IN_XERO_NOW}, so it cannot record this refund and nothing was recorded. ${KEEP_RETIRED_NOTE[door]} and use Undo retirement instead, ${door.startsWith("card-") ? UNDO_CARD_RETIREMENT_WHERE : UNDO_RETIREMENT_WHERE}`;
}

/** Where someone types the number of a credit note they made in Xero. */
export type HandMadeNoteDoor = "answer" | "card-answer" | "card-repair" | "resolve";

const KEEP_RETIRED_NOTE: Record<HandMadeNoteDoor, string> = {
  answer: "Do not make a new credit note in Xero or choose a fresh one for this refund: a second note would record the one refund twice. Leave this item open",
  "card-answer": "Do not have a new credit note made for this refund, here or in Xero: a second note would record the one refund twice. Leave this credit note on the list",
  "card-repair": "Do not make a new credit note in Xero for this refund: a second note would record the one refund twice. Leave this refund out of the command",
  resolve: "Do not make a new credit note in Xero for this refund: a second note would record the one refund twice. Leave this job unresolved",
};

/** The one question the refund list asks of a follow-up. Takes formatted parts. */
export function bankRefundVoidQuestion(parts: {
  bookingReference: string;
  amount: string;
  memberName: string;
  creditNoteNumber: string | null;
  voidedOn: string;
  retiredNotFoundInXero: boolean;
}): string {
  const note = parts.creditNoteNumber ? `Its Xero credit note ${parts.creditNoteNumber}` : "Its Xero credit note";
  return `Booking ${parts.bookingReference}: ${parts.amount} to ${parts.memberName}. ${note} ${bankRefundVoidNoteEnded(parts.retiredNotFoundInXero, parts.voidedOn)}, so it's back on this list. Has the ${parts.amount} gone to the member?`;
}

/**
 * How a follow-up's fresh note is dated (owner, 17 Oct 2026, #4214 and #4391): the payment's own note today; a refund
 * request's the day its voided or retired note carried, never another.
 */
function freshNoteDated(ofRefundRequest: boolean): string {
  return ofRefundRequest ? "dated the same day as the note it replaces" : "dated today";
}

/** Each answer as the dialog offers it. `ofRefundRequest`: the note was a refund request's own (#4391). */
export function bankRefundVoidAnswerCopy(ofRefundRequest: boolean): Record<BankRefundVoidAnswer, { label: string; help: string }> {
  return {
    "fresh-note": {
      label: "Yes, raise a fresh credit note",
      help: `The member was paid. The refund is recorded again and one new credit note is raised in Xero, ${freshNoteDated(ofRefundRequest)}.${ofRefundRequest ? " Look in Xero first: if someone already made a replacement, choose the next answer instead. If Xero has locked that date, the note fails and has to be raised by hand." : ""}`,
    },
    "recorded-in-xero": {
      label: "Yes, I already recorded it in Xero myself",
      help: `The member was paid and you made the credit note in Xero by hand. Type its number: the app checks its ${HAND_MADE_DOCUMENT_CHECKS} in Xero, and tracks it from now on.`,
    },
  };
}

/** The refusal when a follow-up is completed without one of the two answers (an older screen). */
export function bankRefundVoidAnswerRequiredMessage(retiredNotFoundInXero: boolean): string {
  return `This refund is back on the list because its Xero credit note ${bankRefundVoidNoteEnded(retiredNotFoundInXero)}. Say whether to raise a fresh credit note or which note you made in Xero by hand - refresh the page and answer the question.`;
}

/** The refusal when an answer is sent for a task that is not a follow-up. */
export const BANK_REFUND_VOID_ANSWER_NOT_ASKED_MESSAGE =
  "This refund was not put back on the list by a voided credit note, so that answer does not apply. Refresh the page and try again.";

/** What the treasurer is told once a follow-up is completed on one of its answers. */
export function bankRefundVoidCompletionMessage(answer: BankRefundVoidAnswer, creditNoteNumber?: string | null, ofRefundRequest = false): string {
  return answer === "fresh-note"
    ? `Refund recorded as paid back again. One fresh credit note is queued for Xero, ${freshNoteDated(ofRefundRequest)}.`
    : `Refund recorded as paid back again, against credit note ${creditNoteNumber ?? "the one you made"} in Xero, which the app now tracks.`;
}

// #4421 (`INV-INT-028`, `INV-SSOT`): what "Resolve by hand" on the Xero
// operations panel says and accepts for a refund credit note, here beside the
// #4162 answer's hand-made-note words (one client-safe home the resolve
// route's schema, the resolve module and the panel's dialogs all read).

/** The refusal when a refund credit note is resolved without the number of the note made in Xero. */
export const RESOLVE_NOTE_NUMBER_REQUIRED_MESSAGE = `This is a refund credit note. Type the number of the credit note you made in Xero (for example ${EXAMPLE_CREDIT_NOTE_NUMBER}), so the app can check it and record which note it is.`;

/**
 * The refusal of a refund credit note whose amount the app cannot read: no
 * note can be checked against it, and Retry refuses it too. Mark
 * non-replayable stops anything re-running it (it does not take it off the
 * failure list), and the treasurer decides what Xero needs (review: money F2,
 * security F5).
 */
export const RESOLVE_NOTE_AMOUNT_UNREADABLE_MESSAGE =
  "The app cannot read this refund credit note's amount, so it cannot check a credit note made in Xero against it, and it cannot retry it either. Use Mark non-replayable on it, and ask the treasurer what this refund needs in Xero. Don't also make a credit note by hand.";

/**
 * The refusal of a FAILED refund credit note a later run already raised
 * (review round 2: a retry, or another run of the same note, SUCCEEDED or
 * PARTIAL): the note it made stands for the refund, so no hand-made one may
 * be recorded beside it.
 */
export const RESOLVE_NOTE_SUPERSEDED_MESSAGE =
  "A later run of this refund credit note already made its note in Xero, so this job needs no credit note made by hand and is not resolved here. If you made one by hand as well, don't record it: ask the treasurer whether to void it. If that earlier note was later voided in Xero, follow the voided-note task on the treasurer's refund list instead.";

/**
 * The refusal of a part-done (PARTIAL) refund credit note that names no note
 * (review round 2): the app cannot tell which note records the refund, so it
 * neither asks for one nor resolves it as if covered.
 */
export const RESOLVE_NOTE_PARTIAL_NO_NOTE_MESSAGE =
  "This refund credit note is part-done but names no credit note, so the app cannot tell which note records the refund. Retry it, or ask the treasurer. Don't make a credit note by hand for it.";

/** What the officer is told when a retry ran beside the resolve and the note it recorded could not be taken back (review round 2). */
export const RESOLVE_NOTE_WITHDRAW_FAILED_MESSAGE =
  "A retry of this refund credit note is running, and the app could not take back the credit note it had just recorded. An alert has been raised. Check Xero and ask the treasurer before doing anything else with this refund.";

/** The refusal of a note number sent for a row that takes none (review: money F5). */
export const RESOLVE_NOTE_NOT_ASKED_MESSAGE =
  "This job already names its credit note, or doesn't take a credit note number. Reload it and check before resolving.";

/** The refusal when a retry of the job ran or is running beside the resolve (review: concurrency F1). */
export const RESOLVE_NOTE_RETRY_RAN_MESSAGE =
  "A retry of this refund credit note ran while you were resolving it, and it may have made a credit note in Xero. Nothing was recorded. Wait for the retry to finish and check Xero before resolving again.";

/** What a second officer is told when the job was resolved first by someone else (review: concurrency F6). */
export function alreadyResolvedWithNoteMessage(recordedNumber: string | null): string {
  return recordedNumber
    ? `This credit note was already resolved, recording credit note ${recordedNumber}. Check Xero: if that is not the right note, ask the treasurer.`
    : "This credit note was already resolved, with no credit note number recorded. Check Xero and ask the treasurer before making any other note for it.";
}

/**
 * The credit note number an officer offered, kept as typed, or undefined when
 * the box was left blank or holds nothing but spaces. The one rule for "no
 * number" on every door that takes one: the refund list's answer, Resolve, and
 * the booking repair script's `--credit-note-number` (`INV-SSOT-001`).
 */
export function offeredHandMadeNoteNumber(raw: string | undefined): string | undefined {
  return raw?.trim() ? raw : undefined;
}

/** The refusal of a typed note number with a space at either end: a pasted number often carries one the officer cannot see. */
export const HAND_MADE_NOTE_NUMBER_EDGE_SPACE_MESSAGE = "The credit note number starts or ends with a space. Remove it and try again.";

/**
 * #6010 (owner decision, 24 Dec 2026, `INV-ADDPAY-069`): the three answers
 * about a card refund whose Xero credit note was voided or retired. None of
 * them asks whether the member was paid: Stripe proves that.
 */
export const CARD_REFUND_VOID_ANSWERS = ["fresh-note", "recorded-in-xero", "none-needed"] as const;
export type CardRefundVoidAnswer = (typeof CARD_REFUND_VOID_ANSWERS)[number];

/** The answers a note takes: never a new note for a retired one, since the one refund would then have two (#5233, #5678). */
export function cardRefundVoidAnswersFor(retiredNotFoundInXero: boolean): readonly CardRefundVoidAnswer[] {
  return retiredNotFoundInXero ? CARD_REFUND_VOID_ANSWERS.filter((answer) => answer !== "fresh-note") : CARD_REFUND_VOID_ANSWERS;
}

export const CARD_REFUND_VOID_ALREADY_MADE_LABEL = "I've already made one";

/** Each answer as the dialog offers it. `amount` is formatted. */
export function cardRefundVoidAnswerCopy(parts: { amount: string; retiredNotFoundInXero: boolean }): Record<CardRefundVoidAnswer, { label: string; help: string }> {
  return {
    "fresh-note": { label: "Make a new credit note", help: `Queues one new note for ${parts.amount}, dated today.` },
    "recorded-in-xero": {
      label: CARD_REFUND_VOID_ALREADY_MADE_LABEL,
      help: `${parts.retiredNotFoundInXero ? "A different note. " : ""}It must be for exactly ${parts.amount}. The app checks its ${HAND_MADE_DOCUMENT_CHECKS} in Xero.`,
    },
    "none-needed": {
      label: "None is needed",
      help: `Only if Xero should hold no credit note for this refund. If someone has made one, choose "${CARD_REFUND_VOID_ALREADY_MADE_LABEL}". Give a reason. The app asks again if another voided note covers the same refund, or if a card refund on this payment later fails.`,
    },
  };
}

/** The dialog's one question. A retired note's asks what Xero has, never whether to raise another. */
export function cardRefundVoidQuestion(parts: { amount: string; retiredNotFoundInXero: boolean }): string {
  return parts.retiredNotFoundInXero ? `Does Xero have a credit note for this ${parts.amount}?` : `Does Xero need a credit note for this ${parts.amount}?`;
}

/** The line under it: how the refund went back, never to whom (a joiner's goes to the organiser's card), that no answer sends money, and that it is final. */
export function cardRefundVoidQuestionContext(parts: { bookingReference: string; paidByBank: boolean; paidInCash: boolean; retiredNotFoundInXero: boolean }): string {
  const wentBack = parts.paidInCash ? "was paid back in cash" : parts.paidByBank ? "went back by bank transfer" : "went back to the card that paid";
  const refunded = `The refund ${wentBack}; nothing here sends money. You can answer once, and the answer cannot be changed here.`;
  if (!parts.retiredNotFoundInXero) return `Booking ${parts.bookingReference}. ${refunded}`;
  return `Booking ${parts.bookingReference}. ${refunded} ${RETIRED_NOTE_NO_NEW_NOTE} If Xero has a different credit note for it, choose "${CARD_REFUND_VOID_ALREADY_MADE_LABEL}".`;
}

/** Said of a note asked about twice: money an officer said needs none may come back, because a refund on the payment failed or its Xero receipt was voided; or a note made for it since leaves a later refund waiting. Or, whatever was answered, a failed refund's reversal invoice was recorded, so its note stopped covering this one (ALP-1102). */
export function cardRefundVoidAskedAgainMessage({ answer, reason }: { answer: CardRefundVoidAnswer; reason: string | null }): string {
  const quoted = reason ? ` ("${reason}")` : "";
  if (answer === "none-needed") return `An officer said before that no credit note was needed${quoted}. Since then a card refund on this payment failed or had its reversal invoice recorded, its Xero receipt was voided, or a credit note was made for it, so the money waiting may be for a later refund. Check the payment's refunds and credit notes, then answer again.`;
  return `An officer already answered for part of this refund${quoted}, and that part is dealt with. Since then the reversal invoice of a failed refund on this payment was recorded, so that refund's credit note no longer covers the rest. Answer for this amount only.`;
}

/** The dialog's line when the amount moves while it is open. */
export const CARD_REFUND_VOID_AMOUNT_MOVED = "The refund waiting on this credit note changed while this was open. Check the new amount and choose again.";

/** Said once a refresh closes the open dialog: another officer answered, or this one's answer was saved and its reply lost. */
export function cardRefundVoidDialogClosedMessage(parts: { bookingReference: string; retiredNotFoundInXero: boolean }): string {
  return `The ${bankRefundVoidNoteKind(parts.retiredNotFoundInXero)} refund note on booking ${parts.bookingReference} no longer needs an answer, so its dialog was closed. If you had just pressed Record the answer, the audit log shows which answer was saved.`;
}

/** What the officer is told once an answer is recorded. */
export function cardRefundVoidAnsweredMessage(parts: { answer: CardRefundVoidAnswer; amount: string; creditNoteNumber?: string | null }): string {
  switch (parts.answer) {
    case "fresh-note":
      return `One new credit note for ${parts.amount} is queued for Xero, dated today.`;
    case "recorded-in-xero":
      return `Credit note ${parts.creditNoteNumber ?? "you made"} is recorded for this ${parts.amount} refund, and the app now tracks it.`;
    case "none-needed":
      return `Recorded: no credit note is needed for this ${parts.amount}.`;
  }
}

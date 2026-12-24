import type { ManualRefundTaskKind, Prisma } from "@prisma/client";
import { z } from "zod";

import {
  BANK_REFUND_VOID_ANSWER_COPY,
  BANK_REFUND_VOID_ANSWER_NOT_ASKED_MESSAGE,
  bankRefundVoidAnswerRequiredMessage,
  bankRefundVoidCompletionMessage,
  EXAMPLE_CREDIT_NOTE_NUMBER,
  HAND_MADE_CREDIT_NOTE_NUMBER_MAX,
  HAND_MADE_NOTE_NUMBER_EDGE_SPACE_MESSAGE,
  handMadeNoteAlreadyRecordedMessage,
  handMadeNoteRetiredMessage,
  offeredHandMadeNoteNumber,
  readBankRefundVoidFollowUpContext,
  type BankRefundVoidAnswer,
  type HandMadeNoteDoor,
} from "@/lib/bank-refund-void-follow-up-copy";
import { bookingOwner } from "@/lib/booking-owner";
import { formatCents } from "@/lib/utils";
import type { ClubFormat } from "@/lib/club-format";
import { isBankRefundVoidFollowUpTask } from "@/lib/bank-refund-void-follow-up-key";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { prisma } from "@/lib/prisma";
import { callXeroApi, getAuthenticatedXeroClient, XeroDailyLimitError } from "@/lib/xero-api-client";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { notifyXeroSyncError } from "@/lib/xero-error-alert";
import { reconcileXeroCreditNote } from "@/lib/xero-inbound/credit-note";
import { retiredNotFoundInXero } from "@/lib/xero-missing-refund-note";
import { creditNoteCreateRowsRecordingWhere, isRefundCreditNoteLinkCancelledInXero, judgedRefundNoteReading, xeroCreditNoteSnapshotMetadata } from "@/lib/xero-refund-note-status";
import { xeroInstant } from "@/lib/xero-provider-dates";
import { upsertXeroObjectLink } from "@/lib/xero-sync";
import { enqueueXeroRefundCreditNoteOperation } from "@/lib/xero-operation-outbox";
import type { RefundNoteWording } from "@/lib/xero-refund-method";
import { xeroWhereEquals, XeroWhereValueError } from "@/lib/xero-where";
import logger from "@/lib/logger";

/**
 * #4162 (owner decision 17 Oct 2026, `INV-ADDPAY-042`): THE "YES, I ALREADY
 * RECORDED IT IN XERO MYSELF" ANSWER to a bank refund to re-confirm.
 *
 * The treasurer types the number of the credit note they made in Xero by hand.
 * Before anything is written, the app reads that note from Xero - OUTSIDE any
 * transaction, so no lock is held across the provider call - and checks it is
 * a sales credit note, AUTHORISED or PAID, for exactly the follow-up's amount,
 * for the payment's contact and allocated to no other invoice, and that no
 * other record here tracks it, nor a credit-note create row that is resolved
 * by hand or not yet SUCCEEDED records it (#4321).
 * A mismatch is refused with a plain-English reason and nothing moves. A void
 * that commits before the link write is refused under the link's row lock
 * (#4288). An explicit void holds the Payment row first (#4200), so that
 * commit is visible to the record read below: this payment's own voided
 * mirror is not "already recorded", and the refusal is the
 * voided-while-recording 409. After the commit it is read once more
 * (`reconcileHandMadeNoteAfterCompletion`), so a later void is caught.
 *
 * On success the completion (`resolveManualRefundTask`, under its locks) puts
 * the money back on the payment as an ordinary hand-back completion does and
 * records the note as a tracked refund-note link for the follow-up
 * (`recordHandMadeRefundNoteLink`), stamped per refund so it stands beside the
 * payment's other notes, and naming the follow-up (`handBackTaskId`). A later
 * void of it in Xero is then caught like any other: the inbound sync marks the
 * link voided and the nightly follow-up undoes it again.
 */

/** A hand-made note as Xero reported it, checked. Carried into the completion's transaction. */
export interface VerifiedHandMadeRefundNote {
  creditNoteId: string;
  creditNoteNumber: string;
  amountCents: number;
  status: string;
  total: number;
  /** #4288: Xero's `UpdatedDateUTC` for the reading checked, as an ISO instant, or null when Xero sent none. */
  updatedDateUTC: string | null;
}

/**
 * The number of a note an officer made in Xero, as every "already made" answer
 * takes it: kept as typed, never trimmed: the check refuses a space at
 * either end and says so. A number of nothing but spaces is no answer, and is
 * refused here as a missing one always was.
 */
export const handMadeNoteNumberSchema = z.string().max(HAND_MADE_CREDIT_NOTE_NUMBER_MAX).refine((number) => offeredHandMadeNoteNumber(number) !== undefined);

/**
 * The answer as the completion route receives it: raise a fresh credit note,
 * or the number of the note the treasurer already made in Xero (checked
 * against Xero before anything is written, `prepareBankRefundVoidAnswer`).
 */
export const bankRefundVoidAnswerBodySchema = z.discriminatedUnion("answer", [
  z.object({ answer: z.literal("fresh-note") }).strict(),
  z.object({
    answer: z.literal("recorded-in-xero"),
    creditNoteNumber: handMadeNoteNumberSchema,
  }).strict(),
]);

/** What the treasurer is told once the completion took the answer. */
export function bankRefundVoidAnswerMessage(answer: ResolvedBankRefundVoidAnswer): string {
  return bankRefundVoidCompletionMessage(answer.answer, answer.answer === "recorded-in-xero" ? answer.note.creditNoteNumber : null);
}

/** The completion's answer to a follow-up, once a hand-made note has been checked. */
export type ResolvedBankRefundVoidAnswer =
  | { answer: Extract<BankRefundVoidAnswer, "fresh-note"> }
  | { answer: Extract<BankRefundVoidAnswer, "recorded-in-xero">; note: VerifiedHandMadeRefundNote };

/**
 * Xero's filter for the typed number, or the 400 the treasurer reads when the
 * number cannot be searched for exactly. Nothing has been asked of Xero yet.
 */
function handMadeNoteNumberWhere(number: string): string {
  const invalid = `Type the credit note's number as Xero shows it, for example ${EXAMPLE_CREDIT_NOTE_NUMBER}.`;
  if (number.length > HAND_MADE_CREDIT_NOTE_NUMBER_MAX) throw new ManualBookingPaymentError(invalid, 400);
  try {
    return xeroWhereEquals("CreditNoteNumber", number);
  } catch (error) {
    if (!(error instanceof XeroWhereValueError)) throw error;
    // A pasted number often carries a space the treasurer cannot see, so that case says what to fix.
    throw new ManualBookingPaymentError(error.code === "edge-space" ? HAND_MADE_NOTE_NUMBER_EDGE_SPACE_MESSAGE : invalid, 400);
  }
}

/**
 * The 400 wording for a typed number Xero cannot be asked for exactly, or null
 * when it can: the same refusal `verifyHandMadeRefundNote` gives, for a door
 * that must answer before it reaches Xero (an already-resolved row).
 */
export function handMadeNoteNumberRefusal(number: string): string | null {
  try {
    handMadeNoteNumberWhere(number);
    return null;
  } catch (error) {
    if (error instanceof ManualBookingPaymentError) return error.message;
    throw error;
  }
}

/** The refusal when Xero's daily call limit is spent: nothing to retry until it resets (final review, security low 1). */
export const XERO_DAILY_LIMIT_MESSAGE = "Xero's daily limit has been reached; try again tomorrow.";

/** The refusal when Xero is rate-limiting this minute. */
export const XERO_BUSY_MESSAGE = "Xero is busy, try again in a minute.";

/** What the treasurer is told when Xero could not be read: its daily limit, its per-minute limit, or unreachable. */
function xeroReadFailureMessage(error: unknown): string {
  if (error instanceof XeroDailyLimitError) return XERO_DAILY_LIMIT_MESSAGE;
  if (getXeroErrorStatusCode(error) === 429) return XERO_BUSY_MESSAGE;
  return "The app could not reach Xero to check that credit note. Check Xero is connected, then try again.";
}

/** The two short-retry Xero reads behind the answer: a person waits on them (review, security 4). */
const HAND_MADE_NOTE_READ = { maxRetries: 1, maxWaitSec: 5, armTransientBreaker: false } as const;

/** What the "already in Xero" check needs of the follow-up's payment: the invoice it credits, or the owner's contact. */
export interface HandMadeNoteExpectation {
  expectedAmountCents: number;
  /**
   * `"exact"` (the default) requires the note's total to be the expected amount.
   * `"at-most"` accepts a smaller live note, never a larger one (#5269: a
   * historical card refund's hand-made note may cover only the gap still open).
   */
  amountRule?: "exact" | "at-most";
  /** The payment's Xero invoice: the note must belong to its contact and be allocated to no other invoice. */
  xeroInvoiceId: string | null;
  /** The booking owner's Xero contact, used when the payment has no invoice. */
  ownerXeroContactId: string | null;
}

/**
 * Read the hand-made note from Xero and check it. No transaction is open; the
 * caller passes the result into the completion. The note must be AUTHORISED
 * or PAID, a sales credit note for the amount (`amountRule`, exact unless the
 * caller says at most), for the payment's contact (its Xero invoice's, else
 * the booking owner's), and allocated to no other invoice (review, money 3).
 * Refuses with a 400/409 whose message the treasurer reads.
 */
export async function verifyHandMadeRefundNote(
  input: { creditNoteNumber: string; format: ClubFormat } & HandMadeNoteExpectation,
): Promise<VerifiedHandMadeRefundNote> {
  // The number is searched for as typed, never trimmed or repaired: what is
  // recorded must be the text Xero was asked for (`xero-where.ts`).
  const number = input.creditNoteNumber;
  const where = handMadeNoteNumberWhere(number);
  let creditNotes: Array<{
    creditNoteID?: string;
    creditNoteNumber?: string;
    status?: unknown;
    type?: unknown;
    total?: number;
    updatedDateUTC?: unknown;
    contact?: { contactID?: string };
    allocations?: Array<{ invoice?: { invoiceID?: string } }>;
  }>;
  let expectedContactId = input.ownerXeroContactId;
  try {
    const { xero, tenantId } = await getAuthenticatedXeroClient();
    const response = await callXeroApi(
      () => xero.accountingApi.getCreditNotes(tenantId, undefined, where),
      { operation: "getCreditNotes", resourceType: "CREDIT_NOTE", workflow: "verifyHandMadeRefundNote", context: `verifyHandMadeRefundNote(${number})`, ...HAND_MADE_NOTE_READ },
    );
    creditNotes = (response.body.creditNotes ?? []) as typeof creditNotes;
    if (input.xeroInvoiceId) {
      const invoice = await callXeroApi(
        () => xero.accountingApi.getInvoice(tenantId, input.xeroInvoiceId!),
        { operation: "getInvoice", resourceType: "INVOICE", workflow: "verifyHandMadeRefundNote", context: `verifyHandMadeRefundNote(${number}) invoice`, ...HAND_MADE_NOTE_READ },
      );
      expectedContactId = invoice.body.invoices?.[0]?.contact?.contactID ?? null;
    }
  } catch (error) {
    logger.error({ err: error, creditNoteNumber: number }, "Could not read a hand-made refund credit note from Xero (#4162)");
    throw new ManualBookingPaymentError(xeroReadFailureMessage(error), 409);
  }
  // Exactly as Xero returns it, never trimmed: the typed number is never repaired either (`xero-where.ts`).
  const matches = creditNotes.filter((note) => note.creditNoteID && note.creditNoteNumber === number);
  if (matches.length === 0) {
    throw new ManualBookingPaymentError(`Xero has no credit note numbered ${number}. Check the number and try again.`, 409);
  }
  if (matches.length > 1) {
    throw new ManualBookingPaymentError(`Xero has more than one credit note numbered ${number}, so the app cannot tell which you mean.`, 409);
  }
  const note = matches[0]!;
  const status = String(note.status ?? "").trim().toUpperCase();
  if (!HAND_MADE_NOTE_LIVE_STATUSES.includes(status)) {
    throw new ManualBookingPaymentError(`Credit note ${number} is ${status.toLowerCase() || "not approved"} in Xero, not approved or paid, so it does not record this refund.`, 409);
  }
  if (String(note.type ?? "") !== "ACCRECCREDIT") {
    throw new ManualBookingPaymentError(`Credit note ${number} is not a sales credit note in Xero, so it does not record a refund to a member.`, 409);
  }
  if (!expectedContactId) {
    // Final review, security low 2: say why nothing could be compared.
    throw new ManualBookingPaymentError(
      input.xeroInvoiceId
        ? `Credit note ${number} cannot be checked: this booking's Xero invoice has no contact to check it against.`
        : `Credit note ${number} cannot be checked: this payment has no Xero invoice and the booking's owner has no Xero contact, so there is no Xero contact to check it against.`,
      409,
    );
  }
  if (note.contact?.contactID !== expectedContactId) {
    throw new ManualBookingPaymentError(`Credit note ${number} is for a different contact in Xero than this booking's invoice, so it does not record this refund.`, 409);
  }
  if ((note.allocations ?? []).some((allocation) => allocation.invoice?.invoiceID && allocation.invoice.invoiceID !== input.xeroInvoiceId)) {
    throw new ManualBookingPaymentError(`Credit note ${number} is allocated to another invoice in Xero, so it does not record this refund.`, 409);
  }
  const amountCents = providerAmountToCents(note.total);
  const amountRule = input.amountRule ?? "exact";
  const amountFits =
    amountCents !== null &&
    (amountRule === "at-most" ? amountCents > 0 && amountCents <= input.expectedAmountCents : amountCents === input.expectedAmountCents);
  if (!amountFits) {
    const shown = amountCents === null ? "an amount the app cannot read" : formatCents(amountCents, input.format);
    const expected =
      amountRule === "at-most"
        ? `at most ${formatCents(input.expectedAmountCents, input.format)}`
        : formatCents(input.expectedAmountCents, input.format);
    throw new ManualBookingPaymentError(
      `Credit note ${number} is for ${shown} in Xero, not ${expected}, so it does not record this refund.`,
      409,
    );
  }
  return {
    creditNoteId: note.creditNoteID!, creditNoteNumber: number, amountCents, status, total: note.total!,
    updatedDateUTC: xeroInstant(note.updatedDateUTC)?.toISOString() ?? null,
  };
}

/** The booking owner's own Xero contact, read through the one owner accessor (`INV-SSOT-005`). */
function bookingOwnerXeroContactId(booking: {
  member: { xeroContactId: string | null } | null;
  organisation: { name: string; xeroContactId: string | null } | null;
}): string | null {
  if (booking.organisation) return booking.organisation.xeroContactId;
  const member = bookingOwner(booking).member as { xeroContactId?: string | null } | null;
  return member?.xeroContactId ?? null;
}

/**
 * #4421: what a hand-made note for a payment must match in Xero, read the way
 * the follow-up's answer reads it: the payment's Xero invoice (or the one its
 * refund note names, `creditsInvoiceId`), else the booking owner's contact.
 * Null when the payment is gone. Unlocked: the check it feeds runs before any
 * transaction opens.
 */
export async function readPaymentHandMadeNoteExpectation(
  paymentId: string,
  creditsInvoiceId?: string,
): Promise<Omit<HandMadeNoteExpectation, "expectedAmountCents"> | null> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    select: {
      xeroInvoiceId: true,
      booking: { select: { member: { select: { xeroContactId: true } }, organisation: { select: { name: true, xeroContactId: true } } } },
    },
  });
  if (!payment) return null;
  return {
    xeroInvoiceId: creditsInvoiceId ?? payment.xeroInvoiceId ?? null,
    ownerXeroContactId: bookingOwnerXeroContactId(payment.booking),
  };
}

/** The statuses a hand-made note may carry: approved or paid (review, money 3). */
const HAND_MADE_NOTE_LIVE_STATUSES: readonly string[] = ["AUTHORISED", "PAID"];

/**
 * The refusal of a fresh note on a payment with no Xero invoice to credit
 * (review, money 5), naming the other answer as the asking dialog labels it.
 */
export function freshNoteNoInvoiceMessage(alreadyMadeLabel: string): string {
  return `This payment has no Xero invoice for a credit note to credit, so the app cannot raise one. If you made the credit note in Xero yourself, answer "${alreadyMadeLabel}" with its number.`;
}

const BANK_FRESH_NOTE_NO_INVOICE_MESSAGE = freshNoteNoInvoiceMessage(BANK_REFUND_VOID_ANSWER_COPY["recorded-in-xero"].label);

/**
 * The route's half of the answer, before the completion's transaction: an
 * unlocked read of the task (that it is a follow-up, its amount, its
 * payment's invoice and owner contact). A fresh note is refused on a payment
 * with no Xero invoice; "already in Xero" is checked against Xero here. The
 * completion re-checks under its locks.
 */
export async function prepareBankRefundVoidAnswer(input: {
  taskId: string;
  answer: z.infer<typeof bankRefundVoidAnswerBodySchema>;
  format: ClubFormat;
}): Promise<ResolvedBankRefundVoidAnswer> {
  const task = await prisma.manualRefundTask.findUnique({
    where: { id: input.taskId },
    select: {
      kind: true,
      occurrenceKey: true,
      amountCents: true,
      reviewContext: true,
      payment: { select: { xeroInvoiceId: true } },
      booking: { select: { member: { select: { xeroContactId: true } }, organisation: { select: { name: true, xeroContactId: true } } } },
    },
  });
  if (!task || !isBankRefundVoidFollowUpTask(task) || !readBankRefundVoidFollowUpContext(task.reviewContext) || task.amountCents === null) {
    throw new ManualBookingPaymentError(BANK_REFUND_VOID_ANSWER_NOT_ASKED_MESSAGE, 400);
  }
  const xeroInvoiceId = task.payment?.xeroInvoiceId ?? null;
  if (input.answer.answer === "fresh-note") {
    if (!xeroInvoiceId) throw new ManualBookingPaymentError(BANK_FRESH_NOTE_NO_INVOICE_MESSAGE, 409);
    return { answer: "fresh-note" };
  }
  const note = await verifyHandMadeRefundNote({
    creditNoteNumber: input.answer.creditNoteNumber,
    expectedAmountCents: task.amountCents,
    xeroInvoiceId,
    // An organisation's booking has its own contact; a member's, the member's.
    ownerXeroContactId: bookingOwnerXeroContactId(task.booking),
    format: input.format,
  });
  return { answer: "recorded-in-xero", note };
}

/**
 * THE check that nothing here already records the note a person says they made,
 * inside their answer's transaction, under its locks: a re-confirmed bank
 * refund's (`recordHandMadeRefundNoteLink`) or, #6010, a voided card note's
 * (`answerVoidedCardRefundNote`). Refused (rolling the answer back) when
 * another record here already tracks that Xero note,
 * or (#4321) a credit-note create row records it that is resolved by hand in
 * Xero or not yet SUCCEEDED. Since #4421 "Resolve by hand" on a refund-note
 * row with no note of its own records the note the officer made, so that note
 * is refused here too (a row resolved before #4421 records none).
 * The one exception (review, money 6): the note is tracked only by this
 * payment's own inactive, non-voided refund-note link - a duplicate the
 * single-note rule turned off - which is reactivated for the answer.
 * This payment's own voided mirror is not "already recorded" either (#4200):
 * an explicit void locks the Payment row before the link, so it can commit
 * before this read, while the answer is still waiting on that row. The link
 * write after it (`writeHandMadeRefundNoteLink`) keeps the void and refuses
 * with the voided-while-recording 409, and the answer rolls back having moved
 * nothing.
 */
export async function refuseAlreadyRecordedHandMadeNote(
  tx: Prisma.TransactionClient,
  input: { paymentId: string; note: VerifiedHandMadeRefundNote; door?: Extract<HandMadeNoteDoor, "answer" | "card-answer"> },
): Promise<void> {
  const tracked = await tx.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: input.note.creditNoteId },
    select: { localModel: true, localId: true, role: true, active: true, metadata: true },
  });
  const ownMirror = (link: (typeof tracked)[number]) =>
    link.localModel === "Payment" && link.localId === input.paymentId && link.role === "REFUND_CREDIT_NOTE";
  const ownInactive = (link: (typeof tracked)[number]) =>
    ownMirror(link) && !link.active && !isRefundCreditNoteLinkCancelledInXero(link.metadata);
  // #4200: visible because the void committed while this transaction waited on
  // the Payment row. The write after this keeps that void and refuses it.
  const ownVoided = (link: (typeof tracked)[number]) =>
    ownMirror(link) && isRefundCreditNoteLinkCancelledInXero(link.metadata);
  // #5233: a note retired on this payment is refused before the already-recorded check.
  refuseRetiredOwnRefundNote(tracked, { paymentId: input.paymentId, creditNoteNumber: input.note.creditNoteNumber, door: input.door ?? "answer" });
  // #4321 (#4265, `INV-INT-025`): nor a note a credit-note create row records
  // that is resolved by hand in Xero - with no live link, that row counts the
  // note as its own refund's coverage - or that is not SUCCEEDED, so an
  // officer may still resolve it. A resolve of a row that already names its
  // note moves only FAILED/PARTIAL rows, so it cannot turn a row this read
  // passed into one it would refuse; a resolve that records the officer's
  // hand-made note (#4421) takes this transaction's lock(1) first, so it
  // commits wholly before this read or waits for this commit and then
  // refuses the note this answer linked. A SUCCEEDED row's
  // note, its link retired by the single-note rule, is still the spare
  // duplicate reactivated below (review, money 6). Matched on the note's id
  // alone: every writer that records a number records the id.
  const noteRow = await tx.xeroSyncOperation.findFirst({
    where: {
      ...creditNoteCreateRowsRecordingWhere(input.note.creditNoteId),
      OR: [{ manuallyResolvedAt: { not: null } }, { status: { not: "SUCCEEDED" } }],
    },
    select: { id: true },
  });
  if (noteRow || !tracked.every((link) => ownInactive(link) || ownVoided(link))) {
    throw new ManualBookingPaymentError(handMadeNoteAlreadyRecordedMessage(input.note.creditNoteNumber), 409);
  }
}

/** The refusal of a hand-made note whose refund is no longer the amount the note was checked for. */
export const HAND_MADE_NOTE_AMOUNT_CHANGED_MESSAGE = "This refund's amount changed while you were answering - refresh and try again.";

/**
 * Inside the completion's transaction, after its allocation: record the
 * checked note as the follow-up's tracked refund note, unless something here
 * already records it (`refuseAlreadyRecordedHandMadeNote`).
 */
export async function recordHandMadeRefundNoteLink(
  tx: Prisma.TransactionClient,
  input: { paymentId: string; taskId: string; amountCents: number; note: VerifiedHandMadeRefundNote },
): Promise<void> {
  if (input.note.amountCents !== input.amountCents) throw new ManualBookingPaymentError(HAND_MADE_NOTE_AMOUNT_CHANGED_MESSAGE, 409);
  await refuseAlreadyRecordedHandMadeNote(tx, input);
  await writeHandMadeRefundNoteLink(tx, {
    paymentId: input.paymentId,
    note: input.note,
    records: { handBackTaskId: input.taskId },
    refusals: {
      voided: `Credit note ${input.note.creditNoteNumber} was voided in Xero while this answer was being recorded, so nothing was recorded. A voided note cannot record a refund: make a new credit note in Xero and answer with its number, or choose a fresh note.`,
      changed: `Credit note ${input.note.creditNoteNumber} changed in Xero while this answer was being recorded, so nothing was recorded. Refresh and try again.`,
    },
  });
}

/**
 * #5233 (`INV-PAY-172`, `INV-SSOT`, PR #5648 review): THE pre-check every hand-made-note writer runs on the note's
 * links - the two answers (`refuseAlreadyRecordedHandMadeNote`) and "Resolve by hand" (`claimResolveRecordingRefundNote`) -
 * under their locks and before their "already recorded" check. This payment's own refund-note link, retired by an
 * operator because Xero did not hold the note, then found in Xero after all (retired against the wrong organisation),
 * is refused with the door's own sentence before anything is written. Otherwise the answer's link write would keep the
 * retirement and refuse it as voided, which it never was, and the resolve would call the note another refund's; both
 * would send the person to make a second note for the one refund. Each caller holds `lock(1)` and then the Payment
 * row, and a retirement takes the Payment row before the link (as a void does, #4200), so one that committed before
 * the caller took that row is visible here; a later one waits for the caller's commit. A retired link on another
 * payment is left to the "already recorded" refusal.
 */
export function refuseRetiredOwnRefundNote(
  links: ReadonlyArray<{ localModel: string; localId: string; role: string; metadata: unknown }>,
  input: { paymentId: string; creditNoteNumber: string; door: HandMadeNoteDoor },
): void {
  const retiredHere = links.some(
    (link) => link.localModel === "Payment" && link.localId === input.paymentId && link.role === "REFUND_CREDIT_NOTE" && retiredNotFoundInXero(link),
  );
  if (retiredHere) throw new ManualBookingPaymentError(handMadeNoteRetiredMessage(input.creditNoteNumber, input.door), 409);
}

/**
 * #4421 (`INV-SSOT`, `INV-INT-028`): THE write of a checked hand-made note as
 * the payment's tracked per-refund `REFUND_CREDIT_NOTE` link, inside the
 * caller's transaction and under its locks (`lock(1)`, then the Payment row;
 * the link row is taken last, by the link funnel). Shared by the #4162
 * answer (`recordHandMadeRefundNoteLink`, naming the follow-up), "Resolve by
 * hand" (`claimResolveRecordingRefundNote`, naming the resolved row) and the
 * answer about a voided card note (`answerVoidedCardRefundNote`, #6010, naming
 * the voided link and what its note was for), so a note any of them records is
 * tracked the same way: the inbound sync marks it voided, and every coverage
 * reader counts it once, live, through the link. Each writer clears the
 * others' keys, so a link one retired and another re-took names only its
 * current owner.
 *
 * #4288 (owner decision 24 Oct 2026): the link write re-reads the row under
 * its lock. When it kept the stored snapshot over this reading - a void, or a
 * newer reading, that committed after the caller's check - none of these keys
 * were written, so the caller's refusal is thrown and its whole transaction
 * rolls back, whether the kept row is active or not.
 */
export async function writeHandMadeRefundNoteLink(
  tx: Prisma.TransactionClient,
  input: {
    paymentId: string;
    note: VerifiedHandMadeRefundNote;
    records: HandMadeNoteRecords;
    refusals: { voided: string; changed: string };
  },
): Promise<void> {
  const link = {
    localModel: "Payment",
    localId: input.paymentId,
    xeroObjectType: "CREDIT_NOTE",
    xeroObjectId: input.note.creditNoteId,
    xeroObjectNumber: input.note.creditNoteNumber,
    role: "REFUND_CREDIT_NOTE",
    active: true,
    metadata: {
      // #4288: the reading checked, stamped with its UpdatedDateUTC.
      ...xeroCreditNoteSnapshotMetadata({ status: input.note.status, total: input.note.total, updatedDateUTC: input.note.updatedDateUTC }),
      amountCents: input.note.amountCents,
      // A note per refund: it stands beside the payment's other notes and
      // is never its one canonical note (`isPerDeltaRefundNoteLink`).
      perDelta: true,
      handBackTaskId: "handBackTaskId" in input.records ? input.records.handBackTaskId : null,
      [RESOLVED_OPERATION_LINK_KEY]: "resolvedOperationId" in input.records ? input.records.resolvedOperationId : null,
      ...("voidedLinkId" in input.records ? input.records : NO_VOIDED_CARD_NOTE),
      recordedByHand: true,
    },
    mergeMetadata: true,
  };
  const written = await upsertXeroObjectLink(link, { store: tx });
  if (isRefundCreditNoteLinkCancelledInXero(written.metadata)) {
    throw new ManualBookingPaymentError(input.refusals.voided, 409);
  }
  if (judgedRefundNoteReading(link.metadata, written).stale || !written.active) {
    throw new ManualBookingPaymentError(input.refusals.changed, 409);
  }
}

/** #4421: the link metadata key naming the refund-note create row a "Resolve by hand" recorded the note for. */
export const RESOLVED_OPERATION_LINK_KEY = "resolvedOperationId";

/** #6010: what a note made by hand for a voided card note's refund keeps of that note, so it can be asked about again. */
export interface VoidedCardNoteReplaced {
  /** The voided note's link. */
  voidedLinkId: string;
  /** The "Paid another way" close it answers, or null. */
  paidAnotherWayTaskId: string | null;
  /** The late capture whose refund it answers, or null; never beside a close (`enqueueXeroRefundCreditNoteOperation`). */
  paymentIntentId: string | null;
  /** The invoice the voided note named, or null for the payment's own. */
  creditsInvoiceId: string | null;
  /** Set where the refund went by bank (`CardRefundVoidedNote.paidByBank`). */
  refundMethod: "internet-banking" | null;
  /** Set where the officer said that refund was handed back in cash (`CardRefundVoidedNote.noteWording`). */
  noteWording: RefundNoteWording | null;
}

/** What a hand-made note was recorded for: a follow-up, a resolved row, or a voided card note. */
type HandMadeNoteRecords = { handBackTaskId: string } | { resolvedOperationId: string } | VoidedCardNoteReplaced;

/** The other two kinds clear these; `paymentIntentId` is left, since an app-made note's link carries it too. */
const NO_VOIDED_CARD_NOTE = { voidedLinkId: null, paidAnotherWayTaskId: null, creditsInvoiceId: null, refundMethod: null, noteWording: null } as const;

/**
 * #4162 review (concurrency 1): after the completion commits, outside any
 * transaction, the hand-made note is read from Xero once more through the
 * inbound reconcile, so a void that landed between the check and the link
 * write marks the new link voided at once - and the nightly follow-up undoes it
 * again. A failure is logged and alerted, never the completion's failure.
 */
export async function reconcileHandMadeNoteAfterCompletion(answer: ResolvedBankRefundVoidAnswer | null): Promise<void> {
  if (answer?.answer !== "recorded-in-xero") return;
  await reconcileHandMadeNoteAfterRecording(answer.note, { alertKey: "bank-refund-void-hand-made-note", recordedFor: "a re-confirmed bank refund" });
}

/**
 * The re-read itself, shared with "Resolve by hand" (#4421, `INV-SSOT`): the
 * recorded note is reconciled once more through the inbound
 * `reconcileXeroCreditNote`, outside any transaction, so a void that landed
 * between the check and the link write marks the new link voided at once. A
 * failure is logged and alerted, never the caller's failure.
 */
export async function reconcileHandMadeNoteAfterRecording(
  note: Pick<VerifiedHandMadeRefundNote, "creditNoteId" | "creditNoteNumber">,
  /** `alertKey`: the alert's key prefix, never a Xero call name. */
  context: { alertKey: string; recordedFor: string },
): Promise<void> {
  try {
    const reconciled = await reconcileXeroCreditNote(note.creditNoteId);
    // #4095: the re-read itself succeeded, but its refunded-total recount lost
    // its claim twice and wrote nothing. No stored event stands behind this
    // call to be retried, so a person is told, as for a failed re-read.
    if ("recountLeftUnsettled" in reconciled && reconciled.recountLeftUnsettled) {
      logger.error({ creditNoteId: note.creditNoteId }, reconciled.recountLeftUnsettled);
      await notifyXeroSyncError({
        errorType: "refund-ledger-divergence",
        operation: `${context.alertKey}:recount:${note.creditNoteId}`,
        errorMessage: `The hand-made Xero credit note ${note.creditNoteNumber} was recorded for ${context.recordedFor}, but the payment's refunded total could not be recounted afterwards: another change to the payment won twice. Nothing retries it on its own; check the payment's refunded total against Xero.`,
      }).catch(() => undefined);
    }
  } catch (error) {
    logger.error({ err: error, creditNoteId: note.creditNoteId }, "Could not re-read a hand-made refund credit note after recording it (#4162, #4421)");
    await notifyXeroSyncError({
      errorType: "refund-ledger-divergence",
      operation: `${context.alertKey}:${note.creditNoteId}`,
      errorMessage: `The hand-made Xero credit note ${note.creditNoteNumber} was recorded for ${context.recordedFor}, but the app could not read it from Xero again afterwards. If it was voided in the meantime, the inbound sync or the nightly follow-up will catch it; check it in Xero.`,
    }).catch(() => undefined);
  }
}

/**
 * The completion's half of a follow-up's answer, inside its transaction after
 * the allocation and the hand-back line - so the money goes back on the
 * payment exactly as an ordinary hand-back completion records it, and the
 * answer commits or rolls back with it. Called for every completion: a
 * follow-up with no answer, or an answer on any other task, is refused here
 * and the whole completion rolls back. The completion also writes no
 * `REFUNDED` booking event for a follow-up: the money moved once (Q3).
 *
 * - "fresh-note": ONE refund note queued on the outbox, keyed and sized on the
 *   follow-up itself (`paidAnotherWayTaskId`, as a card refund shortfall's
 *   is), dated today; nothing is copied from the voided note. Refused where the
 *   payment has no invoice to credit, or no note could be queued, so the
 *   treasurer is never told one was. The outbox's 15-minute run sends it;
 * - "recorded-in-xero": the checked hand-made note becomes the follow-up's
 *   tracked refund-note link; nothing is queued.
 */
export async function recordBankRefundVoidAnswerInTransaction(input: {
  task: { id: string; kind: ManualRefundTaskKind | null; occurrenceKey: string | null; reviewContext: unknown; booking: { payment: { xeroInvoiceId: string | null } | null } };
  route: { kind: string; paymentId?: string | null; refundCents?: number } | null;
  answer: ResolvedBankRefundVoidAnswer | null;
  actingMemberId: string;
  store: Prisma.TransactionClient;
}): Promise<void> {
  const followUp = isBankRefundVoidFollowUpTask(input.task);
  if (followUp && !input.answer) {
    const retired = readBankRefundVoidFollowUpContext(input.task.reviewContext)?.retiredNotFoundInXero ?? false;
    throw new ManualBookingPaymentError(bankRefundVoidAnswerRequiredMessage(retired), 400);
  }
  if (!followUp && input.answer) throw new ManualBookingPaymentError(BANK_REFUND_VOID_ANSWER_NOT_ASKED_MESSAGE, 400);
  const { answer, route } = input;
  if (!answer || route?.kind !== "local-allocation" || !route.paymentId || !route.refundCents || route.refundCents <= 0) return;
  if (answer.answer === "recorded-in-xero") {
    await recordHandMadeRefundNoteLink(input.store, { paymentId: route.paymentId, taskId: input.task.id, amountCents: route.refundCents, note: answer.note });
    return;
  }
  // The answer must be true when the treasurer reads it (review, money 5 and
  // security 1): no invoice, or no note queued, refuses the whole completion.
  if (!input.task.booking.payment?.xeroInvoiceId) throw new ManualBookingPaymentError(BANK_FRESH_NOTE_NO_INVOICE_MESSAGE, 409);
  const queued = await enqueueXeroRefundCreditNoteOperation(route.paymentId, route.refundCents, {
    createdByMemberId: input.actingMemberId,
    refundMethod: "internet-banking",
    paidAnotherWayTaskId: input.task.id,
    store: input.store,
  });
  if (!queued.queueOperationId) {
    logger.warn({ taskId: input.task.id, paymentId: route.paymentId, message: queued.message }, "A re-confirmed bank refund queued no fresh credit note (#4162)");
    throw new ManualBookingPaymentError(`No fresh credit note could be queued, so nothing was recorded: ${queued.message}`, 409);
  }
}

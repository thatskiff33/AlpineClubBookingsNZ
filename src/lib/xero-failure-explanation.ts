import { adminMenuPath } from "@/lib/admin-menu-path";
import { CREDIT_NOTE_SPENT_OUTSIDE_APP_CODE } from "@/lib/xero-credit-note-spent-outside-app";
import { REDACTED_SECRET, redactSensitiveText } from "@/lib/redact-sensitive-json";
import { xeroConnectionNeverOpened } from "@/lib/xero-json";
import {
  PRIMARY_INVOICE_REVIEW_CODES,
  SECOND_LIVE_SUBSCRIPTION_INVOICE_CODE,
  endedWithoutAnAnswer,
  VOIDED_FAMILY_BILL_PART_COVERED_CODE,
  XERO_ORPHANED_STALE_RUNNING_ERROR_CODE,
  XERO_REFUND_NOTE_DATE_LOCKED_ERROR_CODE,
  XERO_REFUND_NOTE_UNRECORDED_ERROR_CODE,
  XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE,
  XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE,
  XERO_CARD_PAYMENT_GONE_CODE,
  XERO_WRITE_UNANSWERED_ERROR_CODE,
} from "@/lib/xero-operation-error-codes";
import { CARD_PAYMENT_NOT_CHECKED_MESSAGE } from "@/lib/xero-card-payment-not-confirmed";
import { RAISE_NOTHING_WHILE_ONE_MAY_GO, RAISE_ONLY_WHAT_IS_MISSING } from "@/lib/xero-supplementary-invoice-refusals";
import { BOOKING_INVOICE_OWN_WORDS, KEY_LASTS, unansweredCreateSteps, type UnansweredCreateRow } from "@/lib/xero-unanswered-exit";
import { readUnrecordedReversalInvoiceMessage } from "@/lib/xero-unrecorded-reversal-invoice";

/**
 * #4278: WHY a Xero sync operation failed, in words an officer who does not read
 * code can act on. `xero-operation-summaries.ts` (#1448) already says what an
 * operation WAS; this says why it did not work and what to do next.
 *
 * ONE FUNCTION, ONE TABLE. The operations panel, the Xero activity panel and the
 * booking page's invoice warning all call `explainXeroFailure`, so the three
 * surfaces can never describe one row differently. It is display only: nothing
 * here records, retries, classifies or resolves a failure.
 *
 * IT NEVER ADDS A VALUE THE RAW VIEW WOULD HIDE. The input is the stored
 * `lastErrorMessage`, which `failXeroSyncOperation` has already put through
 * `redactSensitiveText`. Every known cause is a FIXED English template: the only
 * values it fills in are a noun for the record type and a rounded wait derived
 * from a number. The unknown-cause fallback may quote the message Xero sent, and
 * only after redacting it again and clipping it. A name Xero echoes back (the
 * duplicate-contact wording does) is never repeated in the plain version; it stays
 * in `technicalDetail`.
 *
 * A stopped extra invoice (ALP-1125) and the task for a first invoice that does
 * not bill what the booking is worth (ALP-1257) are the exceptions: their message
 * is the app's own instructions, so it is redacted again and shown whole.
 *
 * HOW IT DECIDES, in order: a code the app itself names, then Xero's own wording
 * (a table; each entry has a test), then the HTTP status, then a generic line.
 * Never blank, never throws.
 */
export interface XeroFailureInput {
  /** `lastErrorCode`: an HTTP status as text, or a code the app names itself. */
  code: string | null | undefined;
  /** `lastErrorMessage`, already redacted on the way in. */
  message: string | null | undefined;
  /** `XeroSyncOperation.entityType`, for the noun ("invoice", "credit note"). */
  entityType?: string | null;
  /** ALP-1125: the row is an extra invoice for a booking change (`isSupplementaryInvoiceCreate`), whose Retry may be refused. */
  extraInvoice?: boolean;
  /** ALP-1154: that extra invoice is in Xero, with only its payment still to record. */
  invoiceInXero?: boolean;
  /** ALP-1198: the row is PARTIAL, so its document is in Xero and only a later step of it did not finish. */
  documentInXero?: boolean;
  /** ALP-1198: the row itself, for the steps that settle a create Xero never answered. Left out, the general steps are said. */
  unansweredRow?: UnansweredCreateRow;
  /** ALP-1154: Xero never answered a send of that invoice, on this row or the one its Retry repeats, whatever this failure says. */
  earlierSendUnanswered?: boolean;
  /** ALP-1154: nothing of that invoice is in Xero by this row: no send of it is unanswered, and it repeats none that is. A later Retry's own row may differ. Left out where the row cannot say. */
  nothingOfItInXero?: boolean;
}

export type XeroFailureKind =
  | "DAILY_LIMIT"
  | "RATE_LIMITED"
  | "INVOICE_ALREADY_PAID"
  | "CREDIT_TOO_LOW"
  | "DUPLICATE_CONTACT"
  | "TIMED_OUT"
  | "NOT_REACHED"
  | "NO_LINKED_INVOICE"
  | "REQUEST_KEY_REUSED"
  | "LOST_TRACK"
  | "NOTE_NOT_RECORDED"
  | "REVERSAL_NOT_RECORDED"
  | "INVOICE_STOPPED"
  | "INVOICE_WORTH_GAP"
  | "CARD_PAYMENT_GONE"
  | "CARD_PAYMENT_NOT_CHECKED"
  | "SECOND_LIVE_INVOICE"
  | "VOIDED_BILL_PART_COVERED"
  | "PERIOD_LOCKED"
  | "ACCOUNT_CODE"
  | "CONTACT_ARCHIVED"
  | "RECORD_VOIDED"
  | "DETAIL_HIDDEN"
  | "NOT_CONNECTED"
  | "NOT_FOUND"
  | "XERO_DOWN"
  | "XERO_REJECTED"
  | "UNKNOWN";

export interface XeroFailureExplanation {
  kind: XeroFailureKind;
  /** One plain sentence: what happened. */
  headline: string;
  /** Why, in club terms. */
  whatItMeans: string;
  /** What the officer can do, including whether the app tries again itself. */
  nextStep: string;
  /** ALP-1102: the document the message names, in Xero. */
  xeroLink?: { label: string; url: string };
  /** The stored code and redacted message, unchanged, for the disclosure and bug reports. */
  technicalDetail: string;
}

const RECORD_NOUN: Record<string, string> = {
  INVOICE: "invoice",
  CREDIT_NOTE: "credit note",
  PAYMENT: "payment",
  ALLOCATION: "credit allocation",
  CONTACT: "contact",
};

function nounFor(entityType: string | null | undefined): string {
  return (entityType && RECORD_NOUN[entityType]) || "record";
}

/** Xero's own sentences inside a stored JSON dump, however the dump is shaped. */
const XERO_TEXT_FIELD = /"(?:Message|Detail)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
/** Wording that says nothing about the cause. */
const GENERIC_XERO_TEXT = /^(a validation exception occurred|an error occurred( in xero\.?.*)?|bad ?request|validation ?exception)\.?$/i;

function unescapeJsonText(value: string): string {
  try {
    return JSON.parse(`"${value}"`) as string;
  } catch {
    return value;
  }
}

/** Every specific sentence Xero put in the stored text, plus the text itself when it is not JSON. */
function xeroSentences(message: string): string[] {
  const found: string[] = [];
  for (const match of message.matchAll(XERO_TEXT_FIELD)) {
    const sentence = unescapeJsonText(match[1] ?? "").trim();
    if (sentence && !GENERIC_XERO_TEXT.test(sentence)) found.push(sentence);
  }
  if (!message.trimStart().startsWith("{") && !message.includes('"response"')) {
    found.push(message.trim());
  }
  return found;
}

/** "about 18 minutes" from a number of seconds. */
function roundedWait(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "until Xero allows requests again";
  if (seconds < 90) return "about a minute";
  if (seconds < 5400) return `about ${Math.round(seconds / 60)} minutes`;
  const hours = Math.max(2, Math.round(seconds / 3600));
  return `about ${hours} hours`;
}

/** Stored 400s run to about 5000 characters, with Xero's sentence after the echoed request; bound the work on a pathological row. */
const MAX_ANALYSED_CHARS = 20_000;

function clip(value: string, max = 200): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function statusOf(code: string | null | undefined): number | null {
  const parsed = code && /^\d{3}$/.test(code.trim()) ? Number(code.trim()) : null;
  return parsed;
}

type Template = Omit<XeroFailureExplanation, "technicalDetail">;

const RETRY_SOON = "Press Retry in background in a few minutes.";
const RETRY_SOON_OR_CHECK_STATUS = `${RETRY_SOON} If it keeps failing, check Xero's status page.`;

const SELF_RETRY =
  "The app tries again by itself where it can; if this row is still listed after the limit has reset, press Retry in background.";

function known(kind: XeroFailureKind, headline: string, whatItMeans: string, nextStep: string): Template {
  return { kind, headline, whatItMeans, nextStep };
}

/**
 * ALP-1125 (`INV-PAY-183`): WHAT AN OFFICER DOES WITH AN EXTRA INVOICE THAT MAY
 * BE IN XERO. One text for every failure that leaves that open (ALP-1154): the
 * job was lost (said whatever its row shows, to be safe), Xero did not answer, Xero failed on its own side, Xero holds
 * another request under its key, or an earlier send of it got no answer. A Retry
 * is refused where it could bill twice, whoever presses it. The row is never said
 * to be finished because one invoice was found: the invoice found may bill less
 * than the change, and the failed row is the only sign of what is still to bill.
 * Nothing is raised by hand while a Retry may still send it.
 */
const EXTRA_INVOICE_STEPS =
  `Retry is refused where this invoice may already be in Xero, because the member could be billed twice. ${RAISE_NOTHING_WHILE_ONE_MAY_GO} ${RAISE_ONLY_WHAT_IS_MISSING}`;

/** ALP-1295: what Resolve asks of a booking's invoice Xero cannot have. */
const BOOKING_INVOICE_NUMBER_ASKED = "If you make this invoice in Xero by hand, “Resolve (fixed in Xero)” asks for its number, so the app can match the member's payment to it.";

/** ALP-1198, ALP-1295: Resolve on a failed one. */
const EXTRA_INVOICE_NUMBER_ASKED = "Once the change's full amount is billed, “Resolve (fixed in Xero)” asks for the invoice's number, so the app can match the member's payment to it, or whether the change was billed another way.";

/** ALP-1154: no answer, or Xero's own error, on an extra invoice whose row shows it was never sent: only a lookup before it failed. */
const ONLY_A_LOOKUP_FAILED =
  "Nothing is known to be wrong with this invoice. What failed was something the app looks up in Xero for it, such as the member's contact, so this attempt raised no invoice.";

/**
 * ALP-1154: a part-finished extra invoice IS in Xero. Only recording its payment
 * is left, which is what its Retry does. Marked resolved because the invoice was
 * found, that payment would never be recorded.
 */
const ONLY_THE_PAYMENT_IS_LEFT =
  "This invoice is already in Xero. What did not finish is recording its payment there. Check the invoice in Xero: if the payment is on it, use “Resolve (fixed in Xero)”; if not, press Retry in background.";

/** ALP-1198: the same for any other part-finished document, whose row does not say here which step is left, or how many (ALP-1300). */
function onlyALaterStepIsLeft(noun: string): string {
  return `This ${noun} is already in Xero. What did not finish is a later step, such as recording its payment or applying it, and there can be more than one. Check the ${noun} in Xero: if every such step is done there, use “Resolve (fixed in Xero)”; if not, press Retry in background. Do not retry without checking, because the step could be done twice.`;
}

/** ALP-1154: added to any other failure where Xero never answered an earlier send of the invoice. A Retry's own row is another operation, so it names the invoice. */
const EARLIER_SEND_UNANSWERED = "Before you retry or raise anything: Xero never answered an earlier try of this invoice, so it may already be in Xero.";

/** The job was started and never finished. */
function lostTrack(noun: string, extraInvoice: boolean): Template {
  return known(
    "LOST_TRACK",
    "The app lost track of this job.",
    "It was started but never finished, usually because the app restarted. Whether Xero received it is not known.",
    extraInvoice ? EXTRA_INVOICE_STEPS : `Check Xero for the ${noun} first. If it is there, use “Resolve (fixed in Xero)”; if not, press Retry in background.`,
  );
}

/** What the row says of an extra invoice, for the failures that leave open whether Xero has it. */
type ExtraInvoice = { extraInvoice: boolean; nothingOfItInXero: boolean };

/** A request went out and Xero gave no clear answer to it. */
function didNotAnswer(noun: string, { extraInvoice, nothingOfItInXero }: ExtraInvoice): Template {
  if (nothingOfItInXero) return known("TIMED_OUT", "Xero did not answer in time.", ONLY_A_LOOKUP_FAILED, RETRY_SOON_OR_CHECK_STATUS);
  return known(
    "TIMED_OUT",
    "Xero did not answer in time.",
    // ALP-1154: on an extra invoice's Retry, the request sent may be the one it repeats.
    `${extraInvoice ? "A request for this invoice" : "The request"} was sent but no clear reply came back, so the app cannot be sure whether Xero received it.`,
    // ALP-1125: Xero forgets a request's key after about 6 minutes, so a repeat is not safe by itself.
    extraInvoice
      ? EXTRA_INVOICE_STEPS
      : `Check Xero for the ${noun} first. If it is there, use “Resolve (fixed in Xero)”; if not, press Retry in background. ${KEY_LASTS}`,
  );
}

/** Xero's own wordings, most specific first. Every entry has a test. */
function matchKnownWording(text: string, noun: string, { extraInvoice, nothingOfItInXero }: ExtraInvoice): Template | null {
  if (/daily api limit reached/i.test(text)) {
    const seconds = /retry after (\d+) seconds/i.exec(text);
    const wait = roundedWait(seconds ? Number(seconds[1]) : Number.NaN);
    return known(
      "DAILY_LIMIT",
      "Xero is limiting how many requests the club can make today.",
      `Nothing is wrong with this ${noun}. Xero allows a fixed number of requests a day and the club has used them up. The wait is ${wait}.`,
      SELF_RETRY,
    );
  }
  if (/\balready (?:been )?paid\b/i.test(text)) {
    return known(
      "INVOICE_ALREADY_PAID",
      "Xero refused to apply the credit because the invoice is already fully paid.",
      "The invoice was settled in Xero some other way, so the credit did not need to be applied to it there.",
      "Retry will not help. Check the invoice in Xero. If it is paid there, nothing more is needed in Xero; where this row offers “Resolve (fixed in Xero)”, use it to clear the row.",
    );
  }
  if (
    /allocation amount is greater than the amount remaining on the credit note|credit note cannot be allocated as (?:the )?amount is greater than (?:the )?amount (?:outstanding|remaining)/i.test(
      text,
    )
  ) {
    return known(
      "CREDIT_TOO_LOW",
      "Xero refused to apply the credit because the credit note has less credit left than the app expected.",
      "Some of the credit note was already used in Xero, for example an offset or a payment made there by hand, and the app was not told.",
      "Check the credit note in Xero. If the use was a mistake, reverse it there and press Retry. If it was deliberate, nothing in Xero needs changing.",
    );
  }
  if (/contact name .* is already assigned to another contact|contact name must be unique/i.test(text)) {
    return known(
      "DUPLICATE_CONTACT",
      "Xero refused to create this contact because another contact there already has the same name.",
      "Xero needs every contact name to be different. The name Xero objected to is in the technical details.",
      "In Xero, find the other contact with that name. If it is the same person, use that contact; if not, rename one of them. Then press Retry in background.",
    );
  }
  if (/no xero invoice linked to payment/i.test(text)) {
    return known(
      "NO_LINKED_INVOICE",
      "The app could not find the Xero invoice this payment belongs to.",
      `The payment has no invoice recorded in Xero, so there was nothing to attach the ${noun} to.`,
      "Check whether the booking's invoice exists in Xero. If it does not, retry the invoice first; then retry this.",
    );
  }
  if (/idempotency[\s_-]?key/i.test(text) && /different|already|reuse|mismatch/i.test(text)) {
    return known(
      "REQUEST_KEY_REUSED",
      "Xero saw the same request key used for a different request.",
      "The app labels each request with a unique key so that a repeat is never done twice. Xero says this key was already used for something different, usually because the record changed between attempts.",
      // ALP-1154: what Xero holds under the key may bill less than the change does now, so one found there finishes nothing.
      extraInvoice
        ? EXTRA_INVOICE_STEPS
        : "Check in Xero whether the change already went through. If it did, use “Resolve (fixed in Xero)”. If it did not, ask a developer before retrying.",
    );
  }
  if (/stuck running past the staleness threshold/i.test(text)) {
    return lostTrack(noun, extraInvoice);
  }
  if (/period is locked|lock date|locked period|before the (?:end of year )?lock/i.test(text)) {
    return known(
      "PERIOD_LOCKED",
      "Xero refused because the date falls in a period that has been locked.",
      "Someone with access to the club's Xero books has closed that period, so no new entries can be dated in it.",
      "Ask whoever manages the Xero books to unlock the period or say which date to use, then press Retry in background.",
    );
  }
  if (/account code .*(?:archived|not valid|invalid|does not exist|doesn't exist|isn't valid)|account .*is archived/i.test(text)) {
    return known(
      "ACCOUNT_CODE",
      "Xero refused because an account code the app uses is missing or archived.",
      "The app sends each line to a fixed account in the club's Xero chart of accounts, and Xero no longer accepts that account.",
      "Compare the account codes in the app's Xero settings with the chart of accounts in Xero, correct them, then press Retry in background.",
    );
  }
  if (/contact .*archived|archived contact/i.test(text)) {
    return known(
      "CONTACT_ARCHIVED",
      "Xero refused because the contact has been archived there.",
      "The member's contact in Xero was archived, so nothing new can be raised against it.",
      "Restore the contact in Xero, then press Retry in background.",
    );
  }
  if (/(?:invoice|credit note).*\b(?:voided|deleted)\b|has been voided/i.test(text)) {
    return known(
      "RECORD_VOIDED",
      `Xero refused because the ${noun} it needed has been voided or deleted.`,
      "Someone voided or deleted it in Xero after the app last saw it.",
      "Check the record in Xero. If that was intended, use “Resolve (fixed in Xero)”.",
    );
  }
  if (/timed out|etimedout|esockettimedout|socket hang up/i.test(text)) return didNotAnswer(noun, { extraInvoice, nothingOfItInXero });
  return null;
}

function matchStatus(status: number | null, noun: string, sentence: string | null, { extraInvoice, nothingOfItInXero }: ExtraInvoice): Template | null {
  if (status === 401 || status === 403) {
    return known(
      "NOT_CONNECTED",
      "Xero refused the app's login.",
      "The connection between the app and Xero has expired or been revoked.",
      `Reconnect Xero in ${adminMenuPath("xero")}, then press Retry in background.`,
    );
  }
  if (status === 404) {
    return known(
      "NOT_FOUND",
      `Xero could not find the ${noun}.`,
      "It was deleted in Xero, or the app's link to it is out of date.",
      "Check Xero. If the record is gone and that was intended, use “Resolve (fixed in Xero)”; otherwise press Retry in background.",
    );
  }
  if (status === 429) {
    return known(
      "RATE_LIMITED",
      "Xero asked the app to slow down.",
      `Nothing is wrong with this ${noun}; too many requests were sent in a short time.`,
      RETRY_SOON,
    );
  }
  if (status !== null && status >= 500) {
    if (nothingOfItInXero) return known("XERO_DOWN", "Xero had a problem on its own side.", ONLY_A_LOOKUP_FAILED, RETRY_SOON_OR_CHECK_STATUS);
    return known(
      "XERO_DOWN",
      "Xero had a problem on its own side.",
      // ALP-1154: an error from Xero's side is no answer, so the invoice may have been raised all the same.
      extraInvoice
        ? "Nothing is known to be wrong with this invoice, but Xero gave an error where its answer should be, so the app cannot be sure whether Xero raised it."
        : `Nothing is known to be wrong with this ${noun}.`,
      extraInvoice ? EXTRA_INVOICE_STEPS : RETRY_SOON_OR_CHECK_STATUS,
    );
  }
  if (status !== null && status >= 400) {
    return known(
      "XERO_REJECTED",
      `Xero rejected the ${noun} the app sent.`,
      sentence ? `Xero said: “${sentence}”` : "Xero did not give a reason the app could read.",
      "Check the record in Xero and the technical details below. Retrying will fail again unless something has changed.",
    );
  }
  return null;
}

/** ALP-1102 (`INV-INT-054`): the invoice that puts a failed card refund's money back is in Xero and not on record. */
function explainUnrecordedReversal(message: string): Template {
  const { link, anotherRefunds } = readUnrecordedReversalInvoiceMessage(message);
  const template = anotherRefunds
    ? known(
        "REVERSAL_NOT_RECORDED",
        "The invoice Xero gave this job already belongs to another failed refund.",
        "One invoice puts back one refund, so this failed refund still needs its own. Leave the other refund's invoice as it is.",
        "Do not retry: Xero would give the same invoice again. Make another invoice in Xero for this refund and record its number on this job, or say that none was made.",
      )
    : known(
        "REVERSAL_NOT_RECORDED",
        "Xero made the invoice for this failed refund, but the app could not record it.",
        "The invoice is in Xero, and the app does not count it. Giving its number links it, but the app then never records the payment into the club's Stripe account against it.",
        "Do not retry: that could make a second invoice. Open the invoice in Xero and record its number on this job, then record that payment in Xero yourself. Or void it in Xero and say that none was made.",
      );
  return link ? { ...template, xeroLink: { label: anotherRefunds ? "Open the other refund's invoice in Xero" : "Open the invoice in Xero", url: link } } : template;
}

/** The next step where the stored message is the app's own instructions. */
const FOLLOW_OWN_MESSAGE = "Follow the steps in that message, and look in Xero first. There is nothing to retry on this row itself.";
/** A message the app wrote for the officer: redacted again and shown whole. */
const ownMessage = (message: string) => (!message || message === REDACTED_SECRET ? "The reason was not recorded." : redactSensitiveText(message));

export function explainXeroFailure(input: XeroFailureInput): XeroFailureExplanation {
  const code = typeof input.code === "string" ? input.code.trim() : "";
  const rawMessage = typeof input.message === "string" ? input.message : "";
  const message = rawMessage.trim();
  const noun = nounFor(input.entityType);
  const technicalDetail = [code, message].filter(Boolean).join(": ") || "No detail was recorded.";

  const invoiceInXero = input.extraInvoice === true && input.invoiceInXero === true;
  const extraInvoice = input.extraInvoice === true && !invoiceInXero;
  const nothingOfItInXero = extraInvoice && input.nothingOfItInXero === true;
  const row: ExtraInvoice = { extraInvoice, nothingOfItInXero };
  /** ALP-1154: whatever failed this time, an earlier send may have raised the invoice, and the steps for that are added once. */
  const done = (template: Template): XeroFailureExplanation => {
    // ALP-1300: by its code too, since a later refusal's wording can sit beside the time-out's in one message.
    if ((invoiceInXero || input.documentInXero) && (template.kind === "TIMED_OUT" || template.kind === "LOST_TRACK" || endedWithoutAnAnswer(code))) {
      return { ...template, nextStep: invoiceInXero ? ONLY_THE_PAYMENT_IS_LEFT : onlyALaterStepIsLeft(noun), technicalDetail };
    }
    const steps = endedWithoutAnAnswer(code) && !extraInvoice && input.unansweredRow && unansweredCreateSteps(input.unansweredRow);
    if (steps) return { ...template, nextStep: steps, technicalDetail };
    // ALP-1295: the latest try of a booking's invoice was refused or never left, but Xero may hold an earlier one.
    const bookingInvoice = input.unansweredRow?.entityType === "INVOICE" && input.unansweredRow.localModel === "Payment" ? input.unansweredRow : null;
    const lookFirst = bookingInvoice?.mayBeInXero && unansweredCreateSteps(bookingInvoice);
    if (lookFirst) {
      const thenTheCause = bookingInvoice.replayable === false ? "" : ` If it is not there, this is what to do about the latest error: ${template.nextStep}`;
      return { ...template, nextStep: `${EARLIER_SEND_UNANSWERED} ${lookFirst}${thenTheCause}`, technicalDetail };
    }
    // Resolve asks where the change was billed (`resolveInvoicePrompt`).
    const ask = input.unansweredRow?.resolveInvoiceAsk;
    const asked = ask === "extra" ? EXTRA_INVOICE_NUMBER_ASKED : ask === "booking-or-none" ? BOOKING_INVOICE_NUMBER_ASKED : null;
    if (asked) template = { ...template, nextStep: `${template.nextStep} ${asked}` };
    const addSteps = extraInvoice && input.earlierSendUnanswered === true && template.kind !== "INVOICE_STOPPED" && !template.nextStep.includes(EXTRA_INVOICE_STEPS);
    return { ...template, nextStep: addSteps ? `${template.nextStep} ${EARLIER_SEND_UNANSWERED} ${EXTRA_INVOICE_STEPS}` : template.nextStep, technicalDetail };
  };

  try {
    // ALP-1125: before any wording is matched. Its sentences are the app's own, and mention paid cards and earlier attempts.
    if (code === XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE) {
      return done(
        known(
          "INVOICE_STOPPED",
          "The app did not send this extra invoice to Xero.",
          ownMessage(message),
          "Follow the steps in that message. Check Xero for the invoice before you raise one by hand.",
        ),
      );
    }
    // ALP-1257: likewise, cash on a named invoice included (ALP-1198). Its card sentence says "already paid", which the wording below reads as nothing left to do.
    if (Object.values(PRIMARY_INVOICE_REVIEW_CODES).some((task) => task === code)) {
      const compared = code === PRIMARY_INVOICE_REVIEW_CODES.UNDERBILLED ? "less" : "more";
      return done(
        known(
          "INVOICE_WORTH_GAP",
          code === PRIMARY_INVOICE_REVIEW_CODES.UNMATCHED_CASH ? "A payment on this booking's first Xero invoice needs checking."
          : code === PRIMARY_INVOICE_REVIEW_CODES.UNPROVEN_CARD_PAYMENT ? "A payment the app took as this booking's card payment needs checking."
          : code === PRIMARY_INVOICE_REVIEW_CODES.REFUND_NOTE_REFUSED ? "A refund of this cancelled booking has no credit note in Xero."
          : code === PRIMARY_INVOICE_REVIEW_CODES.CARD_MONEY_LEFT_OFF ? "Some of this cancelled booking's card money is not on its first Xero invoice." : `This booking's first Xero invoice bills ${compared} than the booking is worth.`,
          ownMessage(message),
          FOLLOW_OWN_MESSAGE,
        ),
      );
    }
    // ALP-1312: likewise, and the row can be retried. The payment's own row can outlast the invoice's.
    const ifInvoiceClosed = input.entityType === "PAYMENT" ? " If that operation has closed, use “Resolve (fixed in Xero)” on this one." : "";
    if (code === XERO_CARD_PAYMENT_GONE_CODE) {
      return done(known("CARD_PAYMENT_GONE", "Xero answered with a card payment that is no longer on the invoice.", ownMessage(message), `Wait ten minutes, then press Retry in background on the invoice's own operation.${ifInvoiceClosed}`));
    }
    // Not through `done`: its steps for an unanswered write send the officer to Xero before a Retry, which looks there itself.
    if (message.includes(CARD_PAYMENT_NOT_CHECKED_MESSAGE)) {
      return { ...known("CARD_PAYMENT_NOT_CHECKED", "Xero accepted the card payment, but the app could not check it is on the invoice.", ownMessage(message), `Press Retry in background on the invoice's own operation. Do not record the payment in Xero by hand first.${ifInvoiceClosed}`), technicalDetail };
    }
    // ALP-1343: likewise.
    if (code === SECOND_LIVE_SUBSCRIPTION_INVOICE_CODE) {
      return done(known("SECOND_LIVE_INVOICE", "This member has two live subscription invoices in Xero for one season.", ownMessage(message), FOLLOW_OWN_MESSAGE));
    }
    // ALP-1396: likewise.
    if (code === VOIDED_FAMILY_BILL_PART_COVERED_CODE) {
      return done(known("VOIDED_BILL_PART_COVERED", "A voided family subscription bill is still owed: another invoice covers only some of the family.", ownMessage(message), FOLLOW_OWN_MESSAGE));
    }
    if (code === CREDIT_NOTE_SPENT_OUTSIDE_APP_CODE) {
      return done(
        known(
          "CREDIT_TOO_LOW",
          "Xero refused to apply the credit because the credit note has less credit left than the app expected.",
          "The credit note was used in Xero directly, for example an offset or a payment made there, and the app was not told.",
          "For a booking's credit the app brings its own record into line with Xero by itself and closes this row. Check the credit note in Xero if the row stays.",
        ),
      );
    }
    // #4391: before the general locked-period wording, which offers another date. This note may take none.
    if (code === XERO_REFUND_NOTE_DATE_LOCKED_ERROR_CODE) {
      return done(
        known(
          "PERIOD_LOCKED",
          "Xero refused this fresh refund credit note because its date is in a period that has been locked.",
          "It replaces an earlier note, so it must carry that note's date. The app never dates it another day.",
          "Look in Xero first: if the note is not there, raise it by hand, then use “Resolve (fixed in Xero)” on this row. If the period is open again and nobody has raised one by hand, press Retry in background: the date stays the same.",
        ),
      );
    }
    // #4688: before the stale-running wording, which Mark failed adds to this row's message.
    if (code === XERO_REFUND_NOTE_UNRECORDED_ERROR_CODE) {
      return done(
        known(
          "NOTE_NOT_RECORDED",
          "Xero made this refund credit note, but the app could not record it.",
          "The note is in Xero, and the app does not know about it. Until it is resolved, the app raises no other refund credit note for this payment.",
          "Do not retry. Find the note in Xero (the technical details name it), then use Resolve by hand with its number. If this still shows as running, mark it failed first.",
        ),
      );
    }
    // ALP-1102: likewise, and before the hidden-detail check, whatever became of its message.
    if (code === XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE) return done(explainUnrecordedReversal(message));
    if (code === XERO_ORPHANED_STALE_RUNNING_ERROR_CODE) {
      return done(lostTrack(noun, extraInvoice));
    }
    // ALP-1270: by its code, before any wording: a dropped connection's or a 5xx's raw text says nothing an officer can use.
    if (code === XERO_WRITE_UNANSWERED_ERROR_CODE) {
      return done(
        Object.values(BOOKING_INVOICE_OWN_WORDS).some((words) => message.includes(words))
          ? known("TIMED_OUT", "This booking's invoice may be in Xero, and the app has no record of it.", ownMessage(message), `Check Xero for the ${noun} first. ${KEY_LASTS}`)
          : didNotAnswer(noun, row),
      );
    }

    // A message that is only a redaction marker carries no cause at all.
    if (!message || /^(?:\d{3}:\s*)?\[REDACTED\]$/.test(message)) {
      return done(
        known(
          "DETAIL_HIDDEN",
          `Xero refused this ${noun}, but the reason is not shown.`,
          "The detail was hidden because it may contain personal information.",
          "Open the technical details, or check the record in Xero.",
        ),
      );
    }

    const analysed = message.slice(0, MAX_ANALYSED_CHARS);
    const sentences = xeroSentences(analysed);
    const searchText = [analysed, ...sentences].join(" \n ");
    const status = statusOf(code);

    // ALP-1154: before any wording is matched. It says what this try did, and the steps for an earlier send are added to it.
    if (extraInvoice && xeroConnectionNeverOpened(message)) {
      return done(known("NOT_REACHED", "The app could not connect to Xero.", "The connection never opened, so this try sent nothing to Xero.", nothingOfItInXero ? `Retry is safe. ${RETRY_SOON}` : RETRY_SOON));
    }

    const byWording = matchKnownWording(searchText, noun, row);
    if (byWording) return done(byWording);

    if (/rate limit|too many requests/i.test(searchText)) {
      return done(matchStatus(429, noun, null, row) as Template);
    }

    const first = sentences[0];
    // Clip before redacting so the redaction scan is bounded, then clip again for the final length.
    const sentence = first ? clip(redactSensitiveText(clip(first, 400))) : null;
    const byStatus = matchStatus(status, noun, sentence, row);
    if (byStatus) return done(byStatus);

    return done(
      known(
        "UNKNOWN",
        `Syncing this ${noun} to Xero failed.`,
        sentence ? `The recorded reason is: “${sentence}”` : "The app could not read a reason from what was recorded.",
        "Open the technical details. If you cannot tell what is wrong, check the record in Xero or ask a developer.",
      ),
    );
  } catch {
    return done(
      known(
        "UNKNOWN",
        `Syncing this ${noun} to Xero failed.`,
        "The app could not read a reason from what Xero sent.",
        "Open the technical details. If you cannot tell what is wrong, check the record in Xero or ask a developer.",
      ),
    );
  }
}

/**
 * AI Diagnostics — WAS THE BOOKING EMAIL SENT (owner decision, 18 Dec 2026, Sekreton
 * ALP-946).
 *
 *   diagnostics.email_delivery_state     support + bookings + membership
 *
 * Reads the delivery outcome of the booking emails recorded for ONE selected booking,
 * or for ONE selected member over the last 180 days, from the columns of `EmailLog`
 * that say what happened to a message and nothing about what it said.
 *
 * WHAT THE ROLE CANNOT READ, and so nothing here can return: a body (`htmlBody`,
 * `bookingRetryHtmlBody`), an address (`to`), a subject line, the stored error text, or
 * either message id. `EmailSuppression`, which is keyed by address, is not granted at
 * all. There is no emptiness test on a withheld column either: "is a body still kept?"
 * would need the grant that reads it.
 *
 * NO IDENTIFIER IN A ROW. `EmailLog.id` only breaks ties in the order, and
 * `bookingId`/`bookingRecipientMemberId` are only compared. So a row never becomes a
 * related record the assistant can go on to open, and never says WHICH other member an
 * email went to: only that it was not the booking's owner.
 *
 * THE TEMPLATE NAME IS EVIDENCE TOO. Some names state something about a member the
 * operator did not ask about ("saved-card-charge-failed" says a card was declined), and
 * the booking areas are not the finance area. So names come from an allowlist of plain
 * booking notices, and every other registered template, and the two invoice
 * emails Xero sends, is `other_notice`: the operator learns an email exists and how it fared,
 * not what it was about.
 */

import "server-only";

import type {
  EmailDeliveryBlockReason,
  EmailHandoverState,
  EmailLogStatus,
} from "@prisma/client";
import { z } from "zod";

import { adminMenuPath } from "@/lib/admin-menu-path";
import {
  XERO_BOOKING_INVOICE_EMAIL_TEMPLATE,
  XERO_GROUP_SETTLEMENT_INVOICE_EMAIL_TEMPLATE,
} from "@/lib/booking-email-suppression";
import {
  BOOKING_FRESH_COPY_LABELS,
  BOOKING_FRESH_COPY_TEMPLATES,
} from "@/lib/booking-fresh-email-copy-templates";
import {
  EMAIL_AUDIT_DEFAULTS,
  type EmailAuditTemplateName,
} from "@/lib/email-message-audit-defaults";
import { shouldPersistEmailHtml } from "@/lib/email/internal";
import {
  EMAIL_RETRY_MAX_ATTEMPTS,
  STRANDED_QUEUED_MAX_AGE_MS,
  isNeverHandedOver,
  isUnconfirmedDeliveryAwaitingOfficer,
} from "@/lib/email/retry-selection";

import { defineDiagnosticsTool, type DiagnosticsToolEntry } from "../define";
import {
  AID6B_BYTE_LIMIT,
  AID6B_HISTORY_ROW_LIMIT,
  countOrNull,
} from "./booking-shared";
import { instantOrNull, NOW_UTC, RECORD_ID, utcInstant } from "./finance-shared";

export const DIAGNOSTICS_EMAIL_DELIVERY_STATE_TOOL_ID =
  "diagnostics.email_delivery_state";

const EMAIL_DELIVERY_SUBJECT_KEYS = ["booking", "member"] as const;

/** How far back the member subject looks. A booking's own emails are not windowed. */
const MEMBER_EMAIL_WINDOW_DAYS = 180;

/** Past this, nothing picks up an email still waiting for its first send. */
const NEVER_SENT_AFTER_DAYS = STRANDED_QUEUED_MAX_AGE_MS / (24 * 60 * 60 * 1000);

/** The value reported for a stored state this file does not know how to read. */
const UNRECOGNISED_STATE = "unrecognised_state";

/**
 * The template names that may be returned: notices about a booking, its guests, its
 * waitlist place or the stay itself. Adding one is a disclosure decision, so the list
 * is written out and `other_notice` is the default for everything else.
 */
const NAMED_TEMPLATES: ReadonlySet<string> = new Set<EmailAuditTemplateName>([
  "booking-confirmed",
  "booking-pending",
  "booking-bumped",
  "booking-guests-cancelled",
  "booking-cancelled",
  "booking-modified",
  "booking-policy-exception-approved",
  "booking-policy-exception-refused",
  "booking-review-approved",
  "booking-review-approved-payment-link",
  "booking-review-rejected",
  "booking-request-verification",
  "booking-request-approved",
  "booking-request-declined",
  "policy-exception-request-expired",
  "hosting-coverage-lost",
  "checkin-reminder",
  "pre-arrival-reminder",
  "chore-roster",
  "whole-lodge-guest-names-reminder",
  "school-attendee-confirmation",
  "family-member-added",
  "group-booking-join-verification",
  "waitlist-confirmation",
  "waitlist-offer",
  "waitlist-offer-expired",
  "waitlist-offer-blocked",
  "waitlist-place-restored",
  "member-guest-added",
  "member-guest-consent-request",
  "member-guest-consent-outcome",
  "member-guest-consent-answered",
  "member-guest-consent-expired",
  "member-guest-request-withdrawn",
]);

/** Emails Xero sends for the club: recorded by name, but not in the template registry. */
const XERO_SENT_TEMPLATES: ReadonlySet<string> = new Set([
  XERO_BOOKING_INVOICE_EMAIL_TEMPLATE,
  XERO_GROUP_SETTLEMENT_INVOICE_EMAIL_TEMPLATE,
]);

/**
 * The emails an officer can send again from the booking's own page, by the title that
 * page gives them. Only the ones a row may name: saying the page also sends a payment
 * link would tell the operator what an `other_notice` row was.
 */
const FRESH_COPY_TITLES = BOOKING_FRESH_COPY_TEMPLATES.filter((template) =>
  NAMED_TEMPLATES.has(template),
)
  .map((template) => BOOKING_FRESH_COPY_LABELS[template].title.toLowerCase())
  .join(" or ");

function projectTemplate(value: unknown): string {
  const name = String(value ?? "");
  if (NAMED_TEMPLATES.has(name)) return name;
  return Object.hasOwn(EMAIL_AUDIT_DEFAULTS, name) || XERO_SENT_TEMPLATES.has(name)
    ? "other_notice"
    : "unrecognised_template";
}

/** Exhaustive over the enum, so a new reason fails to compile until it is read here. */
const BLOCK_REASONS: Record<EmailDeliveryBlockReason, true> = {
  ENVIRONMENT_DECLARATION_MISSING: true,
  ENVIRONMENT_DECLARATION_INVALID: true,
  ENVIRONMENT_OVERRIDE_UNREADABLE: true,
  CAPTURE_TRANSPORT_IN_PRODUCTION: true,
  CAPTURE_TRANSPORT_PUBLIC_HOST: true,
};

const HANDOVER_STATES: Record<EmailHandoverState, true> = {
  PENDING: true,
  STARTED: true,
  UNCONFIRMED: true,
};

/** The delivery facts of one row, as the granted columns hold them. */
type DeliveryFacts = {
  attempts: number;
  blocked: boolean;
  handoverState: EmailHandoverState | null;
  /** Whether this template's wording is kept, without which nothing can replay it. */
  keepsCopy: boolean;
  sent: boolean;
};

const HELD_BY_ENVIRONMENT = "held_by_environment_settings";
const ACCEPTED_BY_MAIL_SERVER = "accepted_by_mail_server";
const BOUNCED_AFTER_SENDING = "bounced_after_sending";

/**
 * The outcomes that prove the email was handed to the mail server, and so the only ones
 * `lastAttemptAt` is returned beside. The column is NOT "last tried" in general: it is
 * also set when the row is written, by the stranded-email sweep on an email nobody sent,
 * when a row is retired, and back-dated when an officer presses Try again.
 */
const PROVES_A_HAND_OVER: ReadonlySet<string> = new Set([
  ACCEPTED_BY_MAIL_SERVER,
  BOUNCED_AFTER_SENDING,
]);

/**
 * What one row says happened, by status.
 *
 * NOT `keyedEmailRowState` (`src/lib/email/keyed-email-state.ts`), and deliberately so.
 * That rule decides whether a member counts as TOLD, for a caller about to act on it,
 * and it reads the stored bodies and the replay window to do it. This role is granted
 * neither body, so it cannot know that the retry job WILL replay a failed row. It can
 * know that the job will NOT: a template whose wording is never kept has nothing to
 * replay, and `shouldPersistEmailHtml` answers that from the granted template name. What
 * the two do share, the ceiling, the first attempt and the unconfirmed-delivery rule,
 * comes from `retry-selection.ts`.
 *
 * `failed_no_copy_to_resend` BESIDE `other_notice` NARROWS WHAT THE EMAIL WAS, and that
 * is accepted: wording is withheld from storage because it carried a code or a link,
 * because its own feature owns the resend, or because a late copy could be wrong, so the operator could infer that much. It
 * cannot single out the declined-card notices the name is hidden for, because those keep
 * their wording.
 *
 * A STORED BLOCK REASON CAN BE OUT OF DATE. The gate that writes it runs before any
 * hand-over, but a retry that later claims the row leaves the reason there until it
 * ends. So a failed row is "held" only while nothing has been handed over: past that,
 * the member may have the email, and saying it was held would invite a second one.
 *
 * Exhaustive over the enum, so a new status fails to compile until it is worded here.
 */
const OUTCOME_BY_STATUS: Record<
  EmailLogStatus,
  (facts: DeliveryFacts) => string
> = {
  SENT: () => ACCEPTED_BY_MAIL_SERVER,
  QUEUED: ({ attempts, handoverState }) =>
    isNeverHandedOver({ status: "QUEUED", attempts, handoverState })
      ? "waiting_to_send"
      : "handed_over_unconfirmed",
  FAILED: ({ attempts, blocked, handoverState, keepsCopy }) => {
    if (blocked && (handoverState === null || handoverState === "PENDING")) {
      return HELD_BY_ENVIRONMENT;
    }
    if (isUnconfirmedDeliveryAwaitingOfficer({ attempts, handoverState })) {
      return "may_have_been_sent_unconfirmed";
    }
    if (attempts >= EMAIL_RETRY_MAX_ATTEMPTS) return "failed_no_more_retries";
    return keepsCopy ? "failed_below_retry_ceiling" : "failed_no_copy_to_resend";
  },
  BOUNCED: ({ handoverState, sent }) => {
    if (sent) return BOUNCED_AFTER_SENDING;
    return handoverState === "PENDING"
      ? "address_blocked_before_sending"
      : "bounced_or_address_blocked";
  },
  // Two writers: the booking's "No emails" switch, and the choice not to email the
  // member made while creating it (`xero-booking-invoices.ts`). No granted column says
  // which.
  SKIPPED_NO_EMAILS: () => "withheld_by_choice",
  SKIPPED_NON_PRODUCTION: () => "withheld_test_site",
};

function isKeyOf<K extends string>(
  record: Record<K, unknown>,
  value: string,
): value is K {
  return Object.hasOwn(record, value);
}

/** The three fields that read the delivery columns, decided together. */
function projectDelivery(row: Record<string, unknown>): {
  outcome: string;
  blockReason: string | null;
  lastAttemptAt: string | null;
} {
  const status = String(row.delivery_status ?? "");
  const block =
    row.block_reason == null ? null : String(row.block_reason);
  const handover =
    row.handover_state == null ? null : String(row.handover_state);
  const attempts = countOrNull(row.attempts);

  const blockKnown = block === null || isKeyOf(BLOCK_REASONS, block);
  const blockReason = blockKnown ? block : UNRECOGNISED_STATE;
  if (
    !isKeyOf(OUTCOME_BY_STATUS, status) ||
    !blockKnown ||
    !(handover === null || isKeyOf(HANDOVER_STATES, handover)) ||
    attempts === null
  ) {
    return { outcome: UNRECOGNISED_STATE, blockReason, lastAttemptAt: null };
  }
  const outcome = OUTCOME_BY_STATUS[status]({
    attempts,
    blocked: block !== null,
    handoverState: handover,
    keepsCopy: shouldPersistEmailHtml(String(row.template_name ?? "")),
    sent: instantOrNull(row.sent_at) !== null,
  });
  const lastAttemptAt = instantOrNull(row.last_attempt_at);
  return {
    outcome,
    blockReason: outcome === HELD_BY_ENVIRONMENT ? blockReason : null,
    lastAttemptAt: PROVES_A_HAND_OVER.has(outcome) ? lastAttemptAt : null,
  };
}

const RECIPIENTS: ReadonlySet<string> = new Set([
  "booking_owner",
  "another_member",
  "no_member_recorded",
  "member_record_missing",
]);

function projectRecipient(value: unknown): string {
  const recipient = String(value ?? "");
  return RECIPIENTS.has(recipient) ? recipient : UNRECOGNISED_STATE;
}

const emailDeliveryArgsSchema = z
  .object({
    subject: z.enum(EMAIL_DELIVERY_SUBJECT_KEYS),
    recordId: RECORD_ID,
  })
  .strict();

type EmailDeliveryArgs = z.infer<typeof emailDeliveryArgsSchema>;

/**
 * One statement for both subjects: the one that was not asked for is bound NULL, and
 * `= NULL` matches nothing. The window applies to the member arm only, because that arm
 * has no index of its own and `createdAt` is what keeps its read cheap; a booking's
 * emails are found by the `bookingId` index, back as far as the retention job keeps them.
 *
 * `recipient` is relative to the BOOKING, so for a member subject `another_member` means
 * the selected member received it without owning the booking. A merge moves the booking
 * to the surviving member and leaves the removed member's id on the email, so without
 * the `Member` join the owner's own email would read as somebody else's.
 */
const EMAIL_DELIVERY_SQL = `SELECT
  e."templateName" AS template_name,
  e."status"::text AS delivery_status,
  e."deliveryBlockReason"::text AS block_reason,
  e."handoverState"::text AS handover_state,
  e."attempts" AS attempts,
  CASE
    WHEN e."bookingRecipientMemberId" IS NULL THEN 'no_member_recorded'
    WHEN r."id" IS NULL THEN 'member_record_missing'
    WHEN b."id" IS NULL THEN '${UNRECOGNISED_STATE}'
    WHEN b."memberId" = e."bookingRecipientMemberId" THEN 'booking_owner'
    ELSE 'another_member'
  END AS recipient,
  ${utcInstant('e."createdAt"')} AS created_at,
  ${utcInstant('e."lastAttemptAt"')} AS last_attempt_at,
  ${utcInstant('e."sentAt"')} AS sent_at
FROM public."EmailLog" e
LEFT JOIN public."Booking" b ON b."id" = e."bookingId"
LEFT JOIN public."Member" r ON r."id" = e."bookingRecipientMemberId"
WHERE e."bookingId" = $1::text
  OR (
    e."bookingRecipientMemberId" = $2::text
    AND e."createdAt" >= ${NOW_UTC} - (($3)::int * INTERVAL '1 day')
  )
ORDER BY e."createdAt" DESC, e."id" ASC`;

const emailDeliveryState = defineDiagnosticsTool<EmailDeliveryArgs>({
  id: DIAGNOSTICS_EMAIL_DELIVERY_STATE_TOOL_ID,
  source: "select_only_sql",
  label: "Whether booking emails were sent",
  description: `Shows what happened to the booking emails recorded for ONE selected booking, or for ONE selected member in the last ${MEMBER_EMAIL_WINDOW_DAYS} days, newest first, at most ${AID6B_HISTORY_ROW_LIMIT}. Use it when someone says they never got an email. Each row gives the kind of email, its outcome, why it was held if it was, who it was for (booking_owner; another_member, somebody other than the booking's owner; no_member_recorded; member_record_missing, a member record since merged or removed; or unrecognised_state, usually because the booking itself is gone), and when. "accepted_by_mail_server" means the mail server took it: never report it as delivered to an inbox or as read. "handed_over_unconfirmed" means a send started, or may have, and no result is recorded. "waiting_to_send" on an email recorded more than ${NEVER_SENT_AFTER_DAYS} days ago means it was never sent. "failed_below_retry_ceiling" can include an email not yet tried, or one whose earlier send was cut off and may have arrived, and this tool cannot tell whether the retry job will send it again. "failed_no_copy_to_resend" failed, or was stopped before it was sent, and the retry job never sends it again, because its wording is not kept; the feature that sent it may send its own again. "failed_no_more_retries" may never have been tried, or may have arrived from an earlier send that was cut off. "bounced_or_address_blocked" is about the last send: an earlier one that was cut off may still have arrived. "withheld_by_choice" means the booking's "No emails" switch was on, or whoever created the booking chose not to email the member: this tool cannot tell which, and an earlier send that was cut off may still have arrived. retryCounter is a stored counter that is also set to its limit to stop retries: never report it as how many times an email was sent or tried. lastAttemptAt is given only for an email the mail server took; empty does not mean it was never tried. "other_notice" is an email whose kind this tool does not name: say only that there is one. It never returns an address, a subject line, the wording, an error message or any id, and it is READ ONLY: it cannot send, resend or cancel an email, and you must never say that one was.`,
  requiredAreas: ["support", "bookings", "membership"],
  evidenceScope: `Emails recorded against one booking, or booking emails recorded for one member in the last ${MEMBER_EMAIL_WINDOW_DAYS} days, at most ${AID6B_HISTORY_ROW_LIMIT}, newest first. For a member this covers BOOKING mail only: sign-in, membership, family-group and other account mail is never here. Nothing returned is not proof that nothing was sent: an email can be recorded without its booking or its member, older emails are deleted under the club's retention setting, and emails to a member record since merged into this one are listed only under their booking. An email the mail server accepted was not necessarily delivered or read. A failed email below the retry ceiling may not have been tried yet: ${adminMenuPath("email-deliverability")} lists a failed email only once it has no retries left. An officer can send a fresh ${FRESH_COPY_TITLES} from the booking's own page, when that page offers it: not after the stay for a reminder, for example. The invoice emails Xero sends are recorded only when they were withheld, so having no row for one says nothing about whether it was sent. An email about a dependant that went to a family adult (a chore roster, a guest-consent request, a notice that they were added) is recorded against that adult, so for those ask about the booking.`,
  argsSchema: emailDeliveryArgsSchema,
  inputSchema: {
    type: "object",
    properties: {
      subject: {
        type: "string",
        enum: [...EMAIL_DELIVERY_SUBJECT_KEYS],
        description: "Which kind of selected record the id belongs to.",
      },
      recordId: {
        type: "string",
        description: "The EXACT id of that booking or member.",
      },
    },
    required: ["subject", "recordId"],
    additionalProperties: false,
  },
  sql: EMAIL_DELIVERY_SQL,
  // Three parameters, always: the booking or null, the member or null, and the
  // member arm's window in days (a module constant, never an argument).
  bind: (args) => [
    args.subject === "booking" ? args.recordId : null,
    args.subject === "member" ? args.recordId : null,
    MEMBER_EMAIL_WINDOW_DAYS,
  ],
  project: (row) => ({
    template: projectTemplate(row.template_name),
    ...projectDelivery(row),
    recipient: projectRecipient(row.recipient),
    retryCounter: countOrNull(row.attempts),
    createdAt: instantOrNull(row.created_at),
    sentAt: instantOrNull(row.sent_at),
  }),
  rowLimit: AID6B_HISTORY_ROW_LIMIT,
  byteLimit: AID6B_BYTE_LIMIT,
  // Which emails one person was sent is about that person, though no row names them.
  surfacesPersonalData: true,
  personalDetail: "identifiers_only",
  consentRecordArgKey: "recordId",
  consentRecordKindByArg: {
    argKey: "subject",
    kinds: { booking: "booking", member: "member" },
  },
});

export const DIAGNOSTICS_EMAIL_DELIVERY_TOOLS: readonly DiagnosticsToolEntry[] = [
  emailDeliveryState,
];

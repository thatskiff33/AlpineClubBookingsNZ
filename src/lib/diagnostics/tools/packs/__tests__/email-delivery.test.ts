/**
 * Whether a booking email was sent (owner decision, 18 Dec 2026, ALP-946).
 *
 * Three things here are easy to get wrong without noticing: an outcome that says more
 * than the columns show, a template name that discloses something the operator's areas
 * do not cover, and a row that hands the assistant an id to go on with. The statement
 * runs against PostgreSQL in `ai-diagnostics-select-only-role.realdb.test.ts`.
 */
import {
  EmailDeliveryBlockReason,
  EmailHandoverState,
  EmailLogStatus,
} from "@prisma/client";
import { describe, expect, it } from "vitest";

import {
  EMAIL_AUDIT_DEFAULTS,
  type EmailAuditTemplateName,
} from "@/lib/email-message-audit-defaults";
import {
  EMAIL_RETRY_MAX_ATTEMPTS,
  FIRST_EMAIL_ATTEMPT,
} from "@/lib/email/retry-selection";

import {
  createDiagnosticsConsentLedger,
  consentedRecordForToolCall,
} from "../../consent";
import {
  DIAGNOSTICS_EMAIL_DELIVERY_STATE_TOOL_ID,
  DIAGNOSTICS_EMAIL_DELIVERY_TOOLS,
} from "../email-delivery";

const [tool] = DIAGNOSTICS_EMAIL_DELIVERY_TOOLS;
if (tool.source !== "select_only_sql") throw new Error("not a SQL entry");
const { sql } = tool;

const RECORD = "ckbooking0000000000000001";

function row(overrides: Record<string, unknown> = {}) {
  return {
    template_name: "booking-confirmed",
    delivery_status: "SENT",
    block_reason: null,
    handover_state: "STARTED",
    attempts: 1,
    recipient: "booking_owner",
    created_at: "2026-06-30T20:15:00Z",
    last_attempt_at: "2026-06-30T20:15:01Z",
    sent_at: "2026-06-30T20:15:02Z",
    ...overrides,
  };
}

const outcomeOf = (overrides: Record<string, unknown>) =>
  tool.project(row(overrides)).outcome;

describe("diagnostics.email_delivery_state (ALP-946)", () => {
  it("is one entry, needing support, bookings AND membership", () => {
    expect(DIAGNOSTICS_EMAIL_DELIVERY_TOOLS.map((entry) => entry.id)).toEqual([
      DIAGNOSTICS_EMAIL_DELIVERY_STATE_TOOL_ID,
    ]);
    expect(tool.requiredAreas).toEqual(["support", "bookings", "membership"]);
  });

  it("caps an answer at 18 rows and 16,384 bytes", () => {
    expect(tool.rowLimit).toBe(18);
    expect(tool.byteLimit).toBe(16_384);
  });

  it("is about one selected record, whose kind is the argument", () => {
    for (const kind of ["booking", "member"] as const) {
      expect(
        consentedRecordForToolCall(tool, { subject: kind, recordId: RECORD }),
      ).toEqual({ kind, id: RECORD });
    }
    // Which is what the ledger is then asked. A member who shares an id with a
    // selected booking is still a different record.
    const ledger = createDiagnosticsConsentLedger({
      recordConsentGranted: false,
      peopleSearchGranted: false,
      selectedRecords: [{ kind: "booking", id: RECORD }],
    });
    expect(ledger.originOf("booking", RECORD)).toBe("operator_selected");
    expect(ledger.originOf("member", RECORD)).toBeNull();
    for (const args of [
      {},
      { subject: "booking" },
      { recordId: RECORD },
      { subject: "payment", recordId: RECORD },
      { subject: "booking", recordId: "jane@example.org" },
      { subject: "booking", recordId: "%" },
      { subject: "booking", recordId: RECORD, templateName: "password-reset" },
    ]) {
      expect(tool.parseArgs(args).ok, JSON.stringify(args)).toBe(false);
    }
  });

  it("binds exactly one of the two subjects, and the 180-day window", () => {
    const booking = tool.parseArgs({ subject: "booking", recordId: RECORD });
    const member = tool.parseArgs({ subject: "member", recordId: RECORD });
    if (
      !booking.ok ||
      booking.source !== "select_only_sql" ||
      !member.ok ||
      member.source !== "select_only_sql"
    ) {
      throw new Error("a valid subject was refused");
    }
    expect(booking.params).toEqual([RECORD, null, 180]);
    expect(member.params).toEqual([null, RECORD, 180]);
  });

  it("names no withheld column, and selects no id", () => {
    for (const withheld of [
      "to",
      "subject",
      "htmlBody",
      "bookingRetryHtmlBody",
      "errorMessage",
      "messageId",
      "providerMessageId",
    ]) {
      expect(sql, withheld).not.toContain(`"${withheld}"`);
    }
    expect(sql).not.toContain("EmailSuppression");
    const selected = sql.slice(0, sql.indexOf("FROM public."));
    for (const id of ["id", "bookingId", "bookingRecipientMemberId", "memberId"]) {
      expect(selected, id).not.toMatch(new RegExp(`"${id}"\\s+AS\\b`));
    }
  });

  it("returns exactly eight fields and no id, whatever the row holds", () => {
    const projected = tool.project(
      row({
        id: "ckemail0000000000000000001",
        booking_id: RECORD,
        recipient_member_id: "ckmember00000000000000001",
        to: "jane@example.org",
        subject: "Your booking",
        error_message: "550 no such user jane@example.org",
      }),
    );
    expect(Object.keys(projected).sort()).toEqual([
      "attempts",
      "blockReason",
      "createdAt",
      "lastAttemptAt",
      "outcome",
      "recipient",
      "sentAt",
      "template",
    ]);
    expect(JSON.stringify(projected)).not.toMatch(/ck(email|booking|member)|jane/);
    expect(tool.relatedRecordRefs).toBeUndefined();
    expect(tool.searchHitRefs).toBeUndefined();
  });

  /** Every template name the assistant may be told, spelled out a second time. */
  const NAMED: EmailAuditTemplateName[] = [
    "booking-confirmed",
    "booking-pending",
    "booking-bumped",
    "booking-guests-cancelled",
    "booking-cancelled",
    "booking-modified",
    "booking-policy-exception-approved",
    "booking-policy-exception-refused",
    "booking-review-approved",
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
    "waitlist-place-restored",
    "member-guest-added",
    "member-guest-consent-request",
    "member-guest-consent-outcome",
    "member-guest-consent-answered",
    "member-guest-consent-expired",
    "member-guest-request-withdrawn",
  ];

  it("names only the allowlisted notices, across the whole template registry", () => {
    // A census over every registered template, so a new one is `other_notice` until
    // somebody decides otherwise and says so here.
    const named = Object.keys(EMAIL_AUDIT_DEFAULTS).filter((name) => {
      const { template } = tool.project(row({ template_name: name }));
      if (template === "other_notice") return false;
      expect(template).toBe(name);
      return true;
    });
    expect(named.sort()).toEqual([...NAMED].sort());
  });

  it.each(["saved-card-charge-failed", "setup-intent-failed"])(
    "says only that %s exists, because its name discloses a failed payment",
    (template) => {
      expect(Object.hasOwn(EMAIL_AUDIT_DEFAULTS, template)).toBe(true);
      expect(tool.project(row({ template_name: template })).template).toBe(
        "other_notice",
      );
    },
  );

  it.each([null, undefined, "", "toString", "not-a-template", "Jane Tramper"])(
    "never repeats a name that is not registered (%s)",
    (template) => {
      expect(tool.project(row({ template_name: template })).template).toBe(
        "unrecognised_template",
      );
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ["accepted_by_mail_server", { delivery_status: "SENT" }],
    [
      "waiting_to_send",
      {
        delivery_status: "QUEUED",
        handover_state: "PENDING",
        attempts: FIRST_EMAIL_ATTEMPT,
      },
    ],
    [
      "handed_over_unconfirmed",
      {
        delivery_status: "QUEUED",
        handover_state: "PENDING",
        attempts: FIRST_EMAIL_ATTEMPT + 1,
      },
    ],
    [
      "handed_over_unconfirmed",
      {
        delivery_status: "QUEUED",
        handover_state: "STARTED",
        attempts: FIRST_EMAIL_ATTEMPT,
      },
    ],
    [
      "handed_over_unconfirmed",
      { delivery_status: "QUEUED", handover_state: null },
    ],
    [
      // The environment held it, however many attempts are on the row.
      "held_by_environment_settings",
      {
        delivery_status: "FAILED",
        block_reason: "ENVIRONMENT_DECLARATION_MISSING",
        handover_state: "UNCONFIRMED",
        attempts: EMAIL_RETRY_MAX_ATTEMPTS,
      },
    ],
    [
      "may_have_been_sent_unconfirmed",
      {
        delivery_status: "FAILED",
        handover_state: "UNCONFIRMED",
        attempts: EMAIL_RETRY_MAX_ATTEMPTS,
      },
    ],
    [
      "failed_no_more_retries",
      {
        delivery_status: "FAILED",
        handover_state: "STARTED",
        attempts: EMAIL_RETRY_MAX_ATTEMPTS,
      },
    ],
    [
      "failed_below_retry_ceiling",
      {
        delivery_status: "FAILED",
        handover_state: "STARTED",
        attempts: EMAIL_RETRY_MAX_ATTEMPTS - 1,
      },
    ],
    ["bounced_after_sending", { delivery_status: "BOUNCED" }],
    [
      "address_blocked_before_sending",
      { delivery_status: "BOUNCED", handover_state: "PENDING", sent_at: null },
    ],
    [
      "bounced_or_address_blocked",
      { delivery_status: "BOUNCED", handover_state: null, sent_at: null },
    ],
    ["withheld_no_emails_switch", { delivery_status: "SKIPPED_NO_EMAILS" }],
    ["withheld_test_site", { delivery_status: "SKIPPED_NON_PRODUCTION" }],
  ])("reports %s for %j", (outcome, columns) => {
    expect(outcomeOf(columns)).toBe(outcome);
  });

  it("reads every status, block reason and handover value the schema has", () => {
    for (const delivery_status of Object.values(EmailLogStatus)) {
      for (const handover_state of [null, ...Object.values(EmailHandoverState)]) {
        for (const block_reason of [
          null,
          ...Object.values(EmailDeliveryBlockReason),
        ]) {
          const projected = tool.project(
            row({ delivery_status, handover_state, block_reason }),
          );
          expect(projected.outcome).not.toBe("unrecognised_state");
          expect(projected.blockReason).toBe(block_reason);
        }
      }
    }
  });

  it("reports a value it does not know rather than guessing past it", () => {
    for (const columns of [
      { delivery_status: "DELIVERED" },
      { delivery_status: null },
      { delivery_status: "toString" },
      { handover_state: "HALFWAY" },
      { block_reason: "SOMETHING_NEW" },
      { attempts: null },
    ]) {
      expect(outcomeOf(columns), JSON.stringify(columns)).toBe(
        "unrecognised_state",
      );
    }
    // And the stored text itself is never echoed.
    expect(tool.project(row({ block_reason: "SOMETHING_NEW" })).blockReason).toBe(
      "unrecognised_state",
    );
    for (const recipient of [null, "", "jane@example.org", RECORD]) {
      expect(tool.project(row({ recipient })).recipient).toBe(
        "unrecognised_state",
      );
    }
    for (const recipient of [
      "booking_owner",
      "another_member",
      "no_member_recorded",
    ]) {
      expect(tool.project(row({ recipient })).recipient).toBe(recipient);
    }
  });

  it("carries, in the result's own scope, what an empty or accepted row does not prove", () => {
    expect(tool.evidenceScope).toContain("BOOKING mail only");
    expect(tool.evidenceScope).toContain("not proof that nothing was sent");
    expect(tool.evidenceScope).toContain("not necessarily delivered or read");
    expect(tool.evidenceScope).toContain("may not have been tried yet");
  });
});

import { createHash } from "node:crypto";

import type { DeliveryFeedbackEvent } from "@/lib/email/delivery-feedback";
import {
  eventIdOrBodyDigest,
  logTypeOf,
  parseJsonObject,
  providerDetail,
  text,
  texts,
  type MailFeedbackAdapter,
  type WebhookRequestParts,
} from "./types";
import { verifyWebhookPassword } from "./verify";

/**
 * #5520: THE SMTP2GO ADAPTER (SMTP2GO, "Webhooks overview"). One event per
 * request, as JSON or form fields (the webhook's output type). `event` is
 * `bounce`, with `bounce` `hard` or `soft`, or `spam` for a complaint; every
 * other event (`processed`, `delivered`, `open`, `click`, `unsubscribe`…)
 * changes nothing, and nor does `reject`, SMTP2GO declining to send (the
 * rule every adapter follows for a service's own refusal, `INV-INT-046`).
 * The recipient is `rcpt`, "the email address the email was addressed to";
 * `recipients` lists everyone the email went to, so it names who bounced
 * only when it holds one address and `rcpt` is missing. `email_id` is the id
 * SMTP2GO's reply to the send carried (stored by `provider-message-id.ts`);
 * `message-id` is the Message-ID header the app sent. SMTP2GO does not sign
 * reports: the webhook address carries the club's password
 * (`verifyWebhookPassword`).
 */
function readFields(request: WebhookRequestParts): Record<string, unknown> | null {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const form = new URLSearchParams(request.rawBody);
    // `fromEntries` defines own properties, so a field named `__proto__` is only a field.
    return Object.fromEntries(
      Array.from(new Set(form.keys()), (key) => {
        const values = form.getAll(key);
        return [key, values.length === 1 ? values[0] : values];
      }),
    );
  }
  return parseJsonObject(request.rawBody);
}

/** The address the report is about; none when the report does not single one out. */
function reportRecipient(fields: Record<string, unknown>): string | null {
  const rcpt = text(fields.rcpt);
  if (rcpt) return rcpt;
  const all = Array.from(new Set(texts(fields.recipients)));
  const [only, ...others] = all;
  return only && others.length === 0 ? only : null;
}

/**
 * WHAT ONE REPORT IS, FOR THE LEASE. SMTP2GO documents `id` only as "the
 * unique id for the webhook", which may name the club's webhook rather than
 * this report, so it identifies nothing here: were it the same on every
 * report, the first bounce would make every later one a duplicate. A report
 * is the email, the recipient, the event and the time it happened, all of
 * which a redelivery repeats. Hashed, so no address is kept in a lease row.
 * A report missing the email id, the event or the time falls back to the
 * body's digest.
 */
function reportKey(fields: Record<string, unknown>, rawBody: string): string {
  const emailId = text(fields.email_id);
  const time = text(fields.time);
  const event = text(fields.event)?.toLowerCase();
  if (!emailId || !time || !event) return eventIdOrBodyDigest(null, rawBody);
  const parts = [emailId, event, time, reportRecipient(fields)?.toLowerCase() ?? ""];
  return `report-sha256:${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;
}

function toEvent(fields: Record<string, unknown>, reportId: string): DeliveryFeedbackEvent | null {
  const eventName = text(fields.event)?.toLowerCase();
  if (eventName !== "bounce" && eventName !== "spam") return null;
  const recipient = reportRecipient(fields);
  if (!recipient) return null;
  const bounce = text(fields.bounce);
  const base = {
    service: "smtp2go" as const,
    recipients: [recipient],
    providerMessageId: text(fields.email_id),
    sentMessageIds: texts(fields["message-id"]),
    reportId,
    providerDetail: providerDetail(bounce),
  };
  if (eventName === "spam") return { ...base, kind: "complaint", complaintType: "not-given" };
  // `hard` is permanent; `soft`, or anything else, is temporary.
  return { ...base, kind: bounce?.toLowerCase() === "hard" ? "permanent-bounce" : "temporary-bounce" };
}

export const smtp2goAdapter: MailFeedbackAdapter = {
  service: "smtp2go",
  verify: (request, password) => verifyWebhookPassword(request.headers.get("authorization"), password),
  reports(request) {
    const fields = readFields(request);
    if (!fields || !text(fields.event)) return null;
    const eventId = reportKey(fields, request.rawBody);
    const event = toEvent(fields, eventId);
    return [{ eventId, logType: logTypeOf(event), event }];
  },
};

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
 * other event (`processed`, `delivered`, `open`, `click`, `unsubscribe`,
 * `reject`…) changes nothing. The recipient is `rcpt` (or `recipients`);
 * `email_id` is the id SMTP2GO's reply to the send carried (stored by
 * `provider-message-id.ts`); `message-id` is the Message-ID header the app
 * sent; `id` is the report's own id. SMTP2GO does not sign reports: the
 * webhook address carries the club's password (`verifyWebhookPassword`).
 */
function readFields(request: WebhookRequestParts): Record<string, unknown> | null {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const form = new URLSearchParams(request.rawBody);
    const fields: Record<string, unknown> = {};
    for (const key of new Set(form.keys())) {
      const values = form.getAll(key);
      fields[key] = values.length === 1 ? values[0] : values;
    }
    return fields;
  }
  return parseJsonObject(request.rawBody);
}

function toEvent(fields: Record<string, unknown>): DeliveryFeedbackEvent | null {
  const eventName = text(fields.event)?.toLowerCase();
  if (eventName !== "bounce" && eventName !== "spam") return null;
  const recipients = texts(fields.rcpt, fields.recipients);
  if (recipients.length === 0) return null;
  const bounce = text(fields.bounce);
  const base = {
    service: "smtp2go" as const,
    recipients: Array.from(new Set(recipients)),
    providerMessageId: text(fields.email_id),
    sentMessageIds: texts(fields["message-id"]),
    reportId: text(fields.id),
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
    const event = toEvent(fields);
    return [{ eventId: eventIdOrBodyDigest(text(fields.id), request.rawBody), logType: logTypeOf(event), event }];
  },
};

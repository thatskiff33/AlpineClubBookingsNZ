import type { DeliveryFeedbackEvent } from "@/lib/email/delivery-feedback";
import {
  leaseEventId,
  logTypeOf,
  parseJsonObject,
  providerDetail,
  record,
  text,
  type MailFeedbackAdapter,
} from "./types";
import { verifyMailgunSignature } from "./verify";

/**
 * #5520: THE MAILGUN ADAPTER (Mailgun, "Webhook payloads" and "Securing
 * webhooks"). One event per request: `{ signature, "event-data" }`.
 *
 * - `failed` with `severity: "permanent"` is a permanent bounce. A `failed`
 *   with `severity: "temporary"` that carries `delivery-status.retry-seconds`
 *   is a deferral Mailgun will retry, and changes nothing, so a slow server
 *   cannot block an address; one with no retry left is a temporary bounce.
 * - A `failed` whose `reason` starts `suppress-` is Mailgun declining to send
 *   to an address already on its own list (bounced, unsubscribed or
 *   complained), and changes nothing, as SendGrid's `dropped` does.
 * - `complained` is a complaint. Every other event changes nothing.
 * - `message.headers.message-id` is the Message-ID the app sent (Mailgun's
 *   reply to an SMTP send, `250 Great success`, names no id); `id` is the
 *   report's own id.
 */
function toEvent(data: Record<string, unknown>): DeliveryFeedbackEvent | null {
  const eventName = text(data.event)?.toLowerCase();
  if (eventName !== "failed" && eventName !== "complained") return null;
  const recipient = text(data.recipient);
  if (!recipient) return null;
  const messageId = text(record(record(data.message).headers)["message-id"]);
  const severity = text(data.severity);
  const base = {
    service: "mailgun" as const,
    recipients: [recipient],
    providerMessageId: messageId,
    sentMessageIds: messageId ? [messageId] : [],
    reportId: text(data.id),
    providerDetail: providerDetail(severity, text(data.reason)),
  };
  if (eventName === "complained") return { ...base, kind: "complaint", complaintType: "not-given" };
  if (text(data.reason)?.toLowerCase().startsWith("suppress-")) return null;
  if (severity?.toLowerCase() === "permanent") return { ...base, kind: "permanent-bounce" };
  const retrySeconds = Number(record(data["delivery-status"])["retry-seconds"]);
  if (Number.isFinite(retrySeconds) && retrySeconds > 0) return null;
  return { ...base, kind: "temporary-bounce" };
}

export const mailgunAdapter: MailFeedbackAdapter = {
  service: "mailgun",
  verify: (request, signingKey) =>
    verifyMailgunSignature(parseJsonObject(request.rawBody)?.signature, signingKey, request.now),
  reports(request) {
    const body = parseJsonObject(request.rawBody);
    const data = record(body?.["event-data"]);
    const id = text(data.id);
    const token = text(record(body?.signature).token);
    if (!id || !token || !text(data.event)) return null;
    const event = toEvent(data);
    // Mailgun's advice: honour each signed token once.
    return [{ eventId: leaseEventId(id), logType: logTypeOf(event), event, signatureId: leaseEventId(`token:${token}`) }];
  },
};

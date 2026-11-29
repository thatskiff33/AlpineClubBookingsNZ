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
 * #5520: THE MAILGUN ADAPTER (Mailgun, "Webhook payloads", "Securing
 * webhooks" and its metric definitions; the field names are those of
 * Mailgun's own SDK event types). One event per request:
 * `{ signature, "event-data" }`.
 *
 * `severity: "permanent"` says only that Mailgun has stopped trying, not that
 * the address is bad: Mailgun also reports a message it gave up on after its
 * retry window that way (`reason: "old"`). The `reason` decides:
 *
 * - `bounce` with `severity: "permanent"` is the receiving server refusing
 *   the address: a permanent bounce. Where Mailgun marks it a soft bounce
 *   (`delivery-status.bounce-type: "soft"`, a full mailbox for instance) it
 *   is a temporary one.
 * - Any other permanent `failed` (`old`, `generic`…) is a temporary bounce:
 *   delivery failed for good, but nothing says the address does not exist.
 * - A `failed` that is not permanent and carries
 *   `delivery-status.retry-seconds` is a deferral Mailgun will retry, and
 *   changes nothing, so a slow server cannot block an address; one with no
 *   retry left is a temporary bounce.
 * - `espblock` is the receiving service refusing the sender, not the address,
 *   and changes nothing at either severity.
 * - A `reason` starting `suppress-` is Mailgun declining to send to an
 *   address already on its own list, and changes nothing: the rule every
 *   adapter follows for a service's own suppression (`INV-INT-044`).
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
  const reason = text(data.reason)?.toLowerCase() ?? null;
  const base = {
    service: "mailgun" as const,
    recipients: [recipient],
    providerMessageId: messageId,
    sentMessageIds: messageId ? [messageId] : [],
    reportId: text(data.id),
    providerDetail: providerDetail(severity, text(data.reason)),
  };
  if (eventName === "complained") return { ...base, kind: "complaint", complaintType: "not-given" };
  if (reason?.startsWith("suppress-") || reason === "espblock") return null;
  const deliveryStatus = record(data["delivery-status"]);
  if (severity?.toLowerCase() === "permanent") {
    const addressRefused = reason === "bounce" && text(deliveryStatus["bounce-type"])?.toLowerCase() !== "soft";
    return { ...base, kind: addressRefused ? "permanent-bounce" : "temporary-bounce" };
  }
  const retrySeconds = Number(deliveryStatus["retry-seconds"]);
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

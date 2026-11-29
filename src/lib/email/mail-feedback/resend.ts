import type { DeliveryFeedbackEvent } from "@/lib/email/delivery-feedback";
import {
  leaseEventId,
  logTypeOf,
  parseJsonObject,
  providerDetail,
  record,
  text,
  texts,
  type MailFeedbackAdapter,
} from "./types";
import { verifySvixSignature } from "./verify";

/**
 * #5520: THE RESEND ADAPTER (Resend, "email.bounced", "email.complained",
 * "Email bounces"). One event per request: `{ type, created_at, data }`.
 *
 * - `email.bounced` with `data.bounce.type` `Permanent` is a permanent
 *   bounce; `Transient` or `Undetermined` (or none) a temporary one, as SES,
 *   which Resend's types follow, has always been read.
 * - `email.bounced` with `data.bounce.subType` `Suppressed` is Resend
 *   declining to send to an address on its own suppression list, and changes
 *   nothing, as does `email.suppressed`: the rule every adapter follows for
 *   a service's own suppression (`INV-INT-044`).
 * - `email.complained` is a complaint. `email.delivery_delayed` is a delay
 *   Resend retries, so it changes nothing, as does every other event.
 * - `data.to` lists the recipients; `data.email_id` is Resend's id (its SMTP
 *   reply documents none, so the row stores none and matching falls to
 *   `data.message_id`, the Message-ID header); the `svix-id` header is the
 *   event's own id, the same on every retry.
 */
function toEvent(data: Record<string, unknown>, type: string, reportId: string): DeliveryFeedbackEvent | null {
  if (type !== "email.bounced" && type !== "email.complained") return null;
  const recipients = texts(data.to);
  if (recipients.length === 0) return null;
  const bounce = record(data.bounce);
  const bounceType = text(bounce.type);
  const base = {
    service: "resend" as const,
    recipients,
    providerMessageId: text(data.email_id)?.toLowerCase() ?? null,
    sentMessageIds: texts(data.message_id),
    reportId,
    providerDetail: providerDetail(bounceType, text(bounce.subType)),
  };
  if (type === "email.complained") return { ...base, kind: "complaint", complaintType: "not-given" };
  if (text(bounce.subType)?.toLowerCase() === "suppressed") return null;
  return { ...base, kind: bounceType?.toLowerCase() === "permanent" ? "permanent-bounce" : "temporary-bounce" };
}

export const resendAdapter: MailFeedbackAdapter = {
  service: "resend",
  verify: (request, secret) => verifySvixSignature(request.headers, request.rawBody, secret, request.now),
  reports(request) {
    const body = parseJsonObject(request.rawBody);
    const type = text(body?.type)?.toLowerCase();
    const eventId = text(request.headers.get("svix-id"));
    if (!body || !type || !eventId) return null;
    const event = toEvent(record(body.data), type, eventId);
    return [{ eventId: leaseEventId(eventId), logType: logTypeOf(event), event }];
  },
};

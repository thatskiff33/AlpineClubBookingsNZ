import type { DeliveryFeedbackEvent } from "@/lib/email/delivery-feedback";
import {
  leaseEventId,
  logTypeOf,
  providerDetail,
  record,
  text,
  texts,
  type FeedbackReport,
  type MailFeedbackAdapter,
} from "./types";
import { verifySendGridSignature } from "./verify";

/**
 * #5520: THE SENDGRID ADAPTER (Twilio SendGrid, "Event webhook reference").
 * Each request is a JSON array of events; the webhook's body cap is the only
 * bound on how many, as SendGrid batches by size and documents no count.
 *
 * - `bounce` with `type: "bounce"` is a permanent bounce; with
 *   `type: "blocked"` (or any other), a temporary one.
 * - `spamreport` is a complaint. `deferred` is a delay SendGrid retries, and
 *   `dropped` is SendGrid declining to send (its own suppression list among
 *   the reasons), so both change nothing, as does every other event.
 * - An entry with no `sg_event_id` cannot be deduplicated, so it is skipped
 *   rather than refusing the batch, which SendGrid would resend for a day.
 * - `sg_message_id` starts with the id SendGrid's reply to the send carried
 *   (`queued as <id>`), followed by a dot; `smtp-id` is the Message-ID header
 *   the app sent; `sg_event_id` is the event's own id.
 */
function toEvent(item: Record<string, unknown>): DeliveryFeedbackEvent | null {
  const eventName = text(item.event)?.toLowerCase();
  if (eventName !== "bounce" && eventName !== "spamreport") return null;
  const recipient = text(item.email);
  if (!recipient) return null;
  const bounceType = text(item.type);
  const base = {
    service: "sendgrid" as const,
    recipients: [recipient],
    providerMessageId: text(item.sg_message_id)?.split(".")[0] || null,
    sentMessageIds: texts(item["smtp-id"]),
    reportId: text(item.sg_event_id),
    providerDetail: providerDetail(bounceType, text(item.bounce_classification)),
  };
  if (eventName === "spamreport") return { ...base, kind: "complaint", complaintType: "not-given" };
  return { ...base, kind: bounceType?.toLowerCase() === "bounce" ? "permanent-bounce" : "temporary-bounce" };
}

export const sendgridAdapter: MailFeedbackAdapter = {
  service: "sendgrid",
  verify: (request, verificationKey) => verifySendGridSignature(request.headers, request.rawBody, verificationKey),
  reports(request) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(request.rawBody);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) return null;
    const reports: FeedbackReport[] = [];
    for (const entry of parsed) {
      const item = record(entry);
      const id = text(item.sg_event_id);
      if (!id) continue;
      const event = toEvent(item);
      reports.push({ eventId: leaseEventId(id), logType: logTypeOf(event), event });
    }
    return reports;
  },
};

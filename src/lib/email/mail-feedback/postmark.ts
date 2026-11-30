import type { DeliveryFeedbackEvent } from "@/lib/email/delivery-feedback";
import { POSTMARK_EMAIL_ID_METADATA } from "@/lib/email/provider-message-id";
import {
  eventIdOrBodyDigest,
  leaseEventId,
  logTypeOf,
  parseJsonObject,
  providerDetail,
  record,
  text,
  type MailFeedbackAdapter,
} from "./types";
import { verifyWebhookPassword } from "./verify";

/**
 * #5520: THE POSTMARK ADAPTER (Postmark, "Bounce webhook", "Spam complaint
 * webhook" and the bounce types table). One record per request.
 *
 * - `RecordType: "SpamComplaint"` (TypeCode 100001) is a complaint.
 * - A `Bounce` is classified by `TypeCode`: HardBounce (1) and BadEmailAddress
 *   (100000) are permanent; SoftBounce (4096), DnsError (256) and Blocked
 *   (100006) are temporary. Transient (2) is a delay Postmark retries, and the
 *   rest (auto-replies, subscribe and unsubscribe requests, address changes,
 *   challenge messages, sending errors on the club's side) say nothing about
 *   the address, so they change nothing.
 * - `Metadata["club-email-id"]` is the id the app tagged the send with, which
 *   the row stores (`provider-message-id.ts`); Postmark's own `MessageID` is
 *   not returned over SMTP. A report carries no Message-ID header.
 * - `RecordType` and `ID` together are the report's own id. Postmark's other
 *   records (Delivery, Open, Click…) carry no `ID` and change nothing.
 */
const PERMANENT_TYPE_CODES = new Set([1, 100000]);
const TEMPORARY_TYPE_CODES = new Set([4096, 256, 100006]);
const SPAM_COMPLAINT_TYPE_CODE = 100001;

function toEvent(record_: Record<string, unknown>, recordType: string): DeliveryFeedbackEvent | null {
  const recipient = text(record_.Email);
  if (!recipient) return null;
  const typeCode = Number(record_.TypeCode);
  const base = {
    service: "postmark" as const,
    recipients: [recipient],
    providerMessageId: text(record(record_.Metadata)[POSTMARK_EMAIL_ID_METADATA]),
    sentMessageIds: [],
    reportId: text(record_.ID),
    providerDetail: providerDetail(text(record_.Type)),
  };
  if (recordType === "SpamComplaint" || typeCode === SPAM_COMPLAINT_TYPE_CODE) {
    return { ...base, kind: "complaint", complaintType: "not-given" };
  }
  if (recordType !== "Bounce") return null;
  if (PERMANENT_TYPE_CODES.has(typeCode)) return { ...base, kind: "permanent-bounce" };
  if (TEMPORARY_TYPE_CODES.has(typeCode)) return { ...base, kind: "temporary-bounce" };
  return null;
}

export const postmarkAdapter: MailFeedbackAdapter = {
  service: "postmark",
  verify: (request, password) => verifyWebhookPassword(request.headers.get("authorization"), password),
  reports(request) {
    const body = parseJsonObject(request.rawBody);
    const recordType = text(body?.RecordType);
    if (!body || !recordType) return null;
    const id = text(body.ID);
    if (!id) {
      // Only a bounce or a complaint carries an `ID`. A delivery, open or click
      // sent to the same address changes nothing, and is not refused, which
      // Postmark would retry.
      if (recordType === "Bounce" || recordType === "SpamComplaint") return null;
      return [{ eventId: eventIdOrBodyDigest(null, request.rawBody), logType: "ignored", event: null }];
    }
    const event = toEvent(body, recordType);
    return [{ eventId: leaseEventId(`${recordType}:${id}`), logType: logTypeOf(event), event }];
  },
};

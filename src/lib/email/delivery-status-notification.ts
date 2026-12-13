/**
 * #5517: READ A STANDARD "DELIVERY FAILED" MESSAGE. A mail server that cannot
 * deliver an email sends a delivery status notification (DSN, RFC 3464) back
 * to the sending address: a `multipart/report; report-type=delivery-status`
 * message whose `message/delivery-status` part says, per recipient, what
 * happened (`Action`) and why (`Status`), and whose last part returns the
 * original message or its headers, the `Message-ID` the app sent among them.
 *
 * Pure and bounded. The input is untrusted mail, possibly cut short by the
 * mailbox job's fetch limit, so this reads only what it needs: the top-level
 * content type, the delivery-status fields, and the returned headers. Anything
 * else, a non-standard bounce included (a plain-text "undeliverable" with no
 * report part), is not a DSN here and yields null.
 *
 * #5518: Google Workspace and Gmail write standard reports, and also name the
 * original message in the delivery-status part itself, as an
 * `X-Original-Message-ID` field among the per-message fields. It is read when
 * the returned message is not, as when the read stopped before it; it is the
 * same id, checked the same way by the adapter. Microsoft 365 and Outlook.com
 * reports are the standard form with no such field. It decides nothing: which
 * email a report is about, and whether it changes anything, is the mailbox
 * adapter's (`mailbox-bounce-feedback.ts`).
 */

/** One recipient's block of the delivery-status part. */
export type DsnRecipient = {
  /** `Final-Recipient`, the address the reporting server tried, lower-cased; null when absent or not an address. */
  finalRecipient: string | null;
  /** `Original-Recipient`, the address as the app gave it, when the server kept it. */
  originalRecipient: string | null;
  /** `Action`, lower-cased: `failed`, `delayed`, `delivered`, `relayed` or `expanded`. */
  action: string | null;
  /** `Status`, the enhanced status code (`5.1.1`), or null when absent or malformed. */
  status: string | null;
};

export type DeliveryStatusNotification = {
  recipients: DsnRecipient[];
  /**
   * The `Message-ID` header of the returned original message, else the
   * `X-Original-Message-ID` field Google's reports carry in their
   * delivery-status part (#5518), or null when neither is there.
   */
  originalMessageId: string | null;
};

/** How much of one message the parser will look at, whatever it claims to hold. */
export const DSN_PARSE_LIMITS = {
  maxParts: 20,
  maxRecipients: 20,
  maxHeaderLines: 500,
  maxAddressLength: 320,
  maxMessageIdLength: 998,
} as const;

const DELIVERY_STATUS_PART_TYPES = new Set(["message/delivery-status", "message/global-delivery-status"]);
const RETURNED_HEADERS_PART_TYPES = new Set([
  "message/rfc822",
  "message/global",
  "text/rfc822-headers",
  "message/global-headers",
]);

type HeaderField = { name: string; value: string };
type ContentType = { mediaType: string; params: Map<string, string> };

/**
 * The header fields of a block, unfolded, names lower-cased. A block cut short
 * (no blank line ends it) loses its last line, which may be a partial one.
 */
function parseHeaderFields(block: string, complete: boolean): HeaderField[] {
  const lines = block.split(/\r?\n/);
  if (!complete) lines.pop();
  const fields: HeaderField[] = [];
  for (const line of lines.slice(0, DSN_PARSE_LIMITS.maxHeaderLines)) {
    if (/^[ \t]/.test(line)) {
      const last = fields[fields.length - 1];
      if (last) last.value += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    fields.push({ name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim() });
  }
  return fields;
}

function fieldValue(fields: readonly HeaderField[], name: string): string | null {
  return fields.find((field) => field.name === name)?.value ?? null;
}

/**
 * Headers and body of an entity. With no blank line ending the headers, the
 * last line is dropped only when the text itself may be cut short
 * (`complete` false): a part closed by its boundary delimiter is whole.
 */
function splitEntity(text: string, complete = false): { fields: HeaderField[]; body: string } {
  const end = /\r?\n\r?\n/.exec(text);
  if (!end) return { fields: parseHeaderFields(text, complete), body: "" };
  return {
    fields: parseHeaderFields(text.slice(0, end.index), true),
    body: text.slice(end.index + end[0].length),
  };
}

/** `type/subtype; name=value; name="quoted value"`, names and type lower-cased. */
function parseContentType(value: string | null): ContentType {
  const text = value ?? "";
  const segments: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    if (quoted && char === "\\" && i + 1 < text.length) {
      current += text.charAt(++i);
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === ";" && !quoted) {
      segments.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  const [mediaType, ...paramSegments] = [...segments, current];
  const params = new Map<string, string>();
  for (const segment of paramSegments) {
    const eq = segment.indexOf("=");
    if (eq <= 0) continue;
    params.set(segment.slice(0, eq).trim().toLowerCase(), segment.slice(eq + 1).trim());
  }
  return { mediaType: (mediaType ?? "").trim().toLowerCase(), params };
}

/** True for the top-level content type of a delivery status notification. */
export function isDeliveryStatusReportContentType(value: string | null): boolean {
  const contentType = parseContentType(value);
  return (
    contentType.mediaType === "multipart/report" &&
    contentType.params.get("report-type")?.toLowerCase() === "delivery-status"
  );
}

/**
 * True when a message's header block (as a mailbox returns it on its own,
 * before the body is fetched) says the message is a delivery status
 * notification, so only those bodies are read.
 */
export function isDeliveryStatusReportHeaders(rawHeaders: Buffer | string): boolean {
  const text = typeof rawHeaders === "string" ? rawHeaders : rawHeaders.toString("latin1");
  return isDeliveryStatusReportContentType(fieldValue(parseHeaderFields(text, true), "content-type"));
}

type BodyPart = { text: string; /** False for a last part no delimiter closed: the read may have cut it short. */ complete: boolean };

/**
 * The body parts between the boundary's delimiter lines. A message cut short
 * before its closing delimiter keeps the parts read so far, the last perhaps
 * partial.
 */
function splitMultipart(body: string, boundary: string): BodyPart[] {
  const parts: BodyPart[] = [];
  let current: string[] | null = null;
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trimEnd();
    // The closing delimiter may carry text after it on its line (RFC 2046
    // 5.1.1: the boundary need only start the line); what follows is the
    // epilogue, outside every part.
    if (trimmed.startsWith(`--${boundary}--`)) {
      if (current) parts.push({ text: current.join("\r\n"), complete: true });
      return parts;
    }
    if (trimmed === `--${boundary}`) {
      if (current) parts.push({ text: current.join("\r\n"), complete: true });
      if (parts.length >= DSN_PARSE_LIMITS.maxParts) return parts;
      current = [];
      continue;
    }
    current?.push(line);
  }
  if (current) parts.push({ text: current.join("\r\n"), complete: false });
  return parts;
}

function decodeQuotedPrintable(text: string): string {
  return text
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** A part's body with its transfer encoding undone; unknown encodings are read as they are. */
function decodePartBody(fields: readonly HeaderField[], body: string): string {
  const encoding = fieldValue(fields, "content-transfer-encoding")?.trim().toLowerCase();
  if (encoding === "base64") return Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ""), "base64").toString("latin1");
  if (encoding === "quoted-printable") return decodeQuotedPrintable(body);
  return body;
}

/** The address in `rfc822; someone@example.org`, lower-cased, or null. */
function recipientAddress(value: string | null): string | null {
  if (!value) return null;
  const semicolon = value.indexOf(";");
  const address = (semicolon >= 0 ? value.slice(semicolon + 1) : value)
    .trim()
    .replace(/^<\s*/, "")
    .replace(/\s*>$/, "")
    .trim()
    .toLowerCase();
  if (!address || address.length > DSN_PARSE_LIMITS.maxAddressLength) return null;
  // No control character: a NUL in a query string fails the whole lookup.
  if (!/^[^\s@<>\u0000-\u001f\u007f]+@[^\s@<>\u0000-\u001f\u007f]+$/.test(address)) return null;
  return address;
}

function statusCode(value: string | null): string | null {
  return /^\s*([245]\.\d{1,3}\.\d{1,3})(?:\s|$|\()/.exec(value ?? "")?.[1] ?? null;
}

/** The per-recipient blocks of a delivery-status part: every block that names an action or a recipient. */
function parseDeliveryStatusFields(text: string): DsnRecipient[] {
  const recipients: DsnRecipient[] = [];
  for (const block of text.split(/\r?\n[ \t]*\r?\n/)) {
    const fields = parseHeaderFields(block, true);
    const action = fieldValue(fields, "action");
    const finalRecipient = fieldValue(fields, "final-recipient");
    if (!action && !finalRecipient) continue;
    recipients.push({
      finalRecipient: recipientAddress(finalRecipient),
      originalRecipient: recipientAddress(fieldValue(fields, "original-recipient")),
      action: action?.trim().toLowerCase() || null,
      status: statusCode(fieldValue(fields, "status")),
    });
    if (recipients.length >= DSN_PARSE_LIMITS.maxRecipients) break;
  }
  return recipients;
}

/**
 * The first `<id>` in a Message-ID value, or the bare value when it carries no
 * brackets. A message id is printable ASCII (RFC 5322); anything else, a NUL
 * that would fail the lookup included, is no id.
 */
function messageIdFrom(value: string | null): string | null {
  if (!value) return null;
  const bracketed = /<[^<>\s]+>/.exec(value)?.[0];
  const id = bracketed ?? value.trim();
  if (!/^<?[\x21-\x3b\x3d\x3f-\x7e]+>?$/.test(id) || id.length > DSN_PARSE_LIMITS.maxMessageIdLength || !id.includes("@")) return null;
  return id;
}

/**
 * The delivery status notification `raw` holds, or null when it is not one: a
 * top-level type other than `multipart/report; report-type=delivery-status`,
 * no boundary, or no delivery-status part. Never throws.
 */
export function parseDeliveryStatusNotification(raw: Buffer | string): DeliveryStatusNotification | null {
  const text = typeof raw === "string" ? raw : raw.toString("latin1");
  const top = splitEntity(text);
  const topContentType = fieldValue(top.fields, "content-type");
  if (!isDeliveryStatusReportContentType(topContentType)) return null;
  const boundary = parseContentType(topContentType).params.get("boundary");
  if (!boundary) return null;

  let recipients: DsnRecipient[] | null = null;
  let originalMessageId: string | null = null;
  let reportedMessageId: string | null = null;
  for (const { text: partText, complete } of splitMultipart(top.body, boundary)) {
    const part = splitEntity(partText, complete);
    const partType = parseContentType(fieldValue(part.fields, "content-type")).mediaType;
    if (DELIVERY_STATUS_PART_TYPES.has(partType) && recipients === null) {
      const statusText = decodePartBody(part.fields, part.body);
      recipients = parseDeliveryStatusFields(statusText);
      // The per-message fields are the part's first block, read only when a
      // blank line or the part's delimiter ended it, so a cut id is not read.
      const blocks = statusText.split(/\r?\n[ \t]*\r?\n/);
      if (blocks.length > 1 || complete) {
        const perMessage = parseHeaderFields(blocks[0] ?? "", true);
        reportedMessageId = messageIdFrom(fieldValue(perMessage, "x-original-message-id"));
      }
    } else if (RETURNED_HEADERS_PART_TYPES.has(partType) && originalMessageId === null) {
      const returned = splitEntity(decodePartBody(part.fields, part.body), complete);
      originalMessageId = messageIdFrom(fieldValue(returned.fields, "message-id"));
    }
  }
  if (recipients === null) return null;
  return { recipients, originalMessageId: originalMessageId ?? reportedMessageId };
}

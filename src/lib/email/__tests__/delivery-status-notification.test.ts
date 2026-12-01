import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  DSN_PARSE_LIMITS,
  isDeliveryStatusReportContentType,
  isDeliveryStatusReportHeaders,
  parseDeliveryStatusNotification,
} from "../delivery-status-notification";

/**
 * #5517: the bounce parser on sample delivery status notifications in the
 * shapes Postfix, Exim, Exchange Online and sendmail write them, with
 * documentation-only addresses (`example.com`, `example.net`, `example.org`)
 * and made-up ids in place of anything real. Each sample is a raw message as
 * a mailbox returns it, kept as `.txt` because the file-size gate classifies
 * every extension under `src/`.
 */
function sample(name: string): string {
  return readFileSync(new URL(`./fixtures/bounces/${name}`, import.meta.url), "latin1");
}

describe("parseDeliveryStatusNotification on each server's bounce", () => {
  it.each([
    {
      name: "postfix-permanent.txt",
      recipient: { finalRecipient: "member@example.com", originalRecipient: "member@example.com", action: "failed", status: "5.1.1" },
      messageId: "<0f6b2a1c-postfix-sample@club.example.org>",
    },
    {
      // Exim returns only the headers, with the Message-ID folded onto a second line.
      name: "exim-permanent.txt",
      recipient: { finalRecipient: "member@example.com", originalRecipient: null, action: "failed", status: "5.0.0" },
      messageId: "<7d1e33aa-exim-sample@club.example.org>",
    },
    {
      // A quoted report-type, a nested alternative part first, and a five-character status.
      name: "exchange-permanent.txt",
      recipient: { finalRecipient: "someone@example.net", originalRecipient: "someone@example.net", action: "failed", status: "5.1.10" },
      messageId: "<3b9f7c2e-exchange-sample@club.example.org>",
    },
    {
      // A failure after the retry period ran out carries a temporary status.
      name: "sendmail-expired.txt",
      recipient: { finalRecipient: "member@example.com", originalRecipient: null, action: "failed", status: "4.4.7" },
      messageId: "<5c2d0e91-sendmail-sample@club.example.org>",
    },
    {
      name: "base64-parts.txt",
      recipient: { finalRecipient: "member@example.com", originalRecipient: null, action: "failed", status: "5.2.2" },
      messageId: "<e1f2a3b4-base64-sample@club.example.org>",
    },
    {
      // No blank line ends any part: each runs straight into the next delimiter,
      // whose line break belongs to the delimiter (RFC 2046), and the returned
      // headers' last line is the Message-ID.
      name: "headers-end-at-boundary.txt",
      recipient: { finalRecipient: "member@example.com", originalRecipient: null, action: "failed", status: "5.1.1" },
      messageId: "<a4c81d07-closed-at-boundary-sample@club.example.org>",
    },
    {
      // The closing delimiter carries text after it on its line, which RFC 2046
      // (5.1.1) still counts as the delimiter, and an epilogue follows that looks
      // like another recipient: it is outside the report and never read.
      name: "close-delimiter-trailing-text.txt",
      recipient: { finalRecipient: "member@example.com", originalRecipient: null, action: "failed", status: "5.1.1" },
      messageId: "<6d3e9b10-epilogue-sample@club.example.org>",
    },
  ])("reads the recipient, the outcome and the returned Message-ID from $name", ({ name, recipient, messageId }) => {
    expect(parseDeliveryStatusNotification(sample(name))).toEqual({
      recipients: [recipient],
      originalMessageId: messageId,
    });
  });

  it("reads CRLF line endings, as a mail server writes them, the same as LF", () => {
    const crlf = sample("postfix-permanent.txt").replace(/\n/g, "\r\n");
    expect(parseDeliveryStatusNotification(crlf)).toEqual(
      parseDeliveryStatusNotification(sample("postfix-permanent.txt")),
    );
  });

  it("reports a delay warning as the delay it is, not a failure", () => {
    expect(parseDeliveryStatusNotification(sample("postfix-delayed.txt"))?.recipients).toEqual([
      { finalRecipient: "member@example.com", originalRecipient: null, action: "delayed", status: "4.4.1" },
    ]);
  });

  it("yields no Message-ID when the report returns neither the message nor its headers", () => {
    expect(parseDeliveryStatusNotification(sample("no-returned-message.txt"))).toEqual({
      recipients: [{ finalRecipient: "member@example.com", originalRecipient: null, action: "failed", status: "5.1.1" }],
      originalMessageId: null,
    });
  });
});

/**
 * #5518: the shapes Google Workspace or Gmail and Microsoft 365 or Outlook.com
 * write their reports in. Made up in those shapes (the report part order, the
 * fields each provider adds, the returned part's type), with documentation
 * addresses and ids: no real message is kept here.
 */
describe("parseDeliveryStatusNotification on Google and Microsoft mailbox bounces", () => {
  it.each([
    {
      // Google: the human part is a related/alternative pair, and the
      // delivery-status part names the original in X-Original-Message-ID too.
      name: "gmail-permanent.txt",
      recipient: { finalRecipient: "member@example.com", originalRecipient: null, action: "failed", status: "5.1.1" },
      messageId: "<9c41e6b2-gmail-sample@club.example.org>",
    },
    {
      // Outlook.com and Microsoft 365: the Exchange form, returning only the headers.
      name: "outlook-com-permanent.txt",
      recipient: { finalRecipient: "member@example.com", originalRecipient: "member@example.com", action: "failed", status: "5.2.2" },
      messageId: "<4e8d2a10-outlook-sample@club.example.org>",
    },
  ])("reads the recipient, the outcome and the Message-ID from $name", ({ name, recipient, messageId }) => {
    expect(parseDeliveryStatusNotification(sample(name))).toEqual({ recipients: [recipient], originalMessageId: messageId });
  });

  it("names the original from Google's X-Original-Message-ID when the read stopped before the returned message", () => {
    expect(parseDeliveryStatusNotification(sample("gmail-returned-message-cut-off.txt"))?.originalMessageId).toBe(
      "<9c41e6b2-gmail-sample@club.example.org>",
    );
  });

  it("prefers the returned message's own Message-ID over the X-Original-Message-ID field", () => {
    const raw = sample("gmail-permanent.txt").replace(
      "X-Original-Message-ID: <9c41e6b2-gmail-sample@club.example.org>",
      "X-Original-Message-ID: <other-id@club.example.org>",
    );
    expect(parseDeliveryStatusNotification(raw)?.originalMessageId).toBe("<9c41e6b2-gmail-sample@club.example.org>");
  });

  it("does not read an X-Original-Message-ID the read cut off part-way", () => {
    const full = sample("gmail-returned-message-cut-off.txt");
    const cut = full.slice(0, full.indexOf("X-Original-Message-ID: <9c41e6b2") + "X-Original-Message-ID: <9c41e6b2-gm".length);
    expect(parseDeliveryStatusNotification(cut)?.originalMessageId ?? null).toBeNull();
  });

  it("reads X-Original-Message-ID only from the per-message fields, not a recipient's", () => {
    const raw = sample("no-returned-message.txt").replace(
      /Final-Recipient:/,
      "X-Original-Message-ID: <recipient-block-id@club.example.org>\nFinal-Recipient:",
    );
    expect(parseDeliveryStatusNotification(raw)?.originalMessageId).toBeNull();
  });
});

describe("parseDeliveryStatusNotification on mail that is not a bounce, or is broken", () => {
  it("is null for an auto-reply, whatever bounce-like words its text carries", () => {
    expect(parseDeliveryStatusNotification(sample("auto-reply.txt"))).toBeNull();
  });

  it.each([
    ["no content type", "From: a@example.com\r\nSubject: hi\r\n\r\nbody"],
    ["a report of another kind", 'Content-Type: multipart/report; report-type=disposition-notification; boundary="b"\r\n\r\n--b\r\nContent-Type: message/delivery-status\r\n\r\nFinal-Recipient: rfc822; a@example.com\r\nAction: failed\r\nStatus: 5.1.1\r\n--b--'],
    ["no boundary", "Content-Type: multipart/report; report-type=delivery-status\r\n\r\nFinal-Recipient: rfc822; a@example.com\r\nAction: failed"],
    ["no delivery-status part", 'Content-Type: multipart/report; report-type=delivery-status; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nAction: failed\r\n--b--'],
    ["only binary noise", "\u0000ÿ\u0001garbage\r\n\r\n\u0000"],
    ["an empty message", ""],
  ])("is null for %s", (_label, raw) => {
    expect(parseDeliveryStatusNotification(raw)).toBeNull();
  });

  it("drops a recipient field that is not an address and a status that is not a code", () => {
    const raw = [
      'Content-Type: multipart/report; report-type=delivery-status; boundary="b"',
      "",
      "--b",
      "Content-Type: message/delivery-status",
      "",
      "Reporting-MTA: dns; mail.example.org",
      "",
      "Final-Recipient: rfc822; not an address",
      "Action: failed",
      "Status: five",
      "--b",
      "Content-Type: text/rfc822-headers",
      "",
      "Message-ID: no id here",
      "--b--",
    ].join("\r\n");
    expect(parseDeliveryStatusNotification(raw)).toEqual({
      recipients: [{ finalRecipient: null, originalRecipient: null, action: "failed", status: null }],
      originalMessageId: null,
    });
  });

  it("refuses an id or address carrying a control character, which would fail the email lookup itself", () => {
    // Both parts end as a mail server writes them, with a blank line, so the
    // header lines are read in full and it is the character check that refuses.
    const report = (recipient: string, messageId: string) =>
      [
        'Content-Type: multipart/report; report-type=delivery-status; boundary="b"',
        "",
        "--b",
        "Content-Type: message/delivery-status",
        "",
        `Final-Recipient: rfc822; ${recipient}`,
        "Action: failed",
        "Status: 5.1.1",
        "",
        "--b",
        "Content-Type: text/rfc822-headers",
        "",
        `Message-ID: ${messageId}`,
        "Subject: Your booking",
        "",
        "--b--",
        "",
      ].join("\r\n");
    expect(parseDeliveryStatusNotification(report("member@example.com", "<ab@club.example.org>"))).toEqual({
      recipients: [{ finalRecipient: "member@example.com", originalRecipient: null, action: "failed", status: "5.1.1" }],
      originalMessageId: "<ab@club.example.org>",
    });
    expect(parseDeliveryStatusNotification(report("mem\u0000ber@example.com", "<a\u0000b@club.example.org>"))).toEqual({
      recipients: [{ finalRecipient: null, originalRecipient: null, action: "failed", status: "5.1.1" }],
      originalMessageId: null,
    });
    // A bare id, without brackets, is held to the same characters.
    expect(parseDeliveryStatusNotification(report("member@example.com", "a\u0007b@club.example.org"))?.originalMessageId).toBeNull();
  });

  it("keeps what a message cut short still holds, and never a partial last header line", () => {
    const full = sample("postfix-permanent.txt");
    const cutInsideMessageId = full.slice(0, full.indexOf("<0f6b2a1c-postfix-sample") + 10);
    expect(parseDeliveryStatusNotification(cutInsideMessageId)).toEqual({
      recipients: [{ finalRecipient: "member@example.com", originalRecipient: "member@example.com", action: "failed", status: "5.1.1" }],
      originalMessageId: null,
    });
    const cutAfterMessageId = full.slice(0, full.indexOf("Date: Fri, 27 Nov 2026 20:12:43"));
    expect(parseDeliveryStatusNotification(cutAfterMessageId)?.originalMessageId).toBe(
      "<0f6b2a1c-postfix-sample@club.example.org>",
    );
  });

  it("keeps a returned header that ends right at the next delimiter, with no blank line after it", () => {
    const raw = [
      'Content-Type: multipart/report; report-type=delivery-status; boundary="B"',
      "",
      "--B",
      "Content-Type: message/delivery-status",
      "",
      "Reporting-MTA: dns; mx.example.net",
      "",
      "Final-Recipient: rfc822; member@example.com",
      "Action: failed",
      "Status: 5.1.1",
      "",
      "--B",
      "Content-Type: text/rfc822-headers",
      "",
      "From: club@example.org",
      "Message-ID: <closed-part@club.example.org>",
      "--B--",
      "",
    ].join("\r\n");
    expect(parseDeliveryStatusNotification(raw)?.originalMessageId).toBe("<closed-part@club.example.org>");
    // The same part with no closing delimiter may be cut short, so its last line still is not trusted.
    const cut = raw.slice(0, raw.indexOf("--B--") - 2);
    expect(parseDeliveryStatusNotification(cut)?.originalMessageId).toBeNull();
  });

  it("reads no more parts than its limit, so a report part after them is not reached", () => {
    const withFillerParts = (count: number) =>
      [
        'Content-Type: multipart/report; report-type=delivery-status; boundary="b"',
        "",
        ...Array.from({ length: count }, (_, i) => ["--b", "Content-Type: text/plain", "", `filler ${i}`]).flat(),
        "--b",
        "Content-Type: message/delivery-status",
        "",
        "Final-Recipient: rfc822; member@example.com",
        "Action: failed",
        "Status: 5.1.1",
        "--b--",
      ].join("\r\n");
    // The report part is the last one inside the limit, then the first one past it.
    expect(parseDeliveryStatusNotification(withFillerParts(DSN_PARSE_LIMITS.maxParts - 1))?.recipients).toHaveLength(1);
    expect(parseDeliveryStatusNotification(withFillerParts(DSN_PARSE_LIMITS.maxParts))).toBeNull();
  });

  it("reads no more recipients than its limit, however many a report lists", () => {
    const blocks = Array.from(
      { length: DSN_PARSE_LIMITS.maxRecipients + 5 },
      (_, i) => `Final-Recipient: rfc822; r${i}@example.com\r\nAction: failed\r\nStatus: 5.1.1`,
    );
    const raw = [
      'Content-Type: multipart/report; report-type=delivery-status; boundary="b"',
      "",
      "--b",
      "Content-Type: message/delivery-status",
      "",
      blocks.join("\r\n\r\n"),
      "--b--",
    ].join("\r\n");
    expect(parseDeliveryStatusNotification(raw)?.recipients).toHaveLength(DSN_PARSE_LIMITS.maxRecipients);
  });
});

describe("isDeliveryStatusReportContentType", () => {
  it.each([
    ['multipart/report; report-type=delivery-status; boundary="x"', true],
    ['Multipart/Report; boundary="x"; Report-Type="Delivery-Status"', true],
    ["multipart/report; report-type=disposition-notification", false],
    ["multipart/mixed; report-type=delivery-status", false],
    ["text/plain", false],
    [null, false],
  ])("%s is %s", (value, expected) => {
    expect(isDeliveryStatusReportContentType(value)).toBe(expected);
  });
});

describe("isDeliveryStatusReportHeaders", () => {
  it("tells a bounce's header block from another message's, folded content type included", () => {
    const headersOf = (name: string) => sample(name).split(/\n\n/)[0] + "\n\n";
    expect(isDeliveryStatusReportHeaders(headersOf("postfix-permanent.txt"))).toBe(true);
    expect(isDeliveryStatusReportHeaders(Buffer.from(headersOf("exchange-permanent.txt"), "latin1"))).toBe(true);
    expect(isDeliveryStatusReportHeaders(headersOf("auto-reply.txt"))).toBe(false);
    expect(isDeliveryStatusReportHeaders("")).toBe(false);
  });
});

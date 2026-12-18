import { describe, expect, it, vi } from "vitest";

// None of the three checks reads the database; two of the modules only import
// the client.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { sanitizeAuditArchiveText } from "@/lib/audit";
import { validateBookingMessageContent } from "@/lib/booking-message-definitions";
import { validateEmailTemplateContent } from "@/lib/email-message-renderer";
import { linearReadBudgetMs, realElapsedMs } from "@/lib/__tests__/helpers/clock";

// "Does this text hold an HTML tag", as each of the three places that ask it
// defined it before they shared one helper. These are the reference.
function byBookingMessagePattern(value: string): boolean {
  return /<\/?[a-z][\s\S]*>/i.test(value);
}

function byEmailTemplatePattern(value: string): boolean {
  return /<\/?[a-z][^>]*>/i.test(value);
}

function isLongHtmlByHand(value: string): boolean {
  if (value.length <= 500) return false;
  const opener = /<\/?[a-z]/i.exec(value);
  return opener !== null && value.lastIndexOf(">") > opener.index;
}

// What each place answers today, read through its public entry point.
function bookingMessageRefusesAsHtml(value: string): boolean {
  const result = validateBookingMessageContent(value);
  return !result.ok && result.errors.includes("Message body must be plain text only.");
}

function emailTemplateRefusesAsHtml(value: string): boolean {
  return validateEmailTemplateContent({
    templateName: "booking-confirmed",
    subject: "Booking confirmed",
    bodyText: value,
  }).issues.some((issue) => issue.code === "raw_html" && issue.field === "bodyText");
}

function auditRedactsAsLongHtml(value: string): boolean {
  return sanitizeAuditArchiveText(value) === "[REDACTED_LONG_HTML]";
}

// Padding that takes a value past the audit check's 500 characters without
// opening or closing a tag, on either side.
const PADDING = ". ".repeat(300);

const ROWS: [string, boolean][] = [
  ["Hi {{bookerFirstName}}, pay {{amountDue}} by Friday.", false],
  ["", false],
  // Tags with and without attributes, in either case, opening and closing.
  ["Read the <b>hut rules</b>", true],
  ['<a href="https://example.org">the club site</a>', true],
  ["<BR>", true],
  ["<Strong>Hello</sTRONG>", true],
  ["</p>", true],
  ["<br/>", true],
  ['<p\nclass="note">', true],
  ["<b\n\n>", true],
  ["a<b and c>d", true],
  ["<<b>", true],
  // `<` that opens no tag.
  ["</", false],
  ["</>", false],
  ["<1>", false],
  ["< b>", false],
  ["<\n b>", false],
  ["Bunks <3, and 5 > 4", false],
  // Not letters from A to Z, though ignoring case can fold them to one: the
  // Kelvin sign and the long s.
  ["<K>", false],
  ["<ſ>", false],
  // A tag start that nothing closes, and a `>` only before the first start.
  ["<b", false],
  ["</b", false],
  ["> then <b", false],
  ["a > b, then </p", false],
  ["</ b> then <i", false],
];

describe("the three checks that ask whether text holds an HTML tag", () => {
  it.each(ROWS)("read %j as %j", (value, hasHtmlTag) => {
    expect(byBookingMessagePattern(value)).toBe(hasHtmlTag);
    expect(byEmailTemplatePattern(value)).toBe(hasHtmlTag);
    expect(bookingMessageRefusesAsHtml(value)).toBe(hasHtmlTag);
    expect(emailTemplateRefusesAsHtml(value)).toBe(hasHtmlTag);

    // The audit log asks only of a value over 500 characters.
    expect(auditRedactsAsLongHtml(value)).toBe(false);
    for (const long of [`${value}${PADDING}`, `${PADDING}${value}`]) {
      expect(isLongHtmlByHand(long)).toBe(hasHtmlTag);
      expect(auditRedactsAsLongHtml(long)).toBe(hasHtmlTag);
    }
  });

  it("treat a value as long HTML only past 500 characters", () => {
    const at = (length: number) => `<b>${"x".repeat(length - 3)}`;
    expect(auditRedactsAsLongHtml(at(500))).toBe(false);
    expect(auditRedactsAsLongHtml(at(501))).toBe(true);
    expect(isLongHtmlByHand(at(500))).toBe(false);
    expect(isLongHtmlByHand(at(501))).toBe(true);
  });

  it("agree with their old forms on every short string of tag characters", () => {
    const alphabet = ["<", "/", ">", "a", "Z", "1", "\n", " "];
    const disagreements: string[] = [];
    let values = [""];
    for (let length = 1; length <= 5; length += 1) {
      values = values.flatMap((prefix) => alphabet.map((char) => prefix + char));
      for (const value of values) {
        const long = `${PADDING}${value}${PADDING}`;
        const expected = byBookingMessagePattern(value);
        if (
          byEmailTemplatePattern(value) !== expected ||
          bookingMessageRefusesAsHtml(value) !== expected ||
          emailTemplateRefusesAsHtml(value) !== expected ||
          isLongHtmlByHand(long) !== expected ||
          auditRedactsAsLongHtml(long) !== expected
        ) {
          disagreements.push(value);
        }
      }
    }
    expect(disagreements).toEqual([]);
  });
});

describe("the booking message check on a long message", () => {
  // The pattern this check used read to the end of the message from every
  // `<a`: about 50 ms at 20,000 characters and 1,240 ms at 100,000. At 20,000
  // that is only 2.5 times the budget, which a faster machine could close, so
  // the run is 100,000. Nothing stops the check at 4,000 characters: the
  // length error is added and the tag check still reads the whole message.
  it("reads a run of unclosed tag starts in time linear in its length", () => {
    const run = "<a".repeat(50_000);
    const startedAt = process.hrtime.bigint();
    const result = validateBookingMessageContent(run);
    const elapsed = realElapsedMs(startedAt);
    expect(result).toEqual({
      ok: false,
      errors: ["Message body must be 4000 characters or fewer."],
    });
    expect(elapsed).toBeLessThan(linearReadBudgetMs(run.length));
  });
});

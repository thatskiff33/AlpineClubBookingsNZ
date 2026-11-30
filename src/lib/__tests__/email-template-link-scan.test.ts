import { describe, expect, it, vi } from "vitest";

// Validation reads no database; the renderer module only imports the client.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { realElapsedMs } from "@/lib/__tests__/helpers/clock";
import { validateEmailTemplateContent } from "@/lib/email-message-renderer";

// The template editor's link checks (#5598): which links a saved body is
// refused for, and that reading a long body costs time in step with its length.

function unsafeLinksIn(bodyText: string): string[] {
  return validateEmailTemplateContent({
    templateName: "booking-confirmed",
    subject: "Booking confirmed",
    bodyText,
  }).unsafeLinks;
}

describe("template link findings", () => {
  it.each([
    ["Book at https://example.org/bookings today.", []],
    ["Questions? Write to mailto:office@example.org", []],
    ["Open {{bookingUrl}} or https://example.org/help;", []],
    ["Find us at www.example.org", ["www.example.org"]],
    ["Click javascript:alert(1) now", ["javascript:alert(1)"]],
    ["See data:text/html,hi", ["data:text/html,hi"]],
    ["Download ftp://files.example.org/form.pdf.", ["ftp://files.example.org/form.pdf"]],
    ["Broken https://exa mple", []],
    ["Broken https://[bad", ["https://[bad"]],
    ["Glued notes.ftp://example.org", ["notes.ftp://example.org"]],
    // The link is read from the first letter of its run, so a leading digit or
    // `+.-` neither hides it nor joins it.
    ["Item 1ftp://example.org", ["ftp://example.org"]],
    ["Item -2.ftp://example.org", ["ftp://example.org"]],
    ["Item 1.https://example.org", []],
  ])("reads %j as %j", (bodyText, expected) => {
    expect(unsafeLinksIn(bodyText)).toEqual(expected);
  });
});

describe("template link checks on a long body", () => {
  // Every body here is one 20,000-character run with no link in it. A scan
  // that restarts from each letter takes time in the square of the length
  // (about 160 ms per body when it did); one pass takes well under a
  // millisecond. The bound, a microsecond per character, is generous on
  // purpose: it separates linear from quadratic, not fast from slow.
  const length = 20_000;
  const bodies = [
    "a".repeat(length),
    "A".repeat(length),
    "a1".repeat(length / 2),
    "a.b-c+".repeat(length / 5).slice(0, length),
  ];

  it("reads each in time linear in its length", () => {
    const startedAt = process.hrtime.bigint();
    for (const bodyText of bodies) {
      const validation = validateEmailTemplateContent({
        templateName: "password-reset",
        subject: bodyText,
        bodyText: `${bodyText} {{resetUrl}}`,
      });
      expect(validation.unsafeLinks).toEqual([]);
      expect(validation.tokenLinksNotAlone).toEqual([]);
    }
    const totalLength = bodies.length * length * 2;
    expect(realElapsedMs(startedAt)).toBeLessThan(totalLength / 1_000);
  });
});

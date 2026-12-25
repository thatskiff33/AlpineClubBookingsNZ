import { describe, expect, it } from "vitest";
import {
  adminEmailDeliveryFailedTemplate,
  adminEmailInterruptedTemplate,
  adminEmailWithheldTemplate,
  websiteContactTemplate,
} from "@/lib/email-templates/admin-ops";

const HTML_SPECIALS = `<probe&"'value>`;
const ESCAPED_HTML_SPECIALS = "&lt;probe&amp;&quot;&#39;value&gt;";

describe("admin operations email rendering", () => {
  it.each([
    [
      "website contact",
      websiteContactTemplate({
        name: HTML_SPECIALS,
        email: "contact@example.org",
        message: HTML_SPECIALS,
      }),
    ],
    [
      "permanent delivery failure",
      adminEmailDeliveryFailedTemplate({
        recipient: HTML_SPECIALS,
        templateName: HTML_SPECIALS,
        attemptCount: 3,
      }),
    ],
    [
      "interrupted email",
      adminEmailInterruptedTemplate({
        recipient: HTML_SPECIALS,
        templateName: HTML_SPECIALS,
        stranded: "unconfirmed",
      }),
    ],
    [
      "fail-closed withhold",
      adminEmailWithheldTemplate({
        emailName: HTML_SPECIALS,
        templateName: HTML_SPECIALS,
        bookingId: HTML_SPECIALS,
        nextStep: "by-hand",
      }),
    ],
  ])("wraps the %s body in the standard club layout", (_name, html) => {
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("Online Booking System");
  });

  it("escapes the recipient and template identifier in a delivery-failure alert", () => {
    const html = adminEmailDeliveryFailedTemplate({
      recipient: HTML_SPECIALS,
      templateName: HTML_SPECIALS,
      attemptCount: 3,
    });

    expect(html).not.toContain(HTML_SPECIALS);
    expect(html.match(new RegExp(ESCAPED_HTML_SPECIALS, "g"))).toHaveLength(2);
  });

  it("escapes the recipient and template identifier in an interrupted-email alert", () => {
    const html = adminEmailInterruptedTemplate({
      recipient: HTML_SPECIALS,
      templateName: HTML_SPECIALS,
      stranded: "unconfirmed",
    });

    expect(html).not.toContain(HTML_SPECIALS);
    expect(html.match(new RegExp(ESCAPED_HTML_SPECIALS, "g"))).toHaveLength(2);
  });

  it("escapes the email name, template and booking identifiers in a fail-closed withhold alert", () => {
    const html = adminEmailWithheldTemplate({
      emailName: HTML_SPECIALS,
      templateName: HTML_SPECIALS,
      bookingId: HTML_SPECIALS,
      nextStep: "by-hand",
    });

    expect(html).not.toContain(HTML_SPECIALS);
    expect(html.match(new RegExp(ESCAPED_HTML_SPECIALS, "g"))).toHaveLength(3);
  });
});

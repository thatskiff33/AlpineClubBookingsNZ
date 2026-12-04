import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

// #5717: the booking-confirmed email's add-to-calendar row is three icon links
// with no link text, so the text/plain part derived from its HTML used to run
// the three addresses together. Each path that renders the row (the built-in
// body, and a saved override's {{ical}} in plain and rich form) must give a
// plain part with each link on its own labelled line, the HTML part unchanged.

const {
  sendEmailMock,
  findUniqueMock,
  loadLodgeSettingsMock,
  loadAppliedCreditMock,
  resolveBookingEmailLinkMock,
} = vi.hoisted(() => ({
  sendEmailMock: vi.fn().mockResolvedValue({ status: "sent" }),
  findUniqueMock: vi.fn(),
  loadLodgeSettingsMock: vi.fn(),
  loadAppliedCreditMock: vi.fn(),
  resolveBookingEmailLinkMock: vi.fn(),
}));

vi.mock("@/lib/email/core", () => ({ sendEmail: sendEmailMock }));

vi.mock("@/lib/prisma", () => ({
  prisma: { emailTemplateOverride: { findUnique: findUniqueMock } },
}));

vi.mock("@/lib/booking-confirmation-credit", () => ({
  loadBookingAppliedCredit: loadAppliedCreditMock,
}));

vi.mock("@/lib/booking-email-authority", () => ({
  resolveBookingEmailLink: resolveBookingEmailLinkMock,
}));

vi.mock("@/lib/email-message-settings", () => ({
  EMAIL_DEFAULT_LODGE_NAME: "Example Club Lodge",
  EMAIL_DEFAULT_FROM_NAME: "Example Club - Online Booking System",
  loadEmailMessageSettingsForLodge: loadLodgeSettingsMock,
  loadEmailMessageSettings: loadLodgeSettingsMock,
  applyEmailMessageSettingsToHtml: vi.fn((html: string) => html),
  applyEmailMessageSettingsToSubject: vi.fn((subject: string) => subject),
  buildEmailTemplateGlobalData: vi.fn(() => ({})),
}));

import {
  bookingAddToCalendarBlock,
  bookingAddToCalendarHtmlRow,
  bookingCalendarLinks,
} from "@/lib/calendar-links";
import { htmlToPlainText } from "@/lib/email-text";
import { prepareEmailMessage } from "@/lib/email-message-renderer";
import { sendBookingConfirmedEmail } from "@/lib/email/booking";
import { emailPlainTextFromHtml } from "@/lib/email/plain-text";
import { escapeHtml } from "@/lib/email-templates/escape";
import { escapeRegExp } from "@/lib/escape-regexp";

const BOOKING_ID = "bk_plain_text";
const CHECK_IN = new Date("2026-08-15");
const CHECK_OUT = new Date("2026-08-17");

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("AUTH_SECRET", "plain-text-calendar-secret");
  vi.stubEnv("NEXTAUTH_URL", "https://bookings.example.org");
  loadLodgeSettingsMock.mockResolvedValue({
    lodgeName: "Example Club Lodge",
    lodgeTravelNote: "Take the Bruce Road.",
    doorCode: null,
  });
  loadAppliedCreditMock.mockResolvedValue({
    amountCents: 0,
    settlementMethod: "card",
  });
  resolveBookingEmailLinkMock.mockResolvedValue({
    authority: "authorized",
    bookingUrl: `https://bookings.example.org/bookings/${BOOKING_ID}`,
  });
  findUniqueMock.mockResolvedValue(null);
});

function expectedLinks() {
  return bookingCalendarLinks({
    stay: { bookingId: BOOKING_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT },
    lodgeName: "Example Club Lodge",
  });
}

/**
 * Compose the confirmation as the sender does, then prepare it (applying any
 * saved override) and derive the plain part as the send path does.
 */
async function renderBookingConfirmed(
  override: Record<string, unknown> | null,
): Promise<{ html: string; text: string }> {
  findUniqueMock.mockResolvedValue(
    override && {
      templateName: "booking-confirmed",
      subject: null,
      bodyText: null,
      bodyHtml: null,
      updatedAt: new Date(),
      updatedByMemberId: null,
      ...override,
    },
  );
  await sendBookingConfirmedEmail(
    { bookingId: BOOKING_ID, recipientMemberId: "member_plain" },
    "member@example.org",
    "Sam",
    CHECK_IN,
    CHECK_OUT,
    2,
    30000,
    CLUB_FORMAT_TEST,
    {},
  );
  expect(sendEmailMock).toHaveBeenCalledTimes(1);
  const call = sendEmailMock.mock.calls[0]?.[0];
  if (!call) throw new Error("the booking-confirmed email was not sent");
  const prepared = await prepareEmailMessage({
    templateName: call.templateName,
    subject: call.subject,
    html: call.html,
    templateData: call.templateData,
  });
  expect(prepared.bodyOverrideApplied).toBe(override !== null);
  return { html: prepared.html, text: emailPlainTextFromHtml(prepared.html) };
}

function expectCalendarLinesInPlainText({ html, text }: { html: string; text: string }) {
  const links = expectedLinks();
  const lines = text.split("\n");
  // Each link stands alone on its own labelled line, so whitespace (the line
  // break) separates it from the next.
  expect(lines).toContain("Add this stay to your calendar");
  expect(lines).toContain(`Calendar file (.ics): ${links.icsUrl}`);
  expect(lines).toContain(`Google Calendar: ${links.googleUrl}`);
  expect(lines).toContain(`Outlook.com: ${links.outlookUrl}`);
  for (const url of [links.icsUrl, links.googleUrl, links.outlookUrl]) {
    expect(text).toMatch(new RegExp(`: ${escapeRegExp(url)}(\\n|$)`));
  }
  // The HTML part still carries the icon row, its hrefs untouched.
  expect(html).toContain('alt="Google Calendar"');
  expect(html).toContain(`href="${escapeHtml(links.icsUrl)}"`);
  expect(html).not.toContain("Calendar file (.ics):");
}

describe("booking-confirmed plain-text part writes each calendar link on its own line (#5717)", () => {
  it("built-in body", async () => {
    expectCalendarLinesInPlainText(await renderBookingConfirmed(null));
  });

  it("saved plain-text override using {{ical}}", async () => {
    expectCalendarLinesInPlainText(
      await renderBookingConfirmed({
        bodyText: "Booking Confirmed\n\nHi {{firstName}}.\n\n{{ical}}\n\nSee you soon.",
      }),
    );
  });

  it("saved rich override using {{ical}}", async () => {
    expectCalendarLinesInPlainText(
      await renderBookingConfirmed({
        bodyHtml: "<h2>Booking Confirmed</h2><p>Hi {{firstName}}.</p><p>{{ical}}</p><p>See you soon.</p>",
      }),
    );
  });

  it("leaves a different email's plain part exactly as the generic conversion writes it", () => {
    const html = [
      "<h2>Tom &amp; Jerry&#39;s &quot;stay&quot;</h2>",
      "<p>Fees &lt;$50&gt; apply&nbsp;today.</p>",
      '<p><a href="https://example.org/pay?a=1&amp;b=2">Pay now</a> or',
      ' <a href="https://example.org/help">https://example.org/help</a></p>',
    ].join("");
    expect(emailPlainTextFromHtml(html)).toBe(htmlToPlainText(html));
  });

  it("writes each of two calendar rows as its own block", () => {
    const first = expectedLinks();
    const second = {
      icsUrl: "https://bookings.example.org/api/booking-calendar/bk_two?token=t&exp=1",
      googleUrl: "https://calendar.google.com/calendar/render?action=TEMPLATE&text=Two",
      outlookUrl: "https://outlook.live.com/calendar/0/deeplink/compose?rru=addevent&subject=Two",
    };
    const text = emailPlainTextFromHtml(
      `<p>First</p><p>${bookingAddToCalendarHtmlRow(first)}</p>` +
        `<p>Second</p><p>${bookingAddToCalendarHtmlRow(second)}</p>`,
    );
    expect(text).toBe(
      ["First", bookingAddToCalendarBlock(first), "Second", bookingAddToCalendarBlock(second)].join("\n"),
    );
  });

  it("leaves HTML without a calendar row to the generic conversion", () => {
    expect(
      emailPlainTextFromHtml('<p>Hello</p><p><a href="https://example.org/x">Open</a></p>'),
    ).toBe("Hello\nOpen: https://example.org/x");
  });
});

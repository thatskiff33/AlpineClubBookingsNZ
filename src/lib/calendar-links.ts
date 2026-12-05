/**
 * Add-to-calendar links for a booking's stay (fork issue #35).
 *
 * A lodge stay is an NZ date-only night range (INV-DATE-001), so every link
 * here describes an ALL-DAY calendar event — `VALUE=DATE` in the .ics,
 * `YYYYMMDD/YYYYMMDD` in the Google URL, `allday=true` in the Outlook URL —
 * never a datetime, which would re-import the host-timezone ambiguity the
 * Club Time work removes. The event spans check-in through the checkout day
 * inclusive (the guest is at the lodge until the midday-NZ stay boundary), and
 * every all-day end below is EXCLUSIVE per its format, so each end date is
 * checkout + 1 day.
 *
 * The .ics download URL must work from an email with no signed-in session, so
 * it carries an HMAC under the app auth secret — the same sessionless-
 * credential pattern as lodge-display pairing, including that pattern's
 * signed expiry: the `exp` epoch-seconds value is part of the signed message,
 * so it cannot be extended by tampering, and a forwarded confirmation stops
 * resolving the booking once the link ages out. The token grants exactly one
 * thing while it lives: reading one booking's stay dates and lodge name as a
 * calendar file.
 *
 * The booking id is the LAST field of the signed message on purpose: no
 * crafted id or expiry can re-partition the string, so a token minted for one
 * booking can never verify for another.
 */
import { createHmac, timingSafeEqual } from "crypto";
import type { BookingStatus } from "@prisma/client";
import { getAppBaseUrl, sanitizeEmailHref } from "@/lib/app-url";
import { escapeHtml } from "@/lib/email-templates/escape";
import { escapeRegExp } from "@/lib/escape-regexp";
import { buildBookingCalendarLink } from "@/lib/email-token-links";
import { emailPalette } from "@/lib/email-theme";
import {
  addDaysDateOnly,
  formatDateOnly,
  formatDateOnlyForTimeZone,
} from "@/lib/date-only";
import { requireAuthSecret } from "@/lib/runtime-config";

export interface BookingCalendarStay {
  bookingId: string;
  /** Date-only values (UTC-midnight instants from a `@db.Date` column). */
  checkIn: Date;
  checkOut: Date;
}

export interface BookingCalendarLinks {
  icsUrl: string;
  googleUrl: string;
  outlookUrl: string;
}

/**
 * How long past CHECKOUT the .ics download link stays valid. Long enough to
 * re-download after a post-stay date correction; short enough that a forwarded
 * or logged confirmation email does not read the booking forever.
 */
const DOWNLOAD_LINK_LIFETIME_AFTER_CHECKOUT_DAYS = 60;

const MISSING_SECRET_ERROR =
  "AUTH_SECRET or NEXTAUTH_SECRET is required for booking calendar links";

/** Epoch-seconds expiry minted for a stay's download link. */
export function bookingCalendarLinkExpiry(stay: BookingCalendarStay): number {
  const expiresAt = addDaysDateOnly(
    stay.checkOut,
    DOWNLOAD_LINK_LIFETIME_AFTER_CHECKOUT_DAYS,
  );
  return Math.floor(expiresAt.getTime() / 1000);
}

export function bookingCalendarToken(
  bookingId: string,
  expiresAtSeconds: number,
): string {
  return createHmac("sha256", requireAuthSecret(MISSING_SECRET_ERROR))
    .update(`booking-calendar:${expiresAtSeconds}:${bookingId}`)
    .digest("base64url");
}

export function verifyBookingCalendarToken(params: {
  bookingId: string;
  expiresAtSeconds: number;
  token: string;
  /** The verification instant; callers pass `new Date()`. */
  now: Date;
}): boolean {
  if (
    !Number.isInteger(params.expiresAtSeconds) ||
    params.now.getTime() >= params.expiresAtSeconds * 1000
  ) {
    return false;
  }
  const expected = Buffer.from(
    bookingCalendarToken(params.bookingId, params.expiresAtSeconds),
  );
  const provided = Buffer.from(params.token);
  return (
    expected.length === provided.length && timingSafeEqual(expected, provided)
  );
}

/** `yyyy-MM-dd` → `yyyyMMdd` (the iCal / Google compact date form). */
function compactDate(dateOnly: string): string {
  return dateOnly.replaceAll("-", "");
}

interface StayDates {
  /** Check-in day, `yyyy-MM-dd`. */
  startIso: string;
  /** Day AFTER checkout (all-day ends are exclusive), `yyyy-MM-dd`. */
  endExclusiveIso: string;
}

function stayDates(checkIn: Date, checkOut: Date): StayDates {
  return {
    startIso: formatDateOnly(checkIn),
    endExclusiveIso: formatDateOnly(addDaysDateOnly(checkOut, 1)),
  };
}

/**
 * RFC 5545 TEXT escaping: backslash, semicolon, comma, and line breaks in any
 * form — CRLF, bare LF, or bare CR — become the literal `\n` sequence.
 */
function escapeIcsText(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,")
    .replaceAll(/\r\n|[\r\n]/g, "\\n");
}

/**
 * RFC 5545 content lines fold at 75 OCTETS, so the budget is counted in UTF-8
 * bytes, not string length — a macron-bearing Māori lodge name costs two bytes
 * per macron and must fold EARLIER than its character count suggests, not
 * later. Iterating code points (not code units) means a fold can never split
 * a surrogate pair into two lone halves.
 */
function foldIcsLine(line: string): string {
  const parts: string[] = [];
  let current = "";
  let currentOctets = 0;
  for (const char of line) {
    const charOctets = Buffer.byteLength(char, "utf8");
    if (currentOctets + charOctets > 74 && current) {
      parts.push(current);
      current = char;
      currentOctets = charOctets;
    } else {
      current += char;
      currentOctets += charOctets;
    }
  }
  if (current) parts.push(current);
  return parts.join("\r\n ");
}

// DTSTAMP is a real UTC instant (RFC 5545 basic form). The calendar-day half
// goes through the canonical instant encoder pinned to UTC (INV-DATE-019 bans
// hand-assembled date keys in any spelling); the clock-face half is plain UTC
// time getters, which no date census restricts.
function icsTimestamp(instant: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const utcDay = compactDate(formatDateOnlyForTimeZone(instant, "UTC"));
  return `${utcDay}T${pad(instant.getUTCHours())}${pad(instant.getUTCMinutes())}${pad(instant.getUTCSeconds())}Z`;
}

// Whether each booking state still describes a stay that stands. Total over
// BookingStatus BY CONSTRUCTION (`satisfies Record<...>`), so adding an enum
// member without deciding its row here is a compile error rather than a
// silently-servable default. The confirmation email is only sent past the
// false states, so a valid emailed link only meets one after the booking was
// later cancelled or bumped. The download route serves only the true states
// (serving the rest would put a stay that no longer exists into someone's
// calendar), and the cancellation file (#5249) is built only for the false
// ones (sending it for a standing stay would remove a real entry).
export const SERVABLE_BOOKING_STATUS = {
  DRAFT: false,
  PENDING: true,
  PAYMENT_PENDING: true,
  CONFIRMED: true,
  PAID: true,
  BUMPED: false,
  CANCELLED: false,
  COMPLETED: true,
  WAITLISTED: false,
  WAITLIST_OFFERED: false,
  AWAITING_REVIEW: true,
} satisfies Record<BookingStatus, boolean>;

/**
 * The event id every calendar file for one booking carries. One helper, so the
 * cancellation file (#5249) can never name a different event from the entry it
 * is meant to remove.
 */
function bookingCalendarUid(bookingId: string): string {
  return `booking-${bookingId}@${new URL(getAppBaseUrl()).hostname}`;
}

/**
 * A booking revision's SEQUENCE: epoch seconds of its `updatedAt`, so it rises
 * with every booking update. The download route serves this, and the
 * cancellation file (#5249) must go above it, so both read it here.
 */
export function bookingCalendarSequence(updatedAt: Date): number {
  return Math.floor(updatedAt.getTime() / 1000);
}

/**
 * The .ics document for one stay. The UID is stable per booking and SEQUENCE
 * rises with every booking update (it is the epoch-seconds of `updatedAt`),
 * which together are what make a re-download after a date change UPDATE the
 * existing event in the recipient's calendar instead of duplicating it or
 * being ignored as a same-revision duplicate (RFC 5545 §3.8.7.4).
 *
 * `cancelled` (#5249) builds the cancellation of that same event for the
 * cancelled and bumped emails: `METHOD:CANCEL` and `STATUS:CANCELLED` under the
 * same UID, with a higher SEQUENCE than any revision the download route served.
 * Like the original it names no ORGANIZER or ATTENDEE, so a calendar app may
 * still decline to apply it; the email's sentence says what to do then.
 */
export function buildBookingIcs(input: {
  stay: BookingCalendarStay;
  lodgeName: string;
  /** Monotonic per-booking revision; pass epoch-seconds of `updatedAt`. */
  sequence: number;
  /** DTSTAMP instant; callers pass `new Date()` at generation time. */
  generatedAt: Date;
  /** Build the cancellation of the stay's event instead of the event (#5249). */
  cancelled?: boolean;
}): string {
  const { startIso, endExclusiveIso } = stayDates(
    input.stay.checkIn,
    input.stay.checkOut,
  );
  const cancelled = input.cancelled === true;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//AlpineClubBookingsNZ//Booking Calendar//EN",
    "CALSCALE:GREGORIAN",
    cancelled ? "METHOD:CANCEL" : "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${bookingCalendarUid(input.stay.bookingId)}`,
    `SEQUENCE:${Math.max(0, Math.floor(input.sequence))}`,
    `DTSTAMP:${icsTimestamp(input.generatedAt)}`,
    `DTSTART;VALUE=DATE:${compactDate(startIso)}`,
    `DTEND;VALUE=DATE:${compactDate(endExclusiveIso)}`,
    ...(cancelled ? ["STATUS:CANCELLED"] : []),
    `SUMMARY:${escapeIcsText(
      cancelled ? `Cancelled: ${input.lodgeName} stay` : `${input.lodgeName} stay`,
    )}`,
    `LOCATION:${escapeIcsText(input.lodgeName)}`,
    `DESCRIPTION:${escapeIcsText(
      cancelled
        ? `This lodge booking from ${startIso} was cancelled. Manage your bookings: ${getAppBaseUrl()}/bookings`
        : `Lodge booking from ${startIso} to checkout. Manage your booking: ${getAppBaseUrl()}/bookings`,
    )}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}

// The web-calendar URLs carry ONLY the title and the dates — no location or
// details params. The .ics file is the rich form; here every extra param
// lengthens a URL that admin override bodies render as unbreakable plain text
// in a fixed-width email table (the flat {{ical}} block), so the short form
// is the one that renders acceptably everywhere.
export function googleCalendarUrl(input: {
  stay: BookingCalendarStay;
  lodgeName: string;
}): string {
  const { startIso, endExclusiveIso } = stayDates(
    input.stay.checkIn,
    input.stay.checkOut,
  );
  const url = new URL("https://calendar.google.com/calendar/render");
  url.searchParams.set("action", "TEMPLATE");
  url.searchParams.set("text", `${input.lodgeName} stay`);
  url.searchParams.set(
    "dates",
    `${compactDate(startIso)}/${compactDate(endExclusiveIso)}`,
  );
  return url.toString();
}

export function outlookCalendarUrl(input: {
  stay: BookingCalendarStay;
  lodgeName: string;
}): string {
  const { startIso, endExclusiveIso } = stayDates(
    input.stay.checkIn,
    input.stay.checkOut,
  );
  const url = new URL("https://outlook.live.com/calendar/0/deeplink/compose");
  url.searchParams.set("path", "/calendar/action/compose");
  url.searchParams.set("rru", "addevent");
  url.searchParams.set("allday", "true");
  url.searchParams.set("subject", `${input.lodgeName} stay`);
  url.searchParams.set("startdt", startIso);
  url.searchParams.set("enddt", endExclusiveIso);
  return url.toString();
}

export function bookingIcsDownloadUrl(stay: BookingCalendarStay): string {
  const expiresAtSeconds = bookingCalendarLinkExpiry(stay);
  const token = bookingCalendarToken(stay.bookingId, expiresAtSeconds);
  // /api/booking-calendar, NOT /api/calendar — that prefix is module-gated
  // behind the eventsCalendar flag, and this link belongs to bookings.
  return buildBookingCalendarLink({ bookingId: stay.bookingId, token, expiresAtSeconds });
}

export function bookingCalendarLinks(input: {
  stay: BookingCalendarStay;
  lodgeName: string;
}): BookingCalendarLinks {
  return {
    icsUrl: bookingIcsDownloadUrl(input.stay),
    googleUrl: googleCalendarUrl(input),
    outlookUrl: outlookCalendarUrl(input),
  };
}

interface CalendarRowIcon {
  /** The service's name: the icon's alt text and the plain-text label. */
  alt: string;
  /** Added to the name in the plain-text block only. */
  plainSuffix?: string;
  icon: string;
  link: keyof BookingCalendarLinks;
}

const CALENDAR_LEAD_IN = "Add this stay to your calendar";
const CALENDAR_ICON_PATH = "/branding/calendar/";
// The calendar links in order, with each service's name. The HTML row's
// composer and reader and the plain-text block all read this one list.
const CALENDAR_ROW_ICONS: readonly CalendarRowIcon[] = [
  { alt: "Calendar file", plainSuffix: " (.ics)", icon: "ics.png", link: "icsUrl" },
  { alt: "Google Calendar", icon: "google-calendar.png", link: "googleUrl" },
  // "Outlook.com", not "Outlook": the deeplink serves personal Microsoft
  // accounts only — a work/school (Microsoft 365) reader lands on a
  // consumer sign-in, so the label must not promise them a working link.
  { alt: "Outlook.com", icon: "outlook.png", link: "outlookUrl" },
];

/**
 * The pre-composed `{{ical}}` block for the booking-confirmed body: complete
 * lines the admin body editor can place but not reformat, per the
 * email-messages guide's block-token convention. The lead-in line carries no
 * trailing colon — the clean-body guards read a colon-terminated line as a
 * dangling label. The sender renders the token EMPTY when link building fails
 * or when the recipient's booking-link authority denies placing the booking
 * id in outbound mail (the same decision that governs `{{bookingUrl}}`),
 * which is why `ical` is declared in OPTIONAL_TEMPLATE_TOKENS.
 */
/**
 * The icon row `{{ical}}` renders EVERYWHERE — the built-in template and,
 * via the renderer's sentinel swap (fork #43), admin override bodies too.
 * Icons first (owner direction, 26 Aug 2026); the service names appear only
 * when a mail client blocks images, through each icon's alt text; the raw
 * URLs are never member-visible. Icons are self-hosted originals under
 * /branding/calendar (the email logo pattern — no third-party image hosts).
 * The Google/Outlook targets are cross-origin by nature, so the href
 * sanitiser runs without a same-origin restriction. "Outlook.com", not
 * "Outlook": the deeplink serves personal Microsoft accounts only, and the
 * name must not promise a Microsoft 365 work/school reader a link that
 * lands them on a consumer sign-in.
 */
export function bookingAddToCalendarHtmlRow(
  links: BookingCalendarLinks,
): string {
  const p = emailPalette();
  const iconLink = ({ alt, icon, link }: CalendarRowIcon) =>
    `<a href="${escapeHtml(sanitizeEmailHref(links[link]))}" target="_blank" title="${escapeHtml(alt)}" style="display: inline-block; margin: 0 10px 0 0; text-decoration: none;"><img src="${getAppBaseUrl()}${CALENDAR_ICON_PATH}${icon}" alt="${escapeHtml(alt)}" width="28" height="28" style="display: inline-block; width: 28px; height: 28px; vertical-align: middle; border: 0;"></a>`;
  return `<span style="display: inline-block; margin-right: 10px; color: ${p.deep};">${CALENDAR_LEAD_IN}:</span>${CALENDAR_ROW_ICONS.map(iconLink).join("")}`;
}

// One rendered icon row: the lead-in, then each icon's link in order, its
// href captured. Hrefs and icon origins are matched loosely as a defence: no
// send path rewrites them today (booking-confirmed, the one message carrying
// the row, is never origin-rewritten), but the icon file names and their order
// are what identify the row, so a future rewrite would not break the match. This pattern spells the row's
// markup separately from `bookingAddToCalendarHtmlRow` above: the round-trip
// tests in calendar-links.test.ts (composer output read back by this reader)
// are what keep the two in step, so change them together.
const CALENDAR_ROW_PATTERN = new RegExp(
  `<span[^>]*>${escapeRegExp(CALENDAR_LEAD_IN)}:</span>${CALENDAR_ROW_ICONS.map(
    ({ icon }) =>
      `<a href="([^"]*)"[^>]*><img src="[^"]*${escapeRegExp(`${CALENDAR_ICON_PATH}${icon}`)}"[^>]*></a>`,
  ).join("")}`,
  "g",
);

/**
 * Replace each icon row `bookingAddToCalendarHtmlRow` wrote into rendered
 * email HTML with `replace(links)`, the links read back from the row's hrefs
 * as they stand at send time. The text/plain part uses this to write the row
 * as `bookingAddToCalendarBlock` lines (#5717): the icons carry no link text,
 * so the generic HTML-to-text pass would run the three addresses together.
 */
export function replaceBookingAddToCalendarHtmlRows(
  html: string,
  replace: (links: BookingCalendarLinks) => string,
): string {
  return html.replace(CALENDAR_ROW_PATTERN, (_row, ...hrefs: unknown[]) => {
    const links = Object.fromEntries(
      CALENDAR_ROW_ICONS.map(({ link }, index) => [
        link,
        // `escapeHtml` wrote `&` in the href as `&amp;`; decode only that URL
        // delimiter, as booking-email-html.ts does. The plain-text path never
        // decodes `&lt;` or `&gt;` (`decodePlainTextEntities`).
        String(hrefs[index]).replace(/&amp;/gi, "&"),
      ]),
    ) as unknown as BookingCalendarLinks;
    return replace(links);
  });
}

export function bookingAddToCalendarBlock(links: BookingCalendarLinks): string {
  return [
    CALENDAR_LEAD_IN,
    ...CALENDAR_ROW_ICONS.map(
      ({ alt, plainSuffix = "", link }) => `${alt}${plainSuffix}: ${links[link]}`,
    ),
  ].join("\n");
}

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { stripComments } from "./support/strip-comments";
import { declareEnvironmentRole } from "@/lib/__tests__/helpers/environment-role";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

// #5717, through the real send path: `sendBookingConfirmedEmail` composes the
// confirmation, the real `sendEmail` prepares it (override, the real
// `applyEmailMessageSettingsToHtml` send-time rewrite) and derives the
// text/plain part, and the transporter receives it. Only the transporter, the
// database and the booking-link authority are stand-ins, so a send path that
// went back to the generic HTML-to-text conversion fails here.

const mocks = vi.hoisted(() => ({
  emailLogCreate: vi.fn(),
  emailLogUpdate: vi.fn(),
  emailLogUpdateMany: vi.fn(),
  emailTemplateOverrideFindUnique: vi.fn(),
  getActiveEmailSuppression: vi.fn(),
  loadBookingAppliedCredit: vi.fn(),
  resolveBookingEmailLink: vi.fn(),
  sendMail: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    environmentSafetySettings: { findUnique: vi.fn().mockResolvedValue(null) },
    booking: { findUnique: vi.fn().mockResolvedValue({ noEmails: false }) },
    emailLog: {
      create: mocks.emailLogCreate,
      findMany: vi.fn().mockResolvedValue([]),
      update: mocks.emailLogUpdate,
      updateMany: mocks.emailLogUpdateMany,
    },
    emailTemplateOverride: { findUnique: mocks.emailTemplateOverrideFindUnique },
    member: { findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn() },
  },
}));

// The real settings module, the send-time rewrite included; only the loaders
// are fixed, with a club and lodge name that differ from the defaults so the
// rewrite has something to replace.
vi.mock("@/lib/email-message-settings", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/email-message-settings");
  const settings = async () => ({
    ...actual.normalizeEmailMessageSettings(null),
    clubName: "Ridge Club",
    lodgeName: "Ridge Lodge",
    lodgeTravelNote: "Take the Bruce Road.",
    doorCode: null,
  });
  return {
    ...actual,
    loadEmailMessageSettings: settings,
    loadEmailMessageSettingsForLodge: settings,
  };
});

vi.mock("@/lib/email-theme", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email-theme")),
  ensureEmailPaletteReady: async () => ({ source: "club-theme" as const }),
  renderEmailHtml: async <T,>(build: () => T) => build(),
}));

vi.mock("@/lib/email-suppression", () => ({
  getActiveEmailSuppression: mocks.getActiveEmailSuppression,
  normalizeEmailAddress: (value: string) => value.trim().toLowerCase(),
}));

vi.mock("@/lib/email/internal", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email/internal")),
  getEmailTransporter: () => ({
    transporter: { sendMail: mocks.sendMail },
    modeLabel: "test",
  }),
  logDeliveredTransport: () => {},
}));

vi.mock("@/lib/email-delivery", () => ({
  resolveEmailDeliveryConfig: () => ({
    ok: true,
    transportOptions: { host: "smtp.example.test" },
    issues: [],
  }),
  resolveEmailTransportKind: () => "live-provider",
}));

vi.mock("@/lib/booking-confirmation-credit", () => ({
  loadBookingAppliedCredit: mocks.loadBookingAppliedCredit,
}));

vi.mock("@/lib/booking-email-authority", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-email-authority")),
  resolveBookingEmailLink: mocks.resolveBookingEmailLink,
}));

vi.mock("@/lib/logger", () => ({
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import { bookingCalendarLinks } from "@/lib/calendar-links";
import { sendBookingConfirmedEmail } from "@/lib/email/booking";
import { escapeHtml } from "@/lib/email-templates/escape";
import {
  NON_RETRYABLE_EMAIL_LOG_TEMPLATES,
  SENSITIVE_EMAIL_LOG_TEMPLATES,
} from "@/lib/email/internal";

const ORIGIN = "https://bookings.example.org";
const BOOKING_ID = "bk_plain_send";
const CHECK_IN = new Date("2026-08-15");
const CHECK_OUT = new Date("2026-08-17");

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("AUTH_SECRET", "plain-text-send-secret");
  vi.stubEnv("NEXTAUTH_URL", ORIGIN);
  declareEnvironmentRole("production");
  mocks.emailLogCreate.mockResolvedValue({ id: "email_1" });
  mocks.emailLogUpdate.mockResolvedValue({});
  mocks.emailLogUpdateMany.mockResolvedValue({ count: 1 });
  mocks.emailTemplateOverrideFindUnique.mockResolvedValue(null);
  mocks.getActiveEmailSuppression.mockResolvedValue(null);
  mocks.loadBookingAppliedCredit.mockResolvedValue({
    amountCents: 0,
    settlementMethod: "card",
  });
  mocks.resolveBookingEmailLink.mockResolvedValue({
    authority: "authorized",
    bookingUrl: `${ORIGIN}/bookings/${BOOKING_ID}`,
  });
  mocks.sendMail.mockResolvedValue({ messageId: "message_1" });
});

async function deliveredConfirmation(
  override: Record<string, unknown> | null,
): Promise<{ html: string; text: string }> {
  mocks.emailTemplateOverrideFindUnique.mockResolvedValue(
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
  await expect(
    sendBookingConfirmedEmail(
      { bookingId: BOOKING_ID, recipientMemberId: "member_1" },
      "member@example.org",
      "Sam",
      CHECK_IN,
      CHECK_OUT,
      2,
      30000,
      CLUB_FORMAT_TEST,
      {},
    ),
  ).resolves.toMatchObject({ status: "sent" });
  expect(mocks.sendMail).toHaveBeenCalledTimes(1);
  return mocks.sendMail.mock.calls[0][0];
}

function expectEachLinkOnItsOwnLabelledLine({ html, text }: { html: string; text: string }) {
  const links = bookingCalendarLinks({
    stay: { bookingId: BOOKING_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT },
    lodgeName: "Ridge Lodge",
  });
  // The links reached the delivered HTML as composed (a token-link email is
  // never origin-rewritten), and the plain part carries the same addresses.
  expect(html).toContain(`href="${escapeHtml(links.icsUrl)}"`);
  expect(html).toContain(`href="${escapeHtml(links.googleUrl)}"`);
  expect(html).toContain(`href="${escapeHtml(links.outlookUrl)}"`);
  const lines = text.split("\n");
  const leadIn = lines.indexOf("Add this stay to your calendar");
  expect(leadIn).toBeGreaterThanOrEqual(0);
  expect(lines.slice(leadIn, leadIn + 4)).toEqual([
    "Add this stay to your calendar",
    `Calendar file (.ics): ${links.icsUrl}`,
    `Google Calendar: ${links.googleUrl}`,
    `Outlook.com: ${links.outlookUrl}`,
  ]);
  // The send-time rewrite ran on the real settings: the default club name
  // in the built-in layout was replaced.
  expect(html).toContain("Ridge Club");
}

describe("booking-confirmed text/plain part through the real sendEmail (#5717)", () => {
  it("built-in body", async () => {
    expectEachLinkOnItsOwnLabelledLine(await deliveredConfirmation(null));
  });

  it("saved override using {{ical}}", async () => {
    const delivered = await deliveredConfirmation({
      bodyText: "Booking Confirmed\n\nHi {{firstName}}, see you at {{lodgeName}}.\n\n{{ical}}\n\nSee you soon.",
    });
    // The override was applied, not set aside by validation: the delivered
    // HTML carries its own wording, which the built-in body never says.
    expect(delivered.html).toContain("Hi Sam, see you at");
    expectEachLinkOnItsOwnLabelledLine(delivered);
  });
});

// The retry worker replays only rows that kept a body, and booking-confirmed
// (the one message that renders the calendar row) never keeps one, so no
// retried message can carry the row today and there is nothing to drive
// through `retryFailedEmails` here. This census pins the worker, and any other
// code that hands a message to the transporter, to the shared derivation, so
// a message that gains the row later is covered on every path.
// This block walks and reads every source file under src/, so it states the
// shared whole-tree budget rather than the 5 s default (#5439).
describe("every transporter hand-off derives text/plain through emailPlainTextFromHtml (#5717)", { timeout: CENSUS_TIMEOUT_MS }, () => {
  const SRC = join(process.cwd(), "src");

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        return entry.name === "__tests__" ? [] : sourceFiles(path);
      }
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
    });
  }

  const senders = sourceFiles(SRC)
    .filter((path) => readFileSync(path, "utf8").includes(".sendMail("))
    .map((path) => relative(process.cwd(), path));

  it("finds the first send and the retry worker", () => {
    expect(senders).toEqual(
      expect.arrayContaining(["src/lib/email/core.ts", "src/lib/cron-email-retry.ts"]),
    );
  });

  it.each(senders)("%s", (path) => {
    // Comments blanked first, so prose naming either function neither fails
    // a sender whose code is right nor passes one whose call was reverted.
    const source = stripComments(readFileSync(join(process.cwd(), path), "utf8"));
    expect(source).toMatch(/\bemailPlainTextFromHtml\(/);
    expect(source).not.toMatch(/\bhtmlToPlainText\(/);
  });

  it("booking-confirmed keeps no body for the retry worker to replay", () => {
    expect(SENSITIVE_EMAIL_LOG_TEMPLATES.has("booking-confirmed")).toBe(true);
    expect(NON_RETRYABLE_EMAIL_LOG_TEMPLATES.has("booking-confirmed")).toBe(true);
  });
});

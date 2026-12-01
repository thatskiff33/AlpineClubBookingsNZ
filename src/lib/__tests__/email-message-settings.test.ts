import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeEmailMessagePublicUrl } from "@/lib/email-message-public-url";
import {
  applyEmailMessageSettingsToHtml,
  applyEmailMessageSettingsToSubject,
  buildEmailTemplateGlobalData,
  formatEmailFromAddressWithSettings,
  normalizeEmailMessageSettings,
  type EmailMessageSettings,
} from "@/lib/email-message-settings";

vi.mock("@/lib/prisma", () => ({
  prisma: {},
}));

const baseSettings: EmailMessageSettings = {
  clubName: "Example Mountain Club",
  bookingsName: "Example Mountain Club - Bookings",
  lodgeName: "Example Mountain Club Lodge",
  emailFromName: "Example Mountain Club",
  supportEmail: "support@example.org",
  contactEmail: "bookings@example.org",
  publicUrl: "https://bookings.example.org",
  lodgeTravelNote: "Please allow adequate travel time.",
  doorCode: null,
};

describe("email message settings", () => {
  it("escapes backslashes and quotes in From display names", () => {
    expect(
      formatEmailFromAddressWithSettings(
        {
          ...baseSettings,
          emailFromName: 'Example \\ "Bookings"\r\nTeam',
        },
        "sender@example.org",
      ),
    ).toBe(String.raw`"Example \\ \"Bookings\" Team" <sender@example.org>`);
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,hello",
    "mailto:support@example.org",
    "ftp://bookings.example.org",
  ])("rejects non-http public URLs: %s", (publicUrl) => {
    expect(normalizeEmailMessagePublicUrl(publicUrl)).toBeNull();
  });

  it.each([
    ["https://bookings.example.org///", "https://bookings.example.org"],
    ["http://localhost:3000/", "http://localhost:3000"],
  ])("normalizes http public URLs", (publicUrl, normalized) => {
    expect(normalizeEmailMessagePublicUrl(publicUrl)).toBe(normalized);
  });

  it("falls back when persisted publicUrl uses a non-http scheme", () => {
    const normalized = normalizeEmailMessageSettings({
      publicUrl: "javascript:alert(1)",
    });

    expect(normalized.publicUrl).toMatch(/^https?:\/\//);
    expect(normalized.publicUrl).not.toContain("javascript");
  });

  it("reads club fields from persisted but keeps lodge identity at config defaults", () => {
    const defaults = normalizeEmailMessageSettings(null);
    const withClub = normalizeEmailMessageSettings({ clubName: "River Valley Club" });

    // Club-level fields still come from the persisted singleton.
    expect(withClub.clubName).toBe("River Valley Club");
    // Lodge identity is no longer persisted here: normalize returns the config
    // defaults regardless of persisted input (real lodge identity resolves via
    // the load functions, from the Lodge table).
    expect(withClub.lodgeName).toBe(defaults.lodgeName);
    expect(withClub.lodgeTravelNote).toBe(defaults.lodgeTravelNote);
    expect(withClub.doorCode).toBeNull();
  });
});

// INV-AUTH-015: the saved Public URL moves ordinary links, never the ones an
// email carrying a single-use link holds.
describe("the settings pass and the configured origin", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const publicSettings = { ...baseSettings, publicUrl: "https://public.example.net" };
  const html = '<a href="https://site.example.org/reset-password?token=abc">Reset</a>';

  it("moves configured-origin addresses onto the Public URL for an ordinary email", () => {
    vi.stubEnv("NEXTAUTH_URL", "https://site.example.org/");
    expect(applyEmailMessageSettingsToHtml(html, publicSettings, { rewriteOrigin: true })).toContain(
      "https://public.example.net/reset-password",
    );
    expect(
      buildEmailTemplateGlobalData(publicSettings, { rewriteOrigin: true }).BASE_URL,
    ).toBe("https://public.example.net");
  });

  it("leaves every address on NEXTAUTH_URL when origin rewriting is off, and still applies the club's wording", () => {
    vi.stubEnv("NEXTAUTH_URL", "https://site.example.org/");
    const renamed = { ...publicSettings, clubName: "River Valley Club" };
    const defaults = normalizeEmailMessageSettings(null);
    const out = applyEmailMessageSettingsToHtml(`${defaults.clubName}: ${html}`, renamed, {
      rewriteOrigin: false,
    });
    expect(out).toContain("https://site.example.org/reset-password?token=abc");
    expect(out).not.toContain("public.example.net");
    expect(out).toContain("River Valley Club");
    expect(
      applyEmailMessageSettingsToSubject("See https://site.example.org", publicSettings, {
        rewriteOrigin: false,
      }),
    ).toBe("See https://site.example.org");
    expect(
      buildEmailTemplateGlobalData(publicSettings, { rewriteOrigin: false }).BASE_URL,
    ).toBe("https://site.example.org");
  });
});

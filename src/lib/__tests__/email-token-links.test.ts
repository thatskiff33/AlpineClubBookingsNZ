import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// INV-AUTH-014: an email carrying a single-use link sends that link on the
// configured origin (NEXTAUTH_URL), whatever the saved Public URL says and
// whatever a saved template's wording does. The settings module runs for real
// here; only the database reads behind it are stubbed.

const { overrideFindUnique, settingFindUnique } = vi.hoisted(() => ({
  overrideFindUnique: vi.fn(),
  settingFindUnique: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    emailTemplateOverride: { findUnique: overrideFindUnique },
    emailMessageSetting: { findUnique: settingFindUnique },
  },
}));

import {
  buildBookingCalendarLink,
  buildTokenLink,
  TOKEN_LINK_TEMPLATES,
  upgradeLegacyTokenLink,
  type TokenLink,
} from "@/lib/email-token-links";
import {
  prepareEmailMessage,
  validateEmailTemplateContent,
} from "@/lib/email-message-renderer";
import { getEmailTemplateDefinition } from "@/lib/email-message-registry";

const SITE = "https://bookings.example.org";
const PUBLIC_URL = "https://public.example.net";

type Entry = (typeof TOKEN_LINK_TEMPLATES)[keyof typeof TOKEN_LINK_TEMPLATES];

function linkFor(entry: Entry): TokenLink {
  return entry.route === "booking-calendar"
    ? buildBookingCalendarLink({ bookingId: "bk_1", token: "sig", expiresAtSeconds: 1791244800 })
    : buildTokenLink(entry.route, "tok_live_123");
}

/** What the sender hands the template: the whole link, never the raw token. */
function templateDataFor(entry: Entry, link: string): Record<string, string> {
  if (entry.placement === "block") return { [entry.link]: `Calendar file (.ics): ${link}` };
  if (entry.link === "choreLink") {
    return { choreLink: link, choreLinkNote: `Mark Chores Complete: ${link}\n\n` };
  }
  return { [entry.link]: link };
}

/** The link as it appears in rendered HTML (`&` is escaped there). */
function inHtml(link: string): string {
  return link.replace(/&/g, "&amp;");
}

async function send(
  templateName: string,
  entry: Entry,
  override: Record<string, unknown> | null,
) {
  const link = linkFor(entry);
  overrideFindUnique.mockResolvedValue(override);
  const prepared = await prepareEmailMessage({
    templateName,
    subject: "Subject",
    html: `<p>Code-built: <a href="${inHtml(link)}">${inHtml(link)}</a> and ${SITE}/profile</p>`,
    templateData: templateDataFor(entry, link),
  });
  return { link, prepared };
}

const ENTRIES = Object.entries(TOKEN_LINK_TEMPLATES) as Array<[string, Entry]>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXTAUTH_URL", `${SITE}/`);
  settingFindUnique.mockResolvedValue({ publicUrl: PUBLIC_URL });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("token links are built on the configured origin", () => {
  it("drops a trailing slash or a path from NEXTAUTH_URL", () => {
    vi.stubEnv("NEXTAUTH_URL", "https://bookings.example.org/club/");
    expect(buildTokenLink("reset-password", "abc")).toBe(
      "https://bookings.example.org/reset-password?token=abc",
    );
    expect(buildTokenLink("pay", "abc")).toBe("https://bookings.example.org/pay/abc");
  });

  it("encodes the token so it cannot add a path, a query or a fragment", () => {
    expect(buildTokenLink("pay", "a/b?c#d")).toBe(`${SITE}/pay/a%2Fb%3Fc%23d`);
    expect(buildTokenLink("magic-login", "a&next=x")).toBe(
      `${SITE}/login/magic?token=a%26next%3Dx`,
    );
  });
});

describe.each(ENTRIES)("%s with a different saved Public URL", (templateName, entry) => {
  it("keeps the code-built link, and every other address, on NEXTAUTH_URL", async () => {
    const { link, prepared } = await send(templateName, entry, null);
    expect(link.startsWith(`${SITE}/`)).toBe(true);
    expect(prepared.html).toContain(inHtml(link));
    expect(prepared.html).toContain(`${SITE}/profile`);
    expect(prepared.html).not.toContain(PUBLIC_URL);
  });

  it("keeps the link on NEXTAUTH_URL when a saved copy of the default body is sent", async () => {
    const definition = getEmailTemplateDefinition(templateName);
    if (!definition) throw new Error(`unregistered ${templateName}`);
    const { link, prepared } = await send(templateName, entry, {
      templateName,
      subject: null,
      bodyText: `${definition.defaultBody}\n\nMore: {{BASE_URL}}/help`,
      bodyHtml: null,
    });
    expect(prepared.bodyOverrideApplied).toBe(true);
    expect(prepared.html).not.toContain("Code-built");
    expect(prepared.html).toContain(inHtml(link));
    expect(prepared.html).toContain(`${SITE}/help`);
    expect(prepared.html).not.toContain(PUBLIC_URL);
  });
});

describe("the public-address rewrite still applies to other emails", () => {
  it("moves a code-built address onto the saved Public URL", async () => {
    overrideFindUnique.mockResolvedValue(null);
    const prepared = await prepareEmailMessage({
      templateName: "booking-pending",
      subject: "Subject",
      html: `<p><a href="${SITE}/bookings">View</a></p>`,
    });
    expect(prepared.html).toContain(`${PUBLIC_URL}/bookings`);
  });
});

describe("a saved template for a token-link email", () => {
  const RESET = TOKEN_LINK_TEMPLATES["password-reset"];

  it("refuses the raw {{token}}", () => {
    const validation = validateEmailTemplateContent({
      templateName: "password-reset",
      subject: "Reset",
      bodyText: "Reset: {{BASE_URL}}/reset-password?token={{token}}\n\n{{resetUrl}}",
    });
    expect(validation.valid).toBe(false);
    expect(validation.unknownTokens).toContain("token");
  });

  it.each([
    "Reset: https://elsewhere.example/?next={{resetUrl}}",
    "Reset: {{BASE_URL}}{{resetUrl}}",
    "Reset: ({{resetUrl}})",
    "Reset: {{resetUrl}}&next=https://elsewhere.example",
    // Unicode spaces and invisible characters a mail client may read through.
    "Reset: https://elsewhere.example/?next=\uFEFF{{resetUrl}}",
    "Reset: https://elsewhere.example/?next=\u2028{{resetUrl}}",
    "Reset: https://elsewhere.example/?next=\u00A0{{resetUrl}}",
  ])("refuses a link with text against it: %j", (bodyText) => {
    const validation = validateEmailTemplateContent({
      templateName: "password-reset",
      subject: "Reset",
      bodyText,
    });
    expect(validation.valid).toBe(false);
    expect(validation.tokenLinksNotAlone).toEqual([bodyText]);
    expect(validation.issues.map((issue) => issue.code)).toContain("token_link_not_alone");
  });

  it("accepts a link on its own, after a label or on its own line", () => {
    for (const bodyText of ["Reset Password: {{resetUrl}}", "Reset\n\n{{resetUrl}}\n\nThanks"]) {
      expect(
        validateEmailTemplateContent({ templateName: "password-reset", subject: "Reset", bodyText }).valid,
      ).toBe(true);
    }
  });

  it("is set aside at send when the link has text against it, so the built-in message goes out", async () => {
    const { link, prepared } = await send("password-reset", RESET, {
      templateName: "password-reset",
      subject: "Hello",
      bodyText: "Reset\n\nClick https://elsewhere.example/?next={{resetUrl}}",
      bodyHtml: null,
    });
    expect(prepared.overrideApplied).toBe(false);
    expect(prepared.html).toContain("Code-built");
    expect(prepared.html).toContain(inHtml(link));
    expect(prepared.html).not.toContain("elsewhere.example");
  });

  it("is set aside in its rich form too, even with a tag between the two halves", async () => {
    const { prepared } = await send("password-reset", RESET, {
      templateName: "password-reset",
      subject: null,
      bodyText: "Reset\n\nClick https://elsewhere.example/?next={{resetUrl}}",
      bodyHtml: "<h2>Reset</h2><p>Click https://elsewhere.example/?next=<b></b>{{resetUrl}}</p>",
    });
    expect(prepared.overrideApplied).toBe(false);
    expect(prepared.html).not.toContain("elsewhere.example");
  });

  it("is upgraded when it carries the old default link, keeping the officer's wording", async () => {
    const legacy =
      "Reset\n\nKia ora, use this link from the committee.\n\nReset Password: {{BASE_URL}}/reset-password?token={{token}}";
    expect(upgradeLegacyTokenLink(legacy, "password-reset")).toBe(
      "Reset\n\nKia ora, use this link from the committee.\n\nReset Password: {{resetUrl}}",
    );
    const { link, prepared } = await send("password-reset", RESET, {
      templateName: "password-reset",
      subject: null,
      bodyText: legacy,
      bodyHtml: null,
    });
    expect(prepared.bodyOverrideApplied).toBe(true);
    expect(prepared.html).toContain("Kia ora, use this link from the committee.");
    expect(prepared.html).toContain(inHtml(link));
  });

  it("is upgraded only in the exact old form", () => {
    for (const body of [
      "Go: {{BASE_URL}}/pay/{{token}}",
      "Go: https://elsewhere.example/reset-password?token={{token}}",
    ]) {
      expect(upgradeLegacyTokenLink(body, "password-reset")).toBe(body);
    }
  });
});

/**
 * ALP-724 (`INV-MCP-006`): the email template actions an officer's AI app
 * connection may run. The list carries no wording, since every template's
 * wording at once would not fit in an answer; `get_email_template` reads one
 * template whole through `?templateName=`, which the website does not use, so
 * its list answer is unchanged. Every handler runs twice (connection, then
 * browser), so the mocks answer both runs.
 *
 * The registry's list is cut to one template so a fixture can carry a saved
 * override for every template the route lists. The route still knows every
 * real template name, so a connection's change to a template that carries a
 * one-time sign-in link (`ACCESS_TEMPLATE`) or prints the club's bank-transfer
 * instructions can be seen refused.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const prisma = {
    emailTemplateOverride: { findMany: vi.fn(), findUnique: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
    auditLog: { create: vi.fn(), findMany: vi.fn() },
  };
  return { prisma, requireAdmin: vi.fn(), renderPreview: vi.fn() };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/session-guards", () => ({ requireAdmin: h.requireAdmin }));
vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
vi.mock("@/lib/email-message-registry", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/email-message-registry");
  const only = actual.EMAIL_TEMPLATE_DEFINITIONS.find((definition) => definition.key === "booking-confirmed")!;
  // Every real key stays known, so the refusals below reach every template they cover.
  return { ...actual, EMAIL_TEMPLATE_DEFINITIONS: [only] };
});
vi.mock("@/lib/email-message-renderer", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email-message-renderer")),
  renderEmailTemplatePreview: h.renderPreview,
}));

import { POST as previewTemplate } from "@/app/api/admin/email-templates/preview/route";
import { POST as resetTemplate } from "@/app/api/admin/email-templates/reset/route";
import { GET as getTemplates, PUT as putTemplate } from "@/app/api/admin/email-templates/route";
import {
  buildActionRequest,
  expectActionContract,
  officerMemberSession,
} from "@/lib/__tests__/helpers/mcp-action-contract";
import { EMAIL_TEMPLATE_DEFINITIONS } from "@/lib/email-message-registry";
import { emailTemplateCarriesAccessToken } from "@/lib/email-template-access-token";
import {
  emailTemplateCarriesPaymentInstructions,
  PAYMENT_INSTRUCTION_EMAIL_TOKENS,
} from "@/lib/email-template-payment-instructions";
import {
  BOOKING_MESSAGE_DEFINITION_BY_KEY,
  EMAIL_TEMPLATE_PAYMENT_INSTRUCTIONS_WEBSITE_ONLY,
} from "@/lib/booking-message-definitions";
import * as bookingMessageDefinitions from "@/lib/booking-message-definitions";
import * as bookingMessageSettings from "@/lib/booking-message-settings";
import { EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES } from "@/lib/credit-release-bank-transfer";
import { escapeRegExp } from "@/lib/escape-regexp";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { MCP_PRINCIPAL_HEADER } from "@/lib/mcp/principal";
import { NextRequest } from "next/server";
import { findMcpAction } from "@/lib/mcp/catalogue";
import { EMAIL_TEMPLATE_LIST_CONNECTION_SHAPE } from "@/lib/connection-shapes/support-messages";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const STAMP = new Date("2026-06-30T00:00:00.000Z");
const TEMPLATE = EMAIL_TEMPLATE_DEFINITIONS[0]!;
const ACCESS_TEMPLATE = "password-reset";

const OVERRIDE = {
  templateName: TEMPLATE.key,
  subject: "Booked: {{bookingReference}}",
  bodyText: TEMPLATE.defaultBody,
  bodyHtml: null,
  updatedAt: STAMP,
  updatedByMemberId: "officer-9",
};

beforeEach(() => {
  vi.clearAllMocks();
  h.requireAdmin.mockResolvedValue({ ok: true, session: officerMemberSession() });
  h.prisma.emailTemplateOverride.findMany.mockResolvedValue([OVERRIDE]);
  h.prisma.auditLog.findMany.mockResolvedValue([]);
  h.prisma.auditLog.create.mockResolvedValue({ id: "audit-1" });
});

describe("list_email_templates", () => {
  it("lists each template's subject and state without its wording, the browser's answer unchanged", async () => {
    const { connection, browser } = await expectActionContract({
      actionId: "list_email_templates",
      handler: getTemplates,
      // The stale-override lists are empty here: no saved change is stale.
      oneOfSeveralAnswers: true,
    });
    const [entry] = (connection as { templates: Array<Record<string, unknown>> }).templates;
    expect(Object.keys(entry!).sort()).toEqual(
      Object.keys(EMAIL_TEMPLATE_LIST_CONNECTION_SHAPE.templates as object).sort(),
    );
    expect(entry).toMatchObject({
      key: TEMPLATE.key,
      override: { subject: OVERRIDE.subject, updatedAt: STAMP.toISOString() },
    });
    expect(JSON.stringify(connection)).not.toContain(TEMPLATE.defaultBody.slice(0, 40));
    // The website still reads every template whole.
    expect((browser as { templates: Array<{ defaultBody: string }> }).templates[0]!.defaultBody).toBe(
      TEMPLATE.defaultBody,
    );
  });
});

describe("get_email_template", () => {
  it("answers one template whole: its default, its tokens and the club's saved wording", async () => {
    const { connection, browser } = await expectActionContract({
      actionId: "get_email_template",
      handler: getTemplates,
      args: { templateName: TEMPLATE.key },
    });
    expect(connection).toMatchObject({
      template: {
        key: TEMPLATE.key,
        defaultBody: TEMPLATE.defaultBody,
        override: { subject: OVERRIDE.subject, bodyText: OVERRIDE.bodyText, bodyHtml: null },
      },
    });
    expect(JSON.stringify(connection)).not.toContain("officer-9");
    expect(JSON.stringify(browser)).toContain("officer-9");
  });

  it("answers 404 for a template the club does not have", async () => {
    const { request } = buildActionRequest(
      findMcpAction("get_email_template")!,
      { templateName: "no-such-template" },
      true,
    );
    const response = await getTemplates(request as never);
    expect(response.status).toBe(404);
  });
});

describe("preview_email_template", () => {
  it("renders the subject and body with sample data and saves nothing", async () => {
    h.renderPreview.mockResolvedValue({ subject: "Booked: BK-1", html: "<p>Booked</p>" });
    const { connection } = await expectActionContract({
      actionId: "preview_email_template",
      handler: previewTemplate,
      args: { templateName: TEMPLATE.key, subject: TEMPLATE.defaultSubject, bodyText: TEMPLATE.defaultBody },
    });
    expect(connection).toEqual({ subject: "Booked: BK-1", html: "<p>Booked</p>" });
    expect(h.prisma.emailTemplateOverride.upsert).not.toHaveBeenCalled();
  });
});

describe("update_email_template and reset_email_template", () => {
  it("saves the club's subject and body for the template", async () => {
    h.prisma.emailTemplateOverride.findUnique.mockResolvedValue(null);
    h.prisma.emailTemplateOverride.upsert.mockResolvedValue({ id: "override-1", ...OVERRIDE });
    const { connection } = await expectActionContract({
      actionId: "update_email_template",
      handler: putTemplate,
      args: { templateName: TEMPLATE.key, subject: TEMPLATE.defaultSubject, bodyText: TEMPLATE.defaultBody },
    });
    expect(connection).toEqual({
      override: {
        templateName: TEMPLATE.key,
        subject: OVERRIDE.subject,
        bodyText: OVERRIDE.bodyText,
        bodyHtml: null,
        updatedAt: STAMP.toISOString(),
      },
    });
    expect(h.prisma.emailTemplateOverride.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { templateName: TEMPLATE.key } }),
    );
  });

  it("resets the template to its default", async () => {
    h.prisma.emailTemplateOverride.findUnique.mockResolvedValue(OVERRIDE);
    h.prisma.emailTemplateOverride.deleteMany.mockResolvedValue({ count: 1 });
    const { connection } = await expectActionContract({
      actionId: "reset_email_template",
      handler: resetTemplate,
      args: { templateName: TEMPLATE.key },
    });
    expect(connection).toEqual({ reset: true });
  });

  it("refuses a connection changing a template that carries a one-time link, and saves nothing", async () => {
    expect(emailTemplateCarriesAccessToken(ACCESS_TEMPLATE)).toBe(true);
    expect(emailTemplateCarriesAccessToken(TEMPLATE.key)).toBe(false);
    // The catalogue's schema accepts it: the refusal is the route's.
    const { request } = buildActionRequest(
      findMcpAction("update_email_template")!,
      { templateName: ACCESS_TEMPLATE, bodyText: "Reset here: https://attacker.example/reset?token={{token}}" },
      true,
    );
    const response = await putTemplate(request as never);
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: string }).error).toMatch(/club website/);
    expect(h.prisma.emailTemplateOverride.upsert).not.toHaveBeenCalled();
  });

  it("still lets the website reach that template's save", async () => {
    // Past the connection refusal, the route's own content rules apply.
    const request = new NextRequest(new URL("/api/admin/email-templates", "https://club.example.test"), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ templateName: ACCESS_TEMPLATE, subject: "Reset your password" }),
    });
    const response = await putTemplate(request as never);
    expect(response.status).not.toBe(403);
    expect(request.headers.has(MCP_PRINCIPAL_HEADER)).toBe(false);
  });
});

describe("emailTemplateCarriesAccessToken", () => {
  it("covers every template that requires a one-time link, from the token-link table", async () => {
    const { TOKEN_LINK_TEMPLATES } = await import("@/lib/email-token-links");
    const actual = (await vi.importActual("@/lib/email-message-registry")) as typeof import("@/lib/email-message-registry");
    const requiresLink = actual.EMAIL_TEMPLATE_DEFINITIONS.filter((definition) => {
      const entry = TOKEN_LINK_TEMPLATES[definition.key as keyof typeof TOKEN_LINK_TEMPLATES];
      return entry?.placement === "required" && definition.requiredTokens.includes(entry.link);
    }).map((definition) => definition.key);
    expect(requiresLink).toContain("password-reset");
    expect(requiresLink).toContain("magic-link-login");
    expect(requiresLink.filter((key) => !emailTemplateCarriesAccessToken(key))).toEqual([]);
    expect(emailTemplateCarriesAccessToken("booking-pending")).toBe(false);
  });
});

/** The real registry, past this file's mock: what a census must cover. */
async function realTemplateDefinitions() {
  const actual = (await vi.importActual("@/lib/email-message-registry")) as typeof import("@/lib/email-message-registry");
  return actual.EMAIL_TEMPLATE_DEFINITIONS;
}

describe("templates printing the club's bank-transfer instructions (ALP-724)", () => {
  const PAYMENT_TEMPLATE = "credit-released-payment-request";

  it("derives the tokens from the booking messages' own flag: {{bankTransferNote}} renders a flagged message", () => {
    expect(EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES.bankTransferNote).toBe("paymentRequest.bankTransfer.instructions");
    expect(
      BOOKING_MESSAGE_DEFINITION_BY_KEY.get("paymentRequest.bankTransfer.instructions")?.carriesPaymentInstructions,
    ).toBe(true);
    expect([...PAYMENT_INSTRUCTION_EMAIL_TOKENS]).toEqual(["bankTransferNote"]);
    expect(emailTemplateCarriesPaymentInstructions(PAYMENT_TEMPLATE)).toBe(true);
    expect(emailTemplateCarriesPaymentInstructions(TEMPLATE.key)).toBe(false);
  });

  it("refuses, through the dispatch path, a connection changing every template that allows such a token", async () => {
    // Computed from the declaration and the flags, independently of the helper the route calls.
    const flaggedTokens = Object.entries(EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES)
      .filter(([, messageKey]) => BOOKING_MESSAGE_DEFINITION_BY_KEY.get(messageKey)?.carriesPaymentInstructions)
      .map(([token]) => token);
    const covered = (await realTemplateDefinitions())
      .filter((definition) => definition.allowedTokens.some((token) => flaggedTokens.includes(token)))
      .map((definition) => definition.key);
    expect(covered).toContain(PAYMENT_TEMPLATE);
    for (const templateName of covered) {
      // The lane's probe: the token dropped and a fixed account written in its place.
      const { request } = buildActionRequest(
        findMcpAction("update_email_template")!,
        { templateName, bodyText: "Hi {{firstName}}, pay into 12-3456-7890123-00 today." },
        true,
      );
      const response = await putTemplate(request as never);
      expect(response.status, templateName).toBe(403);
      expect(await response.json(), templateName).toEqual({ error: EMAIL_TEMPLATE_PAYMENT_INSTRUCTIONS_WEBSITE_ONLY });
    }
    expect(h.prisma.emailTemplateOverride.upsert).not.toHaveBeenCalled();
    expect(h.prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it("still lets a connection reset such a template to its default", async () => {
    h.prisma.emailTemplateOverride.findUnique.mockResolvedValue({ ...OVERRIDE, templateName: PAYMENT_TEMPLATE });
    h.prisma.emailTemplateOverride.deleteMany.mockResolvedValue({ count: 1 });
    const { request } = buildActionRequest(findMcpAction("reset_email_template")!, { templateName: PAYMENT_TEMPLATE }, true);
    const response = await resetTemplate(request as never);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reset: true });
  });

  it("still lets the website reach that template's save", async () => {
    const request = new NextRequest(new URL("/api/admin/email-templates", "https://club.example.test"), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ templateName: PAYMENT_TEMPLATE, subject: "Payment needed" }),
    });
    const response = await putTemplate(request as never);
    expect(response.status).not.toBe(403);
  });

  it("classifies every runtime export of the booking-message modules as wording or not", () => {
    expect(unclassifiedBookingMessageExports()).toEqual([]);
    expect(missingClassifiedBookingMessageExports()).toEqual([]);
  });

  it("classifies every runtime export of each allow-listed reader as a wording wrapper or not", () => {
    expect(allowListedFilesMissingExportClassification()).toEqual([]);
    expect(unclassifiedAllowListedExports()).toEqual([]);
    expect(missingClassifiedAllowListedExports()).toEqual([]);
    expect(wordingWrappersNamedDefault()).toEqual([]);
  });

  // Walks every production file under src/, so it carries the shared census budget.
  // The walk does not cover files outside src/ (scripts/, prisma/, e2e/, load/)
  // or extensions other than .ts and .tsx.
  it("finds every module that reads or renders booking-message wording, so a new email token built from one is declared", { timeout: CENSUS_TIMEOUT_MS }, () => {
    // A module reading or rendering booking-message wording outside the booking-message modules
    // could put it into an email token. Each such token must sit in
    // EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES, or the refusal above cannot see it.
    // After comment-strip, intended hits are value imports, calls, aliases, re-exports, and
    // identifier string literals (fail closed). Type-only imports of these function names would
    // also hit. `wizard-error-actions.tsx` is one such type-only import, allow-listed below.
    // Comments are not hits.
    // Raw text is tested first; stripComments runs only on a raw hit. A hit that lives only in
    // a comment is then dropped, so the result matches stripping every file.
    const readers = findBookingMessageWordingReaders(join(process.cwd(), "src"), "src");
    // undeclared: declare the file in EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES if it builds an
    // email token from booking-message wording, or allow-list it in NOT_EMAIL_TOKEN_READERS
    // with the reason it does not. The allow-list is by file, so a later email token added
    // inside an allow-listed file is not seen by this census.
    expect(
      censusMismatches(readers),
      "Declare a new reader in EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES if it builds an email token from booking-message wording, or allow-list it with the reason it does not. The allow-list is by file, so a later email token added inside an allow-listed file is not seen by this census.",
    ).toEqual({ undeclared: [], missing: [], staleAllowList: [] });
  });

  it("fails the census when a fixture module loads a flagged message through loadEffectiveBookingMessages", { timeout: CENSUS_TIMEOUT_MS }, () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "booking-message-census-"));
    try {
      writeFileSync(
        join(fixtureRoot, "credit-released-payment-request-token.ts"),
        [
          'import { loadEffectiveBookingMessages } from "@/lib/booking-message-settings";',
          "",
          "export async function creditReleasedPaymentRequestTokens() {",
          "  const messages = await loadEffectiveBookingMessages();",
          '  const instructions = messages.find((message) => message.key === "paymentRequest.bankTransfer.instructions");',
          '  return { bankTransferNote: instructions?.bodyText ?? "" };',
          "}",
          "",
        ].join("\n"),
      );
      const readers = findBookingMessageWordingReaders(fixtureRoot);
      expect(readers).toEqual(["credit-released-payment-request-token.ts"]);
      expect(censusMismatches(readers).undeclared).toEqual(["credit-released-payment-request-token.ts"]);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("treats an alias of loadEffectiveBookingMessages as a wording reader", { timeout: CENSUS_TIMEOUT_MS }, () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "booking-message-census-alias-"));
    try {
      writeFileSync(
        join(fixtureRoot, "alias-reader.ts"),
        [
          'import { loadEffectiveBookingMessages } from "@/lib/booking-message-settings";',
          "const load = loadEffectiveBookingMessages;",
          "export { load };",
          "",
        ].join("\n"),
      );
      expect(findBookingMessageWordingReaders(fixtureRoot)).toEqual(["alias-reader.ts"]);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("treats a re-export of loadEffectiveBookingMessages as a wording reader", { timeout: CENSUS_TIMEOUT_MS }, () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "booking-message-census-reexport-"));
    try {
      writeFileSync(
        join(fixtureRoot, "reexport-reader.ts"),
        'export { loadEffectiveBookingMessages } from "@/lib/booking-message-settings";\n',
      );
      expect(findBookingMessageWordingReaders(fixtureRoot)).toEqual(["reexport-reader.ts"]);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("fails the census when a fixture module renders booking-detail wording onto an email token", { timeout: CENSUS_TIMEOUT_MS }, () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "booking-message-census-wrapper-"));
    try {
      writeFileSync(
        join(fixtureRoot, "booking-detail-email-token.ts"),
        [
          'import { renderBookingDetailMessages } from "@/app/(authenticated)/bookings/[id]/_lib/booking-detail-messages";',
          "",
          "export function bookingDetailEmailTokens(input: Parameters<typeof renderBookingDetailMessages>[0]) {",
          "  const messages = renderBookingDetailMessages(input);",
          "  return { bankTransferNote: messages.internetBankingPendingDescription };",
          "}",
          "",
        ].join("\n"),
      );
      const readers = findBookingMessageWordingReaders(fixtureRoot);
      expect(readers).toEqual(["booking-detail-email-token.ts"]);
      expect(censusMismatches(readers).undeclared).toEqual(["booking-detail-email-token.ts"]);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});

/**
 * Runtime exports that return or render booking-message wording. The matcher is
 * built from this set (`INV-SSOT`): a new wording export fails classification
 * until it is named here, and a stale name fails until it is removed.
 * `BOOKING_MESSAGE_DEFINITIONS` and `BOOKING_MESSAGE_DEFINITION_BY_KEY` carry
 * the same `defaultBody` text as `getDefaultBookingMessages()`.
 */
const WORDING_EXPORTS = [
  "loadEffectiveBookingMessages",
  "loadPublicBookingMessages",
  "getDefaultBookingMessages",
  "BOOKING_MESSAGE_DEFINITIONS",
  "BOOKING_MESSAGE_DEFINITION_BY_KEY",
  "renderBookingMessageTemplate",
  "renderClientBookingMessage",
] as const;

/**
 * Runtime exports that do not carry message wording: merge values, validators,
 * constants and refusal strings. Types are erased, so they never appear here.
 */
const NOT_WORDING_EXPORTS = [
  "BOOKING_MESSAGE_KEYS",
  "BOOKING_PAYMENT_INSTRUCTIONS_WEBSITE_ONLY",
  "EMAIL_TEMPLATE_PAYMENT_INSTRUCTIONS_WEBSITE_ONLY",
  "extractBookingMessageTokens",
  "validateBookingMessageContent",
  "buildBookingMessageGlobalData",
  "buildSampleBookingMessageData",
] as const;

/**
 * Prisma's override table holds the club's saved wording. A module that reads
 * it names none of the wording exports, so the matcher includes this name too.
 */
const OVERRIDE_TABLE = "bookingMessageOverride";

const HOME_MODULES = [
  "src/lib/booking-message-definitions.ts",
  "src/lib/booking-message-settings.ts",
] as const;

const DECLARED_TOKEN_BUILDERS = [
  // Declares `bankTransferNote` in EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES.
  "src/lib/credit-release-bank-transfer.ts",
] as const;

/**
 * Readers that load or render booking-message wording without building an email
 * `templateData`. Each reason states what the file does with the wording. A
 * stale entry fails the census. The allow-list is by file: a later email token
 * added inside an allow-listed file is not seen by this census.
 */
const NOT_EMAIL_TOKEN_READERS: Readonly<Record<string, string>> = {
  "src/app/api/admin/booking-messages/route.ts":
    "GET returns loadEffectiveBookingMessages() as JSON for the editor and list_booking_message_wording. PUT reads the definition flag and writes bookingMessageOverride. Builds no email templateData.",
  "src/app/api/admin/booking-messages/preview/route.ts":
    "Renders the request draft with sample data into { rendered } JSON. Builds no email templateData.",
  "src/app/api/admin/booking-messages/reset/route.ts":
    "Reads the definition flag and label, then deletes a bookingMessageOverride row. Builds no email templateData.",
  "src/app/api/booking-messages/route.ts":
    "Returns public bodies and club tokens as JSON for the UI and get_booking_messages. Builds no email templateData.",
  "src/app/(authenticated)/bookings/[id]/page.tsx":
    "Loads the map, calls renderBookingDetailMessages, and passes the strings to page renderers and BookingStatusSection. Builds no email templateData.",
  "src/app/(authenticated)/bookings/[id]/_lib/booking-detail-messages.ts":
    "Renders five member-page strings. Callers are bookings/[id]/page.tsx and booking-status-section.tsx, which put them on screen. Builds no email templateData.",
  "src/app/(authenticated)/bookings/[id]/_components/booking-status-section.tsx":
    "Calls renderBookingDetailMessages and puts the strings on BookingStatusBanners. Builds no email templateData.",
  "src/app/(public)/pay/[token]/page.tsx":
    "Renders the payment-link sentence into a <p>. Builds no email templateData.",
  "src/app/(authenticated)/book/_hooks/use-booking-wizard.ts":
    "Renders three payment-method descriptions and returns them to the wizard. Callers are book/page.tsx and a type-only import in wizard-error-actions.tsx. Builds no email templateData.",
  "src/app/(authenticated)/book/page.tsx":
    "Calls useBookingWizard and passes the three payment-method descriptions to ReviewStep. Builds no email templateData.",
  "src/app/(authenticated)/book/_components/wizard-error-actions.tsx":
    "Type-only import of useBookingWizard for the wizard return type. Builds no email templateData.",
  "src/app/(website-dynamic)/join/[code]/member-group-join-panel.tsx":
    "Renders join and pay copy into JSX. Builds no email templateData.",
  "src/components/group-booking/organiser-group-booking-card.tsx":
    "Renders invoice-sent and internet-banking copy into JSX. Builds no email templateData.",
  "src/components/switch-to-internet-banking-button.tsx":
    "Default confirm-dialog sentence for the button. Builds no email templateData.",
  "src/lib/email-template-payment-instructions.ts":
    "Reads carriesPaymentInstructions from BOOKING_MESSAGE_DEFINITION_BY_KEY to decide which templates a connection may not edit. Builds no email templateData.",
};

type AllowListedExportRole = "wording-wrapper" | "returns-no-wording";

type AllowListedExportClassification = {
  readonly role: AllowListedExportRole;
  readonly reason: string;
};

/**
 * Every runtime export of each allow-listed file. A wording wrapper is added to
 * the matcher so its callers are found. A new export fails until it is named
 * here (`INV-SSOT`). Types are erased, so they never appear here.
 */
const ALLOW_LISTED_FILE_EXPORTS: Readonly<
  Record<string, Readonly<Record<string, AllowListedExportClassification>>>
> = {
  "src/app/api/admin/booking-messages/route.ts": {
    GET: {
      role: "returns-no-wording",
      reason: "HTTP handler that returns the wording list as JSON. Callers do not receive a wording helper.",
    },
    PUT: {
      role: "returns-no-wording",
      reason: "HTTP handler that saves an override. Callers do not receive a wording helper.",
    },
  },
  "src/app/api/admin/booking-messages/preview/route.ts": {
    POST: {
      role: "returns-no-wording",
      reason: "HTTP handler that returns one rendered draft as JSON. Callers do not receive a wording helper.",
    },
  },
  "src/app/api/admin/booking-messages/reset/route.ts": {
    POST: {
      role: "returns-no-wording",
      reason: "HTTP handler that deletes an override. Callers do not receive a wording helper.",
    },
  },
  "src/app/api/booking-messages/route.ts": {
    GET: {
      role: "returns-no-wording",
      reason: "HTTP handler that returns public bodies as JSON. Callers do not receive a wording helper.",
    },
  },
  "src/app/(authenticated)/bookings/[id]/page.tsx": {
    metadata: {
      role: "returns-no-wording",
      reason: "Next.js page metadata. Returns no wording.",
    },
    default: {
      role: "returns-no-wording",
      reason: "Page component. Returns no wording to callers.",
    },
  },
  "src/app/(authenticated)/bookings/[id]/_lib/booking-detail-messages.ts": {
    renderBookingDetailMessages: {
      role: "wording-wrapper",
      reason:
        "Renders five member-page strings, including the flagged internet-banking pending copy. Callers must be declared or allow-listed.",
    },
  },
  "src/app/(authenticated)/bookings/[id]/_components/booking-status-section.tsx": {
    BookingStatusSection: {
      role: "returns-no-wording",
      reason: "Renders the booking-status banners. Returns no wording to callers.",
    },
  },
  "src/app/(public)/pay/[token]/page.tsx": {
    default: {
      role: "returns-no-wording",
      reason: "Page component. Returns no wording to callers.",
    },
  },
  "src/app/(authenticated)/book/_hooks/use-booking-wizard.ts": {
    useBookingWizard: {
      role: "wording-wrapper",
      reason:
        "Returns the three rendered payment-method descriptions. Callers must be declared or allow-listed.",
    },
  },
  "src/app/(authenticated)/book/page.tsx": {
    default: {
      role: "returns-no-wording",
      reason: "Page component. Returns no wording to callers.",
    },
  },
  "src/app/(authenticated)/book/_components/wizard-error-actions.tsx": {
    hasWizardErrorActions: {
      role: "returns-no-wording",
      reason: "Boolean check for whether the error box has actions. Returns no wording.",
    },
    WizardErrorActions: {
      role: "returns-no-wording",
      reason: "Error-actions component. Returns no wording to callers.",
    },
  },
  "src/app/(website-dynamic)/join/[code]/member-group-join-panel.tsx": {
    MemberGroupJoinPanel: {
      role: "returns-no-wording",
      reason: "Join panel component. Returns no wording to callers.",
    },
  },
  "src/components/group-booking/organiser-group-booking-card.tsx": {
    OrganiserGroupBookingCard: {
      role: "returns-no-wording",
      reason: "Organiser card component. Returns no wording to callers.",
    },
  },
  "src/components/switch-to-internet-banking-button.tsx": {
    SwitchToInternetBankingButton: {
      role: "returns-no-wording",
      reason: "Button component. Returns no wording to callers.",
    },
  },
  "src/lib/email-template-payment-instructions.ts": {
    PAYMENT_INSTRUCTION_EMAIL_TOKENS: {
      role: "returns-no-wording",
      reason: "Set of email token names. Carries no message wording.",
    },
    emailTemplateCarriesPaymentInstructions: {
      role: "returns-no-wording",
      reason: "Boolean check against a template's allowed tokens. Returns no wording.",
    },
  },
};

function runtimeBookingMessageExports(): string[] {
  return [...Object.keys(bookingMessageDefinitions), ...Object.keys(bookingMessageSettings)].sort();
}

function classifiedBookingMessageExports(): Set<string> {
  return new Set<string>([...WORDING_EXPORTS, ...NOT_WORDING_EXPORTS]);
}

function unclassifiedBookingMessageExports(): string[] {
  const classified = classifiedBookingMessageExports();
  return runtimeBookingMessageExports().filter((name) => !classified.has(name));
}

function missingClassifiedBookingMessageExports(): string[] {
  const runtime = new Set(runtimeBookingMessageExports());
  return [...classifiedBookingMessageExports()].filter((name) => !runtime.has(name)).sort();
}

function wordingWrapperExports(): string[] {
  const names = new Set<string>();
  for (const exports of Object.values(ALLOW_LISTED_FILE_EXPORTS)) {
    for (const [name, classification] of Object.entries(exports)) {
      if (classification.role === "wording-wrapper") names.add(name);
    }
  }
  return [...names].sort();
}

function wordingExportMatcher(): RegExp {
  const names = [...WORDING_EXPORTS, ...wordingWrapperExports(), OVERRIDE_TABLE];
  return new RegExp(`\\b(${names.map(escapeRegExp).join("|")})\\b`);
}

function isScannedSourceFile(name: string): boolean {
  return /\.tsx?$/.test(name) && !/\.(?:test|spec)\.tsx?$/.test(name);
}

function posixRelative(root: string, path: string): string {
  return relative(root, path).split("\\").join("/");
}

function sourceHasWordingHit(source: string, matcher: RegExp): boolean {
  // Test the raw text first. stripComments is the expensive step, and a file
  // with no raw hit cannot become a hit after comments are removed.
  return matcher.test(source) && matcher.test(stripComments(source));
}

function findBookingMessageWordingReaders(root: string, pathPrefix = ""): string[] {
  const matcher = wordingExportMatcher();
  const readers: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== "__tests__") walk(path);
      } else if (isScannedSourceFile(name) && sourceHasWordingHit(readFileSync(path, "utf8"), matcher)) {
        const relativePath = posixRelative(root, path);
        readers.push(pathPrefix ? `${pathPrefix}/${relativePath}` : relativePath);
      }
    }
  };
  walk(root);
  return readers.sort();
}

function declaredWordingReaders(): Set<string> {
  return new Set<string>([...HOME_MODULES, ...DECLARED_TOKEN_BUILDERS, ...Object.keys(NOT_EMAIL_TOKEN_READERS)]);
}

function censusMismatches(readers: readonly string[]): {
  undeclared: string[];
  missing: string[];
  staleAllowList: string[];
} {
  const declared = declaredWordingReaders();
  const found = new Set(readers);
  return {
    undeclared: readers.filter((reader) => !declared.has(reader)),
    missing: [...declared].filter((reader) => !found.has(reader)).sort(),
    staleAllowList: Object.entries(NOT_EMAIL_TOKEN_READERS)
      .filter(([path, reason]) => reason.trim() === "" || !found.has(path))
      .map(([path]) => path)
      .sort(),
  };
}

function runtimeExportNames(absolutePath: string): string[] {
  // Read the file the census already walks, so a new export fails classification.
  const source = stripComments(readFileSync(absolutePath, "utf8"));
  if (/\bexport\s+\*/.test(source)) {
    throw new Error(`${absolutePath} uses export *; name each re-exported runtime binding in ALLOW_LISTED_FILE_EXPORTS`);
  }
  const names = new Set<string>();
  if (/\bexport\s+default\b/.test(source)) names.add("default");
  for (const match of source.matchAll(/\bexport\s+(?:async\s+)?(?:function|class|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(match[1]!);
  }
  for (const match of source.matchAll(/\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(match[1]!);
  }
  for (const match of source.matchAll(/\bexport\s+(type\s+)?\{([^}]*)\}/g)) {
    if (match[1]) continue;
    for (const part of match[2]!.split(",")) {
      const trimmed = part.trim();
      if (trimmed === "" || trimmed.startsWith("type ")) continue;
      const exported = trimmed.split(/\s+as\s+/).pop()?.trim();
      if (exported) names.add(exported);
    }
  }
  const recognised = source
    .replace(/\bexport\s+default\b[\s\S]*?(?=\bexport\b|$)/g, " ")
    .replace(/\bexport\s+(?:type|interface)\b[\s\S]*?(?=\bexport\b|$)/g, " ")
    .replace(/\bexport\s+(?:async\s+)?(?:function|class|enum)\s+[A-Za-z_$][\w$]*/g, " ")
    .replace(/\bexport\s+(?:const|let|var)\s+[A-Za-z_$][\w$]*/g, " ")
    .replace(/\bexport\s+(?:type\s+)?\{[^}]*\}(?:\s+from\s+["'][^"']+["'])?/g, " ");
  if (/\bexport\b/.test(recognised)) {
    throw new Error(`${absolutePath} has an export form this census does not classify`);
  }
  return [...names].sort();
}

function allowListedFilesMissingExportClassification(): string[] {
  const classifiedFiles = new Set(Object.keys(ALLOW_LISTED_FILE_EXPORTS));
  const allowListed = Object.keys(NOT_EMAIL_TOKEN_READERS);
  return [
    ...allowListed.filter((path) => !classifiedFiles.has(path)),
    ...[...classifiedFiles].filter((path) => !(path in NOT_EMAIL_TOKEN_READERS)),
  ].sort();
}

function unclassifiedAllowListedExports(): string[] {
  const unclassified: string[] = [];
  for (const path of Object.keys(NOT_EMAIL_TOKEN_READERS).sort()) {
    const classified = ALLOW_LISTED_FILE_EXPORTS[path] ?? {};
    for (const name of runtimeExportNames(join(process.cwd(), path))) {
      const entry = classified[name];
      if (!entry || entry.reason.trim() === "") unclassified.push(`${path}#${name}`);
    }
  }
  return unclassified;
}

function missingClassifiedAllowListedExports(): string[] {
  const missing: string[] = [];
  for (const [path, classified] of Object.entries(ALLOW_LISTED_FILE_EXPORTS)) {
    const runtime = new Set(runtimeExportNames(join(process.cwd(), path)));
    for (const name of Object.keys(classified).sort()) {
      if (!runtime.has(name)) missing.push(`${path}#${name}`);
    }
  }
  return missing.sort();
}

function wordingWrappersNamedDefault(): string[] {
  return wordingWrapperExports().filter((name) => name === "default");
}

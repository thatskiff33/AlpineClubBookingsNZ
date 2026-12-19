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
import { EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES, SAMPLE_BANK_TRANSFER_OFFER } from "@/lib/credit-release-bank-transfer";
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
import { hasExport } from "@/lib/step-up-route-census-ast";
import ts from "typescript";
import { Prisma } from "@prisma/client";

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

  it("classifies every runtime export of each declared token builder and allow-listed reader as a wording wrapper or not", () => {
    expect(filesMissingExportClassification()).toEqual([]);
    expect(unclassifiedFileExports()).toEqual([]);
    expect(missingClassifiedFileExports()).toEqual([]);
    expect(wordingWrappersNamedDefault()).toEqual([]);
  });

  it("names, for each declared token builder, only tokens the refusal already knows", () => {
    expect(undeclaredBuilderTokens()).toEqual([]);
  });

  it("lists no file both as a declared token builder and as an allow-listed reader", () => {
    expect(Object.keys(DECLARED_TOKEN_BUILDERS).filter((path) => path in NOT_EMAIL_TOKEN_READERS)).toEqual([]);
  });

  it("puts booking-message wording, in each declared token builder, only on that builder's declared tokens", () => {
    expect(
      builderKeyMismatches(),
      "A declared builder is checked by key as well as by file: a key whose value carries booking-message wording (a wording name, the offer's wording field, or a local binding marked from one) must be one of its declared tokens in DECLARED_TOKEN_BUILDERS (and in EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES), or a reasoned entry in DECLARED_BUILDER_NON_TOKEN_KEYS whose value comes only from that entry's one wording name.",
    ).toEqual({ undeclaredKeys: [], staleNonTokenKeys: [] });
  });

  // Walks every production file under src/, so it carries the shared census budget.
  // The walk does not cover files outside src/ (scripts/, prisma/, e2e/, load/)
  // or extensions other than .ts and .tsx.
  it("finds every module that reads or renders booking-message wording, so a new email token built from one is declared", { timeout: CENSUS_TIMEOUT_MS }, () => {
    // A module reading or rendering booking-message wording outside the booking-message modules
    // could put it into an email token. Each such token must sit in
    // EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES, or the refusal above cannot see it.
    // The rule is closed under "one more hop": every file this finds is a home module, a
    // declared token builder or an allow-listed reader, and every runtime export of each is
    // classified (the case above). Each wording wrapper among those exports joins the matcher,
    // so every caller of a wrapper is found in turn and must itself be declared or allow-listed,
    // with its own exports classified. A new wrapper anywhere in the chain therefore fails here
    // until its callers are accounted for.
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
      "Declare a new reader in EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES if it builds an email token from booking-message wording, or allow-list it with the reason it does not. The allow-list is by file, so a later email token added inside an allow-listed file is not seen by this census. Declared builders are checked by key as well as by file, in the case above.",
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

  it("fails the census when a fixture module puts a declared builder's offer on another email token", { timeout: CENSUS_TIMEOUT_MS }, () => {
    withFixtureFiles(
      {
        "payment-details-token.ts": [
          'import { loadBankTransferOffer } from "@/lib/credit-release-bank-transfer";',
          "",
          "export async function paymentDetailsTokens(invoiceNumber: string) {",
          "  const offer = await loadBankTransferOffer(invoiceNumber);",
          '  return { paymentDetails: offer?.instructions ?? "" };',
          "}",
          "",
        ].join("\n"),
      },
      (fixtureRoot) => {
        const readers = findBookingMessageWordingReaders(fixtureRoot);
        expect(readers).toEqual(["payment-details-token.ts"]);
        expect(censusMismatches(readers).undeclared).toEqual(["payment-details-token.ts"]);
      },
    );
  });

  it("finds a module that reads the override table and names nothing else", { timeout: CENSUS_TIMEOUT_MS }, () => {
    withFixtureFiles(
      {
        "override-reader.ts": [
          'import { prisma } from "@/lib/prisma";',
          "",
          "export async function savedWording() {",
          "  return prisma.bookingMessageOverride.findMany();",
          "}",
          "",
        ].join("\n"),
      },
      (fixtureRoot) => {
        expect(findBookingMessageWordingReaders(fixtureRoot)).toEqual(["override-reader.ts"]);
      },
    );
  });

  it("matches the override table by a real Prisma delegate the settings module reads", () => {
    const modelName = OVERRIDE_TABLE.charAt(0).toUpperCase() + OVERRIDE_TABLE.slice(1);
    expect(Object.values(Prisma.ModelName)).toContain(modelName);
    const settingsSource = stripComments(readFileSync(join(process.cwd(), "src/lib/booking-message-settings.ts"), "utf8"));
    expect(settingsSource).toMatch(new RegExp(`\\bprisma\\.${escapeRegExp(OVERRIDE_TABLE)}\\.`));
  });
});

describe("runtimeExportNames, the census's export reader", () => {
  const namesOf = (source: string, fileName = "exports.ts"): string[] => {
    let names: string[] = [];
    withFixtureFiles({ [fileName]: source }, (fixtureRoot) => {
      names = runtimeExportNames(join(fixtureRoot, fileName));
    });
    return names;
  };

  it("names a renamed export by its exported name", () => {
    expect(namesOf("const a = 1;\nexport { a as b };\n")).toEqual(["b"]);
  });

  it("throws on export * from, whose names it cannot list", () => {
    expect(() => namesOf('export * from "./elsewhere";\n')).toThrow(/export \*/);
  });

  it("names export default as default", () => {
    expect(namesOf("export default function Page() { return null; }\n")).toEqual(["default"]);
    expect(namesOf("const value = 1;\nexport default value;\n")).toEqual(["default"]);
  });

  it("names every declarator of a multi-declarator const", () => {
    expect(namesOf("export const a = 1, b = () => 2;\n")).toEqual(["a", "b"]);
  });

  it("ignores type-only exports", () => {
    expect(
      namesOf(
        [
          "type Hidden = string;",
          "export type Shape = { a: string };",
          "export interface Thing { b: number }",
          "export type { Hidden };",
          "const kept = 1;",
          "export { type Hidden as Alias, kept };",
          "",
        ].join("\n"),
      ),
    ).toEqual(["kept"]);
  });
});

describe("wordingSourcesByKey, the declared builders' key reader", () => {
  const declaredOnly = 'const templateData = { bankTransferNote: bankTransferNoteText(offer) };\n';

  it("passes a declared builder whose wording sits only on its declared key", () => {
    expect(builderKeysOf(declaredOnly)).toEqual(["bankTransferNote"]);
    expect(undeclaredWordingKeys("src/lib/email/booking.ts", builderSourcesOf(declaredOnly))).toEqual([]);
  });

  it("reports a second key carrying the wording in a property assignment", () => {
    const text = 'const templateData = { bankTransferNote: bankTransferNoteText(offer), paymentDetails: bankTransferNoteText(offer) };\n';
    expect(undeclaredWordingKeys("src/lib/email/booking.ts", builderSourcesOf(text))).toEqual([
      "src/lib/email/booking.ts#paymentDetails (from bankTransferNoteText)",
    ]);
  });

  it("reports a key inside a spread object literal and reads through the spread", () => {
    const text = 'const templateData = { ...(flag ? { bankTransferNote: bankTransferNoteText(offer), paymentDetails: `${bankTransferNoteText(offer)}` } : {}) };\n';
    expect(builderKeysOf(text)).toEqual(["bankTransferNote", "paymentDetails"]);
  });

  it("reports a shorthand property named after a wording export", () => {
    expect(builderKeysOf("const templateData = { bankTransferNote: bankTransferNoteText(offer), loadBankTransferOffer };\n")).toEqual([
      "bankTransferNote",
      "loadBankTransferOffer",
    ]);
  });

  it("reports a method or accessor whose body names the wording", () => {
    expect(builderKeysOf("const data = { get paymentDetails() { return bankTransferNoteText(offer); } };\n")).toEqual(["paymentDetails"]);
    expect(builderKeysOf("const data = { paymentDetails() { return bankTransferNoteText(offer); } };\n")).toEqual(["paymentDetails"]);
  });

  it("reports an assignment to a property, by dot or by string key", () => {
    expect(builderKeysOf("templateData.paymentDetails = bankTransferNoteText(offer);\n")).toEqual(["paymentDetails"]);
    expect(builderKeysOf('templateData["paymentDetails"] = bankTransferNoteText(offer);\n')).toEqual(["paymentDetails"]);
  });

  it("names the outer key only when its value names the wording outside a nested object literal", () => {
    expect(builderKeysOf("const send = { templateData: { bankTransferNote: bankTransferNoteText(offer) } };\n")).toEqual([
      "bankTransferNote",
    ]);
    expect(builderKeysOf("const send = { html: render(() => creditReleasedPaymentRequestTemplate({ bankTransfer })) };\n")).toEqual([
      "html",
    ]);
  });

  it("throws on a key it cannot name", () => {
    expect(() => builderKeysOf("const data = { [tokenName]: bankTransferNoteText(offer) };\n")).toThrow(/computed key/);
    expect(() => builderKeysOf("const data = { ...tokensFrom(bankTransferNoteText(offer)) };\n")).toThrow(/spread/);
    expect(() => builderKeysOf("templateData[tokenName] = bankTransferNoteText(offer);\n")).toThrow(/element access/);
  });

  it("ignores keys whose value names no wording", () => {
    expect(builderKeysOf("const data = { ...club, paymentReference: reference, bankTransfer };\n")).toEqual([]);
  });

  it("reports a key that reads the offer's wording field or a wording name, by dot or by string key", () => {
    expect(builderSourcesOf("const templateData = { paymentDetails: offer.instructions };\n")).toEqual(
      new Map([["paymentDetails", [".instructions"]]]),
    );
    expect(builderKeysOf('const templateData = { paymentDetails: bankTransfer?.["instructions"] ?? "" };\n')).toEqual([
      "paymentDetails",
    ]);
    expect(builderKeysOf("const templateData = { paymentReference: offer.reference };\n")).toEqual([]);
    expect(builderKeysOf('const templateData = { paymentDetails: wording["bankTransferNoteText"](offer) };\n')).toEqual([
      "paymentDetails",
    ]);
  });

  it("reports a key whose value names a local binding marked from a wording name one hop earlier", () => {
    expect(
      builderSourcesOf("const note = bankTransferNoteText(offer);\nconst templateData = { bankTransferNote: note, paymentDetails: note };\n"),
    ).toEqual(
      new Map([
        ["bankTransferNote", ["bankTransferNoteText"]],
        ["paymentDetails", ["bankTransferNoteText"]],
      ]),
    );
    expect(builderKeysOf("let note = \"\";\nnote = offer.instructions;\ntemplateData.paymentDetails = note;\n")).toEqual([
      "paymentDetails",
    ]);
    expect(builderKeysOf("const note = bankTransferNoteText(offer);\nconst templateData = { note };\n")).toEqual(["note"]);
    expect(
      builderKeysOf("function note() { return bankTransferNoteText(offer); }\nconst templateData = { paymentDetails: note() };\n"),
    ).toEqual(["paymentDetails"]);
    expect(builderKeysOf("let note = \"\";\nnote ??= bankTransferNoteText(offer);\ntemplateData.paymentDetails += note;\n")).toEqual([
      "paymentDetails",
    ]);
    expect(
      builderKeysOf(
        "export const note = 1;\nfunction build() { const note = bankTransferNoteText(offer); return { paymentDetails: note }; }\n",
      ),
    ).toEqual(["paymentDetails"]);
  });

  it("allows a non-token key only for the one wording name its entry names", () => {
    const fromItsWrapper = "const send = { html: render(() => creditReleasedPaymentRequestTemplate({ bankTransfer })) };\n";
    const fromAnotherWrapper = "const send = { html: render(() => bankTransferNoteHtml(offer)) };\n";
    expect(undeclaredWordingKeys("src/lib/email/booking.ts", builderSourcesOf(fromItsWrapper))).toEqual([]);
    expect(undeclaredWordingKeys("src/lib/email/booking.ts", builderSourcesOf(fromAnotherWrapper))).toEqual([
      "src/lib/email/booking.ts#html (from bankTransferNoteHtml)",
    ]);
    expect(undeclaredWordingKeys("src/lib/email/booking.ts", builderSourcesOf(fromItsWrapper + fromAnotherWrapper))).toEqual([
      "src/lib/email/booking.ts#html (from bankTransferNoteHtml, creditReleasedPaymentRequestTemplate)",
    ]);
    expect(staleNonTokenKeys("src/lib/email/booking.ts", builderSourcesOf(fromAnotherWrapper))).toEqual(["src/lib/email/booking.ts#html"]);
  });
});

describe("offerWordingFields, the offer's wording fields", () => {
  const names = (): Set<string> => new Set(wordingNames());

  it("classifies every field of the real offer, read from its declared builder module", () => {
    expect(DECLARED_TOKEN_BUILDERS).toHaveProperty([OFFER_MODULE]);
    expect([...realOfferWordingFields(), ...Object.keys(OFFER_FIELDS_WITHOUT_WORDING)].sort()).toEqual(
      Object.keys(SAMPLE_BANK_TRANSFER_OFFER).sort(),
    );
  });

  it("throws when an offer field is neither filled with wording nor listed without it", () => {
    const text =
      "export type BankTransferOffer = { instructions: string; reference: string; payee: string };\n" +
      "export function loadOffer() { const body = renderBookingMessageTemplate(\"\", {}); return { instructions: body, reference: \"\", payee: \"\" }; }\n";
    expect(() => offerWordingFields(parseSource("offer.ts", text), names())).toThrow(/payee must be either/);
  });

  it("throws when an offer field is both filled with wording and listed without it", () => {
    const text =
      "export type BankTransferOffer = { instructions: string; reference: string };\n" +
      "export function loadOffer() { const body = renderBookingMessageTemplate(\"\", {}); return { instructions: body, reference: body }; }\n";
    expect(() => offerWordingFields(parseSource("offer.ts", text), names())).toThrow(/reference must be either/);
  });

  it("classifies an offer member named by a string literal", () => {
    const text =
      "export type BankTransferOffer = { instructions: string; reference: string; \"payee\": string };\n" +
      "export function loadOffer() { const body = renderBookingMessageTemplate(\"\", {}); return { instructions: body, reference: \"\", payee: \"\" }; }\n";
    expect(() => offerWordingFields(parseSource("offer.ts", text), names())).toThrow(/payee must be either/);
  });

  it("throws on an offer member whose name is neither an identifier nor a string literal", () => {
    const text =
      "export type BankTransferOffer = { instructions: string; reference: string; [key: string]: string };\n" +
      "export function loadOffer() { const body = renderBookingMessageTemplate(\"\", {}); return { instructions: body, reference: \"\" }; }\n";
    expect(() => offerWordingFields(parseSource("offer.ts", text), names())).toThrow(/member it cannot name/);
  });

  it("throws when the offer type is missing", () => {
    const text = "export function loadOffer() { const body = renderBookingMessageTemplate(\"\", {}); return { instructions: body }; }\n";
    expect(() => offerWordingFields(parseSource("offer.ts", text), names())).toThrow(/declares no object type/);
  });

  it("throws when no field of the offer type is filled with wording", () => {
    const text = "export type BankTransferOffer = { instructions: string; reference: string };\nexport const offer = { instructions: \"\", reference: \"\" };\n";
    expect(() => offerWordingFields(parseSource("offer.ts", text), names())).toThrow(/fills no field/);
  });
});

/** Writes fixture files under a fresh OS temp directory and removes it afterwards. */
function withFixtureFiles(files: Readonly<Record<string, string>>, run: (fixtureRoot: string) => void): void {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "booking-message-census-fixture-"));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(fixtureRoot, name), content);
    run(fixtureRoot);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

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
 * Raw SQL against the table ("BookingMessageOverride" in a query string) is not
 * seen by this census.
 */
const OVERRIDE_TABLE = "bookingMessageOverride";

const HOME_MODULES = [
  "src/lib/booking-message-definitions.ts",
  "src/lib/booking-message-settings.ts",
] as const;

/**
 * Files that put booking-message wording on an email token, each with the
 * tokens it fills. Every token named here must be declared in
 * EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES, which the refusal reads.
 */
const DECLARED_TOKEN_BUILDERS: Readonly<Record<string, readonly string[]>> = {
  // Declares `bankTransferNote` in EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES.
  "src/lib/credit-release-bank-transfer.ts": ["bankTransferNote"],
  // sendAdditionalPaymentReminderEmail puts bankTransferNoteText(offer) on `bankTransferNote`.
  "src/lib/email/booking.ts": ["bankTransferNote"],
  // sampleValue previews `bankTransferNote` with bankTransferNoteText(SAMPLE_BANK_TRANSFER_OFFER).
  "src/lib/email-message-registry.ts": ["bankTransferNote"],
};

/**
 * Keys in a declared token builder whose value carries booking-message wording
 * but which are not email tokens, each with the one wording name its value may
 * come from and its reason. Every other such key must be one of that builder's
 * declared tokens. A key that also carries wording from any other source fails,
 * and an entry whose key or `from` the file no longer shows is stale.
 */
const DECLARED_BUILDER_NON_TOKEN_KEYS: Readonly<
  Record<string, Readonly<Record<string, { readonly from: string; readonly reason: string }>>>
> = {
  "src/lib/credit-release-bank-transfer.ts": {
    instructions: {
      from: "renderBookingMessageTemplate",
      reason:
        "loadBankTransferOffer builds the offer's own instructions field from the rendered bank-transfer message. It is a field of the offer, not a templateData token; the offer reaches an email only through bankTransferNote or the built-in HTML.",
    },
  },
  "src/lib/email/booking.ts": {
    html: {
      from: "creditReleasedPaymentRequestTemplate",
      reason:
        "sendEmail's html is the built-in credit-released-payment-request HTML from creditReleasedPaymentRequestTemplate, code the club cannot edit. It is not a templateData token; a saved override replaces it, and the override's body reaches the offer only through {{bankTransferNote}}.",
    },
  },
};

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
  "src/lib/credit-release-reminder-gate.ts":
    "Calls loadBankTransferOffer and returns the offer in its gate to the reminder senders. Builds no email templateData.",
  "src/lib/additional-payment-resend-service.ts":
    "Passes gate.bankTransfer to sendAdditionalPaymentReminderEmail (email/booking.ts, a declared builder). Builds no email templateData.",
  "src/lib/cron-additional-payment-reminders.ts":
    "Passes prepared.bankTransfer to sendAdditionalPaymentReminderEmail (email/booking.ts, a declared builder). Builds no email templateData.",
  "src/lib/email-templates/booking-reminders.ts":
    "Puts bankTransferNoteHtml(offer) into the built-in HTML of credit-released-payment-request, code the club cannot edit. That template's editable body carries the offer only through {{bankTransferNote}}. Builds no email templateData.",
  "src/lib/email-template-payment-instructions.ts":
    "Reads carriesPaymentInstructions from BOOKING_MESSAGE_DEFINITION_BY_KEY to decide which templates a connection may not edit. Builds no email templateData.",
};

type ExportRole = "wording-wrapper" | "returns-no-wording";

type ExportClassification = {
  readonly role: ExportRole;
  readonly reason: string;
};

const SENDS_EMAIL_RETURNS_OUTCOME: ExportClassification = {
  role: "returns-no-wording",
  reason: "Sends one email and returns its send outcome. Returns no wording to callers.",
};

/**
 * Every runtime export of each declared token builder and each allow-listed
 * file. A wording wrapper is added to the matcher so its callers are found. A
 * new export fails until it is named here (`INV-SSOT`). Types are erased, so
 * they never appear here.
 */
const CLASSIFIED_FILE_EXPORTS: Readonly<Record<string, Readonly<Record<string, ExportClassification>>>> = {
  "src/lib/credit-release-bank-transfer.ts": {
    EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES: {
      role: "returns-no-wording",
      reason: "Map of email token names to booking-message keys. Carries no message wording.",
    },
    loadBankTransferOffer: {
      role: "wording-wrapper",
      reason: "Returns the club's rendered bank-transfer instructions. Callers must be declared or allow-listed.",
    },
    bankTransferNoteText: {
      role: "wording-wrapper",
      reason: "Formats an offer's instructions as the bankTransferNote text. Callers must be declared or allow-listed.",
    },
    bankTransferNoteHtml: {
      role: "wording-wrapper",
      reason: "Formats an offer's instructions as an HTML paragraph. Callers must be declared or allow-listed.",
    },
    SAMPLE_BANK_TRANSFER_OFFER: {
      role: "returns-no-wording",
      reason: "Fixed placeholder account for the editor's preview. Not the club's saved wording.",
    },
  },
  "src/lib/email/booking.ts": {
    sendBookingConfirmedEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendBookingPendingEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendBookingPolicyExceptionApprovedEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendBookingPolicyExceptionRefusedEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendBookingBumpedEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendBookingGuestsCancelledEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendBookingCancelledEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendSplitGuestPortionCancelledEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendBookingReviewApprovedEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendBookingReviewRejectedEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendCheckinReminderEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendPreArrivalReminderEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendWholeLodgeGuestNamesReminderEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendAdditionalPaymentReminderEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendBookingModifiedEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendPolicyExceptionRequestExpiredEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendHostingCoverageLostEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendSetupIntentFailedEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendSupersededPaymentRefundedEmail: SENDS_EMAIL_RETURNS_OUTCOME,
    sendSavedCardChargeFailedEmail: SENDS_EMAIL_RETURNS_OUTCOME,
  },
  "src/lib/email-message-registry.ts": {
    EXTRA_TEMPLATE_TOKENS: {
      role: "returns-no-wording",
      reason: "Lists token names per template. Carries no message wording.",
    },
    sampleValue: {
      role: "returns-no-wording",
      reason:
        "Returns fixed preview samples. For bankTransferNote that is SAMPLE_BANK_TRANSFER_OFFER, never the club's saved wording.",
    },
    EMAIL_TEMPLATE_DEFINITIONS: {
      role: "returns-no-wording",
      reason: "Template defaults name {{bankTransferNote}} as a token. They carry no booking-message wording.",
    },
    EMAIL_TEMPLATE_KEY_SET: {
      role: "returns-no-wording",
      reason: "Set of template keys. Carries no message wording.",
    },
    APPROVED_EMAIL_TEMPLATE_TOKEN_SET: {
      role: "returns-no-wording",
      reason: "Set of token names. Carries no message wording.",
    },
    getEmailTemplateDefinition: {
      role: "returns-no-wording",
      reason: "Looks up one template definition. Carries no booking-message wording.",
    },
    isAdminSystemTemplate: {
      role: "returns-no-wording",
      reason: "Boolean check on a template key. Returns no wording.",
    },
    getDefaultDeliveryMode: {
      role: "returns-no-wording",
      reason: "Returns a delivery-mode value. Returns no wording.",
    },
  },
  "src/lib/credit-release-reminder-gate.ts": {
    resolveCreditReleaseReminderGate: {
      role: "wording-wrapper",
      reason: "Returns loadBankTransferOffer's offer in its gate. Callers must be declared or allow-listed.",
    },
    prepareCreditReleaseReminder: {
      role: "wording-wrapper",
      reason: "Returns the gate's offer as bankTransfer. Callers must be declared or allow-listed.",
    },
  },
  "src/lib/additional-payment-resend-service.ts": {
    resendAdditionalPaymentEmail: {
      role: "returns-no-wording",
      reason: "Returns ok, sentAt and the amount, or an error status. Returns no wording.",
    },
  },
  "src/lib/cron-additional-payment-reminders.ts": {
    sendAdditionalPaymentReminders: {
      role: "returns-no-wording",
      reason: "Returns reminder settings and booking-id lists. Returns no wording.",
    },
  },
  "src/lib/email-templates/booking-reminders.ts": {
    checkinReminderTemplate: {
      role: "returns-no-wording",
      reason: "Built-in check-in reminder HTML. Takes no bank-transfer offer.",
    },
    preArrivalReminderTemplate: {
      role: "returns-no-wording",
      reason: "Built-in pre-arrival reminder HTML. Takes no bank-transfer offer.",
    },
    additionalPaymentReminderTemplate: {
      role: "returns-no-wording",
      reason: "Built-in additional-payment reminder HTML. Takes no bank-transfer offer.",
    },
    creditReleasedPaymentRequestTemplate: {
      role: "wording-wrapper",
      reason: "Returns built-in HTML carrying the offer's instructions. Callers must be declared or allow-listed.",
    },
    wholeLodgeGuestNamesReminderTemplate: {
      role: "returns-no-wording",
      reason: "Built-in guest-names reminder HTML. Takes no bank-transfer offer.",
    },
  },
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
  for (const exports of Object.values(CLASSIFIED_FILE_EXPORTS)) {
    for (const [name, classification] of Object.entries(exports)) {
      if (classification.role === "wording-wrapper") names.add(name);
    }
  }
  return [...names].sort();
}

/** Every name the census treats as carrying booking-message wording: the matcher's names. */
function wordingNames(): string[] {
  return [...WORDING_EXPORTS, ...wordingWrapperExports(), OVERRIDE_TABLE];
}

function wordingExportMatcher(): RegExp {
  return new RegExp(`\\b(${wordingNames().map(escapeRegExp).join("|")})\\b`);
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
  return new Set<string>([...HOME_MODULES, ...Object.keys(DECLARED_TOKEN_BUILDERS), ...Object.keys(NOT_EMAIL_TOKEN_READERS)]);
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

/**
 * Every runtime export name of one source file, read with the TypeScript parser
 * so a new export fails classification. Type-only exports are erased and
 * skipped. A form whose names this reader cannot list (`export *`, a
 * destructured declaration, `export =`, an exported namespace) throws, so it
 * fails closed rather than hiding a binding.
 */
function runtimeExportNames(absolutePath: string): string[] {
  const source = parsedSourceFile(absolutePath);
  const unclassifiable = (form: string): Error =>
    new Error(`${absolutePath} uses ${form}; this census cannot list its runtime exports`);
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      const clause = statement.exportClause;
      if (!clause) throw unclassifiable("export *");
      if (ts.isNamespaceExport(clause)) {
        names.add(clause.name.text);
        continue;
      }
      for (const element of clause.elements) {
        if (!element.isTypeOnly) names.add(element.name.text);
      }
    } else if (ts.isExportAssignment(statement)) {
      if (statement.isExportEquals) throw unclassifiable("export =");
      names.add("default");
    } else if (!hasExport(statement)) {
      continue;
    } else if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
      continue;
    } else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
      const isDefault = ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword);
      if (isDefault) names.add("default");
      else if (statement.name) names.add(statement.name.text);
      else throw unclassifiable("an unnamed export");
    } else if (ts.isEnumDeclaration(statement)) {
      names.add(statement.name.text);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) throw unclassifiable("a destructured export");
        names.add(declaration.name.text);
      }
    } else {
      throw unclassifiable(`an export form (${ts.SyntaxKind[statement.kind]})`);
    }
  }
  return [...names].sort();
}

/** One read and one parse per file, shared by every AST check in this census. */
const PARSED_SOURCE_FILES = new Map<string, ts.SourceFile>();

function parseSource(fileName: string, text: string): ts.SourceFile {
  return ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function parsedSourceFile(absolutePath: string): ts.SourceFile {
  let source = PARSED_SOURCE_FILES.get(absolutePath);
  if (!source) {
    source = parseSource(absolutePath, readFileSync(absolutePath, "utf8"));
    PARSED_SOURCE_FILES.set(absolutePath, source);
  }
  return source;
}

/** Files whose exports must be classified: every declared token builder and allow-listed reader. */
function filesNeedingExportClassification(): string[] {
  return [...Object.keys(DECLARED_TOKEN_BUILDERS), ...Object.keys(NOT_EMAIL_TOKEN_READERS)].sort();
}

function filesMissingExportClassification(): string[] {
  const classifiedFiles = new Set(Object.keys(CLASSIFIED_FILE_EXPORTS));
  const needing = filesNeedingExportClassification();
  return [
    ...needing.filter((path) => !classifiedFiles.has(path)),
    ...[...classifiedFiles].filter((path) => !needing.includes(path)),
  ].sort();
}

function unclassifiedFileExports(): string[] {
  const unclassified: string[] = [];
  for (const path of filesNeedingExportClassification()) {
    const classified = CLASSIFIED_FILE_EXPORTS[path] ?? {};
    for (const name of runtimeExportNames(join(process.cwd(), path))) {
      const entry = classified[name];
      if (!entry || entry.reason.trim() === "") unclassified.push(`${path}#${name}`);
    }
  }
  return unclassified;
}

function missingClassifiedFileExports(): string[] {
  const missing: string[] = [];
  for (const [path, classified] of Object.entries(CLASSIFIED_FILE_EXPORTS)) {
    const runtime = new Set(runtimeExportNames(join(process.cwd(), path)));
    for (const name of Object.keys(classified).sort()) {
      if (!runtime.has(name)) missing.push(`${path}#${name}`);
    }
  }
  return missing.sort();
}

function undeclaredBuilderTokens(): string[] {
  const known = new Set(Object.keys(EMAIL_TOKENS_RENDERING_BOOKING_MESSAGES));
  const undeclared: string[] = [];
  for (const [path, tokens] of Object.entries(DECLARED_TOKEN_BUILDERS)) {
    if (tokens.length === 0) undeclared.push(`${path}#(none named)`);
    for (const token of tokens) if (!known.has(token)) undeclared.push(`${path}#${token}`);
  }
  return undeclared.sort();
}

/**
 * Where each key's booking-message wording comes from: a wording name, a field
 * of the bank-transfer offer that carries wording (shown as `.field`), or the
 * same through one local binding.
 */
type WordingSourcesByKey = ReadonlyMap<string, readonly string[]>;

/** Whether a binary expression assigns (`=`, `+=`, `??=` and the rest). */
function isAssignment(node: ts.Node): node is ts.AssignmentExpression<ts.AssignmentOperatorToken> {
  return (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  );
}

/** The module that defines the bank-transfer offer, and the offer's type. */
const OFFER_MODULE = "src/lib/credit-release-bank-transfer.ts";
const OFFER_TYPE = "BankTransferOffer";

/**
 * Fields of the offer type that carry no booking-message wording, each with its
 * reason. Every other field must be one the offer module fills with wording, so
 * a new field fails until it is one or the other.
 */
const OFFER_FIELDS_WITHOUT_WORDING: Readonly<Record<string, string>> = {
  reference: "The booking's Xero invoice number the transfer must quote. Not club wording.",
};

/**
 * Every key in one source file whose value carries booking-message wording, with
 * where that wording comes from, read with the TypeScript parser.
 *
 * Key forms read: a property assignment (`key: value`), a shorthand property
 * (`{ key }`, matched by its own name), a method or accessor (`key() { ... }`,
 * `get key() { ... }`, its body), and an assignment to a property
 * (`target.key = value`, `target["key"] = value`, and the compound assignment
 * operators). A value's sources are counted outside any nested object literal,
 * whose own keys are read in turn.
 *
 * A value carries wording when it names a wording name, reads a wording name or
 * one of `offerFields` off any object (by dot or by string key), or names a
 * local binding marked one hop earlier. A binding is marked when a variable
 * declaration, any later assignment to that identifier, or a function
 * declaration in the same file names a wording name or reads an offer field; the
 * mark is that source, and it does not pass on to a binding built from the
 * marked one. Marks are not scoped, so a same-named binding elsewhere in the file
 * is marked too: the marks err towards reporting too much, the reader as a whole
 * does not. A top-level declaration the file exports is not marked: the export
 * classification decides it.
 *
 * Not read: wording that reaches a key through more than one local binding,
 * through a destructured binding, through a binding with no initialiser and no
 * later assignment (such as a loop or catch variable), through a call's arguments
 * into code that puts them on a key (a function's parameters, or a value it
 * writes into an object it is given), through a class member, through a key
 * other than an offer field read back off an object, or from another module
 * other than by a classified export. Forms that throw, because the key
 * cannot be named: a computed key, an element-access assignment whose key is
 * not a string literal, and a spread whose expression carries wording outside a
 * nested object literal (a spread of object literals, such as
 * `...(flag ? { key: value } : {})`, is read through).
 */
function wordingSourcesByKey(
  source: ts.SourceFile,
  names: ReadonlySet<string>,
  offerFields: ReadonlySet<string>,
): WordingSourcesByKey {
  const where = (node: ts.Node): string =>
    `${source.fileName}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
  const unnameable = (node: ts.Node, form: string): Error =>
    new Error(`${where(node)} puts booking-message wording on ${form}; this census cannot name the key`);
  const marks = new Map<string, Set<string>>();
  const sourcesIn = (node: ts.Node, useMarks: boolean): Set<string> => {
    const found = new Set<string>();
    const visit = (child: ts.Node): void => {
      if (ts.isObjectLiteralExpression(child)) return;
      if (ts.isPropertyAccessExpression(child)) {
        if (names.has(child.name.text)) found.add(child.name.text);
        if (offerFields.has(child.name.text)) found.add(`.${child.name.text}`);
        visit(child.expression);
        return;
      }
      if (ts.isElementAccessExpression(child) && ts.isStringLiteralLike(child.argumentExpression)) {
        const key = child.argumentExpression.text;
        if (names.has(key)) found.add(key);
        if (offerFields.has(key)) found.add(`.${key}`);
      }
      if (ts.isIdentifier(child)) {
        if (names.has(child.text)) found.add(child.text);
        else if (useMarks) for (const mark of marks.get(child.text) ?? []) found.add(mark);
        return;
      }
      ts.forEachChild(child, visit);
    };
    visit(node);
    return found;
  };
  const exported = exportedLocalNames(source);
  const mark = (name: string, value: ts.Node): void => {
    const sources = sourcesIn(value, false);
    if (sources.size === 0) return;
    const existing = marks.get(name) ?? new Set<string>();
    for (const item of sources) existing.add(item);
    marks.set(name, existing);
  };
  const collectMarks = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const topLevel = ts.isVariableStatement(node.parent.parent) && node.parent.parent.parent === source;
      if (!(topLevel && exported.has(node.name.text))) mark(node.name.text, node.initializer);
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      if (!(node.parent === source && exported.has(node.name.text))) mark(node.name.text, node.body);
    } else if (isAssignment(node) && ts.isIdentifier(node.left)) {
      mark(node.left.text, node.right);
    }
    ts.forEachChild(node, collectMarks);
  };
  collectMarks(source);

  const staticKey = (name: ts.PropertyName): string | undefined =>
    ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)
      ? name.text
      : undefined;
  const byKey = new Map<string, Set<string>>();
  const record = (node: ts.Node, key: string | undefined, form: string, sources: ReadonlySet<string>): void => {
    if (sources.size === 0) return;
    if (key === undefined) throw unnameable(node, form);
    const existing = byKey.get(key) ?? new Set<string>();
    for (const item of sources) existing.add(item);
    byKey.set(key, existing);
  };
  const walk = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isPropertyAssignment(property)) {
          record(property, staticKey(property.name), "a computed key", sourcesIn(property.initializer, true));
        } else if (ts.isShorthandPropertyAssignment(property)) {
          record(property, property.name.text, "a shorthand property", sourcesIn(property.name, true));
        } else if (ts.isSpreadAssignment(property)) {
          if (sourcesIn(property.expression, true).size > 0) throw unnameable(property, "a spread it cannot resolve");
        } else if (property.body) {
          record(property, staticKey(property.name), "a computed key", sourcesIn(property.body, true));
        }
      }
    } else if (isAssignment(node) && (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left))) {
      const target = node.left;
      const key = ts.isPropertyAccessExpression(target)
        ? target.name.text
        : ts.isStringLiteralLike(target.argumentExpression)
          ? target.argumentExpression.text
          : undefined;
      record(node, key, "an element access with a key that is not a string literal", sourcesIn(node.right, true));
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return new Map([...byKey].sort(([a], [b]) => a.localeCompare(b)).map(([key, sources]) => [key, [...sources].sort()]));
}

/** Local names a file exports, by an export modifier or an `export { name }` clause. */
function exportedLocalNames(source: ts.SourceFile): Set<string> {
  const exported = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) exported.add((element.propertyName ?? element.name).text);
    } else if (ts.isVariableStatement(statement) && hasExport(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) exported.add(declaration.name.text);
      }
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name && hasExport(statement)) {
      exported.add(statement.name.text);
    }
  }
  return exported;
}

/**
 * The bank-transfer offer's fields that carry wording: the members of its type
 * that the offer module itself fills with wording (read with wording names only,
 * so an offer field cannot vouch for itself). Members are named by an identifier
 * or a string literal. Throws when the type is missing, a member has any other
 * name (or none, such as an index signature), no member carries wording, or a
 * member is neither filled with wording nor in OFFER_FIELDS_WITHOUT_WORDING (or
 * is in both), so a renamed or new field fails closed.
 */
function offerWordingFields(offerModule: ts.SourceFile, names: ReadonlySet<string>): string[] {
  const alias = offerModule.statements.find(
    (statement): statement is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(statement) && statement.name.text === OFFER_TYPE,
  );
  if (!alias || !ts.isTypeLiteralNode(alias.type)) {
    throw new Error(`${offerModule.fileName} declares no object type ${OFFER_TYPE}; this census cannot read the offer's fields`);
  }
  const members = new Set(
    alias.type.members.map((member) => {
      if (member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))) return member.name.text;
      throw new Error(`${offerModule.fileName} gives ${OFFER_TYPE} a member it cannot name; this census cannot classify it`);
    }),
  );
  const fields = [...wordingSourcesByKey(offerModule, names, new Set()).keys()].filter((key) => members.has(key));
  if (fields.length === 0) {
    throw new Error(`${offerModule.fileName} fills no field of ${OFFER_TYPE} with wording; this census cannot tell which field carries it`);
  }
  const unclassified = [...members].filter((member) => fields.includes(member) === member in OFFER_FIELDS_WITHOUT_WORDING);
  if (unclassified.length > 0) {
    throw new Error(
      `${OFFER_TYPE} fields ${unclassified.join(", ")} must be either filled with wording in ${offerModule.fileName} or listed in OFFER_FIELDS_WITHOUT_WORDING, not both or neither`,
    );
  }
  return fields;
}

/** The real offer's wording fields, read from the offer module's one cached parse. */
function realOfferWordingFields(): Set<string> {
  return new Set(offerWordingFields(parsedSourceFile(join(process.cwd(), OFFER_MODULE)), new Set(wordingNames())));
}

/**
 * Keys carrying wording that are neither the builder's declared tokens nor a
 * reasoned non-token key whose every source is the entry's one `from`.
 */
function undeclaredWordingKeys(path: string, byKey: WordingSourcesByKey): string[] {
  const tokens = new Set(DECLARED_TOKEN_BUILDERS[path] ?? []);
  const nonTokenKeys = DECLARED_BUILDER_NON_TOKEN_KEYS[path] ?? {};
  const undeclared: string[] = [];
  for (const [key, sources] of byKey) {
    if (tokens.has(key)) continue;
    const entry = nonTokenKeys[key];
    if (entry && sources.every((item) => item === entry.from)) continue;
    undeclared.push(`${path}#${key} (from ${sources.join(", ")})`);
  }
  return undeclared;
}

/** Non-token entries whose key carries no wording, whose `from` is not among its sources, or whose reason is empty. */
function staleNonTokenKeys(path: string, byKey: WordingSourcesByKey): string[] {
  return Object.entries(DECLARED_BUILDER_NON_TOKEN_KEYS[path] ?? {})
    .filter(([key, entry]) => entry.reason.trim() === "" || !(byKey.get(key) ?? []).includes(entry.from))
    .map(([key]) => `${path}#${key}`);
}

function builderKeyMismatches(): { undeclaredKeys: string[]; staleNonTokenKeys: string[] } {
  const undeclaredKeys: string[] = [];
  const stale: string[] = [];
  const names = new Set(wordingNames());
  const offerFields = realOfferWordingFields();
  for (const path of Object.keys(DECLARED_TOKEN_BUILDERS).sort()) {
    const byKey = wordingSourcesByKey(parsedSourceFile(join(process.cwd(), path)), names, offerFields);
    undeclaredKeys.push(...undeclaredWordingKeys(path, byKey));
    stale.push(...staleNonTokenKeys(path, byKey));
  }
  for (const path of Object.keys(DECLARED_BUILDER_NON_TOKEN_KEYS)) {
    if (!(path in DECLARED_TOKEN_BUILDERS)) stale.push(`${path}#(not a declared builder)`);
  }
  return { undeclaredKeys: undeclaredKeys.sort(), staleNonTokenKeys: stale.sort() };
}

function builderSourcesOf(text: string): WordingSourcesByKey {
  return wordingSourcesByKey(parseSource("builder.ts", text), new Set(wordingNames()), realOfferWordingFields());
}

function builderKeysOf(text: string): string[] {
  return [...builderSourcesOf(text).keys()];
}

function wordingWrappersNamedDefault(): string[] {
  return wordingWrapperExports().filter((name) => name === "default");
}

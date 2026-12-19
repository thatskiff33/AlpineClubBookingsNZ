/**
 * Every email carrying a single-use link builds it in one place (`INV-AUTH-015`).
 *
 * `src/lib/email-token-links.ts` joins each token to its route on the
 * configured origin and names the emails that carry one. This census reads
 * every production source file under `src/`, with comments removed, and holds
 * the rest of the tree to that:
 *
 * - no other file joins a token-link path to an origin (`${base}/pay/`,
 *   `origin + "/pay/"`, `{{BASE_URL}}/pay/` in a default body);
 * - a `sendEmail` call for an email that requires a link sits in a file that
 *   builds it with `buildTokenLink`;
 * - every route `buildTokenLink` is called with belongs to a registered
 *   token-link email, and every registered route is built somewhere;
 * - no template may use the raw `{{token}}`, every token-link email keeps its
 *   rendered HTML out of the logs, and its link never reaches a subject;
 * - every production reference to `sendEmail`, `sendToAdmins`,
 *   `sendAdminAlertTo` or `sendUnmuteableAdminAlert` is a direct call, apart
 *   from its declaration, an import, a re-export and `typeof`, and no
 *   production string is a sender's whole name (#5635). Explicit type
 *   arguments (directly or on an alias), `.call` and `.apply` skip the type
 *   check; `.bind`, an alias, the function passed as a value or a sender read
 *   by a string key can, depending on how it is typed. The census refuses all
 *   of these in production code under `src/` (tests are not scanned); the
 *   types do not. A string key is refused when it is the sender's whole name
 *   as a string; a key assembled at run time is not seen. Tests, including
 *   the type test, are not scanned: they mock and probe the senders.
 *
 * What it does not see, stated so nobody takes it for more than it is:
 *
 * - a path held in a variable and joined later, or a path joined without a
 *   leading slash (`new URL("reset-password?token=" + t, base)`,
 *   `[base, "pay", t].join("/")`), since the path rule is lexical;
 * - a `templateName` passed through a helper other than `sendEmail` (the
 *   chores and calendar links are built in the files that call
 *   `buildTokenLink` directly, and the path rule covers them);
 * - The type check reads `templateData`, and refuses a `TokenLink` in `subject`,
 *   `text`, `to`, `logRecipient` and the wrappers' `emails`. `html` is a plain
 *   string, and a template literal that holds the link widens to `string`. A
 *   sender or template function that takes a plain `string` can also carry a
 *   link the brand no longer sees. A sender that takes a link as a parameter
 *   must type its route (`TokenLink<"chores">`).
 * - A property typed `any` is refused; a whole `templateData` bag or `build`
 *   result typed `any`, or cast, is not checked.
 * - A `TokenLink` widened to `string`, or stored in a wider type first, is
 *   invisible to the brand. Two senders do this today, each with the link for its own route:
 *   `bookingIcsDownloadUrl` returns a `string`, composed into `{{ical}}`, and
 *   the chores sender composes `choreLinkNote` from its link. Neither value is
 *   checked by route.
 * - The census reads tracked files (`git ls-files src`), so a new file is seen
 *   once it is added to git; CI always sees committed files. `scripts/` and
 *   `e2e/` are not scanned; neither calls a sender today
 *   (`e2e/helpers/mailpit.ts` names `sendEmail` only in a comment).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { balancedBrackets } from "@/lib/__tests__/support/balanced-brackets";
import {
  blankLiterals,
  stripComments,
  stripCommentsAndStrings,
} from "@/lib/__tests__/support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";
import {
  APPROVED_EMAIL_TEMPLATE_TOKEN_SET,
  EMAIL_TEMPLATE_DEFINITIONS,
} from "@/lib/email-message-registry";
import { getSensitiveEmailSubjectTokens } from "@/lib/email-sensitive-subject-tokens";
import { TOKEN_LINK_PATHS, TOKEN_LINK_TEMPLATES } from "@/lib/email-token-links";
import { SENSITIVE_EMAIL_LOG_TEMPLATES } from "@/lib/email/internal";

const HOME = "src/lib/email-token-links.ts";

function productionSourceFiles(): string[] {
  return execFileSync("git", ["ls-files", "src"], { encoding: "utf8" })
    .split("\n")
    .filter((file) => /\.(ts|tsx)$/.test(file))
    .filter((file) => !/(^|\/)__tests__\//.test(file))
    .filter((file) => !/\.(test|spec)\.tsx?$/.test(file))
    .filter((file) => !file.startsWith("src/test/"));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A token-link path joined to an origin: straight after a template string's
 * opening interpolation, `{{BASE_URL}}`, or a string added to something, or
 * as the path `new URL(...)` resolves against a base.
 */
const PATH_ON_AN_ORIGIN = new RegExp(
  `(?:\`\\$\\{[^}]*\\}|\\{\\{\\s*BASE_URL\\s*\\}\\}|\\+\\s*["'\`]|new URL\\(\\s*["'\`])(?:${TOKEN_LINK_PATHS.map(escapeRegExp).join("|")})`,
);

const ENTRIES = Object.entries(TOKEN_LINK_TEMPLATES) as Array<
  [string, (typeof TOKEN_LINK_TEMPLATES)[keyof typeof TOKEN_LINK_TEMPLATES]]
>;
const REQUIRED_LINK_TEMPLATES = new Set(
  ENTRIES.filter(([, entry]) => entry.placement === "required").map(([name]) => name),
);

/** The senders whose `templateData` the `TokenLink` check covers (#5635). */
const TOKEN_CHECKED_SENDERS = [
  "sendEmail",
  "sendToAdmins",
  "sendAdminAlertTo",
  "sendUnmuteableAdminAlert",
] as const;

/** One of those senders named anywhere in code, as a whole word. */
const SENDER_NAME = new RegExp(`\\b(?:${TOKEN_CHECKED_SENDERS.join("|")})\\b`, "g");

/**
 * The clauses that may name a sender without calling it: a static import, a
 * re-export, and `const { sendEmail } = await import("@/lib/email")`.
 */
const NAMING_CLAUSE =
  /\bimport\s+(?:type\s+)?\{[^}]*\}|\bexport\s+(?:type\s+)?\{[^}]*\}|\bconst\s*\{[^}]*\}\s*=\s*await\s+import\b/g;

/**
 * Every place `code` names a sender other than to call it directly (#5635).
 *
 * The `TokenLink` check reads the arguments of a direct call, so a sender
 * reached any other way can skip it: `.call`, `.apply`, `.bind`, an alias, the
 * function passed as a value, or explicit type arguments, which override the
 * inference the check reads (`sendEmail<"waitlist-offer", EmailTemplateData>`).
 * Allowed: the name followed by `(`; its declaration (`function sendEmail`);
 * `typeof sendEmail`; and the name in an import, re-export or dynamic-import
 * clause, unless renamed there (`as`, `:`). `code` is the whole file with
 * comments and strings blanked, so a line break cannot hide the next token.
 * Returns `line: text` for each reference found.
 */
function nonCallSenderReferences(code: string): string[] {
  const clauses = [...code.matchAll(NAMING_CLAUSE)].map((match) => [
    match.index ?? 0,
    (match.index ?? 0) + match[0].length,
  ]);
  const lines = code.split("\n");
  const found: string[] = [];
  for (const match of code.matchAll(SENDER_NAME)) {
    const at = match.index ?? 0;
    const before = code.slice(0, at);
    const after = code.slice(at + match[0].length);
    if (/^\s*\(/.test(after)) continue;
    if (/\bfunction\s+$/.test(before) || /\btypeof\s+$/.test(before)) continue;
    const inClause = clauses.some(([from, to]) => at >= from! && at < to!);
    if (inClause && /^\s*[,}]/.test(after)) continue;
    const line = before.split("\n").length;
    found.push(`${line}: ${lines[line - 1]!.trim()}`);
  }
  return found;
}

/** A sender's whole name as a quoted or template string. */
const SENDER_NAME_STRING = new RegExp(
  `(["'\`])(?:${TOKEN_CHECKED_SENDERS.join("|")})\\1`,
  "g",
);

/**
 * Every string in `code` that is a sender's whole name (#5635). Blanking
 * strings hides a sender read by a string key from the rule above
 * (`Reflect.get(email, "sendEmail").call(…)`), so this reads `code` with
 * comments removed and strings kept. A key assembled at run time is not seen.
 * Returns `line: text` for each string found.
 */
function senderNamesAsStrings(code: string): string[] {
  const lines = code.split("\n");
  return [...code.matchAll(SENDER_NAME_STRING)].map((match) => {
    const line = code.slice(0, match.index ?? 0).split("\n").length;
    return `${line}: ${lines[line - 1]!.trim()}`;
  });
}

/**
 * Production references that are allowed and are not a sender: the notices
 * `sendEmail` flag (whether publishing a notice also emails members), a
 * boolean field that shares the function's name. Each is listed, so a sender
 * reference added to one of these files still fails.
 */
const NOTICE_FLAG_REFERENCES = [
  "src/app/api/admin/notices/[id]/route.ts:160: if (becamePublished && parsed.data.sendEmail) {",
  "src/app/api/admin/notices/route.ts:116: if (willPublish && parsed.data.sendEmail) {",
  "src/components/admin/notice-editor.tsx:216: sendEmail: boolean,",
  "src/components/admin/notice-editor.tsx:241: if (sendEmail) {",
  "src/components/admin/notice-editor.tsx:242: payload.sendEmail = true;",
  "src/lib/admin-membership-api/notices.ts:44: sendEmail: z.boolean().optional().default(false),",
  "src/lib/admin-membership-api/notices.ts:60: sendEmail: z.boolean().optional(),",
  "src/lib/mcp/catalogue/membership-notices.ts:38: const NO_NOTICE_EMAIL = { sendEmail: false } as const;",
  "src/lib/mcp/catalogue/membership-notices.ts:76: body: createNoticeSchema.omit({ sendEmail: true }),",
  "src/lib/mcp/catalogue/membership-notices.ts:89: body: updateNoticeSchema.omit({ sendEmail: true }),",
];

/** `const NAME = "template-name"` across the tree, so a constant resolves. */
function templateNameConstants(sources: Map<string, string>): Map<string, string> {
  const constants = new Map<string, string>();
  for (const code of sources.values()) {
    for (const match of code.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=\s*"([a-z0-9-]+)"/g)) {
      constants.set(match[1]!, match[2]!);
    }
  }
  return constants;
}

/** The template names each `sendEmail(...)` call in `source` sends. */
function sentTemplateNames(source: string, constants: Map<string, string>): string[] {
  const masked = blankLiterals(source);
  const names: string[] = [];
  for (const call of masked.matchAll(/\bsendEmail\s*\(/g)) {
    const open = (call.index ?? 0) + call[0].length - 1;
    const { text } = balancedBrackets(source, open, masked);
    const named = text.match(/\btemplateName:\s*(?:"([a-z0-9-]+)"|([A-Z][A-Z0-9_]*))/);
    const name = named?.[1] ?? (named?.[2] ? constants.get(named[2]) : undefined);
    if (name) names.push(name);
  }
  return names;
}

function loadSources(): Map<string, string> {
  return new Map(
    productionSourceFiles().map((file) => [file, stripComments(readFileSync(file, "utf8"))]),
  );
}

describe("single-use email links are built in one place", () => {
  it(
    "no file but the token-link module joins a token-link path to an origin",
    () => {
      const found = [...loadSources()]
        .filter(([file, code]) => file !== HOME && PATH_ON_AN_ORIGIN.test(code))
        .map(([file, code]) => `${file}: ${code.match(PATH_ON_AN_ORIGIN)?.[0]}`);
      expect(found).toEqual([]);
    },
    CENSUS_TIMEOUT_MS,
  );

  it(
    "every sendEmail for an email that requires a link sits in a file that calls buildTokenLink",
    () => {
      const sources = loadSources();
      const constants = templateNameConstants(sources);
      const missing: string[] = [];
      const seen = new Set<string>();
      for (const [file, code] of sources) {
        if (!/\bsendEmail\s*\(/.test(code)) continue;
        const source = readFileSync(file, "utf8");
        for (const name of sentTemplateNames(source, constants)) {
          if (!REQUIRED_LINK_TEMPLATES.has(name)) continue;
          seen.add(name);
          if (!/\bbuildTokenLink\s*\(/.test(code)) missing.push(`${file}: ${name}`);
        }
      }
      expect(missing).toEqual([]);
      // Every required-link email was found being sent, so the scan is reading
      // the senders rather than passing on an empty list.
      expect([...REQUIRED_LINK_TEMPLATES].filter((name) => !seen.has(name))).toEqual([]);
    },
    CENSUS_TIMEOUT_MS,
  );

  it(
    "every route buildTokenLink is called with belongs to a registered email, and each is built",
    () => {
      const registeredRoutes = new Set<string>(ENTRIES.map(([, entry]) => entry.route));
      const builtRoutes = new Set<string>();
      for (const [file, code] of loadSources()) {
        if (file === HOME) continue;
        for (const match of code.matchAll(/\bbuildTokenLink\s*\(\s*"([a-z-]+)"/g)) {
          builtRoutes.add(match[1]!);
        }
        if (/\bbuildBookingCalendarLink\s*\(/.test(code)) builtRoutes.add("booking-calendar");
      }
      expect([...builtRoutes].filter((route) => !registeredRoutes.has(route))).toEqual([]);
      expect([...registeredRoutes].filter((route) => !builtRoutes.has(route))).toEqual([]);
    },
    CENSUS_TIMEOUT_MS,
  );

  it(
    "every production reference to a sender is a direct call, so the TokenLink check reads it",
    () => {
      const found = productionSourceFiles().flatMap((file) =>
        nonCallSenderReferences(stripCommentsAndStrings(readFileSync(file, "utf8"))).map(
          (reference) => `${file}:${reference}`,
        ),
      );
      expect(found).toEqual(NOTICE_FLAG_REFERENCES);
    },
    CENSUS_TIMEOUT_MS,
  );

  it(
    "no production file names a sender in a string, so none is read by a string key",
    () => {
      const found = productionSourceFiles().flatMap((file) =>
        senderNamesAsStrings(stripComments(readFileSync(file, "utf8"))).map(
          (reference) => `${file}:${reference}`,
        ),
      );
      expect(found).toEqual([]);
    },
    CENSUS_TIMEOUT_MS,
  );

  it("refuses a sender's name as a string, and allows prose and other strings", () => {
    for (const sample of [
      'void Reflect.get(email, "sendEmail").call(undefined, options);',
      "void email['sendToAdmins'].call(undefined, input);",
      "const key = `sendAdminAlertTo`;",
      'const pick = { sendUnmuteableAdminAlert: email["sendUnmuteableAdminAlert"] };',
    ]) {
      expect(senderNamesAsStrings(sample), sample).toHaveLength(1);
    }
    for (const sample of [
      'logger.warn("sendEmail failed");',
      'const flag = "sendEmailFlag";',
      "await sendEmail({ to, subject, html });",
      'const text = `${sendEmail}`;',
    ]) {
      expect(senderNamesAsStrings(sample), sample).toEqual([]);
    }
  });

  it("refuses each indirect way of reaching a sender, and allows the direct forms", () => {
    const link = 'templateName: "waitlist-offer", templateData: { resetUrl }';
    for (const sample of [
      `void sendEmail.call(undefined, { ${link} });`,
      `void sendEmail.apply(undefined, [{ ${link} }]);`,
      `const send = sendEmail.bind(undefined);`,
      `const send = sendEmail;`,
      `void viaHelper(sendEmail, { ${link} });`,
      `void sendEmail<"waitlist-offer", EmailTemplateData>({ ${link} });`,
      `void sendEmail\n  <"waitlist-offer", EmailTemplateData>({ ${link} });`,
      "await sendToAdmins<Wide>({ templateName: n });",
      "await sendUnmuteableAdminAlert\n<Input>({ requirement });",
      'import { sendEmail as send } from "./core";',
      'export { sendAdminAlertTo as alertTo } from "./admin-alerts-shared";',
      'const { sendEmail: send } = await import("@/lib/email");',
      "void sendEmail?.({ to });",
    ]) {
      expect(nonCallSenderReferences(sample), sample).toHaveLength(1);
    }
    for (const sample of [
      `await sendEmail({ ${link} });`,
      "await sendEmail\n(\n{ to, subject, html });",
      "await email.sendToAdmins({ templateName });",
      'import { sendEmail, type EmailSendOutcome } from "./core";',
      'import {\n  sendAdminAlertTo,\n  sendToAdmins,\n} from "./admin-alerts-shared";',
      'export { sendEmail } from "./core";',
      'const { sendEmail, getAdminEmails } = await import("@/lib/email");',
      "export async function sendEmail<\n  N extends string,\n>(options: Options) {}",
      "export async function sendUnmuteableAdminAlert(input: Input) {}",
      "type Options = Parameters<typeof sendEmail>[0];",
    ]) {
      expect(nonCallSenderReferences(sample), sample).toEqual([]);
    }
  });

  it("no template may use the raw {{token}}", () => {
    expect(APPROVED_EMAIL_TEMPLATE_TOKEN_SET.has("token")).toBe(false);
    expect(
      EMAIL_TEMPLATE_DEFINITIONS.filter((definition) =>
        definition.allowedTokens.includes("token"),
      ).map((definition) => definition.key),
    ).toEqual([]);
  });

  it.each(ENTRIES)("%s is registered, kept out of the logs, and its link kept out of the subject", (name, entry) => {
    const definition = EMAIL_TEMPLATE_DEFINITIONS.find((candidate) => candidate.key === name);
    expect(definition).toBeDefined();
    expect(definition?.allowedTokens).toContain(entry.link);
    expect(SENSITIVE_EMAIL_LOG_TEMPLATES.has(name)).toBe(true);
    expect(getSensitiveEmailSubjectTokens(name).has(entry.link)).toBe(true);
    if (entry.placement === "required") {
      expect(definition?.requiredTokens).toContain(entry.link);
    }
  });

  it("recognises each way of joining a path to an origin", () => {
    for (const sample of [
      "const u = `${baseUrl}/pay/${token}`;",
      "const u = getAppBaseUrl() + \"/reset-password?token=\" + t;",
      '"Reset: {{BASE_URL}}/reset-password?token={{token}}"',
      "`${origin}/api/booking-calendar/${id}`",
      "new URL(`/chores/${token}`, getAppBaseUrl())",
    ]) {
      expect(PATH_ON_AN_ORIGIN.test(sample), sample).toBe(true);
    }
    for (const sample of [
      "window.location.href = `/pay/${encodeURIComponent(token)}`;",
      'redirect(buildLoginPath(`/nominations/${token}`));',
      "fetch(`/api/pay/${encodeURIComponent(token)}`)",
      "`/api/admin/member-applications/${applicationId}/nominations/refresh`",
    ]) {
      expect(PATH_ON_AN_ORIGIN.test(sample), sample).toBe(false);
    }
  });
});

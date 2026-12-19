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
 * - no call under `src/` but the type test gives `sendEmail`, `sendToAdmins`,
 *   `sendAdminAlertTo` or `sendUnmuteableAdminAlert` explicit type arguments,
 *   which would override the inference the `TokenLink` type check reads
 *   (#5635). The types cannot refuse that; this rule does.
 *
 *
 * What it does not see, stated so nobody takes it for more than it is: a path
 * held in a variable and joined later; a path joined without a leading slash
 * (`new URL("reset-password?token=" + t, base)`, `[base, "pay", t].join("/")`),
 * since the path rule is lexical; or a `templateName` passed through a
 * helper other than `sendEmail` (the chores and calendar links are built in
 * the files that call `buildTokenLink` directly, and the path rule covers
 * them); or a link built here and then sent through `html` or a string-typed
 * sender parameter under an email missing from the token-link list, since the
 * brand is checked on `templateData`, `subject`, `text`, `to` and
 * `logRecipient` only.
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

/**
 * An explicit type argument list on one of those senders. It overrides the
 * inference the check reads, so `sendEmail<"waitlist-offer",
 * EmailTemplateData>` would accept a link the types otherwise refuse. The
 * declarations (`function sendEmail<`) are not calls.
 */
const EXPLICIT_SENDER_TYPE_ARGUMENTS = new RegExp(
  `(?<!\\bfunction\\s+)\\b(?:${TOKEN_CHECKED_SENDERS.join("|")})\\s*<`,
);

/** The type test, the one file that writes those type arguments on purpose. */
const SEND_TYPE_TEST = "src/lib/__tests__/send-email-token-link-types.test.ts";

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
    "no sender call under src overrides the TokenLink check with explicit type arguments",
    () => {
      const found = execFileSync("git", ["ls-files", "src"], { encoding: "utf8" })
        .split("\n")
        .filter((file) => /\.(ts|tsx)$/.test(file) && file !== SEND_TYPE_TEST)
        .flatMap((file) =>
          stripCommentsAndStrings(readFileSync(file, "utf8"))
            .split("\n")
            .flatMap((line, index) =>
              EXPLICIT_SENDER_TYPE_ARGUMENTS.test(line) ? [`${file}:${index + 1}`] : [],
            ),
        );
      expect(found).toEqual([]);
    },
    CENSUS_TIMEOUT_MS,
  );

  it("recognises an explicit type argument list on each sender, and not a declaration", () => {
    for (const sample of [
      'sendEmail<"waitlist-offer", EmailTemplateData>({ templateName: "waitlist-offer" })',
      'sendEmail<"waitlist-offer", { resetUrl: string }>({})',
      "sendToAdmins<Wide>({ templateName: n })",
      "sendAdminAlertTo<Wide & { emails: string[] }>({ emails })",
      "await sendUnmuteableAdminAlert <Input>({ requirement })",
    ]) {
      expect(EXPLICIT_SENDER_TYPE_ARGUMENTS.test(sample), sample).toBe(true);
    }
    for (const sample of [
      "export async function sendEmail<",
      "export async function sendToAdmins<",
      "await sendEmail({ to, subject, html })",
      "vi.mocked(sendAdminAlertTo).mockResolvedValue(result)",
      "type Options = Parameters<typeof sendEmail>[0];",
    ]) {
      expect(EXPLICIT_SENDER_TYPE_ARGUMENTS.test(sample), sample).toBe(false);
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

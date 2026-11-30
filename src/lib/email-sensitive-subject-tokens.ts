/**
 * Which template tokens may never be rendered into an email subject line, split
 * out of `email-message-registry.ts` (#5005, to keep that file in its size
 * budget). The renderer refuses these in every subject it builds.
 */
import type { EmailAuditTemplateName } from "@/lib/email-message-audit-defaults";

// Tokens whose rendered values must never appear in an email subject line.
// Subjects are persisted in EmailLog for every template (including the
// sensitive ones whose HTML bodies are deliberately not retained) and travel
// in clear mail headers, so secret values are restricted to message bodies.
const SENSITIVE_EMAIL_SUBJECT_TOKENS = [
  "choreLink",
  // #2268: the composed chore-roster line carries the 48-hour bearer link
  // itself, so it is subject-forbidden exactly like the bare {{choreLink}}
  // value (the {{doorCodeNote}}/{{doorCode}} treatment).
  "choreLinkNote",
  "claimUrl",
  "confirmUrl",
  "confirmationUrl",
  // #2307: the member-guest consent deep link. Not a bearer credential — both
  // consent surfaces require the reader to be signed in — but it is a per-guest
  // URL identifying who was asked about which booking, and EmailLog persists
  // subjects for every template while mail headers travel in the clear. Same
  // class as respondUrl, and restricted the same way.
  "consentUrl",
  "doorCode",
  // #2267: carries the door code itself, so it is subject-forbidden exactly
  // like the bare value.
  "doorCodeNote",
  // Fork #35 (review A): the composed add-to-calendar block carries the signed
  // .ics bearer URL itself, so it is subject-forbidden exactly like
  // {{choreLinkNote}} above — EmailLog persists subjects and mail headers
  // travel in the clear. #43: the icon-row twin the renderer swaps in is
  // forbidden on the same grounds (it is not an approved token at all; this
  // is belt-and-braces).
  "ical",
  "icalHtml",
  "loginUrl",
  "payUrl",
  "pin",
  "resetUrl",
  "respondUrl",
  "token",
  "verifyUrl",
] as const;

export const SENSITIVE_EMAIL_SUBJECT_TOKEN_SET = new Set<string>(
  SENSITIVE_EMAIL_SUBJECT_TOKENS,
);

const TEMPLATE_SENSITIVE_EMAIL_SUBJECT_TOKENS: Partial<
  Record<EmailAuditTemplateName, readonly string[]>
> = {
  // Most reviewUrl values are authenticated admin/profile navigation. This
  // one is the nomination's public bearer link, so scope the restriction to
  // its template instead of disabling harmless review URLs globally.
  "nomination-request": ["reviewUrl"],
};

export function getSensitiveEmailSubjectTokens(
  templateName?: string,
): ReadonlySet<string> {
  return new Set([
    ...SENSITIVE_EMAIL_SUBJECT_TOKEN_SET,
    ...(TEMPLATE_SENSITIVE_EMAIL_SUBJECT_TOKENS[
      templateName as EmailAuditTemplateName
    ] ?? []),
  ]);
}
